// Times by the device's time zone.

// How far `timeZone`'s clock is ahead of UTC at `at`, in ms.
function zoneOffset(at: number, timeZone: string): number {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) - Math.floor(at / 1000) * 1000;
}

// Where History starts: midnight on the oldest week's Monday in the device's time zone, so the server's weeks are the
// screen's and the oldest isn't cut short [HIS-01]. UTC until a device has sent its zone.
export function historySince(now: Date, weeks: number, timeZone = "UTC"): string {
  const local = new Date(now.getTime() + zoneOffset(now.getTime(), timeZone));
  const monday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - ((local.getUTCDay() + 6) % 7) - 7 * (weeks - 1));
  // The offset at that midnight, which a daylight saving change since may have moved.
  return new Date(monday - zoneOffset(monday - zoneOffset(monday, timeZone), timeZone)).toISOString();
}

// A time zone this server's Intl knows [HIS-01].
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}
