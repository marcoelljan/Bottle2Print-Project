import { useEffect, useRef, useState } from "react";
import { API } from "../config";

type AlertType = "NO_PAPER" | "PAPER_JAM" | "WRONG_PAPER_SIZE" | "PRINTER_OFFLINE" | "COVER_OPEN" | "INK_EMPTY";
interface PrinterAlert {
  id: number;
  type: AlertType;
  status: "open" | "resolved";
  job_id: string | null;
  user_id: string | null;
  message: string;
  created_at: string;
  credits_refunded: number;
}

const TITLE: Record<AlertType, string> = {
  NO_PAPER: "Out of paper",
  PAPER_JAM: "Paper jam",
  WRONG_PAPER_SIZE: "Paper size mismatch",
  PRINTER_OFFLINE: "Printer offline",
  COVER_OPEN: "Printer cover open",
  INK_EMPTY: "Ink empty",
};

interface Props { token: string; }

export default function AdminPrinterAlerts({ token }: Props) {
  const [alerts, setAlerts] = useState<PrinterAlert[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [refundedIds, setRefundedIds] = useState<Set<number>>(() => new Set());
  const lastCount = useRef(0);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    const playAlertSound = () => {
      try {
        const audio = new AudioContext();
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        oscillator.frequency.value = 880;
        gain.gain.value = 0.12;
        oscillator.connect(gain);
        gain.connect(audio.destination);
        oscillator.start();
        oscillator.stop(audio.currentTime + 0.22);
        oscillator.onended = () => void audio.close();
      } catch (soundError) {
        console.warn("Could not play printer alert sound:", soundError);
      }
    };

    const run = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(`${API}/api/admin/printer-alerts/events`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (!response.ok || !response.body) throw new Error(`Printer alerts stream returned ${response.status}.`);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split("\n\n");
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              const dataLine = frame.split(/\r?\n/).find(line => line.startsWith("data: "));
              if (!dataLine) continue;
              const next = JSON.parse(dataLine.slice(6)) as PrinterAlert[];
              if (next.length > lastCount.current) playAlertSound();
              lastCount.current = next.length;
              setAlerts(next);
              setError("");
            }
          }
        } catch (streamError) {
          if (!controller.signal.aborted) {
            setError(streamError instanceof Error ? streamError.message : "Printer alert stream disconnected.");
            await new Promise(resolve => setTimeout(resolve, 3000));
          }
        }
      }
    };
    void run();
    return () => controller.abort();
  }, [token]);

  const action = async (alert: PrinterAlert, name: "resolve" | "reprint" | "refund" | "disable-printing") => {
    if (busy === alert.id) return;
    setBusy(alert.id);
    setError("");
    try {
      const response = await fetch(`${API}/api/admin/printer-alerts/${alert.id}/${name}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Action failed (${response.status}).`);
      if (name === "resolve") setAlerts(current => current.filter(item => item.id !== alert.id));
      if (name === "refund") {
        setRefundedIds(current => new Set(current).add(alert.id));
        setAlerts(current => current.map(item => item.id === alert.id
          ? { ...item, credits_refunded: result.refunded ?? item.credits_refunded }
          : item));
      }
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "Could not complete the printer alert action.");
    } finally {
      setBusy(null);
    }
  };

  if (!alerts.length && !error) return null;

  return (
    <section aria-live="polite" style={{ background: "#421b1b", borderBottom: "1px solid #813535", color: "#ffe0e0", padding: "12px 24px", flexShrink: 0 }}>
      {alerts.map(alert => (
        <article key={alert.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, padding: "6px 0" }}>
          <strong style={{ color: "#ffb3a8", minWidth: 150 }}>🚨 {TITLE[alert.type]}</strong>
          <span style={{ flex: "1 1 260px", fontSize: 13 }}>{alert.message}</span>
          <span style={{ fontSize: 12, opacity: 0.8 }}>{new Date(alert.created_at + "Z").toLocaleTimeString()}</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {alert.job_id && <button disabled={busy === alert.id} onClick={() => void action(alert, "reprint")}>Reprint job</button>}
            {alert.job_id && <button disabled={busy === alert.id || refundedIds.has(alert.id) || alert.credits_refunded > 0} onClick={() => void action(alert, "refund")}>Refund credits</button>}
            <button disabled={busy === alert.id} onClick={() => void action(alert, "disable-printing")}>Disable printing</button>
            <button disabled={busy === alert.id} onClick={() => void action(alert, "resolve")}>Mark resolved</button>
          </div>
        </article>
      ))}
      {error && <div role="alert" style={{ color: "#ffd166", fontSize: 13, paddingTop: 6 }}>{error}</div>}
      <style>{`
        section[aria-live] button {
          min-height: 36px;
          padding: 6px 10px;
          border: 1px solid #a34a4a;
          border-radius: 6px;
          background: #612525;
          color: #fff;
          font-weight: 700;
          cursor: pointer;
        }
        section[aria-live] button:disabled { opacity: 0.5; cursor: wait; }
      `}</style>
    </section>
  );
}
