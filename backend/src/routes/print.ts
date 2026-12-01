import { Router } from "express";
import fs from "fs";
import path from "path";
import { exec, execFile } from "child_process";
import { PDFParse } from "pdf-parse";
import QRCode from "qrcode";
import { db } from "../db";
import { upload } from "../upload";
import { createSession, getSession, updateSession, deleteSession, claimPrintSession, releasePrintSession } from "../qrSessions";
import { getGuestCredits, tryDeductGuestCredits, endGuestSession, addGuestCredit, isGuestActive, startGuestSession } from "../guestSession";
import { broadcast } from "../wsHub";
import { isVerified } from "../pinAuth";
import { isDisabled, disabledMessage } from "../kioskControls";
import { sendMail } from "../alerts";
import { printerReady } from "../sensorHealth";
import { PDFDocument } from "pdf-lib";
import { calculatePrintCredits, getMaxCopiesPerJob, getPrintPricing } from "../printPricing";
import { recordSuccessfulPrintUsage } from "../printerInk";
import { PRINTER_NAME } from "../printerConfig";
import { getJam } from "../jam";
import { isRfidCardUsable } from "../cardExpiry";
import {
  commitRfidCreditReservation,
  consumeRfidCredits,
  expireRfidCredits,
  restoreRfidCredits,
} from "../rfidCredits";

const router = Router();
const PI_IP = process.env.PI_IP || "localhost";

const PAPER_SIZE_MEDIA = [
  { value: "A4", cupsMedia: "A4" },
  { value: "Letter", cupsMedia: "Letter" },
  { value: "Long", cupsMedia: "Custom.8.5x13in" },
] as const;
type PaperSize = typeof PAPER_SIZE_MEDIA[number]["value"];

const VALID_LAYOUTS = ["portrait", "landscape"] as const;
type Layout = typeof VALID_LAYOUTS[number];
const DEFAULT_LAYOUT: Layout = "portrait";

function isPaperSize(input: unknown): input is PaperSize {
  return PAPER_SIZE_MEDIA.some(size => size.value === input);
}

function sanitizeLayout(input: unknown): Layout {
  if (typeof input === "string" && VALID_LAYOUTS.includes(input as Layout)) {
    return input as Layout;
  }
  return DEFAULT_LAYOUT;
}

function getCupsMediaString(size: PaperSize): string {
  const option = PAPER_SIZE_MEDIA.find(candidate => candidate.value === size);
  if (!option) throw new Error(`Unsupported paper size: ${size}`);
  return option.cupsMedia;
}

function getCupsOrientationFlag(layout: Layout): string {
  // IPP orientation-requested: 3 = portrait, 4 = landscape
  return layout === "landscape" ? "orientation-requested=4" : "orientation-requested=3";
}

async function ensurePdf(
  filePath: string,
  mimetype: string,
  outDir: string
): Promise<{ pdfPath: string; pageCount: number }> {
  if (mimetype === "application/pdf") {
    const buf = fs.readFileSync(filePath);
    const parser = new PDFParse({ data: buf });
    try {
      const result = await parser.getText();
      return { pdfPath: filePath, pageCount: result.pages.length };
    } finally {
      await parser.destroy();
    }
  }

  await new Promise<void>((resolve, reject) => {
    exec(`soffice --headless --convert-to pdf --outdir "${outDir}" "${filePath}"`, { timeout: 60000 }, (err) => {
      if (err) reject(err); else resolve();
    });
  });

  const convertedPath = path.join(outDir, path.basename(filePath, path.extname(filePath)) + ".pdf");
  if (!fs.existsSync(convertedPath)) {
    throw new Error("Conversion produced no output file.");
  }

  const buf = fs.readFileSync(convertedPath);
  const parser = new PDFParse({ data: buf });
  try {
    const result = await parser.getText();
    return { pdfPath: convertedPath, pageCount: result.pages.length };
  } finally {
    await parser.destroy();
  }
}

function parsePageRange(range: string, totalPages: number): number[] | null {
  const pages = new Set<number>();
  const parts = range.split(",").map(p => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  for (const part of parts) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return null;
    const start = parseInt(m[1]);
    const end = m[2] ? parseInt(m[2]) : start;
    if (start < 1 || end < start || end > totalPages) return null;
    for (let i = start; i <= end; i++) pages.add(i);
  }

  return pages.size > 0 ? Array.from(pages).sort((a, b) => a - b) : null;
}

function mayUseCard(rfid: unknown): boolean {
  if (typeof rfid !== "string" || !rfid) return false;
  if (rfid === "GUEST") return true;   // guests spend the shared bottle-credit pool, not anyone's account
  return isVerified(rfid) && isRfidCardUsable(db, rfid); // verified and active RFID card
}

function logSystem(action: string, details: string) {
  try {
    db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES (?, ?, ?)").run("System Kiosk", action, details);
  } catch {}
}

let lastPrinterMail = 0;
const cancelledJobs = new Set<string>();   // jobs cancelled because they never finished
const activeCreditClaims = new Set<string>();
const printJobs = new Map<string, {
  rfid: string;
  totalCost: number;
  isGuest: boolean;
  refunded: boolean;
  logTable: "print_logs" | "guest_print_logs";
  logId: number;
  pages: number;
  copies: number;
}>();

function refundPrintJob(jobId: string, reason: string): number | null {
  const job = printJobs.get(jobId);
  if (!job || job.refunded) return null;
  job.refunded = true;

  if (job.isGuest) {
    if (!isGuestActive()) startGuestSession();
    addGuestCredit(job.totalCost);
  } else {
    const restored = db.transaction(() => {
      const result = restoreRfidCredits(db, job.rfid, "print", String(job.logId));
      db.prepare(`UPDATE ${job.logTable} SET status = 'refunded', refunded_at = datetime('now') WHERE job_id = ?`)
        .run(jobId);
      db.prepare("INSERT INTO transactions (rfid, type, size, credits) VALUES (?, 'adjust', ?, ?)")
        .run(job.rfid, reason, result.returned);
      return result.returned;
    })();
    return restored;
  }
  db.prepare(`UPDATE ${job.logTable} SET status = 'refunded', refunded_at = datetime('now') WHERE job_id = ?`)
    .run(jobId);
  db.prepare("INSERT INTO transactions (rfid, type, size, credits) VALUES (?, 'adjust', ?, ?)")
    .run(job.rfid, reason, job.totalCost);
  return job.totalCost;
}

router.post("/api/print/cancel/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  if (!/^[A-Za-z0-9_.-]+$/.test(jobId)) return res.status(400).json({ error: "Invalid job." });

  const job = printJobs.get(jobId);
  if (!job || job.refunded) return res.status(409).json({ error: "Job already finished" });

  execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (statError, out) => {
    const queued = String(out || "").split("\n").some(line => line.startsWith(jobId + " "));
    if (statError || !queued) {
      return res.status(409).json({ error: "Job already finished" });
    }

    execFile("cancel", [jobId], (cancelError) => {
      if (cancelError) return res.status(500).json({ error: "Could not cancel the print." });

      cancelledJobs.add(jobId);
      const refunded = refundPrintJob(jobId, "Print refunded: cancelled by user");
      if (refunded === null) {
        return res.status(409).json({ error: "Job already finished" });
      }

      db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES (?, ?, ?)")
        .run("System Kiosk", "PRINT_CANCELLED", (job.isGuest ? "Guest" : "RFID " + job.rfid) + ": job " + jobId + ", " + refunded + " credits refunded");
      res.json({ success: true, refunded });
    });
  });
});

router.get("/api/print/pricing", (_req, res) => {
  res.json(getPrintPricing());
});

// If a queued job is still waiting after limitMs, cancel it and run onStuck
function markPrintJobCompleted(jobId: string) {
  const job = printJobs.get(jobId);
  if (!job || job.refunded) return;
  const completed = recordSuccessfulPrintUsage(job.logTable, job.logId);
  if (completed && !job.isGuest) commitRfidCreditReservation(db, job.rfid, "print", String(job.logId));
}

function containsCupsJob(output: string, jobId: string): boolean {
  return output.split(/\r?\n/).some(line => line.startsWith(`${jobId} `));
}

function getCupsJobState(jobId: string): Promise<"completed" | "canceled" | "aborted" | "unknown"> {
  const cupsJobNumber = jobId.match(/-(\d+)$/)?.[1];
  if (!cupsJobNumber) return Promise.resolve("unknown");
  const jobUri = `ipp://localhost/jobs/${cupsJobNumber}`;
  const testFile = path.join(__dirname, "..", "..", "cups", "get-job-state.test");
  return new Promise(resolve => {
    execFile("ipptool", ["-t", jobUri, testFile], { timeout: 10000 }, (error, stdout) => {
      if (error) return resolve("unknown");
      const state = String(stdout).match(/job-state\s+\(enum\)\s*=\s*(completed|canceled|aborted)\b/i)?.[1]?.toLowerCase();
      resolve(state === "completed" || state === "canceled" || state === "aborted" ? state : "unknown");
    });
  });
}

function refundUnconfirmedJob(jobId: string, reason: string) {
  const job = printJobs.get(jobId);
  if (!job || job.refunded) return;
  const refunded = refundPrintJob(jobId, reason);
  if (refunded === null) return;
  logSystem(
    "PRINT_REFUND",
    `${job.isGuest ? "Guest" : "RFID " + job.rfid}: job ${jobId} left the CUPS queue without confirmed completion; ${refunded} credits refunded`,
  );
}

function watchJob(jobId: string, limitMs: number, onStuck: () => void) {
  const started = Date.now();
  let queueCheckFailureLogged = false;
  let missingFromQueueChecks = 0;
  const timer = setInterval(() => {
    execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (statError, out) => {
      if (statError) {
        if (!queueCheckFailureLogged) {
          logSystem("PRINT_QUEUE_CHECK_FAILED", `Could not check printer queue for job ${jobId}: ${statError.message}`);
          queueCheckFailureLogged = true;
        }
        return;
      }
      queueCheckFailureLogged = false;
      const queued = containsCupsJob(String(out || ""), jobId);
      if (!queued) {
        getCupsJobState(jobId).then(state => {
          if (state === "completed") {
            clearInterval(timer);
            markPrintJobCompleted(jobId);
          } else if (state === "canceled" || state === "aborted") {
            clearInterval(timer);
            if (state === "canceled") cancelledJobs.add(jobId);
            refundUnconfirmedJob(jobId, `Print refunded: CUPS reported the job ${state}`);
          } else {
            missingFromQueueChecks++;
            if (missingFromQueueChecks >= 3) {
              clearInterval(timer);
              refundUnconfirmedJob(jobId, "Print refunded: CUPS did not confirm job completion");
            }
          }
        }).catch(error => {
          if (!queueCheckFailureLogged) {
            logSystem("PRINT_QUEUE_CHECK_FAILED", `Could not confirm completion for job ${jobId}: ${String(error)}`);
            queueCheckFailureLogged = true;
          }
        });
        return;
      }
      missingFromQueueChecks = 0;
      if (Date.now() - started > limitMs) {
        clearInterval(timer);
        execFile("cancel", [jobId], () => {
          const job = printJobs.get(jobId);
          if (job && !job.refunded) onStuck();
        });
      }
    });
  }, 5000);
}

router.get("/api/print/job/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  if (!/^[A-Za-z0-9_.-]+$/.test(jobId)) return res.status(400).json({ error: "Invalid job." });
  const trackedJob = printJobs.get(jobId);
  if (trackedJob?.refunded) {
    return res.json({ state: cancelledJobs.has(jobId) ? "cancelled" : "failed", creditsRefunded: true });
  }
  if (trackedJob) {
    const log = db.prepare(`SELECT status FROM ${trackedJob.logTable} WHERE id = ?`).get(trackedJob.logId) as { status: string } | undefined;
    if (log?.status === "completed") return res.json({ state: "done" });
    if (log?.status === "refunded" || log?.status === "failed") {
      return res.json({ state: cancelledJobs.has(jobId) ? "cancelled" : "failed", creditsRefunded: true });
    }
  }
  execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (_e, out) => {
    const queued = containsCupsJob(String(out || ""), jobId);
    if (!queued) {
      if (cancelledJobs.has(jobId)) return res.json({ state: "cancelled", creditsRefunded: true });
      return getCupsJobState(jobId).then(state => {
        if (state === "completed") {
          markPrintJobCompleted(jobId);
          return res.json({ state: "done" });
        }
        if (state === "canceled") {
          cancelledJobs.add(jobId);
          refundUnconfirmedJob(jobId, "Print refunded: CUPS reported the job canceled");
          return res.json({ state: "cancelled", creditsRefunded: true });
        }
        if (state === "aborted") {
          refundUnconfirmedJob(jobId, "Print refunded: CUPS reported the job aborted");
          return res.json({ state: "failed", creditsRefunded: true });
        }
        return res.json({ state: "attention", reason: "Confirming the printer job status. Please wait." });
      }).catch(() => {
        return res.json({ state: "attention", reason: "Confirming the printer job status. Please wait." });
      });
    }
    execFile("lpstat", ["-l", "-p", PRINTER_NAME], { timeout: 5000 }, (_e2, pout) => {
      const text = String(pout || "");
      const alerts = (text.match(/Alerts:\s*(.*)/i)?.[1] ?? "").toLowerCase();
      if (/media|paper|tray|door-open|jam|marker-supply-empty/.test(alerts)) {
        return res.json({ state: "attention", reason: "The printer needs attention: " + alerts.trim() + "." });
      }
      if (/disabled|stopped|paused|waiting for printer to become available|unable to open/i.test(text)) {
        return res.json({ state: "attention", reason: "The printer is not ready." });
      }
      res.json({ state: "printing" });
    });
  });
});

router.post("/api/count-pages", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file." });
  try {
    const outDir = path.dirname(req.file.path);
    const { pdfPath, pageCount } = await ensurePdf(req.file.path, req.file.mimetype, outDir);
    if (pdfPath !== req.file.path) fs.unlink(pdfPath, () => {});
    fs.unlink(req.file.path, () => {});
    return res.json({ pages: pageCount });
  } catch {
    fs.unlink(req.file.path, () => {});
    return res.status(422).json({ error: "Could not read this file. Try a different format." });
  }
});

router.post("/api/print/qr-session", async (req, res) => {
    if (isDisabled("print")) return res.status(503).json({ error: disabledMessage("print") });
  const { rfid } = req.body;
  if (rfid && rfid !== "UNASSIGNED" && !mayUseCard(rfid)) {
    return res.status(403).json({ error: "Card not verified. Enter your PIN at the kiosk first." });
  }
  const sessionId = createSession(rfid ?? "UNASSIGNED");
  const uploadUrl = `http://${PI_IP}:4000/upload/${sessionId}`;
  const qrImage = await QRCode.toDataURL(uploadUrl);
  res.json({ sessionId, uploadUrl, qrImage });
});

router.post("/api/print/qr-attach/:sessionId", async (req, res) => {
  const { sessionId } = req.params;
  const { rfid } = req.body;
  if (!rfid) return res.status(400).json({ error: "Missing rfid." });
  if (rfid !== "GUEST" && isDisabled("rfid")) return res.status(503).json({ error: disabledMessage("rfid") });
  if (rfid && rfid !== "UNASSIGNED" && !mayUseCard(rfid)) {
    return res.status(403).json({ error: "Card not verified. Enter your PIN at the kiosk first." });
  }
  const s = updateSession(sessionId, { rfid });
  if (!s) return res.status(404).json({ error: "Session not found." });
  try { broadcast({ type: "state", session: s }); } catch {}
  res.json({ success: true, session: s });
});

router.get("/upload/:sessionId", (req, res) => {
  const session = getSession(req.params.sessionId);
  if (!session) {
    return res.send(`<h2 style="font-family:sans-serif;text-align:center;margin-top:60px;">This link has expired. Please tap your card again at the kiosk.</h2>`);
  }
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Bottle2Print Upload</title>
      <style>
        body { font-family: sans-serif; text-align: center; padding: 40px 20px; background: #1a1a1a; color: #fff; margin: 0; }
        input[type="file"] { margin: 20px 0; color: #aaa; }
        button { padding: 12px 24px; font-size: 16px; background-color: #f0a500; border: none; border-radius: 8px; font-weight: bold; cursor: pointer; color: #000; }
        button:disabled { opacity: 0.7; cursor: not-allowed; }
      </style>
    </head>
    <body>
      <div id="upload-section">
        <h2>Upload your file to print</h2>
        <input type="file" id="file" accept=".pdf,.doc,.docx,.ppt,.pptx,.jpg,.jpeg,.png"/><br/>
        <button id="btn">Upload</button>
        <p id="status" style="margin-top: 15px; color: #777;"></p>
      </div>

      <div id="success-section" style="display:none; margin-top: 40px;">
        <h2 style="color: #2ecc71; margin-bottom: 10px;">File uploaded successfully!</h2>
        <p style="font-size: 16px; color: #ccc; line-height: 1.5; padding: 0 15px;">
          Your file is ready. Please look at the kiosk screen to choose your payment method and continue.
        </p>
      </div>
      
      <script>
        document.getElementById('btn').onclick = async () => {
          const fileInput = document.getElementById('file');
          const btn = document.getElementById('btn');
          const status = document.getElementById('status');

          if (!fileInput.files[0]) { alert('Choose a file first'); return; }
          
          const form = new FormData();
          form.append('file', fileInput.files[0]);
          
          btn.innerText = 'Uploading...';
          btn.disabled = true;
          status.innerText = 'Sending to kiosk...';
          
          try {
            const res = await fetch('/api/print/qr-upload/${req.params.sessionId}', { method: 'POST', body: form });
            const data = await res.json();
            
            if (data.success) {
              document.getElementById('upload-section').style.display = 'none';
              document.getElementById('success-section').style.display = 'block';
            } else {
              status.innerText = 'Error: ' + (data.error || 'upload failed');
              status.style.color = '#e74c3c';
              btn.innerText = 'Upload';
              btn.disabled = false;
            }
          } catch {
            status.innerText = 'Could not reach server.';
            status.style.color = '#e74c3c';
            btn.innerText = 'Upload';
            btn.disabled = false;
          }
        };
      </script>
    </body>
    </html>
  `);
});

router.post("/api/print/qr-upload/:sessionId", upload.single("file"), async (req, res) => {
  const session = getSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session expired." });
  if (!req.file) return res.status(400).json({ error: "No file uploaded." });

  try {
    const outDir = path.dirname(req.file.path);
    const { pdfPath, pageCount } = await ensurePdf(req.file.path, req.file.mimetype, outDir);

    updateSession(req.params.sessionId, {
      status: "uploaded",
      filePath: req.file.path,
      pdfPath,
      fileName: req.file.originalname,
      pageCount,
    });

    const user = db.prepare("SELECT * FROM users WHERE rfid = ?").get(session.rfid) as any;
    const pricing = getPrintPricing();
    const costs = {
      bw: pageCount * pricing.bwCreditsPerPage,
      color: pageCount * pricing.colorCreditsPerPage,
    };
      
    broadcast({
      type: "qr-upload",
      sessionId: req.params.sessionId,
      fileName: req.file.originalname,
      pageCount,
    });

    res.json({
      success: true,
      fileName: req.file.originalname,
      pageCount,
      userCredits: user?.credits ?? 0,
      costs,
    });
  } catch {
    fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: "Could not process this file. Try a different format." });
  }
});

router.get("/api/print/preview/:sessionId", async (req, res) => {
  const session = getSession(req.params.sessionId);
  if (!session || !session.pdfPath) {
    return res.status(404).send("No file found for this session.");
  }

  const range = String(req.query.pages ?? "all").trim();
  if (range === "all" || range === "") {
    res.setHeader("Content-Type", "application/pdf");
    return res.sendFile(path.resolve(session.pdfPath));
  }

  try {
    const src = await PDFDocument.load(fs.readFileSync(session.pdfPath), { ignoreEncryption: true });
    const pages = parsePageRange(range, src.getPageCount());
    if (!pages) return res.status(400).send("Invalid page range.");

    const out = await PDFDocument.create();
    const copied = await out.copyPages(src, pages.map(p => p - 1));
    copied.forEach(p => out.addPage(p));

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Cache-Control", "no-store");
    res.send(Buffer.from(await out.save()));
  } catch {
    res.status(500).send("Could not build preview.");
  }
});

router.post("/api/print/qr-confirm/:sessionId", async (req, res) => {
    if (isDisabled("print")) return res.status(503).json({ error: disabledMessage("print") });
  const sessionId = req.params.sessionId;
  const session = getSession(sessionId);
  if (!session || !session.pdfPath) {
    return res.status(404).json({ error: "No uploaded file found for this session." });
  }

  const { rfid, filePath, pdfPath, pageCount, fileName } = session;
    if (rfid !== "GUEST" && isDisabled("rfid")) return res.status(503).json({ error: disabledMessage("rfid") });
  const totalPages = pageCount ?? 1;
  if (!mayUseCard(rfid)) {
    return res.status(403).json({ error: "Card not verified. Enter your PIN at the kiosk first." });
  }
  if (!claimPrintSession(sessionId)) {
    return res.status(409).json({ error: "This print session is already being processed.", errorCode: "PRINT_IN_PROGRESS" });
  }
  const creditClaimKey = rfid === "GUEST" ? "GUEST" : `RFID:${rfid}`;
  if (activeCreditClaims.has(creditClaimKey)) {
    releasePrintSession(sessionId);
    return res.status(409).json({ error: "Another print for this account is already being submitted.", errorCode: "PRINT_IN_PROGRESS" });
  }
  activeCreditClaims.add(creditClaimKey);
  const releasePrintClaim = () => {
    releasePrintSession(sessionId);
    activeCreditClaims.delete(creditClaimKey);
  };

  const colorMode: "bw" | "color" = req.body.colorMode === "color" ? "color" : "bw";
  const paperSizeInput: unknown = req.body.paperSize;
  if (!isPaperSize(paperSizeInput)) {
    releasePrintClaim();
    return res.status(400).json({
      error: "Paper size must be A4, Letter, or Long.",
      errorCode: "INVALID_PAPER_SIZE",
    });
  }
  const paperSize = paperSizeInput;
  const layout = sanitizeLayout(req.body.layout);
  const rangeInput: string = (req.body.pageRange ?? "all").trim();

  let selectedPages: number[];
  let cupsRangeFlag = "";

  if (rangeInput === "all" || rangeInput === "") {
    selectedPages = Array.from({ length: totalPages }, (_, i) => i + 1);
  } else {
    const parsed = parsePageRange(rangeInput, totalPages);
    if (!parsed) {
      releasePrintClaim();
      return res.status(400).json({ error: `Invalid page range. This document has ${totalPages} page(s).` });
    }
    selectedPages = parsed;
    cupsRangeFlag = `-P ${selectedPages.join(",")}`;
  }

  const copiesInput = req.body.copies === undefined ? 1 : Number(req.body.copies);
  const maxCopiesPerJob = getMaxCopiesPerJob();
  if (!Number.isSafeInteger(copiesInput) || copiesInput < 1 || copiesInput > maxCopiesPerJob) {
    releasePrintClaim();
    return res.status(400).json({
      error: `Copies must be a whole number from 1 to ${maxCopiesPerJob}.`,
      errorCode: "INVALID_COPIES",
      maxCopiesPerJob,
    });
  }
  const copies = copiesInput;

  const pricing = getPrintPricing();
  const expectedPricing = req.body.pricing;
  if (
    expectedPricing &&
    (expectedPricing.bwCreditsPerPage !== pricing.bwCreditsPerPage ||
      expectedPricing.colorCreditsPerPage !== pricing.colorCreditsPerPage)
  ) {
    releasePrintClaim();
    return res.status(409).json({
      error: "Print pricing changed. Please review the updated total before continuing.",
      pricing,
    });
  }
  const totalCost = calculatePrintCredits(selectedPages.length * copies, colorMode, pricing);

  const isGuest = rfid === "GUEST";
  const logTable = isGuest ? "guest_print_logs" : "print_logs";

  // [EDIT 2] Not enough credits: keep the file so the user can pay with bottles without re-uploading
  if (isGuest) {
    const guestCredits = getGuestCredits();
    if (guestCredits < totalCost) {
      releasePrintClaim();
      const jamActive = getJam().active;
      return res.status(403).json({
        error: `Not enough credits. You have ${guestCredits}, this job needs ${totalCost}. Need ${totalCost - guestCredits} more credits.`,
        errorCode: jamActive ? "BIN_STUCK_AND_INSUFFICIENT" : "INSUFFICIENT_CREDITS",
        requiredCredits: totalCost,
        availableCredits: guestCredits,
        shortfall: totalCost - guestCredits,
        jamActive,
      });
    }
  } else {
    expireRfidCredits(db);
    const user = db.prepare("SELECT * FROM users WHERE rfid = ?").get(rfid) as any;
    if (!user) {
      if (filePath) fs.unlink(filePath, () => {});
      fs.unlink(pdfPath, () => {});
      deleteSession(sessionId);
      return res.status(404).json({ error: "User not found." });
    }
    if (user.credits < totalCost) {
      releasePrintClaim();
      return res.status(403).json({
        error: `Not enough credits. You have ${user.credits}, this job needs ${totalCost}. Need ${totalCost - user.credits} more credits.`,
        errorCode: "INSUFFICIENT_CREDITS",
        requiredCredits: totalCost,
        availableCredits: user.credits,
        shortfall: totalCost - user.credits,
      });
    }
  }

  let printer: Awaited<ReturnType<typeof printerReady>>;
  try {
    printer = await printerReady();
  } catch (error) {
    releasePrintClaim();
    console.error("Could not check printer readiness:", error);
    return res.status(503).json({ error: "Could not check printer readiness. Please ask staff." });
  }
  if (!printer.ok) {
    releasePrintClaim();
    logSystem("PRINTER_NOT_READY", `${printer.reason} (${isGuest ? "Guest" : "RFID " + rfid})`);
    return res.status(503).json({ error: "Printer not ready: " + printer.reason + " Please ask staff. You have not been charged." });
  }

  const cupsColorFlag = colorMode === "color" ? "RGB" : "Gray";
  const cupsMediaString = getCupsMediaString(paperSize);
  const cupsOrientationFlag = getCupsOrientationFlag(layout);
  const safePdfPath = path.resolve(pdfPath);
  if (!path.isAbsolute(safePdfPath) || !fs.existsSync(safePdfPath) || !fs.statSync(safePdfPath).isFile()) {
    releasePrintClaim();
    return res.status(400).json({ error: "The uploaded print file is no longer available." });
  }
  const lpArgs = [
    "-d", PRINTER_NAME,
    "-n", String(copies),
    "-o", `ColorModel=${cupsColorFlag}`,
    "-o", `media=${cupsMediaString}`,
    "-o", "print-scaling=fit",
    "-o", "collate=true",
    "-o", cupsOrientationFlag,
  ];
  if (cupsRangeFlag) lpArgs.push("-P", selectedPages.join(","));
  lpArgs.push(safePdfPath);

  execFile("lp", lpArgs, { timeout: 120000 }, (error, stdout, stderr) => {
    if (error) {
      try {
        db.prepare(`
          INSERT INTO ${logTable} (session_id, rfid, status, pages, copies, file_name, color_mode, credits_charged)
          VALUES (?, ?, 'failed', ?, ?, ?, ?, 0)
        `).run(sessionId, rfid, selectedPages.length, copies, fileName ?? path.basename(safePdfPath), colorMode);
      } catch (logError) {
        console.error("Could not record failed print submission:", logError);
      }
      logSystem("PRINT_FAILED", `${isGuest ? "Guest" : "RFID " + rfid}: ${String(stderr || error.message).slice(0, 150)}; no credits charged`);
      releasePrintClaim();
      return res.status(500).json({ error: String(stderr || error.message || "CUPS rejected the print job.") });
    }

    const jobId = (String(stdout).match(/request id is (\S+)/) ?? [])[1];
    let logId: number;
    try {
      if (isGuest) {
        if (!tryDeductGuestCredits(totalCost)) {
          if (jobId) execFile("cancel", [jobId], () => {});
          releasePrintClaim();
          const availableCredits = getGuestCredits();
          const jamActive = getJam().active;
          return res.status(403).json({
            error: `Not enough credits. You have ${availableCredits}, this job needs ${totalCost}. Need ${Math.max(0, totalCost - availableCredits)} more credits.`,
            errorCode: jamActive ? "BIN_STUCK_AND_INSUFFICIENT" : "INSUFFICIENT_CREDITS",
            requiredCredits: totalCost,
            availableCredits,
            shortfall: Math.max(0, totalCost - availableCredits),
            jamActive,
          });
        }
        try {
          const result = db.prepare(`
            INSERT INTO guest_print_logs (session_id, rfid, status, pages, copies, file_name, color_mode, credits_charged, job_id)
            VALUES (?, 'GUEST', 'queued', ?, ?, ?, ?, ?, ?)
          `).run(sessionId, selectedPages.length, copies, fileName ?? path.basename(safePdfPath), colorMode, totalCost, jobId ?? null);
          logId = Number(result.lastInsertRowid);
        } catch (saveError) {
          addGuestCredit(totalCost);
          if (jobId) execFile("cancel", [jobId], () => {});
          throw saveError;
        }
      } else {
        expireRfidCredits(db);
        const chargeAndLog = db.transaction(() => {
          const charged = db.prepare("UPDATE users SET credits = credits - ? WHERE rfid = ? AND credits >= ?")
            .run(totalCost, rfid, totalCost);
          if (charged.changes === 0) return null;
          const result = db.prepare(`
            INSERT INTO print_logs (session_id, rfid, status, pages, copies, file_name, color_mode, credits_charged, job_id)
            VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?)
          `).run(sessionId, rfid, selectedPages.length, copies, fileName ?? path.basename(safePdfPath), colorMode, totalCost, jobId ?? null);
          const savedLogId = Number(result.lastInsertRowid);
          consumeRfidCredits(db, rfid, totalCost, "print", String(savedLogId), "reserved");
          return savedLogId;
        });
        const result = chargeAndLog();
        if (result === null) {
          if (jobId) execFile("cancel", [jobId], () => {});
          releasePrintClaim();
          return res.status(403).json({
            error: "Not enough credits. The print job was cancelled before it started.",
            errorCode: "INSUFFICIENT_CREDITS",
          });
        }
        logId = result;
      }
    } catch (saveError) {
      if (jobId) execFile("cancel", [jobId], () => {});
      releasePrintClaim();
      console.error("Could not save accepted print job:", saveError);
      return res.status(500).json({ error: "Could not record the print job. Please ask staff; the queued job was cancelled." });
    }

    const jobDetails = `${fileName ?? path.basename(safePdfPath)} · ${selectedPages.length} page(s) × ${copies} cop${copies === 1 ? "y" : "ies"}, ${colorMode}`;
    try {
      db.prepare("INSERT INTO transactions (rfid, type, size, file_name, pages, copies, credits) VALUES (?, 'print', ?, ?, ?, ?, ?)")
        .run(rfid, jobDetails, fileName ?? path.basename(safePdfPath), selectedPages.length, copies, totalCost);
    } catch (transactionError) {
      console.error("Print transaction log failed:", transactionError);
    }
    if (isGuest && getGuestCredits() <= 0) endGuestSession();
    if (filePath && filePath !== pdfPath) fs.unlink(filePath, () => {});
    fs.unlink(pdfPath, () => {});
    deleteSession(sessionId);

    if (!jobId) {
      const completed = recordSuccessfulPrintUsage(logTable, logId);
      if (completed && !isGuest) commitRfidCreditReservation(db, rfid, "print", String(logId));
    } else if (/^[A-Za-z0-9_.-]+$/.test(jobId)) {
      printJobs.set(jobId, { rfid, totalCost, isGuest, refunded: false, logTable, logId, pages: selectedPages.length, copies });
      watchJob(jobId, 120000 + selectedPages.length * copies * 20000, () => {
        cancelledJobs.add(jobId);
        const refunded = refundPrintJob(jobId, "Print refunded: the job did not finish");
        if (refunded === null) return;
        try {
          db.prepare("INSERT INTO activity_logs (admin_user, action, details) VALUES (?, ?, ?)")
            .run("System Kiosk", "PRINT_REFUND", (isGuest ? "Guest" : "RFID " + rfid) + ": job " + jobId + " stuck and cancelled" + (isGuest ? "" : ", " + totalCost + " credits refunded"));
        } catch {}
        if (Date.now() - lastPrinterMail > 60 * 60 * 1000) {
          lastPrinterMail = Date.now();
          sendMail("Printer problem", "A print job was stuck and cancelled. Please check the printer for paper, ink or a jam.");
        }
      });
    }
    releasePrintClaim();
    res.json({
      success: true,
      output: String(stdout).trim(),
      jobId: jobId ?? null,
      creditsCharged: totalCost,
      pagesPrinted: selectedPages.length,
      copies,
      totalPagesPrinted: selectedPages.length * copies,
      colorMode,
      paperSize,
      layout,
    });
  });
});

export default router;