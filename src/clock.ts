// Clinic time. Slots are local wall-clock strings like "2026-12-08T10:30".
export const CLINIC_TZ = "America/New_York";
export const OPEN_MINUTES = 9 * 60; // 9:00 AM
export const CLOSE_MINUTES = 17 * 60; // last slot starts 4:30 PM
export const SLOT_MINUTES = 30;
export const DAYS_AHEAD = 8;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export interface LocalNow {
  date: string; // YYYY-MM-DD
  minutes: number; // minutes since local midnight
  weekday: string;
}

export function clinicNow(now: Date, timeZone = CLINIC_TZ): LocalNow {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  return { date, minutes: Number(get("hour")) * 60 + Number(get("minute")), weekday: weekdayOf(date) };
}

function utcOf(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

export function addDays(date: string, days: number): string {
  return new Date(utcOf(date) + days * 86_400_000).toISOString().slice(0, 10);
}

export function weekdayOf(date: string): string {
  return WEEKDAYS[new Date(utcOf(date)).getUTCDay()] ?? "";
}

export function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function slotId(date: string, minutes: number): string {
  return `${date}T${hhmm(minutes)}`;
}

export function parseSlot(slot: string): { date: string; minutes: number } | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(slot);
  if (!m) return null;
  return { date: m[1]!, minutes: Number(m[2]) * 60 + Number(m[3]) };
}

export function speakTime(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12} ${suffix}` : `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

/** "Tuesday, December 8 at 10:30 AM" */
export function describeSlot(slot: string): string {
  const p = parseSlot(slot);
  if (!p) return slot;
  const d = new Date(utcOf(p.date));
  return `${weekdayOf(p.date)}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} at ${speakTime(p.minutes)}`;
}

/** Bookable days: tomorrow onward, skipping Sundays. */
export function bookableDates(now: Date, timeZone = CLINIC_TZ): string[] {
  const today = clinicNow(now, timeZone).date;
  const dates: string[] = [];
  for (let i = 1; dates.length < DAYS_AHEAD && i < DAYS_AHEAD * 2; i++) {
    const date = addDays(today, i);
    if (weekdayOf(date) !== "Sunday") dates.push(date);
  }
  return dates;
}

export function allSlots(now: Date, timeZone = CLINIC_TZ): string[] {
  const slots: string[] = [];
  for (const date of bookableDates(now, timeZone)) {
    for (let t = OPEN_MINUTES; t < CLOSE_MINUTES; t += SLOT_MINUTES) slots.push(slotId(date, t));
  }
  return slots;
}

export function isValidSlot(slot: string, now: Date, timeZone = CLINIC_TZ): boolean {
  return allSlots(now, timeZone).includes(slot);
}

/** Resolve "tuesday", "tomorrow" or "2026-12-08" against the bookable dates. */
export function resolveDay(day: string, now: Date, timeZone = CLINIC_TZ): string | null {
  const value = day.trim().toLowerCase();
  const dates = bookableDates(now, timeZone);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return dates.includes(value) ? value : null;
  if (value === "tomorrow") {
    const t = addDays(clinicNow(now, timeZone).date, 1);
    return dates.includes(t) ? t : null;
  }
  return dates.find((d) => weekdayOf(d).toLowerCase() === value) ?? null;
}
