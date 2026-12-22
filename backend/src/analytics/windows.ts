/**
 * The windows of lab 5 computed from the whole set of events at once (O5.5), with the rules of
 * the stream: one event_id counts once, only check_in, one hour [start, end) by event time, and
 * only windows that the watermark has passed: end <= latest event time - allowed lateness.
 * Plain TypeScript without decorators: the experiments import this file directly.
 */
export interface StayEvent {
  event_id: string;
  hotel_id: string;
  kind: string;
  event_time: string;
}

export interface Window {
  hotel_id: string;
  window_start: string;
  window_end: string;
  check_ins: number;
}

const HOUR_MS = 3_600_000;

/** A record that the stream cannot use (no id or no time) is skipped here too. */
export function parseStayEvent(value: string): StayEvent | undefined {
  try {
    const event = JSON.parse(value) as Partial<StayEvent>;
    return typeof event.event_id === 'string' && !Number.isNaN(Date.parse(String(event.event_time)))
      ? (event as StayEvent)
      : undefined;
  } catch {
    return undefined;
  }
}

export function finalizedWindows(events: StayEvent[], watermarkMinutes: number): Window[] {
  const seen = new Set<string>();
  const counts = new Map<string, { hotel: string; start: number; count: number }>();
  let latest = -Infinity;
  for (const event of events) {
    const time = Date.parse(event.event_time);
    latest = Math.max(latest, time);
    if (seen.has(event.event_id)) {
      continue;
    }
    seen.add(event.event_id);
    if (event.kind !== 'check_in') {
      continue;
    }
    const start = Math.floor(time / HOUR_MS) * HOUR_MS;
    const key = `${start} ${event.hotel_id}`;
    const window = counts.get(key) ?? { hotel: event.hotel_id, start, count: 0 };
    window.count += 1;
    counts.set(key, window);
  }
  const watermark = latest - watermarkMinutes * 60_000;
  return [...counts.values()]
    .filter((window) => window.start + HOUR_MS <= watermark)
    .sort((a, b) => a.start - b.start || a.hotel.localeCompare(b.hotel))
    .map((window) => ({
      hotel_id: window.hotel,
      window_start: new Date(window.start).toISOString(),
      window_end: new Date(window.start + HOUR_MS).toISOString(),
      check_ins: window.count,
    }));
}
