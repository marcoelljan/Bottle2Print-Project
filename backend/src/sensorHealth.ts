import { db } from "./db";
import { getCalibration } from "./sensorConfig";
import { exec } from "child_process";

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

function checkPrinterHardware(): Promise<{ ok: boolean; reason?: string }> {
  return new Promise(resolve => {
    exec("lpstat -l -p", { timeout: 5000 }, (err, stdout) => {
      const out = String(stdout || "");
      if (err) return resolve({ ok: false, reason: "The print service is not responding." });
      if (!/printer /i.test(out)) return resolve({ ok: false, reason: "No printer is installed." });
      if (/disabled|stopped|paused/i.test(out)) return resolve({ ok: false, reason: "The printer is turned off or disabled." });
      if (/waiting for printer to become available|unable to open/i.test(out)) return resolve({ ok: false, reason: "The printer is not connected." });
      const alerts = (out.match(/Alerts:\s*(.*)/i)?.[1] ?? "").toLowerCase();
      if (/media-empty|media-needed|media-jam|marker-supply-empty|door-open|offline/.test(alerts)) {
        return resolve({ ok: false, reason: "The printer reports a problem (" + alerts.trim() + ")." });
      }
      resolve({ ok: true });
    });
  });
}

export async function printerReady(): Promise<{ ok: boolean; reason?: string }> {
  if (printerStatus === "disabled") {
    return { ok: false, reason: printerReason ?? "Printing is temporarily unavailable." };
  }
  return checkPrinterHardware();
}

async function pollPrinter() {
  const r = await checkPrinterHardware();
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