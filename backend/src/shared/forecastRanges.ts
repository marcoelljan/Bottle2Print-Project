export const FORECAST_RANGES = [7, 14, 30, 90, 365] as const;

export type ForecastRange = (typeof FORECAST_RANGES)[number];

export const DEFAULT_FORECAST_RANGE: ForecastRange = 14;

export const FORECAST_RANGE_OPTIONS = [
  { value: 7, label: "7 Days" },
  { value: 14, label: "14 Days" },
  { value: 30, label: "30 Days" },
  { value: 90, label: "90 Days" },
  { value: 365, label: "1 Year" },
] as const satisfies readonly { value: ForecastRange; label: string }[];
