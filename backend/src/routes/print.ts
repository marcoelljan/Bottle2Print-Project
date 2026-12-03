import { Router } from "express";
import fs from "fs";
import path from "path";
import { exec, execFile } from "child_process";
import { timingSafeEqual } from "crypto";
import { PDFParse } from "pdf-parse";
import QRCode from "qrcode";
import { db } from "../db";
import { upload } from "../upload";
import { createSession, getSession, updateSession, deleteSession, claimPrintSession, releasePrintSession } from "../qrSessions";
import { getGuestCredits, tryDeductGuestCredits, endGuestSession, addGuestCredit, isGuestActive, startGuestSession, touchGuest } from "../guestSession";
import { broadcast } from "../wsHub";
import { isVerified } from "../pinAuth";
import { isDisabled, disabledMessage } from "../kioskControls";
import { getPrinterAvailability, printerReady, recoverPrinterQueue } from "../sensorHealth";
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
import {
  classifyPrinterOutcome,
  classifyPrinterProblem,
  createPrinterAlert,
  getOpenPrinterAlert,
  getOpenPrinterAlerts,
  resolveAllPrinterAlerts,
  resolvePrinterAlert,
  resolvePrinterAlertsForJob,
  type PrinterAlertType,
} from "../printerAlerts";

const router = Router();
const PI_IP = process.env.PI_IP || "localhost";

type PaperSize = "A4" | "Letter" | "Long";
const PAPER_SIZE_MEDIA: Record<PaperSize, string> = {
  A4: "A4",
  Letter: "Letter",
  Long: "Custom.8.5x13in",
};
let ppdPageSizeValues: Set<string> | null = null;
let ppdHasPageSizeOption = false;
const CUPS_JOB_STATE_BY_ENUM: Record<number, string> = {
  3: "pending",
  4: "held",
  5: "processing",
  6: "held",
  7: "canceled",
  8: "aborted",
  9: "completed",
};

const VALID_LAYOUTS = ["portrait", "landscape"] as const;
type Layout = typeof VALID_LAYOUTS[number];
const DEFAULT_LAYOUT: Layout = "portrait";

function isPaperSize(input: unknown): input is PaperSize {
  return typeof input === "string" && Object.prototype.hasOwnProperty.call(PAPER_SIZE_MEDIA, input);
}

function printHoldId(job: { logTable: "print_logs" | "guest_print_logs"; logId: number }): string {
  return `${job.logTable}:${job.logId}`;
}

function sanitizeLayout(input: unknown): Layout {
  if (typeof input === "string" && VALID_LAYOUTS.includes(input as Layout)) {
    return input as Layout;
  }
  return DEFAULT_LAYOUT;
}

function getCupsMediaString(size: PaperSize): string {
  return PAPER_SIZE_MEDIA[size];
}

function getCupsOrientationFlag(layout: Layout): string {
  // IPP orientation-requested: 3 = portrait, 4 = landscape
  return layout === "landscape" ? "orientation-requested=4" : "orientation-requested=3";
}

function buildCupsArgs(
  pdfPath: string,
  paperSize: PaperSize,
  colorMode: "bw" | "color",
  layout: Layout,
  copies: number,
  pages: number[],
): string[] {
  const args = [
    "-d", PRINTER_NAME,
    "-n", String(copies),
    "-o", `ColorModel=${colorMode === "color" ? "RGB" : "Gray"}`,
    "-o", `media=${getCupsMediaString(paperSize)}`,
    "-o", "print-scaling=fit",
    "-o", "collate=true",
    "-o", getCupsOrientationFlag(layout),
  ];
  const cupsSize = getCupsMediaString(paperSize);
  if (
    ppdHasPageSizeOption &&
    ppdPageSizeValues &&
    (ppdPageSizeValues.has(cupsSize) || (cupsSize.startsWith("Custom.") && ppdPageSizeValues.has("Custom")))
  ) {
    args.splice(8, 0, "-o", `PageSize=${cupsSize}`);
  }
  if (pages.length) args.push("-P", pages.join(","));
  args.push(pdfPath);
  return args;
}

function formatCommandForLog(command: string, args: string[]): string {
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  return [command, ...args].map(quote).join(" ");
}

function logLpCommand(jobId: string | null, args: string[]): void {
  const command = formatCommandForLog("lp", args);
  console.info(`[print] lp command${jobId ? ` job=${jobId}` : ""}: ${command}`);
  logSystem("PRINT_LP_COMMAND", `job=${jobId ?? "pending"}; ${command}`);
}

function checkMappedPaperSizesAtStartup(): void {
  execFile("lpoptions", ["-p", PRINTER_NAME, "-l"], { timeout: 5000 }, (error, stdout, stderr) => {
    if (error) {
      logSystem("PRINTER_PAPER_SIZE_CHECK_FAILED", `Could not read PPD options for ${PRINTER_NAME}: ${String(stderr || error.message)}`);
      return;
    }

    const optionValuesByName = new Map<string, Set<string>>();
    for (const line of String(stdout).split(/\r?\n/)) {
      const optionMatch = line.match(/^\s*([A-Za-z0-9_-]+)\//);
      if (!optionMatch || !/^(?:PageSize|media)$/i.test(optionMatch[1])) continue;
      const optionValues = line.slice(line.indexOf(":") + 1);
      const availableNames = new Set<string>();
      for (const match of optionValues.matchAll(/(?:^|\s)\*?([A-Za-z0-9][A-Za-z0-9_.-]*)/g)) {
        availableNames.add(match[1]);
      }
      optionValuesByName.set(optionMatch[1].toLowerCase(), availableNames);
    }

    ppdPageSizeValues = optionValuesByName.get("pagesize") ?? null;
    ppdHasPageSizeOption = ppdPageSizeValues !== null;
    const availableMediaNames = optionValuesByName.get("media") ?? ppdPageSizeValues;
    if (availableMediaNames) {
      if (!availableMediaNames.has(PAPER_SIZE_MEDIA.A4) && availableMediaNames.has("iso_a4_210x297mm")) {
        PAPER_SIZE_MEDIA.A4 = "iso_a4_210x297mm";
      }
      if (!availableMediaNames.has(PAPER_SIZE_MEDIA.Letter) && availableMediaNames.has("na_letter_8.5x11in")) {
        PAPER_SIZE_MEDIA.Letter = "na_letter_8.5x11in";
      }
    }
    const missing = Object.entries(PAPER_SIZE_MEDIA)
      .filter(([, cupsName]) => {
        const pageSizeNames = optionValuesByName.get("pagesize");
        const mediaNames = optionValuesByName.get("media");
        const names = mediaNames ?? pageSizeNames;
        if (!names) return true;
        return !names.has(cupsName) && !(cupsName.startsWith("Custom.") && names.has("Custom"));
      })
      .map(([uiSize, cupsName]) => `${uiSize}=${cupsName}`);
    if (missing.length) {
      logSystem("PRINTER_PAPER_SIZE_UNSUPPORTED", `PPD ${PRINTER_NAME} does not list mapped media names: ${missing.join(", ")}. lpoptions output: ${String(stdout).trim()}`);
      return;
    }
    logSystem("PRINTER_PAPER_SIZE_CHECK", `All mapped media names are present in ${PRINTER_NAME} PPD: ${Object.entries(PAPER_SIZE_MEDIA).map(([size, name]) => `${size}=${name}`).join(", ")}`);
  });
}

checkMappedPaperSizesAtStartup();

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

function createAlertForJob(type: PrinterAlertType, job: {
  sessionId: string;
  isGuest: boolean;
  rfid: string;
  fileName: string;
  paperSize: PaperSize;
  pages: number;
  copies: number;
}, jobId: string, source: "cups" | "stall-watchdog" = "cups") {
  return createPrinterAlert(type, {
    jobId,
    sessionId: job.sessionId,
    source,
    userId: job.isGuest ? `guest:${job.sessionId}` : job.rfid,
    fileName: job.fileName,
    paperSize: job.paperSize,
    pages: job.pages,
    copies: job.copies,
  });
}

const cancelledJobs = new Set<string>();   // jobs cancelled because they never finished
const activeCreditClaims = new Set<string>();
const retryingStalledJobs = new Set<string>();
const holdingPrinterJobs = new Set<string>();
const printJobs = new Map<string, {
  rfid: string;
  totalCost: number;
  isGuest: boolean;
  refunded: boolean;
  logTable: "print_logs" | "guest_print_logs";
  logId: number;
  pages: number;
  copies: number;
  fileName: string;
  paperSize: PaperSize;
  pdfPath: string;
  filePath: string | null;
  sessionId: string;
  alertId: number | null;
  holdId: string;
  retries: number;
  deferredCharge: boolean;
  creditClaimKey: string;
  charged: boolean;
  chargeFailed: boolean;
  colorMode: "bw" | "color";
  cupsArgs: string[];
  layout: Layout;
  selectedPages: number[];
  stalled: boolean;
  probableMismatch: boolean;
  autoCancelled?: boolean;
}>();
const stalledJobTimers = new Map<string, NodeJS.Timeout>();

function getPrintStallTimeoutMs(): number {
  const row = db.prepare("SELECT value FROM system_config WHERE key = 'print_stall_timeout_seconds'").get() as
    { value: string } | undefined;
  const seconds = Number(row?.value ?? 30);
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 35) {
    logSystem("PRINT_STALL_CONFIG_INVALID", `print_stall_timeout_seconds must be an integer from 30 to 35; using 30 seconds (value=${row?.value ?? "missing"}).`);
    return 30_000;
  }
  return seconds * 1000;
}

function clearStallRefundTimer(jobId: string): void {
  const timer = stalledJobTimers.get(jobId);
  if (timer) clearTimeout(timer);
  stalledJobTimers.delete(jobId);
}

function armStallRefundTimer(jobId: string): void {
  clearStallRefundTimer(jobId);
  const timeout = setTimeout(() => {
    const currentJob = printJobs.get(jobId);
    if (!currentJob || !currentJob.stalled || currentJob.refunded) return;
    currentJob.autoCancelled = true;
    const refunded = refundPrintJob(jobId, "Print refunded: no action taken after the paper-size warning");
    stalledJobTimers.delete(jobId);
    if (refunded === null) return;
    if (currentJob.alertId) resolvePrinterAlert(currentJob.alertId, "System Kiosk", refunded);
    cleanupPrintFiles(jobId);
    logSystem("PRINT_STALL_AUTO_REFUNDED", `session=${currentJob.sessionId}; job=${jobId}; ${refunded} credits refunded`);
  }, 60_000);
  timeout.unref();
  stalledJobTimers.set(jobId, timeout);
}

function refundPrintJob(jobId: string, reason: string): number | null {
  const job = printJobs.get(jobId);
  if (!job || job.refunded) return null;

  if (job.isGuest) {
    db.prepare(`UPDATE ${job.logTable} SET status = 'refunded', refunded_at = datetime('now') WHERE job_id = ?`)
      .run(jobId);
    if (!job.deferredCharge) {
      if (!isGuestActive()) startGuestSession();
      addGuestCredit(job.totalCost);
      db.prepare("INSERT INTO transactions (rfid, type, size, credits) VALUES (?, 'adjust', ?, ?)")
        .run(job.rfid, reason, job.totalCost);
    }
    job.refunded = true;
    activeCreditClaims.delete(job.creditClaimKey);
    logSystem("PRINT_CREDIT_HOLD_RELEASED", `session=${job.sessionId}; holdId=${job.holdId}; amount=${job.totalCost}; guest=${job.isGuest}; reason=${reason}`);
    return job.deferredCharge ? 0 : job.totalCost;
  } else {
    const restored = db.transaction(() => {
      const result = restoreRfidCredits(db, job.rfid, "print", String(job.logId), !job.deferredCharge);
      db.prepare(`UPDATE ${job.logTable} SET status = 'refunded', refunded_at = datetime('now') WHERE job_id = ?`)
        .run(jobId);
      if (!job.deferredCharge) {
        db.prepare("INSERT INTO transactions (rfid, type, size, credits) VALUES (?, 'adjust', ?, ?)")
          .run(job.rfid, reason, result.returned);
      }
      return job.deferredCharge ? 0 : result.returned;
    })();
    job.refunded = true;
    activeCreditClaims.delete(job.creditClaimKey);
    logSystem("PRINT_CREDIT_HOLD_RELEASED", `session=${job.sessionId}; holdId=${job.holdId}; amount=${job.totalCost}; returned=${restored}; reason=${reason}`);
    return restored;
  }
}

export async function refundTrackedPrintJob(jobId: string, reason: string): Promise<number | null> {
  const job = printJobs.get(jobId);
  if (!job || job.refunded) return null;
  const state = await getCupsJobState(jobId);
  if (state.state === "completed") return null;
  await new Promise<void>((resolve, reject) => {
    execFile("cancel", [jobId], error => error ? reject(error) : resolve());
  });
  cancelledJobs.add(jobId);
  return refundPrintJob(jobId, reason);
}

export async function resumeTrackedPrintJob(jobId: string): Promise<{
  success: boolean;
  error?: string;
  errorCode?: string;
  alert?: unknown;
  jobId?: string;
}> {
  const job = printJobs.get(jobId);
  if (!job || job.refunded || !job.alertId) return { success: false, error: "No held job is available." };
  if (job.stalled) return { success: false, error: "This canceled job must be resubmitted through the kiosk." };
  if (job.retries >= 1) return { success: false, error: "This job has already been retried once." };
  try {
    const [printerReasons, jobState] = await Promise.all([
      getCupsPrinterReasons(),
      getCupsJobState(jobId),
    ]);
    if (classifyPrinterProblem(`${printerReasons} ${jobState.reasons}`)) {
      return { success: false, error: "Printer still reports an active paper or hardware issue." };
    }
    await recoverPrinterQueue();
    const readiness = await printerReady();
    if (!readiness.ok) {
      execFile("cupsdisable", ["-r", "Bottle2Print printer is not ready", PRINTER_NAME], error => {
        if (error) logSystem("PRINTER_QUEUE_HOLD_FAILED", `Could not re-hold printer queue after failed retry: ${error.message}`);
      });
      return { success: false, error: "Printer is not ready yet. " + readiness.reason };
    }
    job.retries += 1;
    job.alertId = null;
    resolvePrinterAlertsForJob(jobId, "Admin");
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not resume the held job." };
  }
}

interface RetryPrintSettings {
  paperSize: PaperSize;
  layout: Layout;
  colorMode: "bw" | "color";
  selectedPages: number[];
  copies: number;
  totalCost: number;
}

async function cancelJobBeforeResubmit(jobId: string): Promise<void> {
  const queueOutput = await new Promise<string>((resolve, reject) => {
    execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(String(stderr || error.message)));
      resolve(String(stdout || ""));
    });
  });
  const isQueued = containsCupsJob(queueOutput, jobId);
  if (!isQueued) {
    if (cancelledJobs.has(jobId)) return;
    const state = await getCupsJobState(jobId);
    if (state.state === "completed") {
      throw new Error("The previous CUPS job already completed; refusing to create a duplicate print.");
    }
    if (state.state === "canceled" || state.state === "aborted") return;
    if (state.state === "unknown") {
      throw new Error("Could not verify that the previous CUPS job is stopped; retry is paused to prevent a duplicate.");
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      execFile("cancel", [jobId], { timeout: 10000 }, error => error ? reject(error) : resolve());
    });
  } catch (error) {
    const afterCancel = await new Promise<string>((resolve, reject) => {
      execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (statError, stdout, stderr) => {
        if (statError) return reject(new Error(String(stderr || statError.message)));
        resolve(String(stdout || ""));
      });
    });
    if (containsCupsJob(afterCancel, jobId)) {
      throw new Error(`Could not cancel previous CUPS job ${jobId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const afterStop = await new Promise<string>((resolve, reject) => {
    execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(String(stderr || error.message)));
      resolve(String(stdout || ""));
    });
  });
  if (containsCupsJob(afterStop, jobId)) {
    throw new Error(`Previous CUPS job ${jobId} is still queued; refusing to submit a duplicate.`);
  }
  const finalState = await getCupsJobState(jobId);
  if (finalState.state === "completed") {
    throw new Error("The previous CUPS job completed while being canceled; refusing to create a duplicate print.");
  }
  if (finalState.state !== "canceled" && finalState.state !== "aborted") {
    throw new Error("CUPS has not confirmed that the previous job stopped; retry is paused to prevent a duplicate.");
  }
}

async function retryStalledPrintJob(
  jobId: string,
  settings?: RetryPrintSettings,
): Promise<{ success: boolean; error?: string; errorCode?: string; alert?: unknown; jobId?: string }> {
  const job = printJobs.get(jobId);
  if (!job || job.refunded || (!job.stalled && !job.alertId)) {
    return { success: false, error: "No held print is available to retry." };
  }
  if (retryingStalledJobs.has(jobId)) return { success: false, error: "A retry is already being submitted." };
  retryingStalledJobs.add(jobId);
  clearStallRefundTimer(jobId);
  let retrySubmitted = false;

  try {
    const initialStatus = await getPrinterAvailability(true);
    const initialOutcome = classifyPrinterOutcome(initialStatus.rawOutput, initialStatus.offline);
    if (initialOutcome === "NO_PAPER") {
      const alert = createAlertForJob("NO_PAPER", job, jobId);
      job.alertId = alert.id;
      job.probableMismatch = false;
      return {
        success: false,
        error: "Out of paper. Load paper, then tap Retry. Your credits are safe.",
        errorCode: "PAPER_FAULT",
        alert,
      };
    }
    if (initialOutcome === "OFFLINE") {
      return {
        success: false,
        error: "Printer offline. Check power and USB before retrying.",
        errorCode: "PRINTER_OFFLINE",
      };
    }

    await cancelJobBeforeResubmit(jobId);
    await recoverPrinterQueue();
    const readiness = await printerReady();
    const retryOutcome = classifyPrinterOutcome(readiness.rawOutput, readiness.offline);
    if (retryOutcome === "NO_PAPER") {
      const alert = createAlertForJob("NO_PAPER", job, jobId);
      job.alertId = alert.id;
      job.probableMismatch = false;
      return {
        success: false,
        error: "Out of paper. Load paper, then tap Retry. Your credits are safe.",
        errorCode: "PAPER_FAULT",
        alert,
      };
    }
    if (retryOutcome === "OFFLINE" || !readiness.ok) {
      return { success: false, error: `Printer is not ready yet. ${readiness.reason}`, errorCode: "PRINTER_OFFLINE" };
    }
    const next = settings ?? {
      paperSize: job.paperSize,
      layout: job.layout,
      colorMode: job.colorMode,
      selectedPages: job.selectedPages,
      copies: job.copies,
      totalCost: job.totalCost,
    };

    if (next.totalCost !== job.totalCost) {
      if (job.isGuest) {
        if (getGuestCredits() < next.totalCost) {
          return { success: false, error: `Not enough credits for the updated print. Need ${next.totalCost} credits.` };
        }
      } else {
        try {
          db.transaction(() => {
            restoreRfidCredits(db, job.rfid, "print", String(job.logId), false);
            consumeRfidCredits(db, job.rfid, next.totalCost, "print", String(job.logId), "reserved");
          })();
        } catch {
          return { success: false, error: "Not enough available credits for the updated print. Your existing hold is unchanged." };
        }
      }
    }

    job.paperSize = next.paperSize;
    job.layout = next.layout;
    job.colorMode = next.colorMode;
    job.selectedPages = next.selectedPages;
    job.pages = next.selectedPages.length;
    job.copies = next.copies;
    job.totalCost = next.totalCost;
    job.cupsArgs = buildCupsArgs(
      job.pdfPath,
      job.paperSize,
      job.colorMode,
      job.layout,
      job.copies,
      job.selectedPages.length < (getSession(job.sessionId)?.pageCount ?? job.pages)
        ? job.selectedPages
        : [],
    );
    db.prepare(`UPDATE ${job.logTable} SET pages = ?, copies = ?, color_mode = ?, status = 'stalled' WHERE id = ?`)
      .run(job.pages, job.copies, job.colorMode, job.logId);
    logSystem("PRINT_CREDIT_HOLD_REUSED", `session=${job.sessionId}; holdId=${job.holdId}; amount=${job.totalCost}; previous_job=${jobId}`);

    logLpCommand(jobId, job.cupsArgs);
    void getCupsPrinterReasons().then(reasons => {
      logSystem("PRINTER_RAW_REASON_SAMPLE", `job=${jobId}; at=0s; lpstat=${JSON.stringify(reasons)}`);
    }).catch(() => {});
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
      execFile("lp", job.cupsArgs, { timeout: 120000 }, (error, output, stderr) => {
        if (error) return reject(new Error(String(stderr || error.message)));
        resolve({ stdout: String(output) });
      });
    });
    const newJobId = (stdout.match(/request id is (\S+)/) ?? [])[1];
    if (!newJobId || !/^[A-Za-z0-9_.-]+$/.test(newJobId)) {
      return { success: false, error: "CUPS accepted the retry but did not return a usable job ID. Check the printer before trying again." };
    }

    try {
      db.prepare(`UPDATE ${job.logTable} SET job_id = ?, status = 'queued', refunded_at = NULL, completed_at = NULL WHERE id = ?`)
        .run(newJobId, job.logId);
    } catch (error) {
      execFile("cancel", [newJobId], cancelError => {
        if (cancelError) logSystem("PRINT_RETRY_CANCEL_FAILED", `Could not cancel untracked retry ${newJobId}: ${cancelError.message}`);
      });
      throw error;
    }

    clearStallRefundTimer(jobId);
    cancelledJobs.add(jobId);
    printJobs.delete(jobId);
    if (job.alertId) resolvePrinterAlert(job.alertId, "Kiosk Retry");
    job.stalled = false;
    job.probableMismatch = false;
    job.alertId = null;
    job.retries += 1;
    printJobs.set(newJobId, job);
    cancelledJobs.delete(newJobId);
    retrySubmitted = true;
    logSystem("PRINT_STALL_RETRIED", `session=${job.sessionId}; holdId=${job.holdId}; previous_job=${jobId}; new_job=${newJobId}; paper=${job.paperSize}`);
    watchJob(newJobId);
    return { success: true, jobId: newJobId };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not resubmit the print job." };
  } finally {
    retryingStalledJobs.delete(jobId);
    if (!retrySubmitted && job.stalled && !job.refunded) armStallRefundTimer(jobId);
  }
}

router.post("/api/print/cancel/:jobId", async (req, res) => {
  const jobId = req.params.jobId;
  const keepFile = req.body?.keepFile === true;
  if (!/^[A-Za-z0-9_.-]+$/.test(jobId)) return res.status(400).json({ error: "Invalid job." });

  const job = printJobs.get(jobId);
  if (!job || job.refunded) return res.status(409).json({ error: "Job already finished" });

  if (job.stalled) {
    clearStallRefundTimer(jobId);
    try {
      await cancelJobBeforeResubmit(jobId);
    } catch (error) {
      armStallRefundTimer(jobId);
      return res.status(409).json({ error: error instanceof Error ? error.message : "Could not safely cancel the print." });
    }
    const refunded = refundPrintJob(jobId, "Print refunded: cancelled by user");
    if (refunded === null) return res.status(409).json({ error: "Job already finished" });
    if (job.alertId) resolvePrinterAlert(job.alertId, "Kiosk User", refunded);
    logSystem("PRINT_CANCELLED", `session=${job.sessionId}; job=${jobId}; ${refunded} credits refunded`);
    if (!keepFile) cleanupPrintFiles(jobId);
    return res.json({ success: true, refunded });
  }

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
      if (!keepFile) cleanupPrintFiles(jobId);
      res.json({ success: true, refunded });
    });
  });
});

router.post("/api/print/prepare-change/:jobId", async (req, res) => {
  const { jobId } = req.params;
  const job = printJobs.get(jobId);
  if (!job || job.refunded || (!job.stalled && !job.alertId)) {
    return res.status(409).json({ error: "No active print hold is available to change." });
  }
  if (job.stalled) return res.json({ success: true, holdId: job.holdId });
  if (retryingStalledJobs.has(jobId)) {
    return res.status(409).json({ error: "A print action is already being processed." });
  }

  retryingStalledJobs.add(jobId);
  try {
    await cancelJobBeforeResubmit(jobId);
    cancelledJobs.add(jobId);
    job.stalled = true;
    armStallRefundTimer(jobId);
    try {
      db.prepare(`UPDATE ${job.logTable} SET status = 'stalled' WHERE id = ?`).run(job.logId);
    } catch (error) {
      logSystem("PRINT_HOLD_STATUS_UPDATE_FAILED", `session=${job.sessionId}; holdId=${job.holdId}; job=${jobId}; error=${String(error)}`);
      return res.status(500).json({ error: "The print was stopped, but its hold status could not be saved. You can still retry or cancel." });
    }
    logSystem("PRINT_CREDIT_HOLD_REUSED", `session=${job.sessionId}; holdId=${job.holdId}; amount=${job.totalCost}; action=change-paper; job=${jobId}`);
    res.json({ success: true, holdId: job.holdId });
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : "Could not safely stop the previous print job." });
  } finally {
    retryingStalledJobs.delete(jobId);
  }
});

router.post("/api/print/retry/:jobId", async (req, res) => {
  const job = printJobs.get(req.params.jobId);
  let settings: RetryPrintSettings | undefined;
  if (job && (job.stalled || job.alertId) && req.body && Object.keys(req.body).length > 0) {
    const body = req.body as Record<string, unknown>;
    const paperSize = body.paperSize ?? job.paperSize;
    if (!isPaperSize(paperSize)) {
      return res.status(400).json({ error: "Paper size must be A4, Letter, or Long.", errorCode: "INVALID_PAPER_SIZE" });
    }
    const colorMode: "bw" | "color" = body.colorMode === "color" ? "color" : "bw";
    const layout = sanitizeLayout(body.layout);
    const copies = body.copies === undefined ? job.copies : Number(body.copies);
    const maxCopiesPerJob = getMaxCopiesPerJob();
    if (!Number.isSafeInteger(copies) || copies < 1 || copies > maxCopiesPerJob) {
      return res.status(400).json({ error: `Copies must be a whole number from 1 to ${maxCopiesPerJob}.`, errorCode: "INVALID_COPIES" });
    }
    const range = String(body.pageRange ?? "all").trim();
    const totalPages = getSession(job.sessionId)?.pageCount ?? job.pages;
    const selectedPages = range === "all" || range === ""
      ? Array.from({ length: totalPages }, (_, index) => index + 1)
      : parsePageRange(range, totalPages);
    if (!selectedPages) return res.status(400).json({ error: `Invalid page range. This document has ${totalPages} page(s).` });

    const pricing = getPrintPricing();
    const expectedPricing = body.pricing as { bwCreditsPerPage?: unknown; colorCreditsPerPage?: unknown } | undefined;
    if (
      expectedPricing &&
      (expectedPricing.bwCreditsPerPage !== pricing.bwCreditsPerPage ||
        expectedPricing.colorCreditsPerPage !== pricing.colorCreditsPerPage)
    ) {
      return res.status(409).json({
        error: "Print pricing changed. Please review the updated total before continuing.",
        pricing,
      });
    }
    settings = {
      paperSize,
      layout,
      colorMode,
      selectedPages,
      copies,
      totalCost: calculatePrintCredits(selectedPages.length * copies, colorMode, pricing),
    };
  }

  const result = job?.stalled || (job?.alertId && settings)
    ? await retryStalledPrintJob(req.params.jobId, settings)
    : await resumeTrackedPrintJob(req.params.jobId);
  if (!result.success) {
    return res.status(409).json({
      error: result.error,
      errorCode: result.errorCode,
      alert: result.alert,
    });
  }
  res.json({
    success: true,
    jobId: result.jobId,
    holdId: job?.holdId,
    creditsPending: job?.totalCost,
    pagesPrinted: job?.pages,
    copies: job?.copies,
    colorMode: job?.colorMode,
    paperSize: job?.paperSize,
    layout: job?.layout,
  });
});

router.get("/api/debug/holds/:sessionId", (req, res) => {
  const expectedToken = process.env.PRINT_HOLD_DEBUG_TOKEN;
  if (!expectedToken) return res.status(404).json({ error: "Hold diagnostics are disabled." });
  const suppliedToken = req.header("x-debug-token") ?? "";
  const expectedBuffer = Buffer.from(expectedToken);
  const suppliedBuffer = Buffer.from(suppliedToken);
  if (
    suppliedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(suppliedBuffer, expectedBuffer)
  ) return res.status(403).json({ error: "Invalid debug token." });

  const sessionId = req.params.sessionId;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    return res.status(400).json({ error: "Invalid session ID." });
  }
  const sessionJobs = Array.from(printJobs.entries())
    .filter(([, job]) => job.sessionId === sessionId)
    .map(([jobId, job]) => {
      const reserved = job.isGuest
        ? 0
        : (db.prepare(`
            SELECT COALESCE(SUM(credits), 0) AS credits
            FROM rfid_credit_allocations
            WHERE rfid = ? AND reference_type = 'print'
              AND reference_id = ? AND status = 'reserved'
          `).get(job.rfid, String(job.logId)) as { credits: number }).credits;
      return {
        sessionId: job.sessionId,
        holdId: job.holdId,
        jobId,
        status: job.refunded ? "released" : job.stalled ? "stalled" : "active",
        amount: job.totalCost,
        reservedCredits: reserved,
        guestDeferredCharge: job.isGuest && job.deferredCharge,
        refunded: job.refunded,
      };
    });
  res.json({ sessionId, holds: sessionJobs });
});

router.get("/api/print/pricing", (_req, res) => {
  res.json(getPrintPricing());
});

router.get("/api/print/status", (_req, res) => {
  const alerts = getOpenPrinterAlerts();
  const blockingAlert = alerts.find(alert =>
    alert.type === "NO_PAPER" || alert.type === "PAPER_JAM" || alert.type === "PRINTER_OFFLINE",
  );
  res.json({
    printingAvailable: !blockingAlert && !isDisabled("print"),
    reason: blockingAlert?.message ?? (isDisabled("print") ? disabledMessage("print") : null),
    alerts,
  });
});

// If a queued job is still waiting after limitMs, cancel it and run onStuck
function markPrintJobCompleted(jobId: string) {
  const job = printJobs.get(jobId);
  if (!job || job.refunded) return;
  if (!job.charged) {
    job.charged = true;
    let guestDeducted = false;
    try {
      const jobDetails = `${job.fileName} · ${job.pages} page(s) × ${job.copies} cop${job.copies === 1 ? "y" : "ies"}, ${job.colorMode}`;
      if (job.isGuest) {
        if (!tryDeductGuestCredits(job.totalCost)) {
          job.chargeFailed = true;
          logSystem("PRINT_CHARGE_FAILED", `Completed guest job ${jobId} could not be charged; expected ${job.totalCost} credits.`);
        } else {
          guestDeducted = true;
          job.chargeFailed = false;
          db.transaction(() => {
            db.prepare(`UPDATE ${job.logTable} SET credits_charged = ? WHERE id = ?`).run(job.totalCost, job.logId);
            db.prepare("INSERT INTO transactions (rfid, type, size, file_name, pages, copies, credits) VALUES (?, 'print', ?, ?, ?, ?, ?)")
              .run("GUEST", jobDetails, job.fileName, job.pages, job.copies, job.totalCost);
          })();
          if (getGuestCredits() <= 0) endGuestSession();
        }
      } else {
        const charged = db.transaction(() => {
          const result = db.prepare("UPDATE users SET credits = credits - ? WHERE rfid = ? AND credits >= ?")
            .run(job.totalCost, job.rfid, job.totalCost);
          if (result.changes !== 1) return false;
          commitRfidCreditReservation(db, job.rfid, "print", String(job.logId));
          db.prepare(`UPDATE ${job.logTable} SET credits_charged = ? WHERE id = ?`).run(job.totalCost, job.logId);
          db.prepare("INSERT INTO transactions (rfid, type, size, file_name, pages, copies, credits) VALUES (?, 'print', ?, ?, ?, ?, ?)")
            .run(job.rfid, jobDetails, job.fileName, job.pages, job.copies, job.totalCost);
          return true;
        })();
        if (!charged) {
          job.chargeFailed = true;
          restoreRfidCredits(db, job.rfid, "print", String(job.logId), false);
          logSystem("PRINT_CHARGE_FAILED", `Completed RFID job ${jobId} could not be charged; expected ${job.totalCost} credits.`);
        } else {
          job.chargeFailed = false;
        }
      }
    } catch (error) {
      job.chargeFailed = true;
      if (guestDeducted) addGuestCredit(job.totalCost);
      if (!job.isGuest) {
        try {
          restoreRfidCredits(db, job.rfid, "print", String(job.logId), false);
        } catch (restoreError) {
          logSystem("PRINT_CREDIT_RESERVATION_RESTORE_FAILED", `${jobId}: ${String(restoreError)}`);
        }
      }
      logSystem("PRINT_CHARGE_FAILED", `Completed job ${jobId} could not be charged: ${String(error)}`);
    }
  }
  recordSuccessfulPrintUsage(job.logTable, job.logId);
  logSystem(
    job.chargeFailed ? "PRINT_CREDIT_HOLD_RELEASED" : "PRINT_CREDIT_HOLD_COMMITTED",
    `session=${job.sessionId}; holdId=${job.holdId}; amount=${job.totalCost}; job=${jobId}; chargeFailed=${job.chargeFailed}`,
  );
  activeCreditClaims.delete(job.creditClaimKey);
}

function containsCupsJob(output: string, jobId: string): boolean {
  return output.split(/\r?\n/).some(line => line.startsWith(`${jobId} `));
}

function getCupsJobState(jobId: string): Promise<{
  state: "pending" | "processing" | "held" | "completed" | "canceled" | "aborted" | "unknown";
  reasons: string;
  progress: { sheets: number | null; impressions: number | null; media: number | null };
}> {
  const cupsJobNumber = jobId.match(/-(\d+)$/)?.[1];
  if (!cupsJobNumber) return Promise.reject(new Error("CUPS returned an invalid job id."));
  const jobUri = `ipp://localhost/jobs/${cupsJobNumber}`;
  const testFile = path.join(__dirname, "..", "..", "cups", "get-job-state.test");
  return new Promise((resolve, reject) => {
    execFile("ipptool", ["-t", jobUri, testFile], { timeout: 10000 }, (error, stdout) => {
      if (error) return reject(error);
      const output = String(stdout);
      const stateMatch = output.match(/job-state\s+\(enum\)\s*=\s*(?:\d+\s*)?(?:\(([^)]+)\)|([a-z-]+))/i);
      const stateCode = Number(output.match(/job-state\s+\(enum\)\s*=\s*(\d+)/i)?.[1]);
      const rawState = (stateMatch?.[1] ?? stateMatch?.[2] ?? CUPS_JOB_STATE_BY_ENUM[stateCode] ?? "").toLowerCase();
      const state = rawState === "pending-held" || rawState === "processing-stopped" ? "held" : rawState;
      const reasons = output.match(/job-state-reasons\s+\(keyword\)\s*=\s*(.*)/i)?.[1]?.trim() ?? "";
      const readProgress = (name: string) => {
        const value = output.match(new RegExp(`${name}\\s+\\(integer\\)\\s*=\\s*(\\d+)`, "i"))?.[1];
        return value === undefined ? null : Number(value);
      };
      resolve({
        state: state === "pending" || state === "processing" || state === "held" ||
          state === "completed" || state === "canceled" || state === "aborted" ? state : "unknown",
        reasons,
        progress: {
          sheets: readProgress("job-media-sheets-completed"),
          impressions: readProgress("job-impressions-completed"),
          media: readProgress("job-media-progress"),
        },
      });
    });
  });
}

function getCupsPrinterReasons(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("lpstat", ["-l", "-p", PRINTER_NAME], { timeout: 5000 }, (error, output) => {
      if (error) return reject(error);
      const text = String(output || "");
      // lpstat differs by CUPS version: reasons may appear after "Alerts:",
      // "printer-state-reasons:", "printer-state-reasons=", or as a bare alert line.
      // Return the full raw output so the classifier can detect every supported form.
      resolve(text);
    });
  });
}

let recoveringPrinterAlert = false;
const printerRecoveryTimer = setInterval(async () => {
  if (recoveringPrinterAlert) return;
  recoveringPrinterAlert = true;
  try {
    const openAlerts = getOpenPrinterAlerts();
    if (openAlerts.length === 0) return;
    const reasons = [await getCupsPrinterReasons()];
    for (const alert of openAlerts) {
      if (!alert.job_id) continue;
      const state = await getCupsJobState(alert.job_id);
      if (
        (state.state === "pending" || state.state === "processing" || state.state === "held") &&
        classifyPrinterProblem(state.reasons)
      ) reasons.push(state.reasons);
    }
    if (reasons.some(reason => classifyPrinterProblem(reason))) return;
    if (openAlerts.some(alert => {
      if (alert.job_id && printJobs.get(alert.job_id)?.stalled) return true;
      try {
        return JSON.parse(alert.metadata).source === "stall-watchdog";
      } catch {
        return false;
      }
    })) return;
    await recoverPrinterQueue();
    const readiness = await printerReady();
    if (!readiness.ok) {
      execFile("cupsdisable", ["-r", "Bottle2Print printer is not ready", PRINTER_NAME], error => {
        if (error) logSystem("PRINTER_QUEUE_HOLD_FAILED", `Could not re-hold printer queue: ${error.message}`);
      });
      return;
    }
    resolveAllPrinterAlerts("System Kiosk");
    logSystem("PRINTER_ALERT_AUTO_RESOLVED", "Printer returned to ready state; open printer alerts were resolved.");
  } catch (error) {
    logSystem("PRINTER_ALERT_RECOVERY_FAILED", `Could not resume printer queue: ${String(error)}`);
  } finally {
    recoveringPrinterAlert = false;
  }
}, 2000);
printerRecoveryTimer.unref();

function cleanupPrintFiles(jobId: string) {
  const job = printJobs.get(jobId);
  if (!job) return;
  deleteSession(job.sessionId);
  for (const candidate of [job.filePath, job.pdfPath]) {
    if (candidate) fs.unlink(candidate, error => {
      if (error && error.code !== "ENOENT") console.error("Could not remove completed print file:", error);
    });
  }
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

function watchJob(jobId: string) {
  const started = Date.now();
  const stallTimeoutMs = getPrintStallTimeoutMs();
  let lastProgressAt = started;
  let lastState: string | null = null;
  let lastProgress = { sheets: -1, impressions: -1, media: -1 };
  let queueCheckFailureLogged = false;
  let missingFromQueueChecks = 0;
  let checkInProgress = false;
  const rawReasonSamples = new Set<number>();
  const timer = setInterval(() => {
    if (checkInProgress) return;
    checkInProgress = true;
    execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (statError, out) => {
      if (statError) {
        void getPrinterAvailability(true).then(availability => {
          if (availability.offline) {
            enterPrinterOffline(jobId, timer, availability.reason ?? statError.message);
          } else if (!queueCheckFailureLogged) {
            logSystem("PRINT_QUEUE_CHECK_FAILED", `Could not check printer queue for job ${jobId}: ${statError.message}`);
            queueCheckFailureLogged = true;
          }
        }).catch(error => {
          if (!queueCheckFailureLogged) {
            logSystem("PRINT_QUEUE_CHECK_FAILED", `Could not check printer queue for job ${jobId}: ${String(error)}`);
            queueCheckFailureLogged = true;
          }
        }).finally(() => {
          checkInProgress = false;
        });
        return;
      }
      queueCheckFailureLogged = false;
      const queued = containsCupsJob(String(out || ""), jobId);
      if (printJobs.get(jobId)?.isGuest) touchGuest();
      Promise.all([getCupsJobState(jobId), getPrinterAvailability(true)]).then(([jobState, availability]) => {
        const job = printJobs.get(jobId);
        if (!job || job.refunded || job.stalled) {
          clearInterval(timer);
          return;
        }
        const elapsedSeconds = Math.floor((Date.now() - started) / 5000) * 5;
        for (const sampleAt of [5, 15, 30]) {
          if (elapsedSeconds >= sampleAt && !rawReasonSamples.has(sampleAt)) {
            rawReasonSamples.add(sampleAt);
            logSystem("PRINTER_RAW_REASON_SAMPLE", `job=${jobId}; at=${sampleAt}s; lpstat=${JSON.stringify(availability.rawOutput)}; jobReasons=${JSON.stringify(jobState.reasons)}`);
          }
        }
        const printerOutcome = classifyPrinterOutcome(
          `${availability.rawOutput}\n${jobState.reasons}`,
          availability.offline,
        );
        if (printerOutcome === "NO_PAPER" && jobState.state !== "completed") {
          holdForPaperFault(jobId, timer, "NO_PAPER");
          return;
        }
        if (availability.offline && jobState.state !== "completed") {
          enterPrinterOffline(jobId, timer, availability.reason ?? "The printer queue or USB device is unavailable.");
          return;
        }
        const problem = classifyPrinterProblem(`${availability.rawOutput} ${jobState.reasons}`);
        if (problem && problem !== "WRONG_PAPER_SIZE" && job && !job.refunded && jobState.state !== "completed") {
          const previousAlert = getOpenPrinterAlert(jobId);
          const alert = previousAlert ?? createAlertForJob(problem, job, jobId);
          if (alert.job_id === jobId) job.alertId = alert.id;
          if (!previousAlert && alert.job_id === jobId) {
            execFile("cupsdisable", ["-r", `Bottle2Print ${problem}`, PRINTER_NAME], error => {
              if (!error) return;
              logSystem("PRINTER_QUEUE_HOLD_FAILED", `Could not hold queue for ${problem}: ${error.message}; cancelling affected job.`);
              execFile("cancel", [jobId], cancelError => {
                if (cancelError) {
                  logSystem("PRINTER_JOB_CANCEL_FAILED", `Could not stop job ${jobId} after hold failure: ${cancelError.message}`);
                  return;
                }
                cancelledJobs.add(jobId);
                refundPrintJob(jobId, `Print refunded: could not hold printer after ${problem}`);
              });
            });
          }
        }

        if (!queued) {
          if (jobState.state === "completed") {
            clearInterval(timer);
            markPrintJobCompleted(jobId);
            cleanupPrintFiles(jobId);
          } else if (jobState.state === "canceled" || jobState.state === "aborted") {
            clearInterval(timer);
            if (jobState.state === "canceled") cancelledJobs.add(jobId);
            refundUnconfirmedJob(jobId, `Print refunded: CUPS reported the job ${jobState.state}`);
          } else {
            missingFromQueueChecks++;
            if (missingFromQueueChecks >= 3) {
              clearInterval(timer);
              refundUnconfirmedJob(jobId, "Print refunded: CUPS did not confirm job completion");
            }
          }
        } else {
          missingFromQueueChecks = 0;
          const progressIncreased =
            (jobState.progress.sheets !== null && jobState.progress.sheets > lastProgress.sheets) ||
            (jobState.progress.impressions !== null && jobState.progress.impressions > lastProgress.impressions) ||
            (jobState.progress.media !== null && jobState.progress.media > lastProgress.media);
          const enteredProcessing = jobState.state === "processing" && lastState !== "processing";
          if (enteredProcessing || progressIncreased) lastProgressAt = Date.now();
          lastProgress = {
            sheets: jobState.progress.sheets ?? lastProgress.sheets,
            impressions: jobState.progress.impressions ?? lastProgress.impressions,
            media: jobState.progress.media ?? lastProgress.media,
          };
          lastState = jobState.state;

          if (Date.now() - lastProgressAt >= stallTimeoutMs &&
              classifyPrinterOutcome(`${availability.rawOutput}\n${jobState.reasons}`, availability.offline, true) === "PAPER_MISMATCH") {
            enterPaperMismatch(jobId, timer, "No CUPS printing progress was reported before the stall timeout.");
          }
        }
      }).catch(error => {
        if (!queueCheckFailureLogged) {
          logSystem("PRINT_QUEUE_CHECK_FAILED", `Could not confirm printer/job state for ${jobId}: ${String(error)}`);
          queueCheckFailureLogged = true;
        }
      }).finally(() => {
        checkInProgress = false;
      });
    });
  }, 2000);
}

function enterPaperMismatch(
  jobId: string,
  watcher: NodeJS.Timeout,
  reason: string,
  source: "cups" | "stall-watchdog" = "stall-watchdog",
): void {
  clearInterval(watcher);
  const job = printJobs.get(jobId);
  if (!job || job.refunded || job.stalled) return;

  const recordMismatch = () => {
    job.stalled = true;
    job.probableMismatch = source === "stall-watchdog";
    cancelledJobs.add(jobId);
    const alert = getOpenPrinterAlert(jobId) ?? createPrinterAlert("WRONG_PAPER_SIZE", {
      jobId,
      sessionId: job.sessionId,
      source,
      userId: job.isGuest ? `guest:${job.sessionId}` : job.rfid,
      fileName: job.fileName,
      paperSize: job.paperSize,
      pages: job.pages,
      copies: job.copies,
    });
    if (alert.job_id === jobId) job.alertId = alert.id;
    logSystem("PRINT_STALL_DETECTED", `session=${job.sessionId}; job=${jobId}; paper=${job.paperSize}; reason=${reason}`);
    armStallRefundTimer(jobId);
  };

  execFile("cancel", [jobId], cancelError => {
    if (!cancelError) {
      recordMismatch();
      return;
    }

    logSystem("PRINT_STALL_CANCEL_FAILED", `Could not cancel job ${jobId}: ${cancelError.message}; checking completion and disabling the queue as a safety hold.`);
    void getCupsJobState(jobId).then(jobState => {
      if (jobState.state === "completed") {
        markPrintJobCompleted(jobId);
        cleanupPrintFiles(jobId);
        return;
      }
      execFile("cupsdisable", ["-r", "Bottle2Print paper-size check", PRINTER_NAME], disableError => {
        if (disableError) logSystem("PRINTER_QUEUE_HOLD_FAILED", `Could not hold queue after a stalled job: ${disableError.message}`);
      });
      recordMismatch();
    }).catch(error => {
      logSystem("PRINT_STALL_STATE_CHECK_FAILED", `Could not confirm job ${jobId} after cancel failed: ${String(error)}`);
      execFile("cupsdisable", ["-r", "Bottle2Print paper-size check", PRINTER_NAME], disableError => {
        if (disableError) logSystem("PRINTER_QUEUE_HOLD_FAILED", `Could not hold queue after a stalled job: ${disableError.message}`);
      });
      recordMismatch();
    });
  });
}

function holdForPaperFault(
  jobId: string,
  watcher: NodeJS.Timeout,
  type: "NO_PAPER" | "PAPER_JAM",
): void {
  clearInterval(watcher);
  if (holdingPrinterJobs.has(jobId)) return;
  const job = printJobs.get(jobId);
  if (!job || job.refunded || job.stalled) return;
  holdingPrinterJobs.add(jobId);

  const hold = () => {
    job.stalled = true;
    job.probableMismatch = false;
    cancelledJobs.add(jobId);
    try {
      db.prepare(`UPDATE ${job.logTable} SET status = 'stalled' WHERE id = ?`).run(job.logId);
    } catch (error) {
      logSystem("PRINT_PAPER_FAULT_STATUS_UPDATE_FAILED", `session=${job.sessionId}; job=${jobId}; error=${String(error)}`);
    }
    const previousAlert = getOpenPrinterAlert(jobId);
    const alert = previousAlert?.type === type ? previousAlert : createAlertForJob(type, job, jobId);
    if (alert.job_id === jobId) job.alertId = alert.id;
    armStallRefundTimer(jobId);
    logSystem("PRINT_PAPER_FAULT_HELD", `session=${job.sessionId}; job=${jobId}; type=${type}; holdId=${job.holdId}; amount=${job.totalCost}`);
  };

  execFile("cancel", [jobId], { timeout: 10000 }, cancelError => {
    if (!cancelError) {
      hold();
      holdingPrinterJobs.delete(jobId);
      return;
    }

    void getCupsJobState(jobId).then(jobState => {
      if (jobState.state === "completed") {
        markPrintJobCompleted(jobId);
        cleanupPrintFiles(jobId);
        return;
      }
      execFile("cupsdisable", ["-r", `Bottle2Print ${type}`, PRINTER_NAME], disableError => {
        if (disableError) {
          logSystem("PRINTER_QUEUE_HOLD_FAILED", `Could not hold queue for ${type}: ${disableError.message}`);
          holdingPrinterJobs.delete(jobId);
          return;
        }
        hold();
        holdingPrinterJobs.delete(jobId);
      });
    }).catch(error => {
      logSystem("PRINT_PAPER_FAULT_STATE_CHECK_FAILED", `Could not verify job ${jobId} after cancel failed: ${String(error)}`);
      holdingPrinterJobs.delete(jobId);
    });
  });
}

function enterPrinterOffline(jobId: string, watcher: NodeJS.Timeout, reason: string): void {
  clearInterval(watcher);
  const job = printJobs.get(jobId);
  if (!job || job.refunded || job.stalled) return;

  const holdJob = () => {
    job.stalled = true;
    job.probableMismatch = false;
    cancelledJobs.add(jobId);
    const alert = getOpenPrinterAlert(jobId) ?? createAlertForJob("PRINTER_OFFLINE", job, jobId);
    if (alert.job_id === jobId) job.alertId = alert.id;
    armStallRefundTimer(jobId);
    logSystem("PRINTER_OFFLINE_PRINT_HELD", `session=${job.sessionId}; job=${jobId}; reason=${reason}`);
  };

  execFile("cancel", [jobId], { timeout: 10000 }, cancelError => {
    if (!cancelError) {
      holdJob();
      return;
    }
    void getCupsJobState(jobId).then(jobState => {
      if (jobState.state === "completed") {
        markPrintJobCompleted(jobId);
        cleanupPrintFiles(jobId);
        return;
      }
      execFile("cupsdisable", ["-r", "Bottle2Print printer offline", PRINTER_NAME], disableError => {
        if (disableError) {
          logSystem("PRINTER_QUEUE_HOLD_FAILED", `Could not hold queue after offline detection: ${disableError.message}`);
          return;
        }
        holdJob();
      });
    }).catch(error => {
      logSystem("PRINTER_OFFLINE_JOB_STATE_FAILED", `Could not verify job ${jobId} after cancel failed: ${String(error)}`);
    });
  });
}

router.get("/api/print/job/:jobId", async (req, res) => {
  const jobId = req.params.jobId;
  if (!/^[A-Za-z0-9_.-]+$/.test(jobId)) return res.status(400).json({ error: "Invalid job." });
  const trackedJob = printJobs.get(jobId);
  if (trackedJob?.refunded) {
    return res.json({
      state: cancelledJobs.has(jobId) ? "cancelled" : "failed",
      creditsRefunded: true,
      autoCancelled: trackedJob.autoCancelled ?? false,
    });
  }
  if (trackedJob?.stalled) {
    let alert = getOpenPrinterAlert(jobId);
    try {
      const currentStatus = await getPrinterAvailability(true);
      const outcome = classifyPrinterOutcome(currentStatus.rawOutput, currentStatus.offline);
      if (outcome === "NO_PAPER" && alert?.type !== "NO_PAPER") {
        alert = createAlertForJob("NO_PAPER", trackedJob, jobId);
        trackedJob.alertId = alert.id;
        trackedJob.probableMismatch = false;
      } else if (outcome === "OFFLINE" && alert?.type !== "NO_PAPER" && alert?.type !== "PRINTER_OFFLINE") {
        alert = createAlertForJob("PRINTER_OFFLINE", trackedJob, jobId);
        trackedJob.alertId = alert.id;
        trackedJob.probableMismatch = false;
      }
    } catch (error) {
      logSystem("PRINT_STALLED_PAPER_FAULT_CHECK_FAILED", `session=${trackedJob.sessionId}; job=${jobId}; error=${String(error)}`);
    }
    if (alert) {
      return res.json({
        state: "attention",
        reason: alert.message,
        alert,
        probableMismatch: trackedJob.probableMismatch,
        paperSize: trackedJob.paperSize,
        sessionId: trackedJob.sessionId,
      });
    }
  }
  if (trackedJob) {
    const log = db.prepare(`SELECT status, credits_charged FROM ${trackedJob.logTable} WHERE id = ?`).get(trackedJob.logId) as
      { status: string; credits_charged: number } | undefined;
    if (log?.status === "completed") return res.json({
      state: "done",
      creditsCharged: log.credits_charged,
      chargeFailed: trackedJob.chargeFailed,
    });
    if (log?.status === "refunded" || log?.status === "failed") {
      return res.json({ state: cancelledJobs.has(jobId) ? "cancelled" : "failed", creditsRefunded: true });
    }
  }
  execFile("lpstat", ["-W", "not-completed", "-o", PRINTER_NAME], { timeout: 5000 }, (_e, out) => {
    const queued = containsCupsJob(String(out || ""), jobId);
    if (!queued) {
      if (cancelledJobs.has(jobId)) return res.json({ state: "cancelled", creditsRefunded: true });
      return getCupsJobState(jobId).then(jobState => {
        if (jobState.state === "completed") {
          markPrintJobCompleted(jobId);
          cleanupPrintFiles(jobId);
          const chargedLog = trackedJob
            ? db.prepare(`SELECT credits_charged FROM ${trackedJob.logTable} WHERE id = ?`).get(trackedJob.logId) as { credits_charged: number } | undefined
            : undefined;
          return res.json({
            state: "done",
            creditsCharged: chargedLog?.credits_charged ?? 0,
            chargeFailed: trackedJob?.chargeFailed ?? false,
          });
        }
        if (jobState.state === "canceled") {
          cancelledJobs.add(jobId);
          refundUnconfirmedJob(jobId, "Print refunded: CUPS reported the job canceled");
          return res.json({ state: "cancelled", creditsRefunded: true });
        }
        if (jobState.state === "aborted") {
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
      const activeAlert = getOpenPrinterAlert(jobId);
      const problem = classifyPrinterProblem(alerts);
      if (activeAlert || problem) {
        return res.json({
          state: "attention",
          reason: activeAlert?.message ?? "The printer needs attention: " + alerts.trim() + ".",
          alert: activeAlert,
        });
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
  const activePrinterAlert = getOpenPrinterAlerts().find(alert =>
    alert.type === "NO_PAPER" || alert.type === "PAPER_JAM" || alert.type === "PRINTER_OFFLINE",
  );
  if (activePrinterAlert) {
    return res.status(503).json({
      error: "Printing is temporarily unavailable while the printer needs attention. No credits have been deducted.",
      errorCode: "PRINTER_ALERT_OPEN",
      alert: activePrinterAlert,
    });
  }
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

  let printer: Awaited<ReturnType<typeof printerReady>>;
  try {
    printer = await printerReady();
  } catch (error) {
    releasePrintClaim();
    console.error("Could not check printer readiness:", error);
    return res.status(503).json({ error: "Could not check printer readiness. No credits have been deducted; check the printer connection and try again." });
  }
  if (!printer.ok) {
    if (printer.outcome === "NO_PAPER") {
      releasePrintClaim();
      return res.status(409).json({
        error: `Please load your own ${paperSize} paper, then tap Retry. Your credits are safe.`,
        errorCode: "PAPER_FAULT",
        alert: {
          id: -1,
          type: "NO_PAPER",
          message: `Please load your own ${paperSize} paper, then tap Retry. Your credits are safe.`,
          created_at: new Date().toISOString(),
          job_id: null,
        },
      });
    }
    releasePrintClaim();
    logSystem("PRINTER_NOT_READY", `${printer.reason} (${isGuest ? "Guest" : "RFID " + rfid})`);
    return res.status(503).json({ error: "Printer not ready: " + printer.reason + " No credits were deducted." });
  }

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

  const safePdfPath = path.resolve(pdfPath);
  if (!path.isAbsolute(safePdfPath) || !fs.existsSync(safePdfPath) || !fs.statSync(safePdfPath).isFile()) {
    releasePrintClaim();
    return res.status(400).json({ error: "The uploaded print file is no longer available." });
  }
  const lpArgs = buildCupsArgs(
    safePdfPath,
    paperSize,
    colorMode,
    layout,
    copies,
    cupsRangeFlag ? selectedPages : [],
  );

  let logId: number;
  try {
    if (isGuest) {
      const result = db.prepare(`
        INSERT INTO guest_print_logs (session_id, rfid, status, pages, copies, file_name, color_mode, credits_charged, job_id)
        VALUES (?, 'GUEST', 'queued', ?, ?, ?, ?, 0, NULL)
      `).run(sessionId, selectedPages.length, copies, fileName ?? path.basename(safePdfPath), colorMode);
      logId = Number(result.lastInsertRowid);
    } else {
      expireRfidCredits(db);
      const reserveAndLog = db.transaction(() => {
        const result = db.prepare(`
          INSERT INTO print_logs (session_id, rfid, status, pages, copies, file_name, color_mode, credits_charged, job_id)
          VALUES (?, ?, 'queued', ?, ?, ?, ?, 0, NULL)
        `).run(sessionId, rfid, selectedPages.length, copies, fileName ?? path.basename(safePdfPath), colorMode);
        const savedLogId = Number(result.lastInsertRowid);
        consumeRfidCredits(db, rfid, totalCost, "print", String(savedLogId), "reserved");
        return savedLogId;
      });
      logId = reserveAndLog();
    }
  } catch (saveError) {
    releasePrintClaim();
    console.error("Could not reserve print credits or create the print record:", saveError);
    return res.status(403).json({
      error: "Could not reserve the required credits. Please check the balance and try again.",
      errorCode: "INSUFFICIENT_CREDITS",
    });
  }
  const holdId = `${logTable}:${logId}`;
  logSystem("PRINT_CREDIT_HOLD_CREATED", `session=${sessionId}; holdId=${holdId}; amount=${totalCost}; guest=${isGuest}`);

  logLpCommand(null, lpArgs);
  void getCupsPrinterReasons().then(reasons => {
    logSystem("PRINTER_RAW_REASON_SAMPLE", `job=pending; at=0s; lpstat=${JSON.stringify(reasons)}`);
  }).catch(() => {});
  execFile("lp", lpArgs, { timeout: 120000 }, (error, stdout, stderr) => {
    if (error) {
      try {
        db.prepare(`UPDATE ${logTable} SET status = 'failed' WHERE id = ?`).run(logId);
        if (!isGuest) restoreRfidCredits(db, rfid, "print", String(logId), false);
        logSystem("PRINT_CREDIT_HOLD_RELEASED", `session=${sessionId}; holdId=${holdId}; amount=${totalCost}; reason=CUPS submission failed`);
      } catch (logError) {
        console.error("Could not record failed print submission:", logError);
      }
      logSystem("PRINT_FAILED", `${isGuest ? "Guest" : "RFID " + rfid}: ${String(stderr || error.message).slice(0, 150)}; no credits charged`);
      releasePrintClaim();
      return res.status(500).json({ error: String(stderr || error.message || "CUPS rejected the print job.") });
    }

    const jobId = (String(stdout).match(/request id is (\S+)/) ?? [])[1];
    try {
      db.prepare(`UPDATE ${logTable} SET job_id = ? WHERE id = ?`).run(jobId ?? null, logId);
    } catch (saveError) {
      if (jobId) execFile("cancel", [jobId], () => {});
      db.prepare(`UPDATE ${logTable} SET status = 'failed' WHERE id = ?`).run(logId);
      if (!isGuest) restoreRfidCredits(db, rfid, "print", String(logId), false);
      logSystem("PRINT_CREDIT_HOLD_RELEASED", `session=${sessionId}; holdId=${holdId}; amount=${totalCost}; reason=print record update failed`);
      releasePrintClaim();
      console.error("Could not save accepted print job:", saveError);
      return res.status(500).json({ error: "Could not record the print job. The queued job was cancelled and no credits were deducted." });
    }

    if (!jobId || !/^[A-Za-z0-9_.-]+$/.test(jobId)) {
      if (jobId) execFile("cancel", [jobId], cancelError => {
        if (cancelError) logSystem("PRINT_JOB_CANCEL_FAILED", `Could not cancel untrackable CUPS job ${jobId}: ${cancelError.message}`);
      });
      db.prepare(`UPDATE ${logTable} SET status = 'failed' WHERE id = ?`).run(logId);
      logSystem("PRINT_JOB_UNTRACKED", `CUPS accepted a job without a usable job id; no credits charged (${isGuest ? "Guest" : "RFID " + rfid}).`);
      for (const candidate of new Set([filePath, pdfPath].filter((value): value is string => !!value))) {
        fs.unlink(candidate, unlinkError => {
          if (unlinkError && unlinkError.code !== "ENOENT") console.error("Could not remove completed print file:", unlinkError);
        });
      }
      deleteSession(sessionId);
      if (!isGuest) restoreRfidCredits(db, rfid, "print", String(logId), false);
      logSystem("PRINT_CREDIT_HOLD_RELEASED", `session=${sessionId}; holdId=${holdId}; amount=${totalCost}; reason=untrackable CUPS job`);
      releasePrintClaim();
      return res.status(502).json({ error: "CUPS accepted the job, but the kiosk could not track its status. No credits were charged; verify the printer before trying again." });
    } else if (/^[A-Za-z0-9_.-]+$/.test(jobId)) {
      printJobs.set(jobId, {
        rfid, totalCost, isGuest, refunded: false, logTable, logId,
        pages: selectedPages.length, copies, fileName: fileName ?? path.basename(safePdfPath),
        paperSize, pdfPath: safePdfPath, filePath: filePath ?? null, sessionId, alertId: null, retries: 0,
        deferredCharge: true, creditClaimKey, charged: false, chargeFailed: false, colorMode,
        cupsArgs: lpArgs, layout, selectedPages, holdId, stalled: false, probableMismatch: false,
      });
      watchJob(jobId);
      releasePrintSession(sessionId);
    }
    res.json({
      success: true,
      output: String(stdout).trim(),
      jobId: jobId ?? null,
      holdId,
      creditsCharged: 0,
      creditsPending: totalCost,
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