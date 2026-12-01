import { useCallback, useEffect, useState } from "react";
import { API } from "../config";

interface Cartridge {
  cartridge: "black" | "color";
  model: string;
  ratedYieldPages: number;
  pagesPrintedSinceReplacement: number;
  installedAt: string;
  remainingPercent: number;
  warning: "replace_soon" | "low" | null;
}

export default function AdminPrinterInkPanel({ token, isSuperAdmin }: { token: string; isSuperAdmin: boolean }) {
  const [cartridges, setCartridges] = useState<Cartridge[]>([]);
  const [yieldDraft, setYieldDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const request = useCallback(async (url: string, init?: RequestInit) => {
    const response = await fetch(`${API}${url}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status}).`);
    return body;
  }, [token]);

  const load = useCallback(async () => {
    try {
      const body = await request("/api/admin/printer/ink");
      setCartridges(body.cartridges);
      setYieldDraft((current: Record<string, string>) => ({
        black: current.black ?? String(body.cartridges.find((item: Cartridge) => item.cartridge === "black")?.ratedYieldPages ?? ""),
        color: current.color ?? String(body.cartridges.find((item: Cartridge) => item.cartridge === "color")?.ratedYieldPages ?? ""),
      }));
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load estimated ink.");
    }
  }, [request]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const updateYield = async (cartridge: Cartridge["cartridge"]) => {
    setBusy(true);
    setError("");
    try {
      const ratedYieldPages = Number(yieldDraft[cartridge]);
      const body = await request(`/api/admin/printer/ink/${cartridge}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ratedYieldPages }),
      });
      setCartridges(body.cartridges);
      setNotice("Estimated cartridge yield saved.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save cartridge yield.");
    } finally {
      setBusy(false);
    }
  };

  const replaceCartridge = async (cartridge: Cartridge["cartridge"]) => {
    if (!window.confirm(`Confirm that the ${cartridge} cartridge was replaced? This resets its estimated page counter.`)) return;
    setBusy(true);
    setError("");
    try {
      const body = await request(`/api/admin/printer/ink/${cartridge}/replace`, { method: "POST" });
      setCartridges(body.cartridges);
      setNotice(`${cartridge === "black" ? "Black" : "Color"} cartridge replacement recorded.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not record cartridge replacement.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section style={{ border: "1px solid var(--admin-border-strong)", borderRadius: 10, padding: 16, background: "var(--admin-surface)", color: "var(--admin-text)" }}>
      <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 4 }}>ESTIMATED INK REMAINING</div>
      <div style={{ fontSize: 12, color: "var(--admin-muted)", marginBottom: 12 }}>
        Estimated from pages printed, not a sensor reading. Refill thresholds: 20% low, 10% replace soon.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
        {cartridges.map(cartridge => {
          const color = cartridge.warning === "replace_soon" ? "var(--kiosk-danger-text)"
            : cartridge.warning === "low" ? "var(--kiosk-accent-text)" : "var(--kiosk-success-text)";
          return (
            <div key={cartridge.cartridge} style={{ border: "1px solid var(--admin-border)", borderRadius: 8, padding: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontWeight: 700 }}>
                <span>{cartridge.cartridge === "black" ? "Black" : "Color"} · {cartridge.model}</span>
                <span style={{ color }}>{cartridge.warning === "replace_soon" ? "Replace soon" : cartridge.warning === "low" ? "Low ink" : `${cartridge.remainingPercent}%`}</span>
              </div>
              <div role="progressbar" aria-label={`${cartridge.cartridge} estimated ink remaining`} aria-valuenow={cartridge.remainingPercent} aria-valuemin={0} aria-valuemax={100} style={{ height: 9, background: "var(--admin-hover)", borderRadius: 6, overflow: "hidden", marginTop: 9 }}>
                <div style={{ width: `${cartridge.remainingPercent}%`, height: "100%", background: color }} />
              </div>
              <div style={{ fontSize: 12, color: "var(--admin-muted)", marginTop: 7 }}>
                {cartridge.pagesPrintedSinceReplacement} / {cartridge.ratedYieldPages} estimated pages · installed {new Date(`${cartridge.installedAt.replace(" ", "T")}Z`).toLocaleDateString()}
              </div>
              {isSuperAdmin && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10, alignItems: "end" }}>
                  <label style={{ fontSize: 11, fontWeight: 700, display: "grid", gap: 4 }}>
                    Rated yield (pages)
                    <input type="number" min={1} max={100000} step={1} value={yieldDraft[cartridge.cartridge] ?? cartridge.ratedYieldPages} onChange={event => setYieldDraft(current => ({ ...current, [cartridge.cartridge]: event.target.value }))} style={{ minHeight: 34, width: 110, background: "var(--admin-input)", border: "1px solid var(--admin-border-strong)", borderRadius: 6, color: "var(--admin-text)", padding: "5px 8px" }} />
                  </label>
                  <button type="button" disabled={busy} onClick={() => void updateYield(cartridge.cartridge)} style={buttonStyle}>Save yield</button>
                  <button type="button" disabled={busy} onClick={() => void replaceCartridge(cartridge.cartridge)} style={buttonStyle}>Cartridge replaced</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {error && <div role="alert" style={{ color: "var(--kiosk-danger-text)", fontSize: 12, marginTop: 10 }}>{error}</div>}
      {notice && <div role="status" style={{ color: "var(--kiosk-success-text)", fontSize: 12, marginTop: 10 }}>{notice}</div>}
    </section>
  );
}

const buttonStyle: React.CSSProperties = {
  minHeight: 36,
  padding: "7px 10px",
  border: "1px solid var(--admin-border-strong)",
  borderRadius: 6,
  background: "var(--admin-hover)",
  color: "var(--admin-text)",
  fontWeight: 700,
  cursor: "pointer",
};
