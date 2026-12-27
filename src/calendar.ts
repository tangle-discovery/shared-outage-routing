// Business calendars and cutoffs. A chain confirmation never stops the clock: the clock
// runs until recipient funds are usable at the destination.

export interface BusinessCalendar {
  id: string;
  // IANA-ish; we treat all times as UTC for determinism in the synthetic model.
  timezone: string;
  weekend: number[]; // 0=Sun .. 6=Sat
  holidays: string[]; // YYYY-MM-DD
  // daily cutoff wall-clock times in "HH:MM"; a leg accepted after the last cutoff waits
  // to the next business day's first window open.
  cutoffs: string[];
  openTime: string; // "HH:MM" first processing window on a business day
}

export const CALENDARS: Record<string, BusinessCalendar> = {
  "US-FED": {
    id: "US-FED",
    timezone: "UTC",
    weekend: [0, 6],
    holidays: ["2026-01-01", "2026-07-04", "2026-12-25"],
    cutoffs: ["16:00"],
    openTime: "09:00",
  },
  "MX-SPEI": {
    id: "MX-SPEI",
    timezone: "UTC",
    weekend: [0, 6],
    holidays: ["2026-01-01", "2026-02-02", "2026-12-25"],
    cutoffs: ["17:00"],
    openTime: "09:00",
  },
  "CRYPTO-24": {
    id: "CRYPTO-24",
    timezone: "UTC",
    weekend: [],
    holidays: [],
    cutoffs: [],
    openTime: "00:00",
  },
  "EU-TARGET": {
    id: "EU-TARGET",
    timezone: "UTC",
    weekend: [0, 6],
    holidays: ["2026-01-01", "2026-12-25", "2026-12-26"],
    cutoffs: ["15:30"],
    openTime: "08:00",
  },
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function dayKey(t: Date): string {
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function isBusinessDay(cal: BusinessCalendar, t: Date): boolean {
  if (cal.weekend.includes(t.getUTCDay())) return false;
  if (cal.holidays.includes(dayKey(t))) return false;
  return true;
}

function atTime(base: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), h, m, 0, 0));
  return d;
}

// Earliest time at or after `from` when the calendar next processes a leg.
export function nextWindow(cal: BusinessCalendar, from: Date): Date {
  if (cal.cutoffs.length === 0 && cal.holidays.length === 0 && cal.weekend.length === 0) return from;
  let t = new Date(from.getTime());
  for (let guard = 0; guard < 400; guard++) {
    if (isBusinessDay(cal, t)) {
      const open = atTime(t, cal.openTime);
      if (t < open) return open;
      const last = cal.cutoffs.length ? atTime(t, cal.cutoffs[cal.cutoffs.length - 1]) : atTime(t, "23:59");
      if (t <= last) return t;
      // past cutoff: roll to next day
      t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 0, 0, 0, 0));
    } else {
      t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 0, 0, 0, 0));
    }
  }
  return t;
}

// Smallest delay (seconds) from `from` until the next processing window.
export function cutoffDelaySec(cal: BusinessCalendar, from: Date): number {
  const w = nextWindow(cal, from);
  return Math.max(0, Math.round((w.getTime() - from.getTime()) / 1000));
}
