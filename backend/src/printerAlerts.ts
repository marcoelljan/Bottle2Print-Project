import { db } from "./db";
import { broadcast } from "./wsHub";

export type PrinterAlertType =
  | "NO_PAPER"
  | "PAPER_JAM"
  | "WRONG_PAPER_SIZE"
  | "PRINTER_OFFLINE"
  | "COVER_OPEN"
  | "INK_EMPTY";

export type PrinterOutcome = "NO_PAPER" | "OFFLINE" | "PAPER_MISMATCH" | "OK";

const PAPER_FAULT_REASON =
  /(?:^|[^a-z0-9_-])(?:media-empty-error|media-needed-error|media-empty|media-needed|media-jam-error|media-jam)(?=$|[^a-z0-9_-])/i;

export function classifyPrinterOutcome(
  rawStatus: string,
  offline = false,
  stalled = false,
): PrinterOutcome {
  if (PAPER_FAULT_REASON.test(rawStatus)) return "NO_PAPER";
  if (offline) return "OFFLINE";
  if (stalled) return "PAPER_MISMATCH";
  return "OK";
}

export interface PrinterAlert {
  id: number;
  kiosk_id: string;
  type: PrinterAlertType;
  status: "open" | "resolved";
  job_id: string | null;
  user_id: string | null;
  message: string;
  metadata: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  credits_refunded: number;
}

export interface PrinterAlertContext {
  jobId: string;
  sessionId?: string;
  source?: "cups" | "stall-watchdog";
  userId: string;
  fileName: string;
  paperSize: string;
  pages: number;
  copies: number;
}

export function classifyPrinterProblem(reasonText: string): PrinterAlertType | null {
  const reasons = reasonText.toLowerCase()
    .split(/[\s,;]+/)
    .filter(reason => reason && !/(?:-warning|-report)$/.test(reason))
    .join(" ");
  if (classifyPrinterOutcome(reasons) === "NO_PAPER") return "NO_PAPER";
  if (/media-size-mismatch|size mismatch|requested media .* loaded paper|loaded paper .* requested media/.test(reasons)) {
    return "WRONG_PAPER_SIZE";
  }
  if (/\boffline\b|printer-not-connected|connecting-to-device/.test(reasons)) return "PRINTER_OFFLINE";
  if (/\bcover-open\b|door-open/.test(reasons)) return "COVER_OPEN";
  if (/marker-supply-empty|ink.*empty|cartridge.*empty/.test(reasons)) return "INK_EMPTY";
  return null;
}

const KIOSK_ID = process.env.KIOSK_ID || process.env.PI_HOSTNAME || "bottle2print-kiosk";

db.exec(`
  CREATE TABLE IF NOT EXISTS printer_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kiosk_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('NO_PAPER', 'PAPER_JAM', 'WRONG_PAPER_SIZE', 'PRINTER_OFFLINE', 'COVER_OPEN', 'INK_EMPTY')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    job_id TEXT,
    user_id TEXT,
    message TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT,
    resolved_by TEXT,
    credits_refunded INTEGER NOT NULL DEFAULT 0,
    last_notified_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_printer_alerts_status_created
    ON printer_alerts(status, created_at DESC);
`);
const printerAlertColumns = db.pragma("table_info(printer_alerts)") as Array<{ name: string }>;
if (!printerAlertColumns.some(column => column.name === "metadata")) {
  db.exec("ALTER TABLE printer_alerts ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'");
}
if (!printerAlertColumns.some(column => column.name === "last_notified_at")) {
  db.exec("ALTER TABLE printer_alerts ADD COLUMN last_notified_at TEXT NOT NULL DEFAULT '1970-01-01 00:00:00'");
}

const ALERT_COPY: Record<PrinterAlertType, { title: string; instruction: (size: string) => string }> = {
  NO_PAPER: {
    title: "Out of paper",
    instruction: size => `Load paper (${size}).`,
  },
  PAPER_JAM: {
    title: "Paper jam",
    instruction: () => "Clear the jam.",
  },
  WRONG_PAPER_SIZE: {
    title: "Paper size mismatch",
    instruction: size => `Load ${size} paper or have the user reselect.`,
  },
  PRINTER_OFFLINE: {
    title: "Printer offline",
    instruction: () => "Restore printer connectivity.",
  },
  COVER_OPEN: {
    title: "Printer cover open",
    instruction: () => "Close the printer cover.",
  },
  INK_EMPTY: {
    title: "Printer ink empty",
    instruction: () => "Replace the empty ink cartridge.",
  },
};

function alertMessage(type: PrinterAlertType, context: PrinterAlertContext): string {
  const copy = ALERT_COPY[type];
  return `${copy.title}. Selected paper: ${context.paperSize}. ${copy.instruction(context.paperSize)}`;
}

function sendTelegram(alert: PrinterAlert, context: PrinterAlertContext): void {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return;
  const text = [
    `🚨 Kiosk alert: ${alert.type}`,
    `Kiosk: ${alert.kiosk_id}`,
    `Time: ${alert.created_at} UTC`,
    `User/session: ${context.userId}`,
    `File: ${context.fileName} | Size: ${context.paperSize} | Pages: ${context.pages} | Copies: ${context.copies}`,
    `Action needed: ${ALERT_COPY[alert.type].instruction(context.paperSize)}`,
  ].join("\n");
  void fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  }).then(async response => {
    if (!response.ok) throw new Error(`Telegram returned HTTP ${response.status}`);
  }).catch(error => {
    console.error("Could not send Telegram printer alert:", error);
  });
}

export function getOpenPrinterAlerts(): PrinterAlert[] {
  return db.prepare(`
    SELECT * FROM printer_alerts WHERE status = 'open' ORDER BY created_at DESC, id DESC
  `).all() as PrinterAlert[];
}

export function getOpenPrinterAlert(jobId?: string): PrinterAlert | null {
  const row = jobId
    ? db.prepare("SELECT * FROM printer_alerts WHERE status = 'open' AND job_id = ? ORDER BY id DESC LIMIT 1").get(jobId)
    : db.prepare("SELECT * FROM printer_alerts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
  return (row as PrinterAlert | undefined) ?? null;
}

function sendResolvedNotification(alert: PrinterAlert): void {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return;
  void fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: `Resolved: printer is ready again\nKiosk: ${alert.kiosk_id}\nAlert: ${alert.type}\nResolved: ${alert.resolved_at} UTC`,
    }),
  }).then(async response => {
    if (!response.ok) throw new Error(`Telegram returned HTTP ${response.status}`);
  }).catch(error => {
    console.error("Could not send printer alert resolution:", error);
  });
}

export function createPrinterAlert(type: PrinterAlertType, context: PrinterAlertContext): PrinterAlert {
  const existing = db.prepare(`
    SELECT * FROM printer_alerts
    WHERE type = ? AND status = 'open' AND job_id = ?
    ORDER BY id DESC LIMIT 1
  `).get(type, context.jobId) as PrinterAlert | undefined;
  if (existing) return existing;

  const message = alertMessage(type, context);
  const result = db.prepare(`
    INSERT INTO printer_alerts (kiosk_id, type, status, job_id, user_id, message, metadata)
    VALUES (?, ?, 'open', ?, ?, ?, ?)
  `).run(
    KIOSK_ID,
    type,
    context.jobId,
    context.userId,
    message,
    JSON.stringify(context),
  );
  const alert = db.prepare("SELECT * FROM printer_alerts WHERE id = ?").get(Number(result.lastInsertRowid)) as PrinterAlert;
  if (alert.type !== "NO_PAPER") {
    db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES ('System Kiosk', ?, ?)")
      .run("PRINTER_ALERT_OPENED", `${alert.type}: ${alert.message}; job=${alert.job_id}; user=${alert.user_id}`);
  }
  broadcast({ type: "printer_alert", alert });
  sendTelegram(alert, context);
  return alert;
}

export function resolvePrinterAlert(id: number, resolvedBy: string, creditsRefunded = 0): PrinterAlert | null {
  const result = db.prepare(`
    UPDATE printer_alerts
    SET status = 'resolved', resolved_at = datetime('now'), resolved_by = ?, credits_refunded = ?
    WHERE id = ? AND status = 'open'
  `).run(resolvedBy, creditsRefunded, id);
  if (result.changes === 0) {
    return db.prepare("SELECT * FROM printer_alerts WHERE id = ?").get(id) as PrinterAlert | undefined ?? null;
  }
  const alert = db.prepare("SELECT * FROM printer_alerts WHERE id = ?").get(id) as PrinterAlert;
  if (alert.type !== "NO_PAPER") {
    db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES (?, 'PRINTER_ALERT_RESOLVED', ?)")
      .run(resolvedBy, `${alert.type}: ${alert.message}; credits_refunded=${creditsRefunded}`);
  }
  broadcast({ type: "printer_alert_resolved", alert });
  sendResolvedNotification(alert);
  return alert;
}

export function resolvePrinterAlertsForJob(jobId: string, resolvedBy: string): void {
  const alerts = db.prepare("SELECT id FROM printer_alerts WHERE status = 'open' AND job_id = ?").all(jobId) as Array<{ id: number }>;
  for (const alert of alerts) resolvePrinterAlert(alert.id, resolvedBy);
}

export function resolveAllPrinterAlerts(resolvedBy: string): void {
  const alerts = getOpenPrinterAlerts();
  for (const alert of alerts) resolvePrinterAlert(alert.id, resolvedBy);
}

export function setPrinterAlertRefunded(id: number, amount: number): void {
  db.prepare("UPDATE printer_alerts SET credits_refunded = ? WHERE id = ?").run(amount, id);
}

export function sendOpenAlertReminders(): void {
  const due = db.prepare(`
    SELECT * FROM printer_alerts
    WHERE status = 'open' AND last_notified_at <= datetime('now', '-5 minutes')
  `).all() as PrinterAlert[];
  for (const alert of due) {
    const updated = db.prepare(`
      UPDATE printer_alerts SET last_notified_at = datetime('now')
      WHERE id = ? AND status = 'open' AND last_notified_at <= datetime('now', '-5 minutes')
    `).run(alert.id);
    if (updated.changes !== 1) continue;
    const context = JSON.parse(alert.metadata) as PrinterAlertContext;
    db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES ('System Kiosk', 'PRINTER_ALERT_REMINDER', ?)")
      .run(`${alert.type}: ${alert.message}; job=${alert.job_id}; user=${alert.user_id}`);
    broadcast({ type: "printer_alert", alert, reminder: true });
    sendTelegram(alert, context);
  }
}

const printerAlertReminderTimer = setInterval(sendOpenAlertReminders, 60_000);
printerAlertReminderTimer.unref();
