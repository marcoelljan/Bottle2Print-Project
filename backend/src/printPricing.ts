import { db } from "./db";

export interface PrintPricing {
  bwCreditsPerPage: number;
  colorCreditsPerPage: number;
  maxCopiesPerJob: number;
}

export type PrintColorMode = "bw" | "color";

const MAX_CREDITS_PER_PAGE = 1_000_000;
const DEFAULT_MAX_COPIES_PER_JOB = 10;

export function getMaxCopiesPerJob(): number {
  const row = db.prepare("SELECT value FROM system_config WHERE key = 'max_copies_per_job'").get() as { value: string } | undefined;
  const value = Number(row?.value ?? DEFAULT_MAX_COPIES_PER_JOB);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error("The maximum copies-per-job setting is missing or invalid.");
  }
  return value;
}

export function isValidMaxCopies(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 100;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS print_pricing (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    bw_credits_per_page INTEGER NOT NULL CHECK (bw_credits_per_page BETWEEN 1 AND ${MAX_CREDITS_PER_PAGE}),
    color_credits_per_page INTEGER NOT NULL CHECK (color_credits_per_page BETWEEN 1 AND ${MAX_CREDITS_PER_PAGE})
  );
  INSERT OR IGNORE INTO print_pricing (id, bw_credits_per_page, color_credits_per_page)
  VALUES (1, 3, 8);
`);

export function isValidPrintRate(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_CREDITS_PER_PAGE;
}

export function getPrintPricing(): PrintPricing {
  const row = db.prepare(`
    SELECT bw_credits_per_page AS bwCreditsPerPage,
           color_credits_per_page AS colorCreditsPerPage
    FROM print_pricing
    WHERE id = 1
  `).get() as Omit<PrintPricing, "maxCopiesPerJob"> | undefined;

  if (!row) throw new Error("Print pricing is not configured.");
  return { ...row, maxCopiesPerJob: getMaxCopiesPerJob() };
}

export function calculatePrintCredits(
  pages: number,
  colorMode: PrintColorMode,
  pricing: PrintPricing = getPrintPricing()
): number {
  if (!Number.isSafeInteger(pages) || pages < 1) {
    throw new Error("Print page count must be a positive whole number.");
  }
  const creditsPerPage = colorMode === "color"
    ? pricing.colorCreditsPerPage
    : pricing.bwCreditsPerPage;
  const total = pages * creditsPerPage;
  if (!Number.isSafeInteger(total)) throw new Error("Print credit total is too large.");
  return total;
}

export function savePrintPricing(pricing: Omit<PrintPricing, "maxCopiesPerJob">, maxCopiesPerJob = getMaxCopiesPerJob()): PrintPricing {
  db.prepare(`
    UPDATE print_pricing
    SET bw_credits_per_page = ?, color_credits_per_page = ?
    WHERE id = 1
  `).run(pricing.bwCreditsPerPage, pricing.colorCreditsPerPage);
  db.prepare(`
    INSERT INTO system_config (key, value) VALUES ('max_copies_per_job', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(maxCopiesPerJob));

  return getPrintPricing();
}
