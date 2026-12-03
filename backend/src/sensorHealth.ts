import { db } from "./db";
import { getCalibration } from "./sensorConfig";
import { execFile } from "child_process";
import { PRINTER_NAME } from "./printerConfig";

export type SensorId = "ir" | "capacitive" | "tof" | "loadcell" | "rfid" | "photoelectric" | "ultrasonic" | "servo" | "printer";
export type SerialStatus = "connected" | "disconnected" | "error";
export type OverallStatus = "online" | "unresponsive" | "offline";
export type SensorState = "ok" | "fault" | "unknown";
export type PrinterOverride = "auto" | "enabled" | "disabled";

const HEARTBEAT_STALE_MS = 12000; // tolerant of the 2-3s blocking loops in firmware
const FAULT_THRESHOLD = 3;        // bad readings in a row before a fault is logged

interface SensorHealth {
  lastSeen: number | null;
  lastDetail: string | null;
  state: SensorState;
}

const SENSOR_NAMES: Record<SensorId, string> = {
  ir: "IR sensor", capacitive: "Capacitive sensor", tof: "ToF sensor",
  loadcell: "Load cell", rfid: "RFID reader",
  photoelectric: "Photoelectric sensor", ultrasonic: "Ultrasonic sensor", servo: "Servo gate", printer: "Printer",
};
const IDS = Object.keys(SENSOR_NAMES) as SensorId[];

const health = {} as Record<SensorId, SensorHealth>;
const faultStreak = {} as Record<SensorId, number>;
const faultLogged = {} as Record<SensorId, boolean>;
for (const id of IDS) {
  health[id] = { lastSeen: null, lastDetail: null, state: "unknown" };
  faultStreak[id] = 0;
  faultLogged[id] = false;
}
db.prepare("INSERT OR IGNORE INTO system_config (key, value) VALUES ('printer_status', 'enabled')").run();
db.prepare("INSERT OR IGNORE INTO system_config (key, value) VALUES ('printer_override', 'auto')").run();
const storedPrinterStatus = db.prepare("SELECT value FROM system_config WHERE key = 'printer_status'").get() as { value: string } | undefined;
const storedPrinterOverride = db.prepare("SELECT value FROM system_config WHERE key = 'printer_override'").get() as { value: string } | undefined;
let printerStatus: "enabled" | "disabled" = storedPrinterStatus?.value === "disabled" ? "disabled" : "enabled";
let printerOverride: PrinterOverride = storedPrinterOverride?.value === "enabled" || storedPrinterOverride?.value === "disabled"
  ? storedPrinterOverride.value
  : "auto";
if (printerOverride !== "auto" && printerStatus !== printerOverride) {
  printerStatus = printerOverride;
  db.prepare("UPDATE system_config SET value = ? WHERE key = 'printer_status'").run(printerStatus);
}
let printerGoodStreak = 0;
let printerReason: string | null = printerStatus === "disabled" ? "Printer is temporarily unavailable." : null;
let printerDiagnostics: {
  queueName: string;
  printerStatusOutput: string;
  acceptingOutput: string;
  detailsOutput: string;
  conclusion: "ready" | "fault" | "unknown";
  checkedAt: string | null;
  error: string | null;
} = {
  queueName: PRINTER_NAME,
  printerStatusOutput: "",
  acceptingOutput: "",
  detailsOutput: "",
  conclusion: "unknown",
  checkedAt: null,
  error: null,
};

try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_user TEXT NOT NULL,
      action     TEXT NOT NULL,
      details    TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
} catch (e) {}

function logSystem(action: string, details: string) {
  try {
    db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES (?, ?, ?)")
      .run("System Kiosk", action, details);
  } catch (e) {}
}

let serialStatus: SerialStatus = "disconnected";
let serialErrorMsg: string | null = null;
let serialConnectedSince: number | null = null;
let lastHeartbeatAt: number | null = null;

// Bin level (ultrasonic): distance from the sensor to whatever is in the bin
let binDistanceCm: number | null = null;
let binUpdatedAt: number | null = null;
let lastSavedBinPercent: number | null = null;
let lastSavedBinAt = 0;
const BIN_HISTORY_MIN_INTERVAL_MS = 15 * 60 * 1000;

export function recordBinLevel(distanceCm: number) {
  binDistanceCm = distanceCm;
  binUpdatedAt = Date.now();
  const fillPct = binFillPercent();
  if (fillPct === null) return;
  const now = Date.now();
  if (lastSavedBinPercent !== fillPct || now - lastSavedBinAt >= BIN_HISTORY_MIN_INTERVAL_MS) {
    lastSavedBinPercent = fillPct;
    lastSavedBinAt = now;
    try {
      db.prepare("INSERT INTO bin_history (distance_cm, fill_percent) VALUES (?, ?)").run(distanceCm, fillPct);
    } catch {}
  }
}

function binFillPercent(): number | null {
  if (binDistanceCm === null) return null;
  const { binEmptyCm, binFullCm } = getCalibration();
  const span = binEmptyCm - binFullCm;
  if (!(span > 0)) return null;
  const pct = ((binEmptyCm - binDistanceCm) / span) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function recordSensorActivity(id: SensorId, detail?: string, state: SensorState = "ok") {
  health[id] = { lastSeen: Date.now(), lastDetail: detail ?? null, state };

  if (state === "fault") {
    if (id === "printer") {
      printerGoodStreak = 0;
      if (printerOverride === "auto" && printerStatus !== "disabled" && faultStreak[id] + 1 >= FAULT_THRESHOLD) {
        printerStatus = "disabled";
        printerReason = detail ?? "Printer is temporarily unavailable.";
        db.prepare("UPDATE system_config SET value = 'disabled' WHERE key = 'printer_status'").run();
      }
    }
    faultStreak[id]++;
    if (faultStreak[id] >= FAULT_THRESHOLD && !faultLogged[id]) {
      faultLogged[id] = true;
      logSystem("SENSOR_FAULT", `${SENSOR_NAMES[id]}: ${detail ?? "fault"} (${FAULT_THRESHOLD} bad readings in a row)`);
    }
  } else if (id === "printer") {
    printerGoodStreak++;
    faultStreak[id] = 0;
    if (printerGoodStreak >= FAULT_THRESHOLD) {
      if (faultLogged[id]) {
        faultLogged[id] = false;
        logSystem("SENSOR_RECOVERED", `${SENSOR_NAMES[id]} reading normally again`);
      }
      if (printerOverride === "auto" && printerStatus === "disabled") {
        printerStatus = "enabled";
        printerReason = null;
        db.prepare("UPDATE system_config SET value = 'enabled' WHERE key = 'printer_status'").run();
      }
    }
  } else {
    faultStreak[id] = 0;
    if (faultLogged[id]) {
      faultLogged[id] = false;
      logSystem("SENSOR_RECOVERED", `${SENSOR_NAMES[id]} reading normally again`);
    }
  }
}

export function getPrinterControlStatus() {
  return {
    status: printerStatus,
    override: printerOverride,
    reason: printerReason,
    consecutiveBadReadings: faultStreak.printer,
    consecutiveGoodReadings: printerGoodStreak,
    diagnostics: printerDiagnostics,
  };
}

export function setPrinterOverride(override: PrinterOverride) {
  printerOverride = override;
  db.prepare("UPDATE system_config SET value = ? WHERE key = 'printer_override'").run(override);
  if (override === "disabled") {
    printerStatus = "disabled";
    printerReason = "Printing is temporarily unavailable.";
  } else if (override === "enabled") {
    printerStatus = "enabled";
    printerReason = null;
  } else {
    printerGoodStreak = 0;
    printerReason = printerStatus === "disabled" ? "Waiting for three consecutive healthy printer checks." : null;
  }
  db.prepare("UPDATE system_config SET value = ? WHERE key = 'printer_status'").run(printerStatus);
  return getPrinterControlStatus();
}

export function recordHeartbeat() {
  lastHeartbeatAt = Date.now();
}

export function setSerialStatus(status: SerialStatus, errorMsg?: string) {
  serialStatus = status;
  serialErrorMsg = errorMsg ?? null;
  if (status === "connected") {
    serialConnectedSince = Date.now();
  } else {
    serialConnectedSince = null;
    lastHeartbeatAt = null;
  }
}

export function recordIdleStatus(sensor: string, value: string) {
  const bad = value === "FAIL";
  switch (sensor) {
    case "TOF":
      if (bad) recordSensorActivity("tof", "Idle check: no reading", "fault");
      else {
  const mm = parseFloat(value);
  recordSensorActivity("tof", Number.isFinite(mm) ? `Idle distance: ${(mm / 10).toFixed(1)} cm` : "Idle reading");
}
      break;
    case "LOADCELL":
      if (bad) recordSensorActivity("loadcell", "Idle check: no signal from load cell", "fault");
      else recordSensorActivity("loadcell", `Idle weight: ${value} g`);
      break;
    case "RFID":
      if (bad) recordSensorActivity("rfid", "Idle check: reader not answering", "fault");
      else recordSensorActivity("rfid", "Reader responding");
      break;
    case "BIN": {
      const pct = binFillPercent();
      if (bad) {
        // a nearly-full bin can sit inside the sensor's blind zone: warn, don't call it a fault
        if (pct !== null && pct >= 90) recordSensorActivity("ultrasonic", "Bin full or too close to sensor");
        else recordSensorActivity("ultrasonic", "Idle check: no echo", "fault");
      } else {
        const cm = parseFloat(value);
        if (Number.isFinite(cm)) {
          recordBinLevel(cm);
          recordSensorActivity("ultrasonic", `${cm} cm from sensor`);
        }
      }
      break;
    }
  }
}

export function getSensorStatus() {
  const responsive = lastHeartbeatAt !== null && (Date.now() - lastHeartbeatAt) < HEARTBEAT_STALE_MS;

  let overall: OverallStatus;
  if (serialStatus !== "connected") {
    overall = "offline";
  } else {
    overall = responsive ? "online" : "unresponsive";
  }

    return {
    overall,
    serverNow: Date.now(),
    serial: {
      status: serialStatus,
      error: serialErrorMsg,
      connectedSince: serialConnectedSince,
      lastHeartbeat: lastHeartbeatAt,
    },
    printer: getPrinterControlStatus(),
    sensors: health,
    bin: { distanceCm: binDistanceCm, updatedAt: binUpdatedAt, fillPercent: binFillPercent() },
  };
}

function runLpstat(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("lpstat", args, { timeout: 5000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message || "lpstat failed").trim()));
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

function runPrinterCommand(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message || `${command} failed`).trim()));
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

async function enableAndAcceptPrinterQueue(): Promise<void> {
  await runPrinterCommand("cupsenable", [PRINTER_NAME]);
  await runPrinterCommand("cupsaccept", [PRINTER_NAME]);
}

export interface PrinterHardwareCheck {
  ok: boolean;
  offline: boolean;
  reason?: string;
}

async function readPrinterState(): Promise<{
  printerStatusOutput: string;
  acceptingOutput: string;
  detailsOutput: string;
  deviceOutput: string;
}> {
  const [printerStatusOutput, acceptingOutput, detailsOutput, deviceOutput] = await Promise.all([
    runLpstat(["-p", PRINTER_NAME]),
    runLpstat(["-a", PRINTER_NAME]),
    runLpstat(["-l", "-p", PRINTER_NAME]),
    runLpstat(["-v", PRINTER_NAME]),
  ]);
  return { printerStatusOutput, acceptingOutput, detailsOutput, deviceOutput };
}

function isStoppedQueue(output: string): boolean {
  return /\b(?:disabled|stopped)\b/i.test(output);
}

function logOfflinePrinterState(
  reason: string,
  state: { printerStatusOutput: string; acceptingOutput: string; detailsOutput: string; deviceOutput: string },
  deviceCheck?: string,
): void {
  const raw = [
    `lpstat -p ${PRINTER_NAME}:\n${state.printerStatusOutput.trim()}`,
    `lpstat -a ${PRINTER_NAME}:\n${state.acceptingOutput.trim()}`,
    `lpstat -l -p ${PRINTER_NAME}:\n${state.detailsOutput.trim()}`,
    `lpstat -v ${PRINTER_NAME}:\n${state.deviceOutput.trim()}`,
    deviceCheck ? `lsusb:\n${deviceCheck.trim()}` : "",
  ].filter(Boolean).join("\n");
  logSystem("PRINTER_OFFLINE_DECLARED", `${reason}\n${raw}`);
}

async function checkPrinterHardware(recoverStopped = false): Promise<PrinterHardwareCheck> {
  let state: Awaited<ReturnType<typeof readPrinterState>>;
  try {
    state = await readPrinterState();
  } catch (error) {
    const message = error instanceof Error ? error.message : "lpstat failed.";
    const emptyState = { printerStatusOutput: "", acceptingOutput: "", detailsOutput: message, deviceOutput: "" };
    const queueMissing = /no such printer|unknown printer|printer .* not found|does not exist|invalid destination/i.test(message);
    printerDiagnostics = {
      ...printerDiagnostics,
      queueName: PRINTER_NAME,
      printerStatusOutput: "",
      acceptingOutput: "",
      detailsOutput: message,
      conclusion: "fault",
      checkedAt: new Date().toISOString(),
      error: message,
    };
    if (queueMissing) {
      logOfflinePrinterState("The configured CUPS printer queue is missing.", emptyState);
      return { ok: false, offline: true, reason: "The printer queue is unavailable." };
    }
    return { ok: false, offline: false, reason: "Could not read the printer queue status." };
  }

  const initialStatus = `${state.printerStatusOutput}\n${state.acceptingOutput}`;
  if (recoverStopped && isStoppedQueue(initialStatus)) {
    try {
      await enableAndAcceptPrinterQueue();
      state = await readPrinterState();
    } catch (error) {
      logOfflinePrinterState(`The queue was stopped and recovery failed: ${String(error)}`, state);
      printerDiagnostics = {
        queueName: PRINTER_NAME,
        printerStatusOutput: state.printerStatusOutput.trim(),
        acceptingOutput: state.acceptingOutput.trim(),
        detailsOutput: state.detailsOutput.trim(),
        conclusion: "fault",
        checkedAt: new Date().toISOString(),
        error: String(error),
      };
      return { ok: false, offline: true, reason: "The printer queue is stopped and could not be re-enabled." };
    }
  }

  const allStatus = `${state.printerStatusOutput}\n${state.acceptingOutput}`;
  const reasonsOutput = state.detailsOutput
    .split(/\r?\n/)
    .filter(line => /(?:Alerts|printer-state-reasons):/i.test(line))
    .map(line => line.replace(/^.*?(?:Alerts|printer-state-reasons):/i, ""))
    .join(" ");
  const reasons = reasonsOutput.toLowerCase().split(/[\s,]+/)
    .filter(reason => reason && !/(?:-warning|-report)$/.test(reason));
  const notAccepting = /not accepting requests/i.test(state.acceptingOutput);
  const accepting = /accepting requests/i.test(state.acceptingOutput) && !notAccepting;
  const queueStopped = isStoppedQueue(allStatus);
  const mediaFault = reasons.some(reason =>
    ["media-empty", "media-empty-error", "media-needed", "media-jam", "marker-supply-empty", "door-open"].includes(reason),
  );
  const deviceUri = state.deviceOutput.match(/device for [^:]+:\s*(\S+)/i)?.[1] ?? "";
  let lsusbOutput = "";
  if (/^usb:/i.test(deviceUri)) {
    try {
      lsusbOutput = await runPrinterCommand("lsusb", []);
      if (!/\bcanon\b|\b04a9:/i.test(lsusbOutput)) {
        logOfflinePrinterState("The configured USB printer device is not present in lsusb output.", state, lsusbOutput);
        printerDiagnostics = {
          queueName: PRINTER_NAME,
          printerStatusOutput: state.printerStatusOutput.trim(),
          acceptingOutput: state.acceptingOutput.trim(),
          detailsOutput: state.detailsOutput.trim(),
          conclusion: "fault",
          checkedAt: new Date().toISOString(),
          error: "Canon USB device was not found.",
        };
        return { ok: false, offline: true, reason: "The printer USB device is not connected." };
      }
    } catch {
      // lpstat remains the source of queue state when lsusb is unavailable.
    }
  }

  const reason = queueStopped
    ? "The printer queue remains stopped after recovery."
    : notAccepting || !accepting
      ? "The printer is not accepting requests."
      : mediaFault
        ? `The printer needs attention (${reasons.join(", ")}).`
        : undefined;
  printerDiagnostics = {
    queueName: PRINTER_NAME,
    printerStatusOutput: state.printerStatusOutput.trim(),
    acceptingOutput: state.acceptingOutput.trim(),
    detailsOutput: state.detailsOutput.trim(),
    conclusion: reason ? "fault" : "ready",
    checkedAt: new Date().toISOString(),
    error: null,
  };
  return { ok: reason === undefined, offline: false, reason };
}

export async function printerReady(): Promise<{ ok: boolean; reason?: string }> {
  if (printerOverride === "disabled") {
    return { ok: false, reason: printerReason ?? "Printing is temporarily unavailable." };
  }
  const result = await checkPrinterHardware(true);
  if (result.ok && printerOverride === "auto" && printerStatus === "disabled") {
    printerStatus = "enabled";
    printerReason = null;
    db.prepare("UPDATE system_config SET value = 'enabled' WHERE key = 'printer_status'").run();
    logSystem("PRINTER_RECOVERED", "Printer queue recovered and is accepting jobs.");
  }
  return result;
}

export async function getPrinterAvailability(recoverStopped = false): Promise<PrinterHardwareCheck> {
  return checkPrinterHardware(recoverStopped);
}

export async function recoverPrinterQueue(): Promise<void> {
  await enableAndAcceptPrinterQueue();
}

async function pollPrinter() {
  const r = await getPrinterAvailability();
  if (r.ok) recordSensorActivity("printer", "Ready");
  else recordSensorActivity("printer", r.reason ?? "Not ready", "fault");
}

const WATCH_INTERVAL_MS = 5000;
const STARTUP_GRACE_MS  = 30000; // don't log the normal boot sequence

export function startHealthWatch() {
  const startedAt = Date.now();
  let everOnline = false;
  let lastLogged: OverallStatus = "online";

    pollPrinter();
  setInterval(pollPrinter, 15000);

  setInterval(() => {
    const { overall, serial } = getSensorStatus();
    if (overall === "online") everOnline = true;
    else if (!everOnline && Date.now() - startedAt < STARTUP_GRACE_MS) return;

    if (overall === lastLogged) return;
    lastLogged = overall;

    if (overall === "online") {
      logSystem("ARDUINO_ONLINE", "Arduino is back online");
    } else if (overall === "unresponsive") {
      logSystem("ARDUINO_UNRESPONSIVE", "Arduino is connected but not answering the heartbeat (PING/PONG)");
    } else {
      logSystem("ARDUINO_OFFLINE", `Arduino disconnected${serial.error ? ": " + serial.error : ""}`);
    }
  }, WATCH_INTERVAL_MS);
}

export function recordStorageResult(ok: boolean) {
  if (ok) {
    recordSensorActivity("photoelectric", "Bottle passed to storage");
    recordSensorActivity("servo", "Gate moved, bottle reached the bin");
  } else {
    recordSensorActivity("servo", "Gate moved but no bottle seen (gate or photoelectric problem)", "fault");
  }
}