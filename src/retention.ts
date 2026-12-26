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
