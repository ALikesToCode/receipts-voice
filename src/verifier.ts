// The checker. After every change, it reads the clinic's records itself and decides
// whether the change really happened. It never uses what the booking API said.
import { describeSlot } from "./clock";
import { type ApiResult, type Booking, Ledger } from "./clinic";
import { nextSeq, type Sql } from "./db";

export type ReceiptKind = "book" | "move" | "cancel" | "lookup";
export type Verdict = "verified" | "failed";

export interface Receipt {
  id: string;
  kind: ReceiptKind;
  claim: string;
  apiSaid: string;
  observed: Booking[];
  verdict: Verdict;
  detail: string;
  bookingId: string | null;
  /** The patient the request named, for book receipts. */
  patient?: string;
  previousSlot?: string;
  /** The slot a book or move asked for, whether or not it landed there. */
  requestedSlot?: string;
  turn: number;
}

export class Verifier {
  constructor(private sql: Sql, private ledger: Ledger, private now: () => Date) {}

  private save(callId: string, r: Omit<Receipt, "id">): Receipt {
    const seq = nextSeq(this.sql, "receipts", callId);
    const receipt: Receipt = { ...r, id: `R${seq}` };
    this.sql.run(
      `INSERT INTO receipts (call_id, id, seq, kind, claim, api_said, observed, verdict, detail, booking_id, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      callId, receipt.id, seq, receipt.kind, receipt.claim, receipt.apiSaid,
      JSON.stringify({ turn: r.turn, previousSlot: r.previousSlot, requestedSlot: r.requestedSlot, bookings: receipt.observed }), receipt.verdict, receipt.detail,
      receipt.bookingId, this.now().getTime(),
    );
    return receipt;
  }

  checkBook(callId: string, turn: number, patient: string, slot: string, api: ApiResult): Receipt {
    const claim = `${patient} is booked for ${describeSlot(slot)}`;
    const normalize = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");
    const mine = this.ledger.byPatient(callId, patient)
      .filter((b) => b.status === "active" && normalize(b.patient) === normalize(patient));
    const exact = mine.find((b) => api.ok && b.id === api.booking_id && b.slot === slot);
    const apiId = api.ok ? api.booking_id : null;
    const byApiId = apiId ? this.ledger.get(callId, apiId) : null;
    let verdict: Verdict = "failed";
    let detail: string;
    if (!api.ok) {
      detail = `The booking system refused: ${api.error}.`;
    } else if (exact) {
      verdict = "verified";
      detail = `Found ${exact.id} for ${exact.patient} at ${describeSlot(exact.slot)} in the records.`;
    } else if (byApiId && byApiId.status === "active") {
      detail = `The booking system said ${apiId} was booked for ${describeSlot(slot)}, but the records show ${apiId} for ${byApiId.patient} at ${describeSlot(byApiId.slot)}.`;
    } else {
      detail = `The booking system said ${apiId} was booked, but no such booking exists in the records.`;
    }
    return this.save(callId, {
      kind: "book", claim, apiSaid: JSON.stringify(api), observed: mine, verdict, detail,
      bookingId: exact?.id ?? byApiId?.id ?? null, patient, requestedSlot: slot, turn,
    });
  }

  checkMove(callId: string, turn: number, bookingId: string, newSlot: string, api: ApiResult, previousSlot?: string): Receipt {
    const claim = `${bookingId} is moved to ${describeSlot(newSlot)}`;
    const now = this.ledger.get(callId, bookingId);
    let verdict: Verdict = "failed";
    let detail: string;
    if (!api.ok) detail = `The booking system refused: ${api.error}.`;
    else if (!now) detail = `No booking ${bookingId} exists in the records.`;
    else if (now.status !== "active") detail = `${bookingId} is ${now.status} in the records.`;
    else if (now.slot === newSlot) {
      verdict = "verified";
      detail = `The records show ${bookingId} at ${describeSlot(newSlot)}.`;
    } else detail = `The booking system said it moved ${bookingId}, but the records show it at ${describeSlot(now.slot)}.`;
    return this.save(callId, {
      kind: "move", claim, apiSaid: JSON.stringify(api), observed: now ? [now] : [], verdict, detail,
      bookingId, previousSlot, requestedSlot: newSlot, turn,
    });
  }

  checkCancel(callId: string, turn: number, bookingId: string, api: ApiResult): Receipt {
    const before = this.ledger.get(callId, bookingId);
    const claim = `${bookingId} is cancelled`;
    let verdict: Verdict = "failed";
    let detail: string;
    if (!api.ok) detail = `The booking system refused: ${api.error}.`;
    else if (!before) detail = `No booking ${bookingId} exists in the records.`;
    else if (before.status === "cancelled") {
      verdict = "verified";
      detail = `The records show ${bookingId} as cancelled.`;
    } else detail = `The booking system said it cancelled ${bookingId}, but the records still show it active at ${describeSlot(before.slot)}.`;
    return this.save(callId, {
      kind: "cancel", claim, apiSaid: JSON.stringify(api), observed: before ? [before] : [], verdict, detail,
      bookingId, turn,
    });
  }

  lookup(callId: string, turn: number, patient: string): Receipt {
    const found = this.ledger.byPatient(callId, patient);
    const active = found.filter((b) => b.status === "active");
    return this.save(callId, {
      kind: "lookup",
      claim: `Bookings for ${patient}`,
      apiSaid: "",
      observed: found,
      verdict: "verified",
      detail: active.length
        ? active.map((b) => `${b.id} at ${describeSlot(b.slot)}`).join("; ")
        : "No active bookings in the records.",
      bookingId: active[0]?.id ?? null,
      turn,
    });
  }

  /** Is this receipt still true right now? A verified change can be undone later. */
  stillTrue(callId: string, r: Receipt): Booking | null {
    if (r.verdict !== "verified" || !r.bookingId) return null;
    const b = this.ledger.get(callId, r.bookingId);
    if (!b) return null;
    if (r.kind === "cancel") return b.status === "cancelled" ? b : null;
    const seen = r.observed.find((row) => row.id === b.id);
    return b.status === "active" && seen?.slot === b.slot && seen.patient === b.patient ? b : null;
  }
}
