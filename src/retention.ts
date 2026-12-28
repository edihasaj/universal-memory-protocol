// Keep the portable record schema's retention pattern in sync with this grammar.
export const RETENTION_DURATION =
  /^P(?=\d|T\d)(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

export function parseRetentionMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = RETENTION_DURATION.exec(value);
  if (!match) return undefined;

  const [, years, months, weeks, days, hours, minutes, seconds] = match;
  const day = 86_400_000;
  const duration =
    Number(years ?? 0) * 365 * day +
    Number(months ?? 0) * 30 * day +
    Number(weeks ?? 0) * 7 * day +
    Number(days ?? 0) * day +
    Number(hours ?? 0) * 3_600_000 +
    Number(minutes ?? 0) * 60_000 +
    Number(seconds ?? 0) * 1000;
  return Number.isFinite(duration) ? duration : undefined;
}

/**
 * Earlier releases accepted "P", "PT" (zero) and a dangling "T" after date
 * components, so stored records may carry them. Returns the strict spelling of
 * those values and anything else unchanged. Writes of new records stay strict.
 */
export function normalizeStoredRetention<T>(value: T): T | string {
  if (typeof value !== "string") return value;
  if (value === "P" || value === "PT") return "P0D";
  const trimmed = value.replace(/(\d[YMWD])T$/, "$1");
  return trimmed !== value && RETENTION_DURATION.test(trimmed) ? trimmed : value;
}

/** Parse a persisted retention value, including the legacy spellings. */
export function parseStoredRetentionMs(value: unknown): number | undefined {
  return parseRetentionMs(normalizeStoredRetention(value));
}
