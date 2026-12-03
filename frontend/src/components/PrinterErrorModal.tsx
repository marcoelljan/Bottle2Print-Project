import { useEffect, useRef, useState } from "react";

type PrinterErrorType = "NO_PAPER" | "PAPER_JAM" | "WRONG_PAPER_SIZE" | "PRINTER_OFFLINE" | "COVER_OPEN" | "INK_EMPTY";
type PrinterErrorAction = "retry" | "change" | "cancel";

interface Props {
  type: PrinterErrorType;
  paperSize: string;
  probableMismatch: boolean;
  error?: string;
  onAction: (action: PrinterErrorAction) => void;
  onIdleCancel: () => void;
}

export default function PrinterErrorModal({
  type,
  paperSize,
  probableMismatch,
  error,
  onAction,
  onIdleCancel,
}: Props) {
  const [secondsRemaining, setSecondsRemaining] = useState(60);
  const autoCancelRef = useRef(false);
  const idleCancelRef = useRef(onIdleCancel);

  useEffect(() => {
    idleCancelRef.current = onIdleCancel;
  }, [onIdleCancel]);

  useEffect(() => {
    if (!probableMismatch) return;
    autoCancelRef.current = false;
    setSecondsRemaining(60);
    const startedAt = Date.now();
    const interval = setInterval(() => {
      const remaining = Math.max(0, 60 - Math.floor((Date.now() - startedAt) / 1000));
      setSecondsRemaining(remaining);
      if (remaining === 0 && !autoCancelRef.current) {
        autoCancelRef.current = true;
        clearInterval(interval);
        idleCancelRef.current();
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [probableMismatch]);

  const title = probableMismatch
    ? "Printing is taking too long"
    : type === "NO_PAPER"
      ? "Out of paper"
      : type === "WRONG_PAPER_SIZE"
        ? "Wrong paper size"
        : type === "PAPER_JAM"
          ? "Paper jam"
          : type === "PRINTER_OFFLINE"
            ? "Printer offline"
            : type === "COVER_OPEN"
              ? "Printer cover is open"
              : "Printer needs ink";

  const message = probableMismatch
    ? `Printing is taking too long. The loaded paper may not match the selected size (${paperSize}). Load ${paperSize} paper or change the paper size. Your credits are safe.`
    : type === "NO_PAPER"
      ? "The printer has no paper. Please load your own paper into the tray, then tap Retry. Your credits are safe."
      : type === "WRONG_PAPER_SIZE"
        ? `Paper size doesn't match. You selected ${paperSize} but the printer has a different size loaded. Your credits are safe.`
        : type === "PAPER_JAM"
          ? "The printer reports a paper jam. Clear the jam, then tap Retry. Your credits are safe."
          : type === "PRINTER_OFFLINE"
            ? "The printer is offline. Check its power and connection, then tap Retry. Your credits are safe."
            : type === "COVER_OPEN"
              ? "The printer cover is open. Close it, then tap Retry. Your credits are safe."
              : type === "INK_EMPTY"
                ? "The printer reports that ink is empty. Replace the cartridge, then tap Retry. Your credits are safe."
                : "The printer needs attention. Correct the printer issue, then tap Retry. Your credits are safe.";

  return (
    <div className="printer-error-backdrop">
      <section className="printer-error-modal" role="alertdialog" aria-modal="true" aria-labelledby="printer-error-title">
        <div aria-hidden="true" style={{ fontSize: 56, lineHeight: 1.1, marginBottom: 12, color: "#facc15" }}>
          {type === "NO_PAPER" ? "▤" : type === "WRONG_PAPER_SIZE" || probableMismatch ? "↔" : "⚠"}
        </div>
        <h2 id="printer-error-title">{title}</h2>
        <p>{message}</p>
        {probableMismatch && (
          <div className="printer-error-secondary" aria-live="polite">
            Returning to the home screen in {secondsRemaining} seconds if no action is taken.
          </div>
        )}
        {error && <div className="printer-error-secondary" role="alert">{error}</div>}
        <div className="printer-error-actions">
          <button className="printer-error-retry" onClick={() => onAction("retry")}>Retry</button>
          <button className="printer-error-change" onClick={() => onAction("change")}>Change paper size</button>
          <button className="printer-error-cancel" onClick={() => onAction("cancel")}>Cancel &amp; refund credits</button>
        </div>
      </section>
    </div>
  );
}
