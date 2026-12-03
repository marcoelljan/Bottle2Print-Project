import { useState, useRef, useEffect } from "react";
import BackButton from "../components/BackButton";
import RFIDprompt from "../components/RFIDprompt";
import FeedBackModal from "../components/FeedbackModal";
import useKioskControls from "../components/useKioskControls";
import { API, WS_URL } from "../config";
import {
  CheckCircleIcon,
  ClockIcon,
  PrintIcon,
  RulerIcon,
  ScaleIcon,
  SearchIcon,
  SignalIcon,
  XCircleIcon,
} from "../components/KioskIcons";
import KioskThemeToggle from "../components/KioskThemeToggle";
import PrinterErrorModal from "../components/PrinterErrorModal";

interface Props { onBack: () => void; theme: "dark" | "light"; onToggleTheme: () => void; }
interface User { rfid: string; name: string; studentId: string; credits: number; }
interface PrintPricing { bwCreditsPerPage: number; colorCreditsPerPage: number; maxCopiesPerJob: number; }
interface PrinterAlert {
  id: number;
  type: "NO_PAPER" | "PAPER_JAM" | "WRONG_PAPER_SIZE" | "PRINTER_OFFLINE" | "COVER_OPEN" | "INK_EMPTY";
  message: string;
  created_at: string;
  job_id?: string | null;
}

type Step = "choice" | "rfid" | "qr" | "confirm" | "guest-deposit" | "printing" | "success" | "error";
type PaperSize = "A4" | "Letter" | "Long";
type Layout = "portrait" | "landscape";

type SensorStepStatus = "pending" | "running" | "pass" | "fail";
interface SensorStep { id: string; label: string; status: SensorStepStatus; detail?: string; }
interface KioskSession {
  rfid: string | null;
  step: string;
  steps: SensorStep[];
  credits: number;
  result: "accepted" | "rejected" | null;
  errorMsg: string | null;
  heightMm: number | null;
  weightG: number | null;
}

const STEP_ICONS: Record<string, React.ReactNode> = {
  ir: <SignalIcon size={22} />, capacitive: <SearchIcon size={22} />, tof: <RulerIcon size={22} />, loadcell: <ScaleIcon size={22} />,
};
const STATUS_COLOR: Record<SensorStepStatus, string> = {
  pending: "var(--kiosk-border-strong)", running: "var(--kiosk-accent-text)", pass: "var(--kiosk-success-text)", fail: "var(--kiosk-danger-text)",
};

const PAPER_SIZES: { value: PaperSize; label: string; widthIn: number; heightIn: number }[] = [
  { value: "A4", label: "A4", widthIn: 8.27, heightIn: 11.69 },
  { value: "Letter", label: "Letter", widthIn: 8.5, heightIn: 11 },
  { value: "Long", label: "Long", widthIn: 8.5, heightIn: 13 },
];

function normalizePaperSize(value: unknown): PaperSize {
  return PAPER_SIZES.find(size => size.value === value)?.value ?? "A4";
}

function countSelectedPages(range: string, total: number): number | null {
  if (range === "all" || range.trim() === "") return total;
  const pages = new Set<number>();
  for (const part of range.split(",").map(p => p.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return null;
    const start = parseInt(m[1]);
    const end = m[2] ? parseInt(m[2]) : start;
    if (start < 1 || end < start || end > total) return null;
    for (let i = start; i <= end; i++) pages.add(i);
  }
  return pages.size || null;
}

async function fetchPrintPricing(): Promise<PrintPricing> {
  const res = await fetch(`${API}/api/print/pricing`);
  if (!res.ok) throw new Error(`Pricing request failed (${res.status}).`);
  const pricing: PrintPricing = await res.json();
  if (
    !Number.isSafeInteger(pricing.bwCreditsPerPage) || pricing.bwCreditsPerPage < 1 || pricing.bwCreditsPerPage > 1_000_000 ||
    !Number.isSafeInteger(pricing.colorCreditsPerPage) || pricing.colorCreditsPerPage < 1 || pricing.colorCreditsPerPage > 1_000_000 ||
    !Number.isSafeInteger(pricing.maxCopiesPerJob) || pricing.maxCopiesPerJob < 1 || pricing.maxCopiesPerJob > 100
  ) {
    throw new Error("The kiosk received invalid print pricing.");
  }
  return pricing;
}

export default function PrintScreen({ onBack, theme, onToggleTheme }: Props) {
  const [step, setStep] = useState<Step>("qr");
  const [user, setUser] = useState<User | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [qrImage, setQrImage] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [supportsLandscape, setSupportsLandscape] = useState<boolean>(false);
  const [colorMode, setColorMode] = useState<"bw" | "color">("bw");
  const [paperSize, setPaperSize] = useState<PaperSize>("Letter");
  const [paperSizeMenuOpen, setPaperSizeMenuOpen] = useState(false);
  const [layout, setLayout] = useState<Layout>("portrait");
  const [copies, setCopies] = useState(1);
  const [pageRange, setPageRange] = useState<"all" | string>("all");
  const [printPricing, setPrintPricing] = useState<PrintPricing | null>(null);
  const [pricingLoading, setPricingLoading] = useState(true);
  const [pricingError, setPricingError] = useState("");
  const [pricingNotice, setPricingNotice] = useState("");
  const [customRange, setCustomRange] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [showFeedback, setShowFeedback] = useState(false);
  const [kioskSession, setKioskSession] = useState<KioskSession | null>(null);
  const [invoice, setInvoice] = useState<any | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const autoPrintFiredRef = useRef(false);
  const printingRef = useRef(false);

  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, []);
  const [printHint, setPrintHint] = useState("");
  const [printCancelled, setPrintCancelled] = useState(false);
  const [printJobId, setPrintJobId] = useState<string | null>(null);
  const [printHoldId, setPrintHoldId] = useState<string | null>(null);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [cancellingPrint, setCancellingPrint] = useState(false);
  const [cancelRefund, setCancelRefund] = useState(0);
  const [cancelAlreadyFinished, setCancelAlreadyFinished] = useState(false);
  const [jamModalOpen, setJamModalOpen] = useState(false);
  const [jamShortfall, setJamShortfall] = useState<number | null>(null);
  const [creditAlertOpen, setCreditAlertOpen] = useState(false);
  const [creditAlertMessage, setCreditAlertMessage] = useState("");
  const [paperLoadConfirmOpen, setPaperLoadConfirmOpen] = useState(false);
  const [pendingPaperGuest, setPendingPaperGuest] = useState(false);
  const [printerAlert, setPrinterAlert] = useState<PrinterAlert | null>(null);
  const [printerAlertProbableMismatch, setPrinterAlertProbableMismatch] = useState(false);
  const [printerUnavailableMessage, setPrinterUnavailableMessage] = useState("");
  const cancelRequestedRef = useRef(false);
  const printActionPendingRef = useRef(false);
  const printJobIdRef = useRef<string | null>(null);
  const printerAlertRef = useRef<PrinterAlert | null>(null);
  const seenPrinterAlertKeysRef = useRef(new Set<string>());
  const qrSessionStartedRef = useRef(false);

  const transitionPrinterAlert = (
    next: PrinterAlert | null,
    source: string,
    probableMismatch = false,
  ) => {
    const previous = printerAlertRef.current;
    if (next) {
      const priority = (alert: PrinterAlert) => {
        if (alert.type === "NO_PAPER" || alert.type === "PAPER_JAM") return 3;
        if (alert.type === "PRINTER_OFFLINE") return 2;
        return 1;
      };
      if (previous && priority(next) < priority(previous)) return;
      if (previous?.id === next.id) return;
      const alertKey = `${sessionId ?? ""}:${next.job_id ?? printJobIdRef.current ?? ""}:${next.id}:${next.type}`;
      if (seenPrinterAlertKeysRef.current.has(alertKey)) return;
      seenPrinterAlertKeysRef.current.add(alertKey);
      printerAlertRef.current = next;
      console.info("[printer-alert] transition", {
        from: previous?.type ?? null,
        to: next.type,
        source,
        sessionId,
        jobId: next.job_id ?? printJobIdRef.current,
        probableMismatch,
      });
      setPrinterAlert(next);
      setPrinterAlertProbableMismatch(probableMismatch);
      return;
    }

    if (!previous) return;
    console.info("[printer-alert] transition", {
      from: previous.type,
      to: null,
      source,
      sessionId,
      jobId: previous.job_id ?? printJobIdRef.current,
    });
    printerAlertRef.current = null;
    setPrinterAlert(null);
    setPrinterAlertProbableMismatch(false);
  };

  // Kiosk controls: { feature: message } for every part the admin switched off
  const off = useKioskControls();
  const printOff = "print" in off;
  const printerAutoDisabled = off.print === "Printing is temporarily unavailable.";
  const depositOff = "deposit" in off;
  const jamActive = "jam" in off;
  const rfidBlocked = printOff || !!printerUnavailableMessage || "rfid" in off;
  const rfidReason = printerUnavailableMessage || off.print || off.rfid || "Temporarily unavailable.";
  const [guestCredits, setGuestCredits] = useState(0);

  const refreshGuestCredits = async () => {
    try {
      const r = await fetch(`${API}/api/deposit/guest-status`);
      const s = await r.json();
      setGuestCredits(s.credits ?? 0);
    } catch {}
  };

  const refreshPrintPricing = async () => {
    setPricingLoading(true);
    setPricingError("");
    try {
      setPrintPricing(await fetchPrintPricing());
    } catch (error) {
      setPricingError(error instanceof Error ? error.message : "Could not load print pricing.");
    } finally {
      setPricingLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    fetchPrintPricing().then(pricing => {
      if (active) setPrintPricing(pricing);
    }).catch(error => {
      if (active) setPricingError(error instanceof Error ? error.message : "Could not load print pricing.");
    }).finally(() => {
      if (active) setPricingLoading(false);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    let statusRequestInFlight = false;
    let statusTimer: ReturnType<typeof setTimeout> | null = null;
    let candidateMessage: string | null = null;
    const checkPrinterStatus = async () => {
      if (statusRequestInFlight) return;
      statusRequestInFlight = true;
      try {
        const response = await fetch(`${API}/api/print/status`);
        if (!response.ok) throw new Error(`Printer status request failed (${response.status}).`);
        const status = await response.json();
        const nextMessage = status.printingAvailable ? "" : status.reason ?? "Printing temporarily unavailable.";
        if (!active) return;
        if (nextMessage === printerUnavailableMessage) {
          candidateMessage = null;
          if (statusTimer) clearTimeout(statusTimer);
          statusTimer = null;
          return;
        }
        if (nextMessage === candidateMessage) return;
        candidateMessage = nextMessage;
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = setTimeout(() => {
          if (active && candidateMessage === nextMessage) {
            console.info("[printer-status] stable transition", {
              from: printerUnavailableMessage || null,
              to: nextMessage || null,
            });
            setPrinterUnavailableMessage(nextMessage);
            candidateMessage = null;
            statusTimer = null;
          }
        }, 2000);
      } catch (error) {
        console.error("[printer-status] poll failed; retaining last stable status", error);
      } finally {
        statusRequestInFlight = false;
      }
    };
    void checkPrinterStatus();
    const interval = setInterval(() => void checkPrinterStatus(), 2000);
    return () => {
      active = false;
      clearInterval(interval);
      if (statusTimer) clearTimeout(statusTimer);
    };
  }, [printerUnavailableMessage]);

  useEffect(() => {
    if (step !== "confirm") return;
    let active = true;
    const loadLatestPricing = () => {
      fetchPrintPricing().then(pricing => {
        if (active) {
          setPrintPricing(pricing);
          setPricingError("");
        }
      }).catch(error => {
        if (active) setPricingError(error instanceof Error ? error.message : "Could not load print pricing.");
      });
    };
    loadLatestPricing();
    const interval = setInterval(loadLatestPricing, 5000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [step]);

  // credits carried over from the Deposit screen
  useEffect(() => { refreshGuestCredits(); }, []);

  // live updates while the guest is inserting bottles
  useEffect(() => {
    if (kioskSession?.rfid === "GUEST") setGuestCredits(kioskSession.credits ?? 0);
  }, [kioskSession]);

  const isRfidUser = !!user && user.rfid !== "GUEST";
  const isGuestPath = user?.rfid === "GUEST" || step === "guest-deposit";
  const showGuestBadge = !isRfidUser && (guestCredits > 0 || isGuestPath);
  const showLeftover = showGuestBadge && guestCredits > 0;

  useEffect(() => {
    fetch(`${API}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "print" }),
    });
    return () => {
      fetch(`${API}/api/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "idle" }),
      });
    };
  }, []);

  useEffect(() => {
    wsRef.current?.close();
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "qr-upload" && msg.sessionId === sessionId) {
          setFileName(msg.fileName);
          setPageCount(msg.pageCount ?? 1);

          // Determine if file supports landscape (e.g. check if it's not a certificate or portrait-bound document)
          const nameLower = (msg.fileName ?? "").toLowerCase();
          const isPortraitOnly = nameLower.includes("certificate") || nameLower.includes("registration");
          setSupportsLandscape(!isPortraitOnly);
          setLayout("portrait");

          setColorMode("bw");
          setPaperSize("Letter");
          setPageRange("all");
          setCustomRange("");
          setStep("confirm");
        }
        if (msg.type === "state") {
          setKioskSession(msg.session);
        }
      } catch {}
    };
    return () => {
      ws.onmessage = null;
      if (wsRef.current === ws) wsRef.current = null;
      ws.close();
    };
  }, [sessionId]);

  const createQrSession = async () => {
    try {
      const res = await fetch(`${API}/api/print/qr-session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      setSessionId(data.sessionId);
      setQrImage(data.qrImage);
      setStep("qr");
    } catch {
      setErrorMsg("Could not reach backend to generate QR code.");
      setStep("error");
    }
  };

  useEffect(() => {
    if (qrSessionStartedRef.current) return;
    qrSessionStartedRef.current = true;
    void createQrSession();
  }, []);

  // Read the guest's banked credits whenever the job summary opens
  useEffect(() => {
    if (step !== "confirm") return;
    (async () => {
      try {
        const r = await fetch(`${API}/api/deposit/guest-status`);
        const s = await r.json();
        setGuestCredits(s.credits ?? 0);
      } catch {}
    })();
  }, [step]);

  const handleIdentified = async (u: User) => {
    setUser(u);
    try {
      if (sessionId) {
        await fetch(`${API}/api/print/qr-attach/${sessionId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rfid: u.rfid }),
        });
        
        try {
          const r = await fetch(`${API}/api/user/${u.rfid}`);
          const userData = await r.json();
          setUser(userData);
        } catch {}

        handlePrint();
        return;
      }
    } catch {
      setErrorMsg("Could not process RFID print payment.");
      setStep("error");
    }
  };

  const handleGuestChoice = async () => {
    try {
      if (sessionId) {
        await fetch(`${API}/api/print/qr-attach/${sessionId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rfid: "GUEST" }),
        });
        const statusRes = await fetch(`${API}/api/deposit/guest-status`);
        const status = await statusRes.json();
        const guestUser: User = { rfid: "GUEST", name: "Guest", studentId: "", credits: status.credits ?? 0 };
        setUser(guestUser);
        if (guestUser.credits < creditCost) {
          const shortfall = creditCost - guestUser.credits;
          if (jamActive) {
            setJamShortfall(shortfall);
            setJamModalOpen(true);
          } else {
            setCreditAlertMessage(`Not enough credits. You have ${guestUser.credits}; this job needs ${creditCost}. Need ${shortfall} more credits.`);
            setCreditAlertOpen(true);
          }
        } else {
          handlePrint(true);
        }
        return;
      }
    } catch {
      setErrorMsg("Could not attach guest session.");
      setStep("error");
    }
  };

  const activeRange = pageRange === "all" ? "all" : customRange;
  const selectedPageCount = countSelectedPages(activeRange, pageCount ?? 1);
  const rangeIsValid = selectedPageCount !== null;
  const creditsPerPage = colorMode === "color"
    ? printPricing?.colorCreditsPerPage ?? 0
    : printPricing?.bwCreditsPerPage ?? 0;
  const costPerCopy = (selectedPageCount ?? 0) * creditsPerPage;
  const creditCost = costPerCopy * copies;
  const activeCredits = user?.credits ?? guestCredits;
  const maxAffordableCopies = costPerCopy > 0
    ? Math.min(printPricing?.maxCopiesPerJob ?? 1, Math.floor(activeCredits / costPerCopy))
    : 1;
  const maxSelectableCopies = user || showGuestBadge
    ? Math.max(1, maxAffordableCopies)
    : printPricing?.maxCopiesPerJob ?? 1;
  const copiesCostTooHigh = (user || showGuestBadge) && creditCost > activeCredits;

  const requestedPreviewRange = pageRange === "all" ? "all" : customRange.trim();
  const [previewRange, setPreviewRange] = useState("all");
  useEffect(() => {
    if (requestedPreviewRange !== "all" && !rangeIsValid) return;
    const id = setTimeout(() => setPreviewRange(requestedPreviewRange || "all"), 400);
    return () => clearTimeout(id);
  }, [requestedPreviewRange, rangeIsValid]);
  const previewIsCurrent = rangeIsValid && previewRange === (requestedPreviewRange || "all");

  // A jam only blocks earning more credits; it must not block an affordable print.
  const guestCanCover = guestCredits >= creditCost && creditCost > 0;
  const guestBlocked = printOff || !!printerUnavailableMessage;
  const guestReason = printerUnavailableMessage || (printOff
    ? (off.print || "Temporarily unavailable.")
    : depositOff
      ? (off.deposit || "Temporarily unavailable.")
      : (guestCredits > 0 ? `You have ${guestCredits} credits; this job needs ${creditCost}.` : ""));

  const startGuestDeposit = async () => {
    autoPrintFiredRef.current = false;
    try {
      await fetch(`${API}/api/deposit/guest-start`, { method: "POST" });
      setStep("guest-deposit");
    } catch {
      setErrorMsg("Could not start bottle deposit.");
      setStep("error");
    }
  };

    const waitForPrint = async (jobId: string | null) => {
    setPrintHint("");
    setPrintCancelled(false);
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    const finish = async () => {
      await sleep(3000);                       // let the last page come out
      if (!aliveRef.current) return;
      setStep("success");
      setShowFeedback(true);
    };
    if (!jobId) { await sleep(6000); return finish(); }   // job id unknown: short wait

    const started = Date.now();
    for (;;) {
      await sleep(2000);
      if (cancelRequestedRef.current) return;
      if (!aliveRef.current) return;
      if (printActionPendingRef.current) continue;
      const activeJobId = printJobIdRef.current ?? jobId;
      try {
        const r = await fetch(`${API}/api/print/job/${activeJobId}`);
        const j = await r.json();
        if (j.state === "done") {
          transitionPrinterAlert(null, "backend-confirmed-complete");
          setPrintHoldId(null);
          setInvoice((current: any) => current ? {
            ...current,
            creditsCharged: j.creditsCharged ?? current.creditsCharged,
            chargeFailed: j.chargeFailed ?? false,
          } : current);
          await refreshGuestCredits();
          if (user?.rfid && user.rfid !== "GUEST") {
            try {
              const balanceResponse = await fetch(`${API}/api/user/${encodeURIComponent(user.rfid)}`);
              if (balanceResponse.ok) setUser(await balanceResponse.json());
            } catch {}
          }
          return finish();
        }
        if (j.autoCancelled) {
          transitionPrinterAlert(null, "backend-auto-cancelled");
          setPrintHoldId(null);
          printJobIdRef.current = null;
          onBack();
          return;
        }
        if (j.state === "cancelled") {
          transitionPrinterAlert(null, "backend-confirmed-cancelled");
          setPrintHoldId(null);
          setPrintCancelled(true);
          setErrorMsg("The print did not finish and was cancelled. No credits were deducted. Check the paper size, then start Print again.");
          setStep("error");
          return;
        }
        if (j.state === "failed") {
          transitionPrinterAlert(null, "backend-confirmed-failed");
          setPrintHoldId(null);
          setPrintCancelled(true);
          setErrorMsg("The printer could not confirm that the job finished. No credits were deducted. Check the paper and printer, then try again.");
          setStep("error");
          return;
        }
        if (j.state === "attention" && j.alert) {
          transitionPrinterAlert(j.alert as PrinterAlert, `backend-${j.alert.type}`, j.probableMismatch === true);
          setPrintHint("");
        } else {
          if (printerAlertRef.current) continue;
          if (j.state === "attention") setPrintHint(j.reason + " Check that the paper size selected matches the paper loaded in the printer.");
          else if (Date.now() - started > 20000) setPrintHint("Taking longer than usual. Check that the paper size selected matches the paper loaded in the printer.");
          else setPrintHint("");
        }
      } catch {}
      if (Date.now() - started > 6 * 60 * 1000) return finish();   // safety stop
    }
  };

  const handlePrint = async (isGuestPrint = user?.rfid === "GUEST", paperConfirmed = false) => {
    if (!paperConfirmed) {
      setPendingPaperGuest(isGuestPrint);
      setPaperLoadConfirmOpen(true);
      return;
    }
    if (!sessionId || printingRef.current) return;   // ignore a second tap while one print is running
    const reusingHold = !!printHoldId && !!printJobIdRef.current;
    if (reusingHold) printActionPendingRef.current = true;
    printingRef.current = true;
    setStep("printing");
    try {
      const requestUrl = reusingHold
        ? `${API}/api/print/retry/${encodeURIComponent(printJobIdRef.current ?? "")}`
        : `${API}/api/print/qr-confirm/${sessionId}`;
      const res = await fetch(requestUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          colorMode,
          paperSize,
          layout: supportsLandscape ? layout : "portrait",
          pageRange: pageRange === "all" ? "all" : customRange,
          copies,
          pricing: printPricing,
        }),
      });
      const data = await res.json();
      if ((data.errorCode === "PAPER_FAULT" || data.errorCode === "PRINTER_ALERT_OPEN") && data.alert) {
        const alert = data.alert as PrinterAlert;
        transitionPrinterAlert(
          alert,
          data.errorCode === "PAPER_FAULT" ? "cups-pre-submit-no-paper" : "existing-printer-alert",
        );
        setStep("confirm");
        printingRef.current = false;
        printActionPendingRef.current = false;
        return;
      }
      if (res.status === 409 && data.pricing) {
        setPrintPricing(data.pricing);
        setPricingNotice(data.error ?? "Print pricing changed. Review the updated total.");
        setStep("confirm");
        return;
      }
      if (data.success) {
        cancelRequestedRef.current = false;
        setPrintJobId(data.jobId ?? null);
        printJobIdRef.current = data.jobId ?? null;
        setPrintHoldId(data.holdId ?? printHoldId);
        if (reusingHold && data.jobId) {
          seenPrinterAlertKeysRef.current.delete(`${sessionId}:${data.jobId}`);
          transitionPrinterAlert(null, "held-job-resubmitted");
          printActionPendingRef.current = false;
        } else {
          seenPrinterAlertKeysRef.current.clear();
          transitionPrinterAlert(null, "new-print-job");
        }
        refreshGuestCredits();
        setInvoice({
          creditsCharged: data.creditsCharged ?? 0,
          creditsPending: data.creditsPending ?? creditCost,
          pagesPrinted: data.pagesPrinted ?? selectedPageCount,
          colorMode: data.colorMode ?? colorMode,
          paperSize: normalizePaperSize(data.paperSize ?? paperSize),
          layout: supportsLandscape ? layout : "portrait",
          output: data.output ?? "",
        });
        if (!reusingHold) await waitForPrint(data.jobId ?? null);
      } else if (data.errorCode === "INSUFFICIENT_CREDITS" || data.errorCode === "BIN_STUCK_AND_INSUFFICIENT") {
        await refreshGuestCredits();
        if (reusingHold) {
          setStep("confirm");
          setErrorMsg(data.error ?? "Not enough credits for the updated print.");
          printActionPendingRef.current = false;
          return;
        }
        if (isGuestPrint && (data.errorCode === "BIN_STUCK_AND_INSUFFICIENT" || data.jamActive)) {
          setJamShortfall(data.shortfall ?? Math.max(0, creditCost - guestCredits));
          setJamModalOpen(true);
        } else if (isGuestPrint) {
          setCreditAlertMessage(data.error ?? "Not enough credits.");
          setCreditAlertOpen(true);
        } else if (data.errorCode === "PRINTER_ALERT_OPEN") {
          setErrorMsg(data.error ?? "Printing is temporarily unavailable while the printer needs attention. No credits have been deducted.");
          setStep("error");
        } else {
          setErrorMsg(data.error ?? "Not enough credits.");
          setStep("error");
        }
      } else {
        setErrorMsg(data.error ?? "Print failed.");
        setStep(reusingHold ? "confirm" : "error");
        if (reusingHold) printActionPendingRef.current = false;
      }
    } catch {
      setErrorMsg("Could not reach backend.");
      setStep(reusingHold ? "confirm" : "error");
      if (reusingHold) printActionPendingRef.current = false;
    } finally { printingRef.current = false; }
  };

  const confirmCancelPrint = async () => {
    if (!printJobId || cancellingPrint) {
      if (!printJobId && !cancellingPrint) {
        cancelRequestedRef.current = true;
        setCancelAlreadyFinished(true);
        setCancelRefund(0);
        setCancelConfirmOpen(false);
        setPrintCancelled(true);
        setStep("success");
      }
      return;
    }

    setCancellingPrint(true);
    try {
      cancelRequestedRef.current = true;
      const res = await fetch(`${API}/api/print/cancel/${encodeURIComponent(printJobId)}`, { method: "POST" });
      const data = await res.json();
      if (res.ok && data.success) {
        setCancelAlreadyFinished(false);
        setCancelRefund(data.refunded ?? 0);
      } else if (res.status === 409) {
        setCancelAlreadyFinished(true);
        setCancelRefund(0);
      } else {
        cancelRequestedRef.current = false;
        setErrorMsg(data.error ?? "Could not cancel the print.");
        setCancelConfirmOpen(false);
        setStep("error");
        return;
      }
      setCancelConfirmOpen(false);
      setPrintCancelled(true);
      await refreshGuestCredits();
      setStep("success");
    } catch {
      cancelRequestedRef.current = false;
      setErrorMsg("Could not reach backend.");
      setCancelConfirmOpen(false);
      setStep("error");
    } finally {
      setCancellingPrint(false);
    }
  };

  useEffect(() => {
    if (step !== "guest-deposit" || !kioskSession) return;
    if (autoPrintFiredRef.current) return;
    if (kioskSession.credits >= creditCost) {
      autoPrintFiredRef.current = true;
      (async () => {
        await fetch(`${API}/api/deposit/guest-stop`, { method: "POST" });
        setUser(u => (u ? { ...u, credits: kioskSession.credits } : u));
        handlePrint(true);
      })();
    }
  }, [kioskSession, step, creditCost]);

  const cancelGuestDeposit = async () => {
    await fetch(`${API}/api/deposit/guest-stop`, { method: "POST" });
    setStep("confirm");
  };

  const handlePrinterAlertAction = async (
    action: "retry" | "change" | "cancel",
    autoReturnHome = false,
  ) => {
    const activeJobId = printJobIdRef.current ?? printJobId;
    if (!activeJobId) {
      if (action === "retry") {
        transitionPrinterAlert(null, "retry-without-job");
        printingRef.current = false;
        printActionPendingRef.current = false;
        void handlePrint(pendingPaperGuest, true);
      } else if (action === "change") {
        transitionPrinterAlert(null, "change-size-without-job");
        setStep("confirm");
        setPaperSizeMenuOpen(true);
        printingRef.current = false;
        printActionPendingRef.current = false;
      } else {
        transitionPrinterAlert(null, "cancel-without-job");
        setPrintHoldId(null);
        printingRef.current = false;
        onBack();
      }
      return;
    }
    setErrorMsg("");
    if (action === "change") {
      printActionPendingRef.current = true;
      try {
        const response = await fetch(`${API}/api/print/prepare-change/${encodeURIComponent(activeJobId)}`, {
          method: "POST",
        });
        const data = await response.json();
        if (!response.ok || !data.success) {
          printActionPendingRef.current = false;
          setErrorMsg(data.error ?? "Could not safely stop the previous print.");
          return;
        }
      } catch {
        printActionPendingRef.current = false;
        setErrorMsg("Could not reach the printer service.");
        return;
      }
      transitionPrinterAlert(null, "user-change-paper-size");
      setStep("confirm");
      setPaperSizeMenuOpen(true);
      printingRef.current = false;
      cancelRequestedRef.current = false;
      printActionPendingRef.current = false;
      return;
    }
    if (action === "retry") printActionPendingRef.current = true;
    cancelRequestedRef.current = action === "cancel";
    try {
      const response = action === "retry"
        ? await fetch(`${API}/api/print/retry/${encodeURIComponent(activeJobId)}`, { method: "POST" })
        : await fetch(`${API}/api/print/cancel/${encodeURIComponent(activeJobId)}`, { method: "POST" });
      const data = await response.json();
      if (!response.ok || !data.success) {
        printActionPendingRef.current = false;
        if (data.errorCode === "PAPER_FAULT" && data.alert) {
          transitionPrinterAlert(data.alert as PrinterAlert, "retry-blocked-paper-fault");
          cancelRequestedRef.current = false;
          return;
        }
        if (autoReturnHome && response.status === 409) {
          transitionPrinterAlert(null, "idle-timeout-already-finished");
          onBack();
          return;
        }
        cancelRequestedRef.current = false;
        setErrorMsg(data.error ?? "Could not update the printer job.");
        if (action === "cancel") setCancelConfirmOpen(false);
        return;
      }

      transitionPrinterAlert(null, action === "retry" ? "user-retry" : autoReturnHome ? "idle-auto-cancel" : "user-cancel");
      if (action === "retry") {
        if (data.jobId) {
          setPrintJobId(data.jobId);
          printJobIdRef.current = data.jobId;
        }
        seenPrinterAlertKeysRef.current.delete(`${sessionId ?? ""}:${data.jobId ?? activeJobId}`);
        printActionPendingRef.current = false;
        cancelRequestedRef.current = false;
        return;
      }
      setPrintJobId(null);
      printJobIdRef.current = null;
      await refreshGuestCredits();
      if (autoReturnHome) {
        onBack();
        return;
      }
      setCancelAlreadyFinished(false);
      setCancelRefund(data.refunded ?? 0);
      setPrintCancelled(true);
      setInvoice(null);
      setStep("success");
    } catch {
      printActionPendingRef.current = false;
      if (action !== "retry") cancelRequestedRef.current = false;
      setErrorMsg("Could not reach the printer service.");
    }
  };

  return (
    <div className="print-screen" style={fullScreen}>
      <BackButton onBack={onBack} />

      <div style={header}>
        <span style={{ fontSize: 22, display: "flex", alignItems: "center" }}><PrintIcon size={24} color="#f0a500" /></span>
        <div style={{ width: "max-content", textAlign: "center" }}>
          <div style={headerTitle}>Print</div>
          <div style={headerSub}>Scan the QR code to send your file</div>
        </div>
        {showGuestBadge && (
          <div style={{
            marginLeft: "auto", padding: "6px 14px", borderRadius: 999,
            background: "var(--kiosk-surface)", border: "1.5px solid #f0a500",
            fontSize: 15, color: "var(--kiosk-text-secondary)",
          }}>
            Your credits: <strong style={{ color: "var(--kiosk-accent-text)", fontSize: 16 }}>{guestCredits}</strong>
          </div>
        )}
        <div style={{ marginLeft: showGuestBadge ? 14 : "auto" }}>
          <KioskThemeToggle theme={theme} onToggleTheme={onToggleTheme} />
        </div>
      </div>

      <div className="print-screen-body kiosk-page-scroll" style={body}>
        {step === "qr" && (
          <div style={{ ...card, alignSelf: "center", marginBlock: "auto" }}>
            <div style={{ textAlign: "center" }}>
              <p style={label}>Scan this code with your phone</p>
              <p style={{ fontSize: 16, color: "var(--kiosk-muted)", marginBottom: 20 }}>
                Connect to the kiosk Wi-Fi if prompted, then upload your file
              </p>
              {qrImage && (
                <div style={{ background: "var(--kiosk-text)", padding: 18, borderRadius: 12, display: "inline-block" }}>
                  <img src={qrImage} alt="QR code" style={{ width: 250, height: 250, display: "block" }} />
                </div>
              )}
              <p style={{ fontSize: 15, color: "var(--kiosk-muted)", marginTop: 18 }}>Waiting for upload...</p>
            </div>
          </div>
        )}

        {step === "rfid" && (
          <div className="rfid-prompt-stage">
            <RFIDprompt
              onIdentified={handleIdentified}
              onBack={() => setStep("confirm")}
            />
          </div>
        )}

        {step === "confirm" && (
          <div className="print-split-container" style={splitContainer}>
            {/* Left Column: Live Preview with toolbar/navbars hidden */}
            <div className="print-preview-pane" style={previewPane}>
              <div style={{ fontSize: 16, color: "var(--kiosk-text-secondary)", marginBottom: 8, fontWeight: 600 }}>
                {!rangeIsValid
                  ? "Preview paused — enter a valid page range"
                  : !previewIsCurrent
                    ? "Updating page preview..."
                    : `${selectedPageCount} sheet${selectedPageCount === 1 ? "" : "s"} of paper preview`}
              </div>
              {sessionId && (() => {
  const isLandscape = supportsLandscape && layout === "landscape";
  const dims = PAPER_SIZES.find(size => size.value === paperSize) ?? PAPER_SIZES[0];
  const pw = isLandscape ? dims.heightIn : dims.widthIn;
  const ph = isLandscape ? dims.widthIn : dims.heightIn;
  const ratio = pw / ph;

  return (
    // Outer box: takes all free space in the preview pane
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        containerType: "size",
      } as React.CSSProperties}
    >
      {/* Paper: the biggest box with the paper's shape that fits the outer box */}
      <div
        style={{
          width: `min(100cqw, ${100 * ratio}cqh)`,
          height: `min(100cqh, ${100 / ratio}cqw)`,
          background: "var(--kiosk-text)",
          borderRadius: 4,
          overflow: "hidden",
          border: "1px solid var(--kiosk-border)",
          position: "relative",
          containerType: "size",
          filter: colorMode === "bw" ? "grayscale(1)" : "none",
          transition: "filter 0.25s",
        } as React.CSSProperties}
      >
{previewIsCurrent ? (
  <iframe
    key={previewRange}
    src={`${API}/api/print/preview/${sessionId}?pages=${encodeURIComponent(previewRange)}#toolbar=0&navpanes=0`}
    title="Print preview"
    style={
      isLandscape
        ? {
            position: "absolute",
            top: "50%",
            left: "50%",
            width: "100cqh",
            height: "100cqw",
            transform: "translate(-50%, -50%) rotate(90deg)",
            border: "none",
            touchAction: "pan-x pan-y",
          }
        : { width: "100%", height: "100%", border: "none", touchAction: "pan-x pan-y" }
    }
  />
) : (
  <div style={previewStatus}>
    {!rangeIsValid
      ? "The page range is invalid. Correct it to see the matching preview."
      : "Updating the preview to match your page selection..."}
  </div>
)}
      </div>
    </div>
  );
})()}
            </div>

            {/* Right Column: Touch-Optimized Settings Pane */}
            <div className="print-settings-pane" style={{ ...settingsPane, opacity: printerAutoDisabled ? 0.62 : 1, filter: printerAutoDisabled ? "grayscale(1)" : undefined }}>
              <div style={{ fontSize: 20, fontWeight: 700, textAlign: "center" }}>Print Settings</div>

              <div style={infoRow}>
                <span style={infoLabel}>File</span>
                <span style={{ ...infoVal, maxWidth: 190, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{fileName}</span>
              </div>

                            <div style={{ ...infoRow, alignItems: "center" }}>
                <span style={infoLabel}>Paper size</span>
                              <div style={{ position: "relative", width: "65%", maxWidth: 330 }}>
                                <button
                                  type="button"
                                  aria-haspopup="listbox"
                                  aria-expanded={paperSizeMenuOpen}
                                  onClick={() => setPaperSizeMenuOpen(open => !open)}
                                  style={{ ...selectStyle, width: "100%", maxWidth: "none", minHeight: 52, textAlign: "left" }}
                                >
                                  {(() => {
                                    const selected = PAPER_SIZES.find(size => size.value === paperSize) ?? PAPER_SIZES[0];
                                    return `${selected.label} (${selected.widthIn} × ${selected.heightIn} in)`;
                                  })()}
                                </button>
                                {paperSizeMenuOpen && (
                                  <div
                                    role="listbox"
                                    aria-label="Paper size"
                                    style={{
                                      position: "absolute", zIndex: 20, top: "calc(100% + 4px)", right: 0, left: 0,
                                      padding: 4, border: "1px solid var(--kiosk-border-strong)", borderRadius: 8,
                                      background: "var(--kiosk-surface)", boxShadow: "0 8px 24px rgba(0,0,0,.35)",
                                    }}
                                  >
                                    {PAPER_SIZES.map(size => (
                                      <button
                                        type="button"
                                        role="option"
                                        aria-selected={paperSize === size.value}
                                        key={size.value}
                                        onClick={() => {
                                          setPaperSize(size.value);
                                          setPaperSizeMenuOpen(false);
                                        }}
                                        style={{
                                          display: "block", width: "100%", minHeight: 52, padding: "8px 12px",
                                          border: 0, borderRadius: 6, background: paperSize === size.value ? "var(--kiosk-surface-hover)" : "transparent",
                                          color: "var(--kiosk-text)", fontSize: 17, fontWeight: 700, textAlign: "left",
                                        }}
                                      >
                                        {size.label} ({size.widthIn} × {size.heightIn} in)
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
              <div style={{ fontSize: 14, lineHeight: 1.45, color: "var(--kiosk-accent-text)", background: "var(--kiosk-warning-bg)", border: "1px solid var(--kiosk-warning-border)", borderRadius: 6, padding: "10px 12px" }}>
                Select the same paper size that is loaded in the printer. A different size will not print.
              </div>

                            <div style={{ ...infoRow, alignItems: "center" }}>
                <span style={infoLabel}>Pages</span>
                <select
                  value={pageRange === "all" ? "all" : "custom"}
                  onChange={e => setPageRange(e.target.value === "all" ? "all" : "custom")}
                  style={selectStyle}
                >
                  <option value="all">All pages ({pageCount})</option>
                  <option value="custom">Select pages</option>
                </select>
              </div>

              {pageRange !== "all" && (
                <div style={{ padding: "4px 0", borderBottom: "1px solid var(--kiosk-surface-hover)" }}>
                  <input
                    value={customRange}
                    onChange={e => setCustomRange(e.target.value)}
                    placeholder={`e.g. 1-3,5 (out of ${pageCount})`}
                    style={{
                      width: "100%", padding: "10px 12px", background: "var(--kiosk-input)",
                      border: `1px solid ${customRange && !rangeIsValid ? "#e74c3c" : "var(--kiosk-border-strong)"}`,
                      borderRadius: 6, color: "var(--kiosk-text)", fontSize: 16, outline: "none",
                      boxSizing: "border-box",
                    }}
                  />
                  {customRange && !rangeIsValid && (
                    <div style={{ fontSize: 13, color: "var(--kiosk-danger-text)", marginTop: 4 }}>
                      Invalid range ({pageCount} pages max).
                    </div>
                  )}
                </div>
              )}

              {/* Conditional Layout Row: Only appears if supportsLandscape is true */}
              {supportsLandscape && (
                <div style={{ ...infoRow, alignItems: "center" }}>
                  <span style={infoLabel}>Layout</span>
                  <select
                    value={layout}
                    onChange={e => setLayout(e.target.value as Layout)}
                    style={selectStyle}
                  >
                    <option value="portrait">Portrait</option>
                    <option value="landscape">Landscape</option>
                  </select>
                </div>
              )}

              <div style={{ ...infoRow, alignItems: "center" }}>
                <span style={infoLabel}>Print type</span>
                <select
                  value={colorMode}
                  onChange={e => setColorMode(e.target.value as "bw" | "color")}
                  style={selectStyle}
                  disabled={!printPricing || pricingLoading}
                >
                  <option value="bw">B&amp;W · {printPricing?.bwCreditsPerPage ?? "—"}/pg</option>
                  <option value="color">Color · {printPricing?.colorCreditsPerPage ?? "—"}/pg</option>
                </select>
              </div>

              <div style={{ ...infoRow, alignItems: "center", borderBottom: "none", paddingBottom: 4 }}>
                <span style={infoLabel}>Copies</span>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    aria-label="Decrease copies"
                    disabled={copies <= 1}
                    onClick={() => setCopies(value => Math.max(1, value - 1))}
                    style={{ ...copyButton, opacity: copies <= 1 ? 0.5 : 1 }}
                  >−</button>
                  <input
                    aria-label="Number of copies"
                    type="number"
                    min={1}
                    max={maxSelectableCopies}
                    step={1}
                    value={copies}
                    onChange={event => {
                      const value = Number(event.target.value);
                      if (event.target.value === "") return;
                      if (Number.isSafeInteger(value) && value >= 1 && value <= maxSelectableCopies) setCopies(value);
                    }}
                    style={{ ...selectStyle, width: 76, minHeight: 48, textAlign: "center" }}
                  />
                  <button
                    type="button"
                    aria-label="Increase copies"
                    disabled={copies >= maxSelectableCopies}
                    onClick={() => setCopies(value => Math.min(maxSelectableCopies, value + 1))}
                    style={{ ...copyButton, opacity: copies >= maxSelectableCopies ? 0.5 : 1 }}
                  >+</button>
                </div>
              </div>
              <div style={{ fontSize: 14, color: "var(--kiosk-text-secondary)" }}>
                {selectedPageCount ?? 0} pages × {copies} {copies === 1 ? "copy" : "copies"} × {creditsPerPage} credits = {creditCost} credits
              </div>
              {copies > 1 && (
                <div style={{ fontSize: 14, fontWeight: 600, color: "var(--kiosk-accent-text)" }}>
                  Make sure enough paper is loaded.
                </div>
              )}
              {copies < (printPricing?.maxCopiesPerJob ?? 10) && maxAffordableCopies <= copies && activeCredits > 0 && (
                <div style={{ fontSize: 14, fontWeight: 600, color: "var(--kiosk-danger-text)" }}>
                  Not enough credits for more copies.
                </div>
              )}
              {copiesCostTooHigh && (
                <div style={{ fontSize: 14, fontWeight: 600, color: "var(--kiosk-danger-text)" }}>
                  Not enough credits for {copies} {copies === 1 ? "copy" : "copies"}.
                </div>
              )}

              <div style={{ ...infoRow, borderBottom: "none" }}>
                <span style={{ fontSize: 16, fontWeight: 700, color: "var(--kiosk-text-secondary)" }}>Total Cost</span>
                <span style={{ fontSize: 19, color: "var(--kiosk-danger-text)", fontWeight: 700 }}>
                  {pricingLoading ? "Loading..." : printPricing && !pricingError ? `${creditCost} credits` : "Unavailable"}
                </span>
              </div>

              {pricingError && (
                <div style={{ fontSize: 14, lineHeight: 1.45, color: "var(--kiosk-danger-text)", background: "var(--kiosk-danger-bg)", border: "1px solid var(--kiosk-danger-border)", borderRadius: 6, padding: "10px 12px" }}>
                  Could not confirm print pricing. Printing is disabled until the rates load.
                  <button onClick={() => void refreshPrintPricing()} style={{ ...ghostBtn, marginLeft: 8, padding: "4px 8px" }}>Retry</button>
                </div>
              )}
              {pricingNotice && (
                <div style={{ fontSize: 14, lineHeight: 1.45, color: "var(--kiosk-accent-text)", background: "var(--kiosk-warning-bg)", border: "1px solid var(--kiosk-warning-border)", borderRadius: 6, padding: "10px 12px" }}>
                  {pricingNotice}
                </div>
              )}

              {(rfidBlocked || guestBlocked) && (
                <div style={{ fontSize: 14, lineHeight: 1.45, color: "var(--kiosk-accent-text)", background: "var(--kiosk-warning-bg)", border: "1px solid var(--kiosk-warning-border)", borderRadius: 6, padding: "10px 12px" }}>
                  {printerAutoDisabled || printerUnavailableMessage
                    ? <strong>Printing is temporarily unavailable.</strong>
                    : <>
                        {rfidBlocked && <div><strong>RFID &amp; PIN:</strong> {rfidReason}</div>}
                        {guestBlocked && <div><strong>Non-RFID (Bottles):</strong> {guestReason}</div>}
                      </>}
                </div>
              )}

              <div className="print-settings-actions" style={{ display: "flex", gap: 10 }}>
                <button onClick={() => setStep("qr")} style={ghostBtn}>Cancel</button>
                <button
                  onClick={async () => {
                    if (rfidBlocked) return;
                    try {
                      await fetch(`${API}/api/mode`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ mode: "print" }),
                      });
                    } catch {}
                    setStep("rfid");
                  }}
                  style={primaryBtn(rangeIsValid && !rfidBlocked)}
                  disabled={!rangeIsValid || rfidBlocked || !printPricing || pricingLoading || !!pricingError}
                  title={rfidBlocked ? rfidReason : undefined}
                >
                  {printerUnavailableMessage ? "Printing temporarily unavailable" : rfidBlocked ? "RFID & PIN (unavailable)" : "RFID & PIN"}
                </button>
                <button
                  onClick={() => void handleGuestChoice()}
                  style={{
                    ...primaryBtn(rangeIsValid && !guestBlocked),
                    background: rangeIsValid && !guestBlocked ? "#2ecc71" : "var(--kiosk-border)",
                    color: rangeIsValid && !guestBlocked ? "#000" : "var(--kiosk-muted-dim)",
                  }}
                  disabled={!rangeIsValid || guestBlocked || !printPricing || pricingLoading || !!pricingError}
                  title={guestBlocked ? guestReason : depositOff && !guestCanCover ? off.deposit : undefined}
                >
                  {printerUnavailableMessage ? "Printing temporarily unavailable" : guestBlocked ? "Non-RFID (unavailable)" : "Non-RFID (Bottles)"}
                </button>
              </div>
            </div>
          </div>
        )}

        {step === "guest-deposit" && (
          <div style={{ width: "100%", maxWidth: 560 }}>
            <div style={{ textAlign: "center", marginBottom: 16 }}>
              <div style={{ fontSize: 16, color: "var(--kiosk-accent-text)", fontWeight: 700 }}>
                {kioskSession?.step === "ir" && kioskSession.steps[0]?.status === "pending"
                  ? "Ready for a bottle"
                  : "Insert bottles to pay for this job"}
              </div>
              {kioskSession?.step === "ir" && kioskSession.steps[0]?.status === "pending" && (
                <div style={{ fontSize: 15, color: "var(--kiosk-text-secondary)", marginTop: 6 }}>Insert your bottle now.</div>
              )}
              <div style={{ fontSize: 15, color: "var(--kiosk-text-secondary)", marginTop: 6 }}>
                Need <strong style={{ color: "var(--kiosk-text)" }}>{creditCost}</strong> credits — you have{" "}
                <strong style={{ color: "var(--kiosk-success-text)" }}>{kioskSession?.credits ?? 0}</strong>
              </div>
              {kioskSession?.step === "result" && kioskSession.result === "accepted" && (
                <div style={{ fontSize: 14, color: "var(--kiosk-accent-text)", marginTop: 10 }}>
                  Bottle accepted. Please wait until the gate finishes moving before inserting another bottle.
                </div>
              )}
            </div>

            {["ir", "capacitive", "tof", "loadcell", "storing"].includes(kioskSession?.step ?? "") && (
              kioskSession?.steps.map(s => (
                <div key={s.id} style={{
                  display: "flex", alignItems: "center", gap: 14,
                  padding: "14px 18px", marginBottom: 10,
                  background: "var(--kiosk-surface)", borderRadius: 10,
                  border: `1.5px solid ${STATUS_COLOR[s.status]}`,
                  transition: "border-color 0.3s",
                }}>
                  <span style={{ display: "flex", width: 28, justifyContent: "center", color: "var(--kiosk-accent-text)" }}>{STEP_ICONS[s.id]}</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>{s.label}</div>
                    {s.detail && <div style={{ fontSize: 14, color: "var(--kiosk-text-secondary)", marginTop: 4 }}>{s.detail}</div>}
                  </div>
                  <div style={{ display: "flex", width: 24, justifyContent: "center" }}>
                    {s.status === "pending" && <ClockIcon size={20} color="var(--kiosk-muted-faint)" />}
                    {s.status === "running" && <ClockIcon size={20} color="#f0a500" />}
                    {s.status === "pass"    && <CheckCircleIcon size={20} color="#2ecc71" />}
                    {s.status === "fail"    && <XCircleIcon size={20} color="#e74c3c" />}
                  </div>
                </div>
              ))
            )}

            {kioskSession?.step === "result" && kioskSession.result === "rejected" && (
              <div
                style={{ textAlign: "center", padding: "16px 12px", background: "var(--kiosk-surface)", border: "1.5px solid #e74c3c", borderRadius: 10 }}
              >
                <div style={{ color: "var(--kiosk-danger-text)", fontWeight: 700, fontSize: 16, marginBottom: 6 }}>Bottle rejected</div>
                <div style={{ fontSize: 15, color: "var(--kiosk-text-secondary)" }}>{kioskSession.errorMsg}</div>
                {!!(kioskSession.heightMm || kioskSession.weightG) && (
                  <div style={{ fontSize: 15, color: "var(--kiosk-accent-text)", marginTop: 10 }}>
                   {kioskSession.heightMm ? `Height ${(kioskSession.heightMm / 10).toFixed(1)} cm` : ""}
                    {kioskSession.heightMm && kioskSession.weightG ? " · " : ""}
                    {kioskSession.weightG ? `Weight ${kioskSession.weightG}g` : ""}
                  </div>
                )}
                <div style={{ fontSize: 14, color: "var(--kiosk-accent-text)", marginTop: 10 }}>
                  Please wait until the gate finishes moving before inserting another bottle.
                </div>
              </div>
            )}

            <button onClick={cancelGuestDeposit} style={{ ...ghostBtn, width: "100%", marginTop: 16 }}>
              Cancel — back to job summary
            </button>
          </div>
        )}

                {step === "printing" && (
          <div style={{ textAlign: "center", maxWidth: 420 }}>
            <div style={{ fontSize: 56, marginBottom: 16 }}><PrintIcon size={56} color="#f0a500" /></div>
            <div style={{ fontSize: 20, color: "var(--kiosk-accent-text)", fontWeight: 600 }}>Printing your document...</div>
            <div style={{ fontSize: 14, lineHeight: 1.45, color: "var(--kiosk-muted)", marginTop: 8 }}>
              Please wait. If printing is delayed or nothing comes out, use Cancel print below and reprint.
            </div>
            {printHint && (
              <div style={{ fontSize: 15, color: "var(--kiosk-accent-text)", background: "var(--kiosk-warning-bg)", border: "1px solid var(--kiosk-warning-border)", borderRadius: 8, padding: "10px 14px", marginTop: 18 }}>
                {printHint}
              </div>
            )}
            <button
              onClick={() => setCancelConfirmOpen(true)}
              style={{ ...dangerPrimaryBtn, width: "100%", maxWidth: 360, marginTop: 24, minHeight: 56, fontSize: 18 }}
            >
              Cancel print
            </button>
          </div>
        )}

        {step === "success" && (
          <div style={{ width: "100%", maxWidth: 760, alignSelf: "center", marginBlock: "auto", textAlign: "center" }}>
            <div style={{ fontSize: 32, color: "var(--kiosk-success-text)", fontWeight: 700, marginBottom: 14 }}>
              {printCancelled ? "Print cancelled" : "Print complete!"}
            </div>
            <div style={{ fontSize: 19, lineHeight: 1.5, color: "var(--kiosk-text-secondary)", marginBottom: 22 }}>
              {printCancelled
                ? cancelAlreadyFinished
                  ? "This print already finished, so no refund is needed."
                  : cancelRefund <= 0
                    ? "The print was stopped before completion, so no credits were deducted."
                  : isGuestPath
                    ? `${cancelRefund} credits have been added back to your guest credits`
                    : `${cancelRefund} credits have been refunded to your account`
                : "Collect your pages from the printer. If nothing printed, check that the selected paper size matches the paper loaded in the printer."}
            </div>
            {invoice && !printCancelled && (
              <div style={{ fontSize: 18, color: "var(--kiosk-muted)", background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-border)", borderRadius: 12, padding: "16px 22px", margin: "0 auto 24px", textAlign: "left", maxWidth: 480 }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 10 }}>
                  <div>Pages printed</div><div style={{ fontWeight: 700 }}>{invoice.pagesPrinted}</div>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <div>Credits charged</div>
                  <div style={{ fontWeight: 700, color: "var(--kiosk-danger-text)" }}>
                    {invoice.chargeFailed ? "Payment issue — credits were not deducted" : `-${invoice.creditsCharged}`}
                  </div>
                </div>
              </div>
            )}
            {showLeftover && !printCancelled && (
              <div style={{ fontSize: 15, color: "var(--kiosk-accent-text)", marginBottom: 16 }}>
                You have <strong>{guestCredits}</strong> credits left. Print another file to use them.
                Unused credits will be cleared when you press Finish or after a few minutes of inactivity.
              </div>
            )}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, justifyContent: "center" }}>
              {showLeftover && (
                <button
                  onClick={() => {
                    setPrintCancelled(false);
                    setCancelAlreadyFinished(false);
                    setCancelRefund(0);
                    setInvoice(null);
                    setFileName(null);
                    setPageCount(null);
                    setQrImage(null);
                    autoPrintFiredRef.current = false;
                    createQrSession();
                  }}
                  style={primaryBtn(true)}
                >
                  Print another file
                </button>
              )}
              <button
                onClick={async () => {
                  if (showLeftover && !printCancelled) {
                    try { await fetch(`${API}/api/deposit/guest-end`, { method: "POST" }); } catch {}
                  }
                  onBack();
                }}
                style={showLeftover && !printCancelled ? ghostBtn : { ...primaryBtn(true), flex: "none", width: 320, maxWidth: "100%", fontSize: 18, minHeight: 58 }}
              >
                {printCancelled ? "Back to home" : showLeftover ? "Finish" : "Back to home"}
              </button>
            </div>
          </div>
        )}

        {step === "error" && (
          <div style={{ flex: 1, width: "100%", alignSelf: "stretch", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", textAlign: "center", padding: 16, boxSizing: "border-box" }}>
            <div style={{ fontSize: 32, color: "var(--kiosk-danger-text)", fontWeight: 700, marginBottom: 14 }}>Print failed</div>
            <div style={{ fontSize: 19, lineHeight: 1.5, color: "var(--kiosk-muted)", marginBottom: 24, maxWidth: 640 }}>{errorMsg}</div>
            <button onClick={() => (printCancelled ? onBack() : setStep("confirm"))} style={{ ...primaryBtn(true), flex: "none", width: 320, maxWidth: "100%", fontSize: 18, minHeight: 58 }}>
              {printCancelled ? "Back to home" : "Back to job summary"}
            </button>
          </div>
        )}
      </div>

      {paperLoadConfirmOpen && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1100, background: "rgba(0,0,0,0.78)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div role="alertdialog" aria-modal="true" style={{ width: "min(620px, 100%)", background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-border-strong)", borderRadius: 16, padding: 28, textAlign: "center", boxSizing: "border-box" }}>
            <div style={{ fontSize: 24, fontWeight: 800, marginBottom: 12, color: "var(--kiosk-text)" }}>Check the loaded paper</div>
            <div style={{ fontSize: 20, lineHeight: 1.45, color: "var(--kiosk-text-secondary)", marginBottom: 24 }}>
              Is <strong style={{ color: "var(--kiosk-accent-text)" }}>{paperSize}</strong> paper loaded in the printer?
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 12 }}>
              <button onClick={() => { setPaperLoadConfirmOpen(false); setPaperSizeMenuOpen(true); }} style={{ ...ghostBtn, minHeight: 56, fontSize: 17 }}>Change size</button>
              <button onClick={() => { setPaperLoadConfirmOpen(false); void handlePrint(pendingPaperGuest, true); }} style={{ ...primaryBtn(true), minHeight: 56, fontSize: 17 }}>Yes, print</button>
            </div>
          </div>
        </div>
      )}

      {printerAlert && (
        <PrinterErrorModal
          type={printerAlert.type}
          paperSize={paperSize}
          probableMismatch={printerAlertProbableMismatch}
          error={errorMsg}
          onAction={action => void handlePrinterAlertAction(action)}
          onIdleCancel={() => void handlePrinterAlertAction("cancel", true)}
        />
      )}

      {cancelConfirmOpen && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.72)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <div role="dialog" aria-modal="true" style={{ width: "min(520px, 100%)", minHeight: 220, background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-border-strong)", borderRadius: 12, padding: 28, display: "flex", flexDirection: "column", justifyContent: "center", textAlign: "center", boxSizing: "border-box" }}>
            <div style={{ fontSize: 22, fontWeight: 700, color: "var(--kiosk-text)", marginBottom: 14 }}>
              Are you sure you want to cancel this print?
            </div>
            <div style={{ fontSize: 18, lineHeight: 1.45, color: "var(--kiosk-text-secondary)", marginBottom: 24 }}>
              Your {creditCost} credits will be refunded.
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 12, alignItems: "stretch", width: "100%" }}>
              <button disabled={cancellingPrint} onClick={() => setCancelConfirmOpen(false)} style={{ ...ghostBtn, minHeight: 56, minWidth: 180 }}>
                Keep printing
              </button>
              <button disabled={cancellingPrint} onClick={() => void confirmCancelPrint()} style={{ ...dangerPrimaryBtn, minHeight: 56, minWidth: 220 }}>
                {cancellingPrint ? "Cancelling..." : "Yes, cancel and refund"}
              </button>
            </div>
          </div>
        </div>
      )}

      {jamModalOpen && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.72)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <div role="dialog" aria-modal="true" style={{ width: "min(520px, 100%)", background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-danger-border)", borderRadius: 12, padding: 28, textAlign: "center", boxSizing: "border-box" }}>
            <div style={{ marginBottom: 12, color: "var(--kiosk-danger-text)", fontSize: 48 }}>!</div>
            <div style={{ fontSize: 22, fontWeight: 700, marginBottom: 14 }}>Bottle stuck in the chute</div>
            <div style={{ fontSize: 18, lineHeight: 1.45, color: "var(--kiosk-text-secondary)", marginBottom: 24 }}>
              Deposit is unavailable until staff clears it. Please do not push anything into the machine. Ask staff for help.
              {jamShortfall !== null && (
                <div style={{ marginTop: 12, color: "var(--kiosk-danger-text)", fontWeight: 700 }}>
                  Not enough credits for this print. Need {jamShortfall} more credits.
                </div>
              )}
            </div>
            <button onClick={() => { setJamModalOpen(false); setJamShortfall(null); }} style={{ border: "none", borderRadius: 6, background: "var(--kiosk-accent)", color: "var(--kiosk-accent-text)", fontWeight: 700, minHeight: 56, minWidth: 180 }}>OK</button>
          </div>
        </div>
      )}

      {creditAlertOpen && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.72)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <div role="alertdialog" aria-modal="true" style={{ width: "min(520px, 100%)", background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-warning-border)", borderRadius: 12, padding: 28, textAlign: "center", boxSizing: "border-box" }}>
            <div style={{ fontSize: 22, fontWeight: 700, marginBottom: 14 }}>Not enough credits</div>
            <div style={{ fontSize: 18, lineHeight: 1.45, color: "var(--kiosk-text-secondary)", marginBottom: 24 }}>{creditAlertMessage}</div>
            <div style={{ display: "flex", justifyContent: "center", gap: 12, flexWrap: "wrap" }}>
              <button onClick={() => setCreditAlertOpen(false)} style={{ ...ghostBtn, minHeight: 52, minWidth: 140 }}>OK</button>
              {!depositOff && !jamActive && (
                <button
                  onClick={() => {
                    setCreditAlertOpen(false);
                    void startGuestDeposit();
                  }}
                  style={{ ...primaryBtn(true), minHeight: 52, minWidth: 180 }}
                >Insert more bottles</button>
              )}
            </div>
          </div>
        </div>
      )}

      {showFeedback && (
        <FeedBackModal context="print" onClose={() => setShowFeedback(false)} />
      )}
    </div>
  );
}

const fullScreen: React.CSSProperties = {
  width: "100%", height: "100%", flex: 1, background: "var(--kiosk-bg)",
  display: "flex", flexDirection: "column", position: "relative",
  fontFamily: "'Inter', 'Segoe UI', sans-serif", overflow: "hidden",
  boxSizing: "border-box",
};
const header: React.CSSProperties = {
  padding: "16px 24px", borderBottom: "1px solid var(--kiosk-surface-hover)",
  display: "flex", alignItems: "center", gap: 14, paddingLeft: 80,
  flexShrink: 0,
};
const headerTitle: React.CSSProperties = { fontWeight: 700, fontSize: 19, color: "var(--kiosk-text)" };
const headerSub: React.CSSProperties = { fontSize: 14, color: "var(--kiosk-muted)" };
const body: React.CSSProperties = {
  flex: 1, minHeight: 0, display: "flex", alignItems: "flex-start", justifyContent: "center",
  padding: 16, overflowY: "auto", overscrollBehavior: "contain", boxSizing: "border-box",
};
const card: React.CSSProperties = {
  background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-border)", borderRadius: 14,
  padding: "28px 32px", width: "100%", maxWidth: 640, maxHeight: "none", overflowY: "visible", boxSizing: "border-box",
};
const splitContainer: React.CSSProperties = {
  display: "flex", alignItems: "stretch", gap: 20, width: "100%", maxWidth: 1200,
  height: "auto", maxHeight: "none", flexShrink: 0, boxSizing: "border-box",
};
const previewPane: React.CSSProperties = {
  flex: 1.2, minWidth: 0, minHeight: 480, display: "flex", flexDirection: "column",
  background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-border)", borderRadius: 14, padding: 18,
  boxSizing: "border-box", overflow: "hidden",
};
const previewStatus: React.CSSProperties = {
  width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center",
  padding: 20, boxSizing: "border-box", textAlign: "center", color: "var(--kiosk-muted)", fontSize: 17,
};
const settingsPane: React.CSSProperties = {
  flex: 1, minWidth: 0, background: "var(--kiosk-surface)", border: "1px solid var(--kiosk-border)", borderRadius: 14,
  padding: "20px 22px", display: "flex", flexDirection: "column", justifyContent: "flex-start",
  gap: 12, height: "auto", boxSizing: "border-box",
};
const label: React.CSSProperties = { fontSize: 19, fontWeight: 600, marginBottom: 10, color: "var(--kiosk-text)" };
const infoRow: React.CSSProperties = {
  display: "flex", justifyContent: "space-between", gap: 12, borderBottom: "1px solid var(--kiosk-surface-hover)", padding: "10px 0", alignItems: "center",
};
const infoLabel: React.CSSProperties = { fontSize: 16, color: "var(--kiosk-text-secondary)", flexShrink: 0 };
const infoVal: React.CSSProperties = { fontSize: 15, color: "var(--kiosk-text)" };
const selectStyle: React.CSSProperties = {
  minHeight: 46, maxWidth: "65%", padding: "8px 10px", borderRadius: "6px", fontSize: 16, fontWeight: 600,
  background: "var(--kiosk-input)", color: "var(--kiosk-text)", border: "1px solid var(--kiosk-border-strong)",
  cursor: "pointer", outline: "none",
};
const copyButton: React.CSSProperties = {
  minWidth: 48, minHeight: 48, borderRadius: 8, border: "1px solid var(--kiosk-border-strong)",
  background: "var(--kiosk-surface-hover)", color: "var(--kiosk-text)", fontSize: 24, fontWeight: 700,
  cursor: "pointer",
};
const primaryBtn = (active: boolean): React.CSSProperties => ({
  flex: 1.2, minHeight: 52, padding: "12px 10px", borderRadius: 8, fontWeight: 700, fontSize: 15,
  background: active ? "#f0a500" : "var(--kiosk-border)", color: active ? "#000" : "var(--kiosk-muted-dim)",
  cursor: active ? "pointer" : "not-allowed", border: "none",
  textAlign: "center",
});
const dangerPrimaryBtn: React.CSSProperties = {
  border: "none", borderRadius: 6, background: "var(--kiosk-danger-bg)", color: "var(--kiosk-danger-text)",
  fontWeight: 700, cursor: "pointer", opacity: 1,
};

const ghostBtn: React.CSSProperties = {
  flex: 0.8, minHeight: 52, padding: "12px 10px", borderRadius: 8, fontWeight: 600, fontSize: 15,
  background: "transparent", color: "var(--kiosk-muted)", border: "1px solid var(--kiosk-border-strong)", cursor: "pointer",
  textAlign: "center",
};