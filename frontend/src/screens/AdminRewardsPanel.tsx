import { useCallback, useEffect, useRef, useState } from "react";
import { API } from "../config";
import { getOfferImageSource, handleOfferImageError } from "../offerImage";

type OfferStatus = "active" | "paused" | "ended" | "expired";
type EffectiveOfferStatus = OfferStatus | "scheduled" | "sold_out";
type OfferStatusFilter = "all" | EffectiveOfferStatus;
type RequestStatus = "pending" | "approved" | "ready" | "fulfilled" | "declined" | "cancelled";
type RedemptionStatus = "pending" | "approved" | "ready" | "fulfilled" | "declined";

interface RewardOffer {
  id: number;
  title: string;
  description: string;
  terms: string;
  image: string | null;
  pricePhp: number;
  listedAt: string | null;
  quantityAvailable: number | null;
  maxPerUser: number;
  startsOn: string | null;
  endsOn: string | null;
  status: OfferStatus;
  effectiveStatus: EffectiveOfferStatus;
  createdAt: string;
}

interface LegacyRequest {
  id: number;
  rfid: string;
  userName: string;
  offerTitle: string;
  creditCost: number;
  regularPrice: number | null;
  discountedPrice: number | null;
  status: RequestStatus;
  requestedAt: string;
  resolutionNote: string | null;
}

interface Redemption {
  id: number;
  rfid: string;
  userName: string;
  rewardTitle: string;
  pricePhp: number;
  creditsApplied: number;
  discountPhp: number;
  amountDuePhp: number;
  creditsPerPesoUsed: number;
  snapshotEstimated?: boolean;
  status: RedemptionStatus;
  requestedAt: string;
  resolutionNote: string | null;
}

interface RewardsData {
  creditValidityDays: number;
  creditsPerPeso: number;
  newBadgeDays: number;
  offers: RewardOffer[];
  requests: LegacyRequest[];
  redemptions: Redemption[];
}

interface OfferForm {
  title: string;
  image: string;
  description: string;
  terms: string;
  pricePhp: string;
  quantityAvailable: string;
  maxPerUser: string;
  startsOn: string;
  endsOn: string;
  status: OfferStatus;
}

const emptyForm = (): OfferForm => ({
  title: "",
  image: "",
  description: "",
  terms: "",
  pricePhp: "",
  quantityAvailable: "",
  maxPerUser: "1",
  startsOn: "",
  endsOn: "",
  status: "active",
});

const inputStyle: React.CSSProperties = {
  width: "100%",
  minHeight: 36,
  padding: "7px 9px",
  borderRadius: 6,
  border: "1px solid var(--admin-border-strong)",
  background: "var(--admin-input)",
  color: "var(--admin-text)",
  boxSizing: "border-box",
};

const primaryButton: React.CSSProperties = {
  border: "1px solid var(--admin-border-strong)",
  background: "var(--admin-hover)",
  color: "var(--admin-text)",
  padding: "8px 12px",
  borderRadius: 7,
  fontWeight: 700,
  cursor: "pointer",
};

function manilaInputToUtc(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new Error("Enter a valid end date and time.");
  const [, year, month, day, hour, minute] = match.map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute)).toISOString();
}

function offerEndToManilaInput(value: string | null): string {
  if (!value) return "";
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = new Date(dateOnly ? `${value}T23:59:00+08:00` : value);
  if (Number.isNaN(parsed.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(parsed);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

function formatOfferEnd(value: string | null): string {
  if (!value) return "";
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = new Date(dateOnly ? `${value}T23:59:59.999+08:00` : value);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    month: "2-digit",
    day: "2-digit",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(parsed);
}

function formatManilaTimestamp(value: string): string {
  const parsed = new Date(`${value.replace(" ", "T")}Z`);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    dateStyle: "short",
    timeStyle: "short",
  }).format(parsed);
}

export default function AdminRewardsPanel({ token }: { token: string }) {
  const [data, setData] = useState<RewardsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState<OfferForm>(emptyForm);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [selectedImage, setSelectedImage] = useState<File | null>(null);
  const [removeCurrentImage, setRemoveCurrentImage] = useState(false);
  const [selectedImagePreview, setSelectedImagePreview] = useState<string | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [creditsPerPeso, setCreditsPerPeso] = useState("");
  const [newBadgeDays, setNewBadgeDays] = useState("7");
  const [offerStatusFilter, setOfferStatusFilter] = useState<OfferStatusFilter>("all");
  const [reactivatingOffer, setReactivatingOffer] = useState<RewardOffer | null>(null);
  const [reactivateEndOn, setReactivateEndOn] = useState("");
  const [reactivateNoEnd, setReactivateNoEnd] = useState(false);
  const [reactivateQuantity, setReactivateQuantity] = useState("");
  const [reactivationError, setReactivationError] = useState("");

  const authHeaders = useCallback((json = false): HeadersInit => ({
    Authorization: `Bearer ${token}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  }), [token]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`${API}/api/admin/rewards`, { headers: authHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Could not load rewards (${response.status}).`);
      const rewards = body as RewardsData;
      setData(rewards);
      setCreditsPerPeso(String(rewards.creditsPerPeso));
      setNewBadgeDays(String(rewards.newBadgeDays));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load rewards.");
    } finally {
      setLoading(false);
    }
  }, [authHeaders]);

  useEffect(() => { void load(); }, [load]);

  const refreshOfferStatuses = useCallback(async () => {
    try {
      const response = await fetch(`${API}/api/admin/rewards`, { headers: authHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Could not refresh offers (${response.status}).`);
      setData(current => current ? { ...current, offers: body.offers } : body as RewardsData);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not refresh offer statuses.");
    }
  }, [authHeaders]);

  useEffect(() => {
    const timer = window.setInterval(() => { void refreshOfferStatuses(); }, 60_000);
    return () => window.clearInterval(timer);
  }, [refreshOfferStatuses]);

  useEffect(() => {
    if (!selectedImage) {
      setSelectedImagePreview(null);
      return;
    }
    const preview = URL.createObjectURL(selectedImage);
    setSelectedImagePreview(preview);
    return () => URL.revokeObjectURL(preview);
  }, [selectedImage]);

  const saveConfig = async (path: string, payload: Record<string, number>) => {
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`${API}${path}`, {
        method: "PUT",
        headers: authHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Could not save setting (${response.status}).`);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save setting.");
    } finally {
      setSaving(false);
    }
  };

  const saveCreditsPerPeso = () => {
    const value = Number(creditsPerPeso);
    if (creditsPerPeso.trim() === "" || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
      setError("Credits per peso must be a whole number from 1 to 1,000,000.");
      return;
    }
    void saveConfig("/api/admin/config/credits-per-peso", { creditsPerPeso: value });
  };

  const submitOffer = async (event: React.FormEvent) => {
    event.preventDefault();
    let endsOnUtc = "";
    if (form.endsOn) {
      try {
        endsOnUtc = manilaInputToUtc(form.endsOn);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "Enter a valid end date and time.");
        return;
      }
      if (new Date(endsOnUtc).getTime() <= Date.now()) {
        setError("End date and time must be after the current time (Asia/Manila).");
        return;
      }
      if (form.startsOn) {
        const startsAt = new Date(`${form.startsOn}T00:00:00+08:00`);
        if (new Date(endsOnUtc).getTime() <= startsAt.getTime()) {
          setError("End date and time must be after the start date.");
          return;
        }
      }
    }
    setSaving(true);
    setError("");
    try {
      const payload = new FormData();
      payload.set("title", form.title);
      payload.set("description", form.description);
      payload.set("terms", form.terms);
      payload.set("pricePhp", form.pricePhp);
      payload.set("quantityAvailable", form.quantityAvailable);
      payload.set("maxPerUser", form.maxPerUser);
      payload.set("startsOn", form.startsOn);
      payload.set("endsOn", endsOnUtc);
      if (!(form.status === "expired" || form.status === "ended")) payload.set("status", form.status);
      if (selectedImage) payload.set("image", selectedImage);
      if (editingId !== null && removeCurrentImage) payload.set("removeImage", "true");
      const response = await fetch(`${API}/api/admin/rewards/offers${editingId === null ? "" : `/${editingId}`}`, {
        method: editingId === null ? "POST" : "PATCH",
        headers: authHeaders(),
        body: payload,
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Could not save offer (${response.status}).`);
      setForm(emptyForm());
      setEditingId(null);
      setSelectedImage(null);
      setRemoveCurrentImage(false);
      if (imageInputRef.current) imageInputRef.current.value = "";
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save offer.");
    } finally {
      setSaving(false);
    }
  };

  const editOffer = (offer: RewardOffer) => {
    setEditingId(offer.id);
    setSelectedImage(null);
    setRemoveCurrentImage(false);
    setForm({
      title: offer.title,
      image: offer.image ?? "",
      description: offer.description,
      terms: offer.terms,
      pricePhp: String(offer.pricePhp),
      quantityAvailable: offer.quantityAvailable === null ? "" : String(offer.quantityAvailable),
      maxPerUser: String(offer.maxPerUser),
      startsOn: offer.startsOn ?? "",
      endsOn: offerEndToManilaInput(offer.endsOn),
      status: offer.effectiveStatus === "expired" ? "expired" : offer.status,
    });
  };

  const clearOfferForm = () => {
    setEditingId(null);
    setForm(emptyForm());
    setSelectedImage(null);
    setRemoveCurrentImage(false);
    if (imageInputRef.current) imageInputRef.current.value = "";
  };

  const chooseImage = (file: File | undefined) => {
    if (!file) return;
    const allowedTypes = ["image/png", "image/jpeg", "image/webp"];
    if (!allowedTypes.includes(file.type)) {
      setError("Choose a PNG, JPG, JPEG, or WEBP image.");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError("Image must be 2 MB or smaller.");
      return;
    }
    setError("");
    setSelectedImage(file);
    setRemoveCurrentImage(false);
  };

  const deleteOffer = async (offer: RewardOffer) => {
    if (!window.confirm(`Delete offer "${offer.title}"? This cannot be undone.`)) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`${API}/api/admin/rewards/offers/${offer.id}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Could not delete offer (${response.status}).`);
      if (editingId === offer.id) clearOfferForm();
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not delete offer.");
    } finally {
      setSaving(false);
    }
  };

  const setOfferStatus = async (offer: RewardOffer, status: OfferStatus) => {
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`${API}/api/admin/rewards/offers/${offer.id}`, {
        method: "PATCH",
        headers: authHeaders(true),
        body: JSON.stringify({ status }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Could not update reward (${response.status}).`);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update reward.");
    } finally {
      setSaving(false);
    }
  };

  const openReactivateDialog = (offer: RewardOffer) => {
    setReactivationError("");
    setReactivatingOffer(offer);
    setReactivateEndOn("");
    setReactivateNoEnd(false);
    setReactivateQuantity(offer.quantityAvailable === null ? "" : String(offer.quantityAvailable));
  };

  const reactivateOffer = async () => {
    if (!reactivatingOffer) return;
    let endsOn: string | null = null;
    if (!reactivateNoEnd) {
      if (!reactivateEndOn) {
        setReactivationError("Choose a new end date and time or select no end date.");
        return;
      }
      try {
        endsOn = manilaInputToUtc(reactivateEndOn);
      } catch (reason) {
        setReactivationError(reason instanceof Error ? reason.message : "Enter a valid end date and time.");
        return;
      }
      if (new Date(endsOn).getTime() <= Date.now()) {
        setReactivationError("End date and time must be after the current time (Asia/Manila).");
        return;
      }
    }
    setSaving(true);
    setReactivationError("");
    try {
      const body: { endsOn: string | null; quantityAvailable?: number | null } = { endsOn };
      if (reactivatingOffer.quantityAvailable !== null) {
        if (reactivateQuantity.trim() === "") {
          setReactivationError("Enter a quantity for this limited-stock offer.");
          return;
        }
        const quantity = Number(reactivateQuantity);
        if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1_000_000) {
          setReactivationError("Quantity must be a whole number from 0 to 1,000,000.");
          return;
        }
        body.quantityAvailable = quantity;
      }
      const response = await fetch(`${API}/api/admin/rewards/offers/${reactivatingOffer.id}/reactivate`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Could not reactivate offer (${response.status}).`);
      setReactivatingOffer(null);
      await load();
    } catch (reason) {
      setReactivationError(reason instanceof Error ? reason.message : "Could not reactivate offer.");
    } finally {
      setSaving(false);
    }
  };

  const updateStatus = async (
    endpoint: "redemptions" | "requests",
    item: Redemption | LegacyRequest,
    status: "approved" | "ready" | "fulfilled" | "declined",
  ) => {
    const note = status === "declined" ? window.prompt("Optional note for the user:", "") : "";
    if (note === null) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`${API}/api/admin/rewards/${endpoint}/${item.id}/status`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ status, note }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Could not update status (${response.status}).`);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update status.");
    } finally {
      setSaving(false);
    }
  };

  if (loading && !data) return <div style={{ color: "var(--admin-muted)", padding: 18 }}>Loading rewards...</div>;

  const sortedOffers = [...(data?.offers ?? [])].sort((left, right) => {
    const rank: Record<EffectiveOfferStatus, number> = {
      active: 0, scheduled: 1, paused: 2, expired: 3, ended: 4, sold_out: 5,
    };
    return rank[left.effectiveStatus] - rank[right.effectiveStatus] || right.id - left.id;
  });
  const visibleOffers = sortedOffers.filter(offer =>
    offerStatusFilter === "all" || offer.effectiveStatus === offerStatusFilter
  );

  return (
    <div style={{
      display: "flex",
      flexDirection: "column",
      gap: 14,
      paddingBottom: 18,
      flex: "1 1 0",
      minHeight: 0,
      overflowY: "auto",
      overscrollBehavior: "contain",
      WebkitOverflowScrolling: "touch",
      textAlign: "left",
    }}>
      {error && <div role="alert" style={{ color: "var(--kiosk-danger-text)", fontSize: 13 }}>{error}</div>}

      <section style={sectionStyle}>
        <h2 style={sectionTitle}>RFID credit expiration</h2>
        <p style={helperText}>
          Each new credit grant expires {data?.creditValidityDays ?? 180} days after it is earned. Redemption discounts use only the credits selected by the user.
        </p>
      </section>

      <section style={sectionStyle}>
        <h2 style={sectionTitle}>Offer pricing settings</h2>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 10 }}>
          <label style={labelStyle}>Credits per ₱1
            <input type="number" min={1} max={1000000} step={1} value={creditsPerPeso} onChange={event => setCreditsPerPeso(event.target.value)} style={inputStyle} />
            <span style={helperText}>
              {data
                ? `Saved rate: ${data.creditsPerPeso} credits = ₱1; 100 credits = ₱${(Number(10000n / BigInt(data.creditsPerPeso)) / 100).toFixed(2)} discount.`
                : "Loading saved conversion rate..."}
            </span>
            <button type="button" disabled={saving} onClick={saveCreditsPerPeso} style={primaryButton}>Save conversion rate</button>
          </label>
          <label style={labelStyle}>“New” badge duration (days)
            <input type="number" min={1} max={365} step={1} value={newBadgeDays} onChange={event => setNewBadgeDays(event.target.value)} style={inputStyle} />
            <span style={helperText}>The badge is based on the offer’s listed date.</span>
            <button type="button" disabled={saving} onClick={() => void saveConfig("/api/admin/config/reward-new-badge-days", { newBadgeDays: Number(newBadgeDays) })} style={primaryButton}>Save badge duration</button>
          </label>
        </div>
      </section>

      <section style={sectionStyle}>
        <h2 style={sectionTitle}>{editingId === null ? "Create offer" : `Edit offer #${editingId}`}</h2>
        <form onSubmit={event => void submitOffer(event)} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 9 }}>
          <label style={labelStyle}>Offer name (shown to users)
            <input required maxLength={100} value={form.title} onChange={event => setForm({ ...form, title: event.target.value })} style={inputStyle} />
          </label>
          <label style={labelStyle}>Price (₱)
            <input required type="number" min={0} step={0.01} value={form.pricePhp} onChange={event => setForm({ ...form, pricePhp: event.target.value })} style={inputStyle} />
          </label>
          <div style={{ ...labelStyle, gridColumn: "1 / -1" }}>
            <span>Offer image (optional)</span>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={event => chooseImage(event.target.files?.[0])}
              style={inputStyle}
            />
            {(selectedImagePreview || (form.image && !removeCurrentImage)) && (
              <img
                src={selectedImagePreview ?? getOfferImageSource(form.image)}
                alt="Offer preview"
                onError={handleOfferImageError}
                style={{ width: "100%", maxWidth: 260, maxHeight: 150, objectFit: "contain", borderRadius: 7, background: "var(--admin-hover)" }}
              />
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" onClick={() => imageInputRef.current?.click()} style={primaryButton}>
                {selectedImage || (form.image && !removeCurrentImage) ? "Replace image" : "Choose image"}
              </button>
              {(selectedImage || (form.image && !removeCurrentImage)) && (
                <button type="button" onClick={() => {
                  setSelectedImage(null);
                  setRemoveCurrentImage(editingId !== null);
                  if (imageInputRef.current) imageInputRef.current.value = "";
                }} style={primaryButton}>Remove image</button>
              )}
            </div>
            <span style={helperText}>PNG, JPG, JPEG, or WEBP · maximum 2 MB</span>
          </div>
          <label style={labelStyle}>Quantity (blank = unlimited)
            <input type="number" min={0} step={1} value={form.quantityAvailable} onChange={event => setForm({ ...form, quantityAvailable: event.target.value })} style={inputStyle} />
          </label>
          <label style={labelStyle}>Max redemptions per RFID user
            <input required type="number" min={1} step={1} value={form.maxPerUser} onChange={event => setForm({ ...form, maxPerUser: event.target.value })} style={inputStyle} />
          </label>
          <label style={labelStyle}>Start date (optional)
            <input type="date" value={form.startsOn} onChange={event => setForm({ ...form, startsOn: event.target.value })} style={inputStyle} />
          </label>
          <label style={labelStyle}>End date &amp; time (optional)
            <input type="datetime-local" value={form.endsOn} onChange={event => setForm({ ...form, endsOn: event.target.value })} style={inputStyle} />
            <span style={helperText}>Asia/Manila time. Leave blank for no expiry.</span>
          </label>
          {editingId !== null && !["expired", "ended"].includes(data?.offers.find(offer => offer.id === editingId)?.effectiveStatus ?? "") && <label style={labelStyle}>Status
            <select value={form.status} onChange={event => setForm({ ...form, status: event.target.value as OfferStatus })} style={inputStyle}>
              <option value="active">Active</option><option value="paused">Paused</option><option value="ended">Ended</option>
            </select>
          </label>}
          <label style={{ ...labelStyle, gridColumn: "1 / -1" }}>Description
            <textarea maxLength={2000} rows={2} value={form.description} onChange={event => setForm({ ...form, description: event.target.value })} style={{ ...inputStyle, resize: "vertical" }} />
          </label>
          <label style={{ ...labelStyle, gridColumn: "1 / -1" }}>Terms and availability notes
            <textarea maxLength={2000} rows={2} value={form.terms} onChange={event => setForm({ ...form, terms: event.target.value })} style={{ ...inputStyle, resize: "vertical" }} />
          </label>
          <div style={{ display: "flex", gap: 8, gridColumn: "1 / -1" }}>
            <button type="submit" disabled={saving} style={primaryButton}>{editingId === null ? "Create offer" : "Save changes"}</button>
            {editingId !== null && <button type="button" disabled={saving} onClick={clearOfferForm} style={primaryButton}>Cancel edit</button>}
          </div>
        </form>
      </section>

      <section style={sectionStyle}>
        <h2 style={sectionTitle}>Offers</h2>
        <label style={{ ...labelStyle, maxWidth: 250 }}>Filter offers
          <select value={offerStatusFilter} onChange={event => setOfferStatusFilter(event.target.value as OfferStatusFilter)} style={inputStyle}>
            <option value="all">All</option>
            <option value="active">Active</option>
            <option value="scheduled">Scheduled</option>
            <option value="paused">Paused</option>
            <option value="expired">Expired</option>
            <option value="ended">Ended</option>
          </select>
        </label>
        <div style={{ display: "grid", gap: 8 }}>
          {visibleOffers.length ? visibleOffers.map(offer => (
            <article key={offer.id} style={cardStyle}>
              <div>
                <strong style={{ color: "var(--admin-text)" }}>{offer.title}</strong>
                <span style={{
                  marginLeft: 8,
                  color: offer.effectiveStatus === "active" ? "var(--kiosk-success-text)"
                    : offer.effectiveStatus === "expired" || offer.effectiveStatus === "ended" ? "var(--kiosk-danger-text)"
                      : "var(--admin-muted)",
                  fontSize: 11,
                  fontWeight: 700,
                }}>
                  {offer.effectiveStatus === "expired"
                    ? `Expired: ${formatOfferEnd(offer.endsOn)}`
                    : offer.effectiveStatus}
                </span>
                <div style={helperText}>₱{offer.pricePhp.toFixed(2)} · {offer.quantityAvailable === null ? "Unlimited stock" : `${offer.quantityAvailable} in stock`} · max {offer.maxPerUser}/user</div>
                <div style={helperText}>Listed: {offer.listedAt ? formatManilaTimestamp(offer.listedAt) : "not listed"}</div>
                <img src={getOfferImageSource(offer.image)} alt="" onError={handleOfferImageError} style={{ width: 100, height: 64, objectFit: "cover", borderRadius: 6, marginTop: 6 }} />
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <button type="button" onClick={() => editOffer(offer)} style={primaryButton}>Edit</button>
                {offer.effectiveStatus === "expired" || offer.effectiveStatus === "ended"
                  ? <button type="button" disabled={saving} onClick={() => openReactivateDialog(offer)} style={primaryButton}>Reactivate</button>
                  : <button type="button" disabled={saving} onClick={() => void setOfferStatus(offer, offer.status === "active" ? "paused" : "active")} style={primaryButton}>{offer.status === "active" ? "Pause" : "Activate / relist"}</button>}
                {offer.effectiveStatus !== "ended" && <button type="button" disabled={saving} onClick={() => void setOfferStatus(offer, "ended")} style={primaryButton}>End</button>}
                <button type="button" disabled={saving} onClick={() => void deleteOffer(offer)} style={primaryButton}>Delete</button>
              </div>
            </article>
          )) : <div style={helperText}>{data?.offers.length ? "No offers match this filter." : "No offers have been created."}</div>}
        </div>
      </section>

      <section style={sectionStyle}>
        <h2 style={sectionTitle}>Redemptions</h2>
        <div style={{ display: "grid", gap: 8 }}>
          {data?.redemptions.length ? data.redemptions.map(redemption => (
            <article key={redemption.id} style={cardStyle}>
              <div>
                <strong style={{ color: "var(--admin-text)" }}>{redemption.rewardTitle}</strong>
                <span style={{ marginLeft: 8, color: statusColor(redemption.status), fontSize: 12, fontWeight: 800, textTransform: "capitalize" }}>{redemption.status}</span>
                <div style={helperText}>
                  Offer {redemption.rewardTitle} · {redemption.userName} · RFID {redemption.rfid} · Offer price ₱{redemption.pricePhp.toFixed(2)} · {redemption.creditsApplied} credits used · Discount ₱{redemption.discountPhp.toFixed(2)} · Amount to collect ₱{redemption.amountDuePhp.toFixed(2)}
                </div>
                <div style={helperText}>{new Date(`${redemption.requestedAt.replace(" ", "T")}Z`).toLocaleString()} · rate {redemption.creditsPerPesoUsed} credits/₱{redemption.snapshotEstimated ? " · estimated from current rate" : " · redemption-time snapshot"}</div>
                {redemption.resolutionNote && <div style={helperText}>{redemption.resolutionNote}</div>}
              </div>
              <StatusActions item={redemption} saving={saving} onUpdate={(status) => void updateStatus("redemptions", redemption, status)} />
            </article>
          )) : <div style={helperText}>No redemptions yet.</div>}
        </div>
      </section>

      {!!data?.requests.length && <section style={sectionStyle}>
        <h2 style={sectionTitle}>Previous fixed-credit requests</h2>
        <div style={{ display: "grid", gap: 8 }}>
          {data.requests.map(request => (
            <article key={request.id} style={cardStyle}>
              <div>
                <strong style={{ color: "var(--admin-text)" }}>{request.offerTitle}</strong>
                <span style={{ marginLeft: 8, color: "var(--admin-muted)", fontSize: 11 }}>{request.status}</span>
                <div style={helperText}>{request.userName} · RFID {request.rfid} · {request.creditCost} credits · Pay ₱{(request.discountedPrice ?? 0).toFixed(2)}</div>
                {request.resolutionNote && <div style={helperText}>{request.resolutionNote}</div>}
              </div>
              <StatusActions item={request} saving={saving} onUpdate={(status) => void updateStatus("requests", request, status)} />
            </article>
          ))}
        </div>
      </section>}
      {reactivatingOffer && (
        <div role="dialog" aria-modal="true" aria-labelledby="reactivate-offer-title" style={{
          position: "fixed", inset: 0, zIndex: 12000, background: "rgba(0, 0, 0, 0.62)",
          display: "grid", placeItems: "center", padding: 18,
        }}>
          <div style={{
            width: "min(100%, 430px)", display: "grid", gap: 12, padding: 18,
            borderRadius: 12, border: "1px solid var(--admin-border-strong)",
            background: "var(--admin-surface)", color: "var(--admin-text)",
          }}>
            <h2 id="reactivate-offer-title" style={{ ...sectionTitle, marginBottom: 0 }}>
              Reactivate {reactivatingOffer.title}
            </h2>
            <label style={labelStyle}>New end date &amp; time (Asia/Manila)
              <input
                type="datetime-local"
                value={reactivateEndOn}
                disabled={reactivateNoEnd}
                onChange={event => setReactivateEndOn(event.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--admin-muted)", fontSize: 12 }}>
              <input type="checkbox" checked={reactivateNoEnd} onChange={event => setReactivateNoEnd(event.target.checked)} />
              No end date
            </label>
            {reactivatingOffer.quantityAvailable !== null && (
              <label style={labelStyle}>Stock quantity
                <input type="number" min={0} max={1000000} step={1} value={reactivateQuantity} onChange={event => setReactivateQuantity(event.target.value)} style={inputStyle} />
              </label>
            )}
            {reactivationError && <div role="alert" style={{ color: "var(--kiosk-danger-text)", fontSize: 12 }}>{reactivationError}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
              <button type="button" disabled={saving} onClick={() => setReactivatingOffer(null)} style={primaryButton}>Cancel</button>
              <button type="button" disabled={saving} onClick={() => void reactivateOffer()} style={primaryButton}>Reactivate offer</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function StatusActions({
  item,
  saving,
  onUpdate,
}: {
  item: { status: RequestStatus | RedemptionStatus };
  saving: boolean;
  onUpdate: (status: "approved" | "ready" | "fulfilled" | "declined") => void;
}) {
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
      {item.status === "pending" && <>
        <button type="button" disabled={saving} onClick={() => onUpdate("approved")} style={primaryButton}>Approve</button>
        <button type="button" disabled={saving} onClick={() => onUpdate("declined")} style={primaryButton}>Decline</button>
      </>}
      {item.status === "approved" && <>
        <button type="button" disabled={saving} onClick={() => onUpdate("ready")} style={primaryButton}>Ready for pickup</button>
        <button type="button" disabled={saving} onClick={() => onUpdate("fulfilled")} style={primaryButton}>Fulfill</button>
        <button type="button" disabled={saving} onClick={() => onUpdate("declined")} style={primaryButton}>Decline</button>
      </>}
      {item.status === "ready" && <>
        <button type="button" disabled={saving} onClick={() => onUpdate("fulfilled")} style={primaryButton}>Fulfill</button>
        <button type="button" disabled={saving} onClick={() => onUpdate("declined")} style={primaryButton}>Decline</button>
      </>}
    </div>
  );
}

const sectionStyle: React.CSSProperties = {
  border: "1px solid var(--admin-border)",
  borderRadius: 10,
  padding: 14,
  background: "var(--admin-surface)",
};
const sectionTitle: React.CSSProperties = { margin: "0 0 10px", color: "var(--admin-text)", fontSize: 16 };
function statusColor(status: string) {
  if (status === "approved" || status === "ready" || status === "fulfilled") return "var(--kiosk-success-text)";
  if (status === "declined" || status === "cancelled") return "var(--kiosk-danger-text)";
  return "var(--kiosk-accent-text)";
}

const helperText: React.CSSProperties = { color: "var(--admin-muted)", fontSize: 12, marginTop: 5, lineHeight: 1.5, textAlign: "left" };
const labelStyle: React.CSSProperties = { color: "var(--admin-muted)", fontSize: 11, display: "grid", gap: 5, minWidth: 0, alignContent: "start", alignItems: "stretch", textAlign: "left" };
const cardStyle: React.CSSProperties = {
  border: "1px solid var(--admin-border)",
  borderRadius: 8,
  padding: 10,
  display: "flex",
  justifyContent: "space-between",
  gap: 12,
  flexWrap: "wrap",
};
