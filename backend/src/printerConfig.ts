const DEFAULT_PRINTER_NAME = "Canon_TS200_series_USB";
const configuredPrinterName = process.env.PRINTER_NAME?.trim() || DEFAULT_PRINTER_NAME;

if (!/^[A-Za-z0-9_.-]+$/.test(configuredPrinterName)) {
  throw new Error("PRINTER_NAME contains unsupported characters.");
}

export const PRINTER_NAME = configuredPrinterName;
