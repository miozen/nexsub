export const OUTBOX_MAX_ATTEMPTS = 5;
export const HEARTBEAT_STALE_MINUTES = 130;

const BACKOFF_SCHEDULE_SECONDS = [60, 180, 600, 1800, 3600] as const;

/**
 * Compute retry delay honoring Telegram's `retry_after` header/parameter (D222, AC-M10).
 */
export function computeOutboxBackoffSeconds(
  attemptsAfterFailure: number,
  retryAfterSeconds?: number | null,
): number {
  const idx = Math.max(0, Math.min(attemptsAfterFailure - 1, BACKOFF_SCHEDULE_SECONDS.length - 1));
  const base = BACKOFF_SCHEDULE_SECONDS[idx] ?? 3600;
  const telegramWait =
    retryAfterSeconds && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : 0;
  return Math.max(base, telegramWait);
}

/**
 * Extract local `yyyy-MM-dd` and `HH:mm` in the configured IANA timezone and check
 * whether daily notification time (e.g. `09:00`) has been reached (D161, D270).
 */
export function evaluateLocalNotifyWindow(
  timezone: string,
  dailyNotifyTime: string,
  now: Date = new Date(),
): { localDate: string; localTime: string; windowReached: boolean } {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  const parts = formatter.formatToParts(now);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const year = map.get("year") ?? "1970";
  const month = map.get("month") ?? "01";
  const day = map.get("day") ?? "01";
  const rawHour = map.get("hour") ?? "00";
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = map.get("minute") ?? "00";

  const localDate = `${year}-${month}-${day}`;
  const localTime = `${hour}:${minute}`;
  const normalizedTarget = /^\d{2}:\d{2}$/.test(dailyNotifyTime) ? dailyNotifyTime : "09:00";

  return {
    localDate,
    localTime,
    windowReached: localTime >= normalizedTarget,
  };
}

/**
 * Heartbeat is flagged abnormal when > 2 hourly cycles (~130 minutes) have elapsed (D220, AC-15).
 */
export function isHeartbeatStale(
  lastStartedAtIso: string | null,
  now: Date = new Date(),
  thresholdMinutes: number = HEARTBEAT_STALE_MINUTES,
): boolean {
  if (!lastStartedAtIso) {
    return true;
  }
  const ms = Date.parse(lastStartedAtIso);
  if (!Number.isFinite(ms)) {
    return true;
  }
  return now.getTime() - ms > thresholdMinutes * 60 * 1000;
}

/**
 * Sanitize external error strings so Bot tokens or secrets never enter logs/DB (D226, AC-M11).
 */
export function sanitizeBotErrorMessage(message: string, botToken?: string | null): string {
  let cleaned = message;
  if (botToken && botToken.trim().length > 0) {
    cleaned = cleaned.replaceAll(botToken.trim(), "[REDACTED_TOKEN]");
  }
  cleaned = cleaned.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]");
  return cleaned.slice(0, 300);
}
