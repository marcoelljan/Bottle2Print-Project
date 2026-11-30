import { isValidIsoDate } from "./rfidCredits";

export type StoredOfferStatus = "active" | "paused" | "ended" | "expired";
export type EffectiveOfferStatus = StoredOfferStatus | "scheduled" | "sold_out";

export interface OfferStatusInput {
  status: StoredOfferStatus;
  startsOn: string | null;
  endsOn: string | null;
  quantityAvailable: number | null;
}

export function parseOfferDate(value: string | null, boundary: "start" | "end" = "start"): Date | null {
  if (!value) return null;
  if (isValidIsoDate(value)) {
    const time = boundary === "start" ? "00:00:00.000" : "23:59:59.999";
    const parsed = new Date(`${value}T${time}+08:00`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function isValidOfferDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (isValidIsoDate(value)) return true;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match || !isValidIsoDate(match[1])) return false;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4] ?? "0");
  const offsetHour = Number(match[6] ?? "0");
  const offsetMinute = Number(match[7] ?? "0");
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 14 || offsetMinute > 59) return false;
  return !Number.isNaN(new Date(value).getTime());
}

export function getEffectiveOfferStatus(
  offer: OfferStatusInput,
  now: Date = new Date(),
): EffectiveOfferStatus {
  if (offer.status === "ended") return "ended";
  if (offer.status === "expired") return "expired";

  const end = parseOfferDate(offer.endsOn, "end");
  if (end && end.getTime() <= now.getTime()) return "expired";
  if (offer.status === "paused") return "paused";

  const start = parseOfferDate(offer.startsOn, "start");
  if (start && start.getTime() > now.getTime()) return "scheduled";
  if (offer.quantityAvailable !== null && offer.quantityAvailable <= 0) return "sold_out";
  return "active";
}

export function offerDateIsAfterNow(value: string | null, now: Date = new Date()): boolean {
  const date = parseOfferDate(value, "end");
  return date !== null && date.getTime() > now.getTime();
}
