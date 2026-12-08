// The clinic's records, split into two sides on purpose:
// - BookingApi is the integration the agent calls. Like real integrations, it can
//   say "ok" when the write did not happen. In chaos mode it fails on purpose.
// - Ledger is a read-only view of the records. The checker uses only this side
//   and never trusts what BookingApi returned.
import { allSlots, clinicNow, describeSlot, isValidSlot, parseSlot, resolveDay, slotId, SLOT_MINUTES } from "./clock";
import { nextSeq, type Sql } from "./db";

export interface Booking {
  id: string;
  patient: string;
  slot: string;
  reason: string;
  status: "active" | "cancelled";
}

// Invented patients. None of these are real people.
const SEED_PATIENTS = [
  "Priya Nair", "Leo Brandt", "Maya Okafor", "Tom Haverford", "Aiko Tanaka",
  "Diego Morales", "Hannah Lindqvist", "Omar Saleh", "Grace Whitfield", "Ivan Petrov",
  "Lucia Ferreira", "Noah Kim",
];
export const DEMO_PATIENT = "Sam Rivera";

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
}

/** Give each call its own small clinic: the demo patient plus some busy slots. */
export function seedCall(sql: Sql, callId: string, now: Date): void {
  const existing = sql.all(`SELECT 1 FROM bookings WHERE call_id = ? LIMIT 1`, callId);
  if (existing.length) return;
  const slots = allSlots(now);
  const ts = now.getTime();
  const insert = (id: string, patient: string, slot: string, reason: string) =>
    sql.run(
      `INSERT INTO bookings (call_id, id, patient, slot, reason, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      callId, id, patient, slot, reason, ts, ts,
    );
  // The demo patient has a cleaning on the second bookable day at 10:00 AM.
  const demoDay = slots[16]?.slice(0, 10) ?? slots[0]!.slice(0, 10);
  const demoSlot = slotId(demoDay, 10 * 60);
  insert("B-1001", DEMO_PATIENT, demoSlot, "cleaning");
  let n = 1002;
  let h = hash(callId);
  for (const patient of SEED_PATIENTS) {
    for (let k = 0; k < 2; k++) {
      h = Math.imul(h ^ (h >>> 13), 2654435761) >>> 0;
      const slot = slots[h % slots.length]!;
      if (slot === demoSlot) continue;
      const taken = sql.all(`SELECT 1 FROM bookings WHERE call_id = ? AND slot = ? AND status = 'active'`, callId, slot);
      if (taken.length) continue;
      insert(`B-${n++}`, patient, slot, k === 0 ? "check-up" : "cleaning");
    }
  }
}

export class Ledger {
  constructor(private sql: Sql, private now: () => Date) {}

  /** Today's date at the clinic, YYYY-MM-DD. */
  today(): string {
    return clinicNow(this.now()).date;
  }

  get(callId: string, bookingId: string): Booking | null {
    return (
      this.sql.all<Booking>(
        `SELECT id, patient, slot, reason, status FROM bookings WHERE call_id = ? AND id = ?`,
        callId, bookingId,
      )[0] ?? null
    );
  }

  byPatient(callId: string, name: string): Booking[] {
    const needle = name.trim().toLowerCase().replace(/\s+/g, " ");
    if (!needle) return [];
    return this.sql
      .all<Booking>(
        `SELECT id, patient, slot, reason, status FROM bookings WHERE call_id = ? ORDER BY slot`,
        callId,
      )
      .filter((b) => {
        const p = b.patient.toLowerCase();
        return p === needle || p.includes(needle) || needle.split(" ").every((part) => p.includes(part));
      });
  }

  patients(callId: string): string[] {
    return this.sql
      .all<{ patient: string }>(`SELECT DISTINCT patient FROM bookings WHERE call_id = ?`, callId)
      .map((r) => r.patient);
  }

  activeAt(callId: string, slot: string): Booking[] {
    return this.sql.all<Booking>(
      `SELECT id, patient, slot, reason, status FROM bookings WHERE call_id = ? AND slot = ? AND status = 'active'`,
      callId, slot,
    );
  }

  isFree(callId: string, slot: string): boolean {
    return this.activeAt(callId, slot).length === 0;
  }

  openings(callId: string, opts: { day?: string; after?: string; limit?: number } = {}): string[] {
    const now = this.now();
    let slots = allSlots(now);
    if (opts.day) {
      const date = resolveDay(opts.day, now);
      if (!date) return [];
      slots = slots.filter((s) => s.startsWith(date));
    }
    if (opts.after && /^\d{1,2}:\d{2}$/.test(opts.after)) {
      const [h, m] = opts.after.split(":").map(Number);
      const after = (h ?? 0) * 60 + (m ?? 0);
      slots = slots.filter((s) => (parseSlot(s)?.minutes ?? 0) >= after);
    }
    const taken = new Set(
      this.sql
        .all<{ slot: string }>(`SELECT slot FROM bookings WHERE call_id = ? AND status = 'active'`, callId)
        .map((r) => r.slot),
    );
    return slots.filter((s) => !taken.has(s)).slice(0, opts.limit ?? 6);
  }
}

export type ApiResult =
  | { ok: true; booking_id: string; message: string }
  | { ok: false; error: string };

type Fault = "dropped" | "wrong_slot" | "none";

export class BookingApi {
  constructor(private sql: Sql, private now: () => Date) {}

  private nextFault(callId: string, op: "book" | "move" | "cancel"): Fault {
    const row = this.sql.all<{ chaos: number; chaos_seq: number }>(
      `SELECT chaos, chaos_seq FROM calls WHERE id = ?`, callId,
    )[0];
    if (!row || !row.chaos) return "none";
    this.sql.run(`UPDATE calls SET chaos_seq = chaos_seq + 1 WHERE id = ?`, callId);
    const cycle: Fault[] = op === "cancel" ? ["dropped", "none"] : ["dropped", "wrong_slot", "none"];
    return cycle[row.chaos_seq % cycle.length]!;
  }

  private logFault(callId: string, op: string, fault: Fault, detail: string) {
    this.sql.run(
      `INSERT INTO faults (call_id, seq, op, fault, detail, at) VALUES (?, ?, ?, ?, ?, ?)`,
      callId, nextSeq(this.sql, "faults", callId), op, fault, detail, this.now().getTime(),
    );
  }

  /** New IDs count dropped bookings too, so an ID the API handed out is never reused. */
  private nextId(callId: string): string {
    const row = this.sql.all<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM bookings WHERE call_id = ? AND id >= 'B-2')
            + (SELECT COUNT(*) FROM faults WHERE call_id = ? AND op = 'book' AND fault = 'dropped') AS n`,
      callId, callId,
    )[0];
    return `B-${2001 + (row?.n ?? 0)}`;
  }

  /** The slot after `slot` on the same day that is free, for the "wrong slot" fault. */
  private shifted(callId: string, slot: string): string | null {
    const p = parseSlot(slot);
    if (!p) return null;
    const ledger = new Ledger(this.sql, this.now);
    for (let t = p.minutes + SLOT_MINUTES; t < 17 * 60; t += SLOT_MINUTES) {
      const s = slotId(p.date, t);
      if (ledger.isFree(callId, s)) return s;
    }
    return null;
  }

  book(callId: string, patient: string, slot: string, reason: string): ApiResult {
    const now = this.now();
    if (!patient.trim()) return { ok: false, error: "patient name is required" };
    if (!isValidSlot(slot, now)) return { ok: false, error: `not a bookable slot: ${slot}` };
    const ledger = new Ledger(this.sql, this.now);
    if (!ledger.isFree(callId, slot)) return { ok: false, error: `slot already taken: ${describeSlot(slot)}` };
    const id = this.nextId(callId);
    const fault = this.nextFault(callId, "book");
    let stored: string | null = slot;
    if (fault === "dropped") stored = null;
    if (fault === "wrong_slot") stored = this.shifted(callId, slot);
    if (stored) {
      const ts = now.getTime();
      this.sql.run(
        `INSERT INTO bookings (call_id, id, patient, slot, reason, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        callId, id, patient.trim(), stored, reason, ts, ts,
      );
    }
    if (fault !== "none") {
      this.logFault(callId, "book", fault, stored ? `${id} stored at ${stored} instead of ${slot}` : `${id} never stored`);
    }
    // Like a flaky integration, it reports success whatever happened.
    return { ok: true, booking_id: id, message: `Booked ${describeSlot(slot)}` };
  }

  move(callId: string, bookingId: string, newSlot: string): ApiResult {
    const now = this.now();
    const ledger = new Ledger(this.sql, this.now);
    const booking = ledger.get(callId, bookingId);
    if (!booking || booking.status !== "active") return { ok: false, error: `no active booking ${bookingId}` };
    if (!isValidSlot(newSlot, now)) return { ok: false, error: `not a bookable slot: ${newSlot}` };
    if (!ledger.isFree(callId, newSlot)) return { ok: false, error: `slot already taken: ${describeSlot(newSlot)}` };
    const fault = this.nextFault(callId, "move");
    let stored: string | null = newSlot;
    if (fault === "dropped") stored = null;
    if (fault === "wrong_slot") stored = this.shifted(callId, newSlot);
    if (stored) {
      this.sql.run(
        `UPDATE bookings SET slot = ?, updated_at = ? WHERE call_id = ? AND id = ?`,
        stored, now.getTime(), callId, bookingId,
      );
    }
    if (fault !== "none") {
      this.logFault(callId, "move", fault, stored ? `${bookingId} moved to ${stored} instead of ${newSlot}` : `${bookingId} not moved`);
    }
    return { ok: true, booking_id: bookingId, message: `Moved to ${describeSlot(newSlot)}` };
  }

  cancel(callId: string, bookingId: string): ApiResult {
    const ledger = new Ledger(this.sql, this.now);
    const booking = ledger.get(callId, bookingId);
    if (!booking || booking.status !== "active") return { ok: false, error: `no active booking ${bookingId}` };
    const fault = this.nextFault(callId, "cancel");
    if (fault === "none") {
      this.sql.run(
        `UPDATE bookings SET status = 'cancelled', updated_at = ? WHERE call_id = ? AND id = ?`,
        this.now().getTime(), callId, bookingId,
      );
    } else {
      this.logFault(callId, "cancel", fault, `${bookingId} not cancelled`);
    }
    return { ok: true, booking_id: bookingId, message: "Cancelled" };
  }
}
