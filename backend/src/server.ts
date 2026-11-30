import path from "path";
import fs from "fs";
import dotenv from "dotenv";
dotenv.config();
import express from "express";
import cors from "cors";
import bcrypt from "bcrypt";
import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { SerialPort } from "serialport";
import { ReadlineParser } from "@serialport/parser-readline";
import { db } from "./db";
import userRoutes from "./routes/user";
import printRoutes from "./routes/print";
import adminRoutes, { expireOffersAutomatically } from "./routes/admin";
import feedbackRoutes from "./routes/feedback";
import { setWss } from "./wsHub";
import { isGuestActive, startGuestSession, addGuestCredit, getGuestCredits, touchGuest, endGuestSession } from "./guestSession";
import { getSensorStatus, recordSensorActivity, setSerialStatus, recordHeartbeat, startHealthWatch, recordBinLevel, recordIdleStatus, recordStorageResult } from "./sensorHealth";
import { getCalibration, classifyBottle, tofInUse } from "./sensorConfig";
import { registerBusyCheck } from "./kioskState";
import { markVerified } from "./pinAuth";
import { clear as clearAlert, raise as raiseAlert, startAlertWatch } from "./alerts";
import { startBackupSchedule } from "./driveBackup";
import { startEmailBackupSchedule } from "./emailBackup";
import { getControls, isDisabled, disabledMessage, setControl } from "./kioskControls";
import { registerTofCalSender, handleTofCalLine } from "./tofCal";
import { clearJam, getJam, handleJamClearLine, JAM_DETECTION_ENABLED, notifyJamTofEmpty, registerJamClearSender, registerJamTofEmptySender, setJam } from "./jam";
import { CO2E_KG_PER_KG_PET } from "./forecast";
import { EventEmitter } from "events";
import { localOnly, isKioskRequest, directOnly } from "./localOnly";
import { expireRfidCredits, grantRfidCredits } from "./rfidCredits";
import {
  expireCardIfOverdue,
  expireOverdueCards,
  getCardRecord,
  isRfidCardUsable,
} from "./cardExpiry";

expireRfidCredits(db);
expireOverdueCards(db);
setInterval(() => {
  try {
    expireRfidCredits(db);
  } catch (error) {
    console.error("Could not expire semester RFID credits:", error);
  }
}, 60 * 60 * 1000).unref();
setInterval(() => {
  try {
    expireOverdueCards(db).forEach(broadcastCardStatus);
  } catch (error) {
    console.error("Could not expire overdue RFID cards:", error);
  }
}, 60 * 1000).unref();
try {
  expireOffersAutomatically();
} catch (error) {
  console.error("Could not expire scheduled offers:", error);
}
setInterval(() => {
  try {
    expireOffersAutomatically();
  } catch (error) {
    console.error("Could not expire scheduled offers:", error);
  }
}, 60 * 1000).unref();


const PORT = process.env.PORT ? parseInt(process.env.PORT) : 4000;
const ARDUINO_PORT = process.env.ARDUINO_PORT || "/dev/tty.usbmodem14101";
const BAUD_RATE = 9600;

// ── PIN policy ─────────────────────────────────────────────────────────────
const PIN_MAX_ATTEMPTS = 3;
const PIN_LOCKOUT_MS = 20 * 1000; // 20 second cooldown
const REJECT_DISPLAY_MS = 5000; // how long a "Bottle rejected" screen stays up
const cm = (mm: number) => (mm / 10).toFixed(1);   // display only; everything stored stays in mm

function logReject(stage: string, reason: string, heightMm: number | null, weightG: number | null) {
  if (!session.rfid) return;
    if (session.rfid === "GUEST") touchGuest();
  try {
    db.prepare(`
      INSERT INTO transactions (rfid, type, height_mm, weight_g, co2_saved_g, credits, reject_stage, reject_reason)
      VALUES (?, 'reject', ?, ?, 0, 0, ?, ?)
    `).run(session.rfid, heightMm, weightG, stage, reason);
  } catch (e) { console.error("logReject failed:", e); }
}

function co2SavedGrams(weightG: number): number {
  return weightG * CO2E_KG_PER_KG_PET;
}

type StepStatus = "pending" | "running" | "pass" | "fail";
interface ValidationStep { id: string; label: string; status: StepStatus; detail?: string; }

interface SessionState {
  rfid:        string | null;
  userName:    string | null;
  credits:     number;
  step: "idle" | "awaiting_pin" | "awaiting_new_pin" | "identified" | "already_registered" | "unregistered"
            | "ir" | "capacitive" | "tof" | "loadcell" | "storing" | "result" | "session_summary";
  steps:       ValidationStep[];
  heightMm:    number | null;
  weightG:     number | null;
  size:        string | null;
  result:      "accepted" | "rejected" | null;
  errorMsg:    string | null;
  timestamp:   number;
  sessionId:   number;
  depositBottleCount:   number;
  depositCreditsEarned: number;
  depositCo2Grams:      number;
  lastBottleCredits:    number;
}

function freshSteps(): ValidationStep[] {
  return [
    { id: "ir",        label: "Bottle detected",   status: "pending" },
    { id: "capacitive",label: "Presence confirmed", status: "pending" },
    { id: "tof",       label: "Height measured",    status: "pending" },
    { id: "loadcell",  label: "Weight verified",    status: "pending" },
  ];
}

function freshDepositTotals() {
  return { depositBottleCount: 0, depositCreditsEarned: 0, depositCo2Grams: 0, lastBottleCredits: 0 };
}

let session: SessionState = {
  rfid: null, userName: null, credits: 0,
  step: "idle", steps: freshSteps(),
  heightMm: null, weightG: null, size: null,
  result: null, errorMsg: null,
  timestamp: 0, sessionId: 0,
  ...freshDepositTotals(),
};

const SENSOR_IN_PROGRESS_STEPS = ["ir", "capacitive", "tof", "loadcell", "storing"];

// A bottle is only paid for after the photoelectric confirms it reached storage
interface PendingDeposit { rfid: string; label: string; credits: number; heightMm: number | null; weightG: number; co2Grams: number; }
const STORAGE_CONFIRMATION_FAILURE =
  "Bottle passed validation, but we couldn't confirm it reached storage. No credits were added. It may be stuck—please contact staff for help.";
let pendingDeposit: PendingDeposit | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

function takePending(): PendingDeposit | null {
  const d = pendingDeposit;
  pendingDeposit = null;
  if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
  return d;
}

function commitPendingDeposit() {
  const d = takePending();
  if (!d) return;
  const mine = session.rfid === d.rfid;
  if (d.rfid === "GUEST") {
  if (!isGuestActive()) return;
  addGuestCredit(d.credits);
  try {
    db.prepare(`
      INSERT INTO transactions (rfid, type, size, height_mm, weight_g, co2_saved_g, credits)
      VALUES ('GUEST', 'deposit', ?, ?, ?, ?, ?)
    `).run(d.label, d.heightMm, d.weightG, d.co2Grams, d.credits);
  } catch (e) { console.error("guest deposit log failed:", e); }
  if (mine) session.credits = getGuestCredits();
} else {
  if (!isRfidCardUsable(db, d.rfid)) {
    if (mine) {
      session.step = "result";
      session.result = "rejected";
      session.errorMsg = "This RFID card is expired or flagged. Please contact the administrator.";
      broadcastState();
    }
    return;
  }
  expireRfidCredits(db);
  const recordDeposit = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO transactions (rfid, type, size, height_mm, weight_g, co2_saved_g, credits)
      VALUES (?, 'deposit', ?, ?, ?, ?, ?)
    `).run(d.rfid, d.label, d.heightMm, d.weightG, d.co2Grams, d.credits);
    grantRfidCredits(db, d.rfid, d.credits, "deposit", `transaction:${result.lastInsertRowid}`);
  });
  recordDeposit();
  const updated = db.prepare("SELECT credits FROM users WHERE rfid = ?").get(d.rfid) as any;
  if (mine && updated) session.credits = updated.credits;
}
  if (!mine) return;
  session.size = d.label;
  session.step = "result";
  session.result = "accepted";
  session.depositBottleCount   += 1;
  session.depositCreditsEarned += d.credits;
  session.depositCo2Grams      += d.co2Grams;
  session.lastBottleCredits = d.credits;
  broadcastState();
}

function failPendingDeposit(msg: string) {
  const d = takePending();
  if (!d || session.rfid !== d.rfid) return;
  logReject("storage", msg, d.heightMm, d.weightG);
  session.step = "result";
  session.result = "rejected";
  session.errorMsg = msg;
  broadcastState();
}

let rfidDepositSessionActive = false;
let depositStopRequested = false;

registerBusyCheck(() =>
  SENSOR_IN_PROGRESS_STEPS.includes(session.step) ||
  session.step === "result" ||
  rfidDepositSessionActive ||
  (session.rfid === "GUEST" && isGuestActive())
);

function resetSession(force = false) {
  if (!force && SENSOR_IN_PROGRESS_STEPS.includes(session.step)) {
    console.log(`resetSession skipped: validation in progress (step=${session.step})`);
    return;
  }

  session = {
    rfid: null, userName: null, credits: 0,
    step: "idle", steps: freshSteps(),
    heightMm: null, weightG: null, size: null,
    result: null, errorMsg: null,
    timestamp: 0, sessionId: 0,
    ...freshDepositTotals(),
  };
  rfidDepositSessionActive = false;
  depositStopRequested = false;
  broadcastState();
}

function setStep(id: string, status: StepStatus, detail?: string) {
  const s = session.steps.find(s => s.id === id);
  if (s) { s.status = status; if (detail) s.detail = detail; }
}

const REARM_DELAY_MS = 1500;
let continueTimer: ReturnType<typeof setTimeout> | null = null;
let rearmTimer: ReturnType<typeof setTimeout> | null = null;

function depositStillActive() {
  return !depositStopRequested && !isDisabled("deposit") &&
    (session.rfid === "GUEST" ? isGuestActive() : rfidDepositSessionActive);
}

// Keep the result on screen for showMs, but re-arm the Arduino after 1.5 s
// so a bottle inserted in the meantime is not missed.
function scheduleNextBottle(showMs: number) {
  if (continueTimer) clearTimeout(continueTimer);
  if (rearmTimer) clearTimeout(rearmTimer);
  rearmTimer = setTimeout(() => {
    rearmTimer = null;
    if (depositStillActive()) sendToArduino(session.rfid === "GUEST" ? "GUEST_START" : "PROCEED");
  }, Math.min(REARM_DELAY_MS, showMs));
  continueTimer = setTimeout(() => {
    continueTimer = null;
    if (session.step === "result") continueDepositLoop();   // skip if a new bottle is already being validated
  }, showMs);
}

function continueDepositLoop() {
  const stillActive = session.rfid === "GUEST" ? isGuestActive() : rfidDepositSessionActive;

    if (isDisabled("deposit")) depositStopRequested = true;   // switched off: finish after the current bottle

  if (depositStopRequested || !stillActive) {
    finalizeDepositSession();
    return;
  }

  session.steps    = freshSteps();
  session.result   = null;
  session.errorMsg = null;
  session.heightMm = null;
  session.weightG  = null;
  session.size     = null;
  session.step     = "ir";
  broadcastState();
  sendToArduino(session.rfid === "GUEST" ? "GUEST_START" : "PROCEED");   // re-arm the Arduino for the next bottle
}

function finalizeDepositSession() {
  depositStopRequested = false;
  rfidDepositSessionActive = false;
  session.step = "session_summary";
  broadcastState();
  setTimeout(() => {
    if (session.step === "session_summary") resetSession(true);
  }, 15000);
}

const app = express();
app.set("trust proxy", "loopback");   // so req.ip is the real device behind Tailscale Serve
app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use("/uploads/offers", express.static(path.join(__dirname, "..", "uploads", "offers")));
// Kiosk-only routes: refused for anyone who is not the kiosk's own browser
app.use(["/api/user", "/api/session", "/api/deposit"], localOnly);
app.use(["/api/print", "/api/count-pages", "/upload", "/api/feedback", "/api/kiosk"], directOnly);
app.post("/api/mode", localOnly);   // POST only: the admin reboot screen still polls GET /api/mode
type KioskMode = "deposit" | "register" | "balance" | "print" | "admin" | "idle";
let kioskMode: KioskMode = "idle";

// ── 1. MOUNT API ROUTES FIRST ──────────────────────────────────────────────
app.post("/api/mode", (req, res) => {
  kioskMode = req.body.mode as KioskMode;
  console.log("Kiosk mode:", kioskMode);
  resetSession(true);
  res.json({ success: true, mode: kioskMode });
});

app.get("/api/mode", (_req, res) => res.json({ mode: kioskMode }));

app.get("/api/kiosk/controls", (_req, res) => {
  const jam = getJam();
  const printer = getSensorStatus().printer;
  const controls = getControls().map(c => c.feature === "print" && printer.status === "disabled"
    ? { ...c, disabled: true, message: "Printing is temporarily unavailable." }
    : { feature: c.feature, disabled: c.disabled, message: c.message });
  res.json([
    ...controls,
    { feature: "jam", disabled: jam.active, message: "A bottle is stuck in the chute. Deposits are unavailable until staff clears it." },
  ]);
});

app.get("/api/kiosk/jam", (_req, res) => {
  const jam = getJam();
  res.json({ active: jam.active, since: jam.since, message: jam.active ? "A bottle is stuck in the chute. Deposits are unavailable until staff clears it." : "" });
});

app.post("/api/session/verify-pin", async (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ error: "Missing pin." });
  if (session.step !== "awaiting_pin" || !session.rfid) {
    return res.status(400).json({ error: "No active PIN request." });
  }

  const rfid = session.rfid;
  const user = db.prepare(`
    SELECT *, TRIM(firstname || ' ' || COALESCE(middlename, '') || ' ' || surname) AS name
    FROM users
    WHERE rfid = ?
  `).get(rfid) as any;

  const cardExpiry = expireCardIfOverdue(db, rfid);
  if (cardExpiry) broadcastCardStatus(cardExpiry);
  const currentCard = getCardRecord(db, rfid);
  if (!currentCard || currentCard.card_status !== "active" || !isRfidCardUsable(db, rfid)) {
    if (currentCard) broadcastCardBlocked(rfid, currentCard.card_status, currentCard.flagged_reason);
    return res.status(403).json({ error: "This RFID card is expired or flagged. Please contact the administrator." });
  }

  if (!user || !user.pin_hash) {
    return res.status(400).json({ error: "No PIN set for this account." });
  }

  if (user.pin_locked_until) {
    const remainingMs = new Date(user.pin_locked_until).getTime() - Date.now();
    if (remainingMs > 0) {
      return res.status(423).json({
        error: "Too many incorrect attempts. Please wait before trying again.",
        lockedOut: true,
        secondsRemaining: Math.ceil(remainingMs / 1000),
      });
    }
  }

  let match = false;
  try {
    match = await bcrypt.compare(String(pin), user.pin_hash);
  } catch {
    return res.status(500).json({ error: "Could not verify PIN." });
  }

  if (!match) {
    const newFailCount = (user.pin_fail_count ?? 0) + 1;

    if (newFailCount >= PIN_MAX_ATTEMPTS) {
      const lockedUntil = new Date(Date.now() + PIN_LOCKOUT_MS).toISOString();
      db.prepare("UPDATE users SET pin_fail_count = 0, pin_locked_until = ? WHERE rfid = ?").run(lockedUntil, rfid);
      return res.status(423).json({
        error: "Too many incorrect attempts. Please wait 20 seconds before trying again.",
        lockedOut: true,
        secondsRemaining: 20,
      });
    }

    db.prepare("UPDATE users SET pin_fail_count = ? WHERE rfid = ?").run(newFailCount, rfid);
    return res.status(401).json({
      error: "Incorrect PIN.",
      attemptsRemaining: PIN_MAX_ATTEMPTS - newFailCount,
    });
  }

  db.prepare("UPDATE users SET pin_fail_count = 0, pin_locked_until = NULL WHERE rfid = ?").run(rfid);

  if (user.pin_needs_reset === 1) {
        session.step      = user.pin_needs_reset === 1 ? "awaiting_new_pin" : "awaiting_pin";
    broadcastState();
    return res.json({ success: true, requiresNewPin: true });
  }
    markVerified(rfid);

      if (kioskMode === "deposit" && isDisabled("deposit")) {
    return res.status(503).json({ error: disabledMessage("deposit") });
  }

  if (kioskMode === "deposit") {
    rfidDepositSessionActive = true;
    depositStopRequested = false;
    Object.assign(session, freshDepositTotals());
    session.step = "ir";
    sendToArduino(session.rfid === "GUEST" ? "GUEST_START" : "PROCEED");
  } else {
    session.step = "identified";
  }

  broadcastState();
  res.json({ success: true });
});

app.post("/api/session/update-pin", async (req, res) => {
  const { pin } = req.body;
  if (!pin || !/^\d{6}$/.test(String(pin))) {
    return res.status(400).json({ error: "PIN must be exactly 6 digits." });
  }
  if (session.step !== "awaiting_new_pin" || !session.rfid) {
    return res.status(400).json({ error: "No active PIN update request." });
  }

  try {
    const rfid = session.rfid;
    const cardExpiry = expireCardIfOverdue(db, rfid);
    if (cardExpiry) broadcastCardStatus(cardExpiry);
    const card = getCardRecord(db, rfid);
    if (!card || card.card_status !== "active" || !isRfidCardUsable(db, rfid)) {
      if (card) broadcastCardBlocked(rfid, card.card_status, card.flagged_reason);
      return res.status(403).json({ error: "This RFID card is expired or flagged. Please contact the administrator." });
    }
    const newHash = await bcrypt.hash(String(pin), 10);
    db.prepare(`
      UPDATE users 
      SET pin_hash = ?, pin_needs_reset = 0, pin_fail_count = 0, pin_locked_until = NULL 
      WHERE rfid = ?
    `).run(newHash, session.rfid);
     if (session.rfid) markVerified(session.rfid);

         if (kioskMode === "deposit" && isDisabled("deposit")) {
      return res.status(503).json({ error: disabledMessage("deposit") });
    }

    if (kioskMode === "deposit") {
      rfidDepositSessionActive = true;
      depositStopRequested = false;
      Object.assign(session, freshDepositTotals());
      session.step = "ir";
      sendToArduino("PROCEED");
    } else {
      session.step = "identified";
    }

    broadcastState();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to update PIN: " + err.message });
  }
});

app.post("/api/deposit/finish", (_req, res) => {
  depositStopRequested = true;
  sendToArduino("DONE");

  const summary = {
    bottles:  session.depositBottleCount,
    credits:  session.depositCreditsEarned,
    co2Grams: session.depositCo2Grams,
  };

  const waitingForBottle = session.step === "ir" && session.steps[0]?.status === "pending";
  if (!SENSOR_IN_PROGRESS_STEPS.includes(session.step) || waitingForBottle) {
    finalizeDepositSession();
  }

  res.json({ success: true, summary });
});

app.post("/api/deposit/guest-start", (_req, res) => {
    if (isDisabled("deposit")) return res.status(503).json({ error: disabledMessage("deposit") });
  depositStopRequested = false;
  startGuestSession();

  session.rfid      = "GUEST";
  session.userName  = "Guest";
  session.credits   = getGuestCredits();
  session.steps     = freshSteps();
  session.result    = null;
  session.errorMsg  = null;
  session.timestamp = Date.now();
  session.sessionId = Date.now();
  session.step      = "ir";
  Object.assign(session, freshDepositTotals());

  broadcastState();
  sendToArduino("GUEST_START");

  res.json({ success: true, credits: getGuestCredits() });
});

app.get("/api/deposit/guest-status", (_req, res) => {
  touchGuest();
  res.json({ active: isGuestActive(), credits: getGuestCredits() });
});

app.post("/api/deposit/guest-stop", (_req, res) => {
  depositStopRequested = true;
  if (!SENSOR_IN_PROGRESS_STEPS.includes(session.step)) sendToArduino("DONE");
  resetSession(true);
  res.json({ success: true, credits: getGuestCredits() });
});
app.post("/api/deposit/guest-end", (_req, res) => {
  depositStopRequested = true;
  endGuestSession();          // wipes banked credits so the next guest starts at 0
  if (!SENSOR_IN_PROGRESS_STEPS.includes(session.step)) sendToArduino("DONE");
  resetSession(true);
  res.json({ success: true });
});
app.post("/api/deposit/next", (_req, res) => {
  if (session.step === "result" && depositStillActive()) {
    if (continueTimer) { clearTimeout(continueTimer); continueTimer = null; }
    continueDepositLoop();   // back to the validation screen and arm the Arduino now
  }
  res.json({ success: true });
});

app.get("/api/session", (_req, res) => res.json(session));

// Mount modular routers
app.use(userRoutes);
app.use(printRoutes);
app.use(adminRoutes);
app.use(feedbackRoutes);

// ── 2. SERVE FRONTEND STATIC FILES SECOND ──────────────────────────────────
const frontendDist = path.join(__dirname, "..", "..", "frontend", "dist");
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
} else {
  console.warn(`[Warning] Frontend build directory not found at: ${frontendDist}. Run 'npm run build' in your frontend folder.`);
}

// ── 3. SPA CATCH-ALL FALLBACK LAST ─────────────────────────────────────────
app.get(/^(?!\/api|\/upload).*/, (_req, res) => {
  if (fs.existsSync(path.join(frontendDist, "index.html"))) {
    res.sendFile(path.join(frontendDist, "index.html"));
  } else {
    res.status(404).send("Frontend build not found. Please build your frontend application.");
  }
});

const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer });
setWss(wss);

function broadcastState() {
  const data = JSON.stringify({ type: "state", session: { ...session, timestamp: Date.now() } });
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(data); });
}

function broadcastCardStatus(card: { uid: string; status: string; reason: string | null; expiresAt: string | null }) {
  const data = JSON.stringify({ type: "card_status_changed", card });
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(data); });
}

function broadcastCardBlocked(rfid: string, status: string, reason: string | null) {
  const data = JSON.stringify({ type: "card_blocked", uid: rfid, status, reason });
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(data); });
}

let lastTofMm: number | null = null;
let tofAvailable = false;

function stopForConfirmedJam(source: "chamber" | "intake", mm: number | null) {
  if (!JAM_DETECTION_ENABLED) return;
  const existing = getJam();
  if (!existing.active) {
    setJam(source, mm);
    setControl("deposit", true, "A bottle is stuck in the chute. Deposit is unavailable. Please ask staff.", "System Kiosk");
    db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES (?, ?, ?)")
      .run("System Kiosk", "BOTTLE_JAM", `source=${source}; tof_mm=${mm == null ? "unavailable" : mm}`);
    const detail = source === "chamber"
      ? `Bottle jam detected in the chamber${mm == null ? "" : ` at ${cm(mm)} cm`}. Deposits are disabled.`
      : "Bottle jam detected at the intake. Deposits are disabled.";
    void raiseAlert("jam", "Bottle jam detected", detail, 6 * 60 * 60 * 1000);
  }

  depositStopRequested = true;
  rfidDepositSessionActive = false;
  takePending();
  if (continueTimer) { clearTimeout(continueTimer); continueTimer = null; }
  if (rearmTimer) { clearTimeout(rearmTimer); rearmTimer = null; }
  if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
  session.step = "result";
  session.result = "rejected";
  session.errorMsg = "Bottle stuck in the chute. Please contact staff.";
  broadcastState();
}

wss.on("connection", (ws, req) => {
  if (!isKioskRequest(req)) { ws.close(1008, "Kiosk only"); return; }
  ws.send(JSON.stringify({ type: "state", session: { ...session, timestamp: 0 } }));
});

const lineBus = new EventEmitter();           // every line from the Arduino arrives here
let serial: SerialPort | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
const RECONNECT_DELAY_MS = 5000;

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connectSerial(); }, RECONNECT_DELAY_MS);
}

function handleSerialDown(status: "error" | "disconnected", message?: string) {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  setSerialStatus(status, message);
  if (session.step !== "idle") resetSession(true);   // don't leave a user on "Validating bottle..."
  scheduleReconnect();
}

function connectSerial() {
  const port = new SerialPort({ path: ARDUINO_PORT, baudRate: BAUD_RATE, autoOpen: false });
  serial = port;
  const parser = port.pipe(new ReadlineParser({ delimiter: "\r\n" }));
  parser.on("data", (line: string) => lineBus.emit("data", line));

  port.on("open", () => {
    console.log(`Serial open: ${ARDUINO_PORT}`);
    setSerialStatus("connected");
    setTimeout(() => {
      if (serial !== port || !port.isOpen) return;
      if (JAM_DETECTION_ENABLED) {
        const cal = getCalibration();
        port.write(`TOFEMPTY:${cal.tofMountMm}\n`);
      }
      if (!getJam().active) {
        port.write("RESET\n");
        console.log("Sent RESET to Arduino");
      }
    }, 2000);
    heartbeatTimer = setInterval(() => sendToArduino("PING"), 5000);
  });
  port.on("error", err => {
    if (serial !== port) return;
    console.error("Serial error:", err.message);
    handleSerialDown("error", err.message);
  });
  port.on("close", () => {
    if (serial !== port) return;
    console.warn("Serial port closed");
    handleSerialDown("disconnected");
  });
  port.open();
}

function sendToArduino(cmd: string) {
  if (serial && serial.isOpen) serial.write(cmd + "\n");
}

startHealthWatch();
registerTofCalSender(() => sendToArduino("TOFCAL"));
registerJamClearSender(() => sendToArduino("JAMCLEAR"));
registerJamTofEmptySender(mm => {
  if (JAM_DETECTION_ENABLED) sendToArduino(`TOFEMPTY:${mm}`);
});

if (JAM_DETECTION_ENABLED && getJam().active) {
  setControl("deposit", true, "A bottle is stuck in the chute. Deposit is unavailable. Please ask staff.", "System Kiosk");
}

startAlertWatch();
startEmailBackupSchedule();
startBackupSchedule();
connectSerial();

lineBus.on("data", (raw: string) => {
  const line = raw.trim();
  if (!line.startsWith("STATUS:")) console.log("Arduino →", line);

  if (line === "PONG") { recordHeartbeat(); return; }
  if (line.startsWith("JAMCLEAR:")) { handleJamClearLine(line); return; }
  if (JAM_DETECTION_ENABLED && line.startsWith("JAM:")) {
    if (line.startsWith("JAM:CHAMBER:")) {
      const mm = parseFloat(line.split(":")[2]);
      stopForConfirmedJam("chamber", Number.isFinite(mm) ? mm : null);
    } else if (line === "JAM:INTAKE") {
      if (!tofAvailable || (lastTofMm !== null && tofAvailable)) stopForConfirmedJam("intake", lastTofMm);
    }
    return;
  }
  if (line.startsWith("JAM:")) { console.log("Arduino JAM line ignored: JAM_DETECTION_ENABLED=false"); return; }
  if (line === "RFID:TIMEOUT") return;
    if (line.startsWith("STATUS:")) {
    const [, sensor, value] = line.split(":");
    recordIdleStatus(sensor, value);
    if (sensor === "TOF") {
      if (value === "FAIL") tofAvailable = false;
      else {
        const mm = parseFloat(value);
        if (Number.isFinite(mm)) {
          tofAvailable = true;
          lastTofMm = mm;
        }
      }
    }
    return;
  }
    if (line.startsWith("TOFCAL:")) { handleTofCalLine(line); return; }
    if (line === "VERDICT:ACCEPTED" || line === "VERDICT:REJECTED") return;   // sent != worked, wait for CONFIRM

    if (line.startsWith("RFID:")) {
    recordSensorActivity("rfid");
    if (isDisabled("rfid")) return;   // card reader switched off: ignore taps
    const rfid = line.split(":")[1];

    const user = db.prepare(`
      SELECT *, TRIM(firstname || ' ' || COALESCE(middlename, '') || ' ' || surname) AS name
      FROM users
      WHERE rfid = ?
    `).get(rfid) as any;

    if (user) {
      const expired = expireCardIfOverdue(db, rfid);
      if (expired) broadcastCardStatus(expired);
      const card = getCardRecord(db, rfid);
      if (card && (card.card_status !== "active" || !isRfidCardUsable(db, rfid))) {
        depositStopRequested = true;
        rfidDepositSessionActive = false;
        if (pendingDeposit?.rfid === rfid) takePending();
        sendToArduino("IGNORE");
        broadcastCardBlocked(rfid, card.card_status, card.flagged_reason);
        return;
      }
    }

    if (kioskMode === "idle") {       // nobody is waiting for a card
      sendToArduino("IGNORE");
      return;
    }
    const newSessionId = Date.now();
    session.rfid      = null;
    session.userName  = null;
    session.credits   = 0;
    session.step      = "idle";
    session.steps     = freshSteps();
    session.result    = null;
    session.errorMsg  = null;
    session.timestamp = 0;
    session.sessionId = 0;

    if (kioskMode === "register") {
      const isFullyRegistered = !!(
        user &&
        user.studentId !== null &&
        user.studentId !== undefined &&
        String(user.studentId).trim().length > 0 &&
        user.pin_needs_reset !== 1
      );

      session.rfid      = rfid;
      session.userName  = user?.name ?? null;
      session.credits   = user?.credits ?? 0;
      session.steps     = freshSteps();
      session.result    = null;
      session.errorMsg  = null;
      session.timestamp = Date.now();
      session.sessionId = newSessionId;
      
      const needsNewPin = !!user && user.pin_needs_reset === 1 && String(user.studentId ?? "").trim().length > 0;
      session.step      = isFullyRegistered ? "already_registered" : needsNewPin ? "awaiting_new_pin" : "identified";
      broadcastState();
            
      if (needsNewPin) setTimeout(() => {
        if (session.step === "awaiting_new_pin" && session.sessionId === newSessionId) resetSession();
      }, 30000);

      if (isFullyRegistered) {
        setTimeout(() => resetSession(), 3000);
      }
      return;
    }

    if (kioskMode === "admin") {
      session.rfid      = rfid;
      session.userName  = user?.name ?? null;
      session.credits   = 0;
      session.steps     = freshSteps();
      session.result    = null;
      session.errorMsg  = null;
      session.timestamp = Date.now();
      session.sessionId = newSessionId;
      session.step      = "identified";
      broadcastState();
      setTimeout(() => resetSession(), 3000);
      return;
    }

    if (!user || !user.studentId || user.studentId.trim() === "") {
      session.rfid      = rfid;
      session.step      = "unregistered";
      session.timestamp = Date.now();
      session.sessionId = newSessionId;
      broadcastState();
      setTimeout(() => resetSession(), 3000);
      return;
    }

    session.rfid      = rfid;
    session.userName  = user.name;
    session.credits   = user.credits;
    session.steps     = freshSteps();
    session.result    = null;
    session.errorMsg  = null;
    session.timestamp = Date.now();
    session.sessionId = newSessionId;
    session.step      = user.pin_needs_reset === 1 ? "awaiting_new_pin" : "awaiting_pin";
    broadcastState();

    setTimeout(() => {
      if ( (session.step === "awaiting_pin" || session.step === "awaiting_new_pin") && session.sessionId === newSessionId) {
        resetSession();
      }
    }, 30000);
    return;
  }

  if (line === "IR:DETECTED") {
    recordSensorActivity("ir");
        if (session.step === "result") {
      if (!depositStillActive()) return;
      if (continueTimer) { clearTimeout(continueTimer); continueTimer = null; }
      continueDepositLoop();      // next bottle arrived: leave the result screen now
    }
    setTimeout(() => {
      if (session.step === "result") return;
      setStep("ir", "pass", "Bottle insertion confirmed");
      session.step = "capacitive";
      setStep("capacitive", "running");
      broadcastState();
    }, 300);
    return;
  }

  if (line === "CAP:PASS") {
    recordSensorActivity("capacitive", "pass");
    if (session.step === "result") return;
    setStep("capacitive", "pass", "Physical presence confirmed");
    session.step = "tof";
    setStep("tof", "running");
    broadcastState();
    return;
  }
  if (line === "CAP:FAIL") {
    recordSensorActivity("capacitive", "fail");
    if (session.step === "result") return;
    setStep("capacitive", "fail", "Invalid material or contaminant detected");
    session.step     = "result";
    session.result   = "rejected";
    session.errorMsg = "Contaminant detected. Only plastic bottles accepted.";
    logReject("capacitive", "Contaminant or non-plastic material detected.", null, null);
    broadcastState();
    sendToArduino("REJECT");
    scheduleNextBottle(REJECT_DISPLAY_MS);
    return;
  }

       if (line.startsWith("TOF:RAW:") || line.startsWith("TOF:FAIL")) {
    if (line.startsWith("TOF:FAIL")) tofAvailable = false;
    let heightMm = 0;
    if (line.startsWith("TOF:RAW:")) {
      const raw = parseFloat(line.split(":")[2]);
      const mount = getCalibration().tofMountMm;
      if (Number.isFinite(raw)) { tofAvailable = true; lastTofMm = raw; }
      heightMm = Number.isFinite(raw) && raw < mount - 15 ? Math.round(mount - raw) : 0; // 0 = no usable height
    }

    // No reading (timeout / nothing seen): ToF unavailable, weight decides
    if (!(heightMm > 0)) {
      session.heightMm = null;
      recordSensorActivity("tof", "no reading", "fault");
      setStep("tof", "pass", "ToF unavailable, using weight only");
      session.step = "loadcell";
      setStep("loadcell", "running");
      broadcastState();
      return;
    }

    session.heightMm = heightMm;
    recordSensorActivity("tof", `${cm(heightMm)} cm`);

    const cal = getCalibration();
    // The sanity range is only enforced once ToF has been calibrated
    if (tofInUse(cal) && (heightMm < cal.tofMinMm || heightMm > cal.tofMaxMm)) {
      setStep("tof", "fail", `Height ${cm(heightMm)} cm out of range`);
      session.step     = "result";
      session.result   = "rejected";
     session.errorMsg = `Invalid bottle size (height ${cm(heightMm)} cm). Only PET accepted.`;
     logReject("tof", `Height ${cm(heightMm)} cm outside the valid range (${cm(cal.tofMinMm)}-${cm(cal.tofMaxMm)} cm).`, heightMm, null);
      broadcastState();
      sendToArduino("REJECT");
      scheduleNextBottle(REJECT_DISPLAY_MS);
    } else {
      setStep("tof", "pass", `Height: ${cm(heightMm)} cm`);
      session.step = "loadcell";
      setStep("loadcell", "running");
      broadcastState();
    }
    return;
  }
      if (line.startsWith("LOADCELL:WEIGHT:")) {
    if (!session.rfid || session.step === "result") return;

    const rawWeight = parseFloat(line.split(":")[2]);
    const weightOk  = Number.isFinite(rawWeight) && rawWeight > 0;
    const weightG   = weightOk ? rawWeight : 0;
    session.weightG = weightOk ? rawWeight : null;
    recordSensorActivity("loadcell", weightOk ? `${rawWeight}g` : "no reading", weightOk ? "ok" : "fault");

    const { band: match, mode, reason, stage } = classifyBottle(session.heightMm, weightOk ? rawWeight : null);

    if (!match) {
      logReject(stage ?? "loadcell", reason ?? "Failed validation.", session.heightMm, weightOk ? rawWeight : null);
      setStep("loadcell", "fail", reason ?? "Validation failed");
      session.step     = "result";
      session.result   = "rejected";
      session.errorMsg = `Bottle rejected: ${reason ?? "failed validation"}`;
      broadcastState();
      sendToArduino("REJECT");
      scheduleNextBottle(REJECT_DISPLAY_MS);
    } else {
            if (session.rfid !== "GUEST" && !isRfidCardUsable(db, session.rfid)) {
              const expired = expireCardIfOverdue(db, session.rfid);
              if (expired) broadcastCardStatus(expired);
              const card = getCardRecord(db, session.rfid);
              if (card) broadcastCardBlocked(session.rfid, card.card_status, card.flagged_reason);
              session.step = "result";
              session.result = "rejected";
              session.errorMsg = "This RFID card is expired or flagged. Please contact the administrator.";
              broadcastState();
              sendToArduino("REJECT");
              scheduleNextBottle(REJECT_DISPLAY_MS);
              return;
            }
            setStep("loadcell", "pass", `${weightOk ? weightG + "g" : "no weight"} · ${match.label} (+${match.credits}) [${mode}]`);
      pendingDeposit = {
        rfid: session.rfid!, label: match.label, credits: match.credits,
        heightMm: session.heightMm, weightG, co2Grams: co2SavedGrams(weightG),
      };
      session.step = "storing";
      broadcastState();
      sendToArduino("ACCEPT");
      if (pendingTimer) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {          // safety net: Arduino never answered
        if (!pendingDeposit) return;
        failPendingDeposit(STORAGE_CONFIRMATION_FAILURE);
        scheduleNextBottle(REJECT_DISPLAY_MS);
      }, 10000);
    }
    return;
  }

      if (line === "OBJECT:TIMEOUT") {
    // still depositing: make sure it is armed. Session over: let the Arduino go back to reading cards.
    sendToArduino(depositStillActive() ? (session.rfid === "GUEST" ? "GUEST_START" : "PROCEED") : "DONE");
    return;
  }

      if (line === "CONFIRM:STORAGE_OK") {
    commitPendingDeposit();
    recordStorageResult(true);
    return;
  }

  if (line === "CONFIRM:JAM_DETECTED") {
    recordSensorActivity("photoelectric", "No bottle seen after gate moved", "fault");
    recordStorageResult(false);
    failPendingDeposit(STORAGE_CONFIRMATION_FAILURE);
    scheduleNextBottle(REJECT_DISPLAY_MS);
    return;
  }
  if (line.startsWith("BIN:FILL_LEVEL_CM:")) {
    const cm = parseFloat(line.split(":")[2]);
    if (Number.isFinite(cm)) {
      recordBinLevel(cm);
      recordSensorActivity("ultrasonic", `${cm} cm from sensor`);
    }
    scheduleNextBottle(3000); //edit if the reject seetle ms in the arduino is changed
    return;
  }

  if (line === "BIN:ERROR") {
    recordSensorActivity("ultrasonic", "No echo", "fault");
    scheduleNextBottle(3000);
    return;
  }
});

httpServer.listen(PORT, () => console.log(`Backend on http://localhost:${PORT}`));