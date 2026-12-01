import { db } from "./db";

export type InkCartridge = "black" | "color";

export interface InkEstimate {
  cartridge: InkCartridge;
  model: string;
  ratedYieldPages: number;
  pagesPrintedSinceReplacement: number;
  installedAt: string;
  remainingPercent: number;
  warning: "replace_soon" | "low" | null;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_user TEXT NOT NULL,
    action TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS printer_ink_cartridges (
    cartridge TEXT PRIMARY KEY CHECK (cartridge IN ('black', 'color')),
    model TEXT NOT NULL,
    rated_yield_pages INTEGER NOT NULL CHECK (rated_yield_pages > 0),
    pages_printed_since_replacement INTEGER NOT NULL DEFAULT 0 CHECK (pages_printed_since_replacement >= 0),
    installed_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by TEXT
  );
  CREATE TABLE IF NOT EXISTS printer_ink_alerts (
    cartridge TEXT NOT NULL CHECK (cartridge IN ('black', 'color')),
    threshold_percent INTEGER NOT NULL CHECK (threshold_percent IN (20, 10)),
    logged_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (cartridge, threshold_percent)
  );
  INSERT OR IGNORE INTO printer_ink_cartridges (cartridge, model, rated_yield_pages)
  VALUES ('black', 'PG-745 XL', 600), ('color', 'CL-746 XL', 450);
`);

export function getInkEstimates(): InkEstimate[] {
  const rows = db.prepare(`
    SELECT cartridge, model, rated_yield_pages AS ratedYieldPages,
           pages_printed_since_replacement AS pagesPrintedSinceReplacement,
           installed_at AS installedAt
    FROM printer_ink_cartridges
    ORDER BY CASE cartridge WHEN 'black' THEN 0 ELSE 1 END
  `).all() as Omit<InkEstimate, "remainingPercent" | "warning">[];
  return rows.map(row => {
    const remainingPercent = Math.max(0, Math.min(100,
      Math.floor((1 - row.pagesPrintedSinceReplacement / row.ratedYieldPages) * 100),
    ));
    return {
      ...row,
      remainingPercent,
      warning: remainingPercent <= 10 ? "replace_soon" : remainingPercent <= 20 ? "low" : null,
    };
  });
}

export function saveInkYield(cartridge: InkCartridge, ratedYieldPages: number) {
  if (!Number.isSafeInteger(ratedYieldPages) || ratedYieldPages < 1 || ratedYieldPages > 100000) {
    throw new Error("Rated yield must be a whole number from 1 to 100,000 pages.");
  }
  db.prepare("UPDATE printer_ink_cartridges SET rated_yield_pages = ? WHERE cartridge = ?")
    .run(ratedYieldPages, cartridge);
  return getInkEstimates();
}

export function replaceInkCartridge(cartridge: InkCartridge, adminName: string) {
  const reset = db.transaction(() => {
    const result = db.prepare(`
      UPDATE printer_ink_cartridges
      SET pages_printed_since_replacement = 0, installed_at = datetime('now'), updated_by = ?
      WHERE cartridge = ?
    `).run(adminName, cartridge);
    db.prepare("DELETE FROM printer_ink_alerts WHERE cartridge = ?").run(cartridge);
    if (result.changes !== 1) throw new Error("Ink cartridge was not found.");
    db.prepare(`
      INSERT INTO activity_logs (admin_user, action, details)
      VALUES (?, 'PRINTER_CARTRIDGE_REPLACED', ?)
    `).run(adminName, `${cartridge} cartridge replaced; estimated page counter reset`);
  });
  reset();
  return getInkEstimates();
}

export function recordSuccessfulPrintUsage(logTable: "print_logs" | "guest_print_logs", logId: number) {
  const counted = db.transaction(() => {
    const row = db.prepare(`
      SELECT pages, copies, color_mode, ink_counted_at AS inkCountedAt
      FROM ${logTable}
      WHERE id = ? AND status = 'queued'
    `).get(logId) as { pages: number; copies: number; color_mode: string; inkCountedAt: string | null } | undefined;
    if (!row || row.inkCountedAt) return false;
    const changed = db.prepare(`
      UPDATE ${logTable}
      SET status = 'completed', completed_at = datetime('now'), ink_counted_at = datetime('now')
      WHERE id = ? AND status = 'queued' AND ink_counted_at IS NULL
    `).run(logId);
    if (changed.changes !== 1) return false;
    const cartridge: InkCartridge = row.color_mode === "color" ? "color" : "black";
    db.prepare(`
      UPDATE printer_ink_cartridges
      SET pages_printed_since_replacement = pages_printed_since_replacement + ?
      WHERE cartridge = ?
    `).run(row.pages * row.copies, cartridge);
    const updated = db.prepare(`
      SELECT model, rated_yield_pages AS ratedYieldPages,
             pages_printed_since_replacement AS pagesPrinted
      FROM printer_ink_cartridges WHERE cartridge = ?
    `).get(cartridge) as { model: string; ratedYieldPages: number; pagesPrinted: number };
    const remaining = Math.max(0, Math.floor((1 - updated.pagesPrinted / updated.ratedYieldPages) * 100));
    for (const threshold of [20, 10]) {
      if (remaining > threshold) continue;
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO printer_ink_alerts (cartridge, threshold_percent)
        VALUES (?, ?)
      `).run(cartridge, threshold);
      if (inserted.changes > 0) {
        db.prepare(`
          INSERT INTO activity_logs (admin_user, action, details)
          VALUES ('System Kiosk', 'PRINTER_INK_WARNING', ?)
        `).run(`${cartridge} cartridge estimated ink reached ${remaining}% (threshold ${threshold}%)`);
      }
    }
    return true;
  });
  return counted();
}
