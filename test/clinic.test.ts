import { describe, expect, it } from "vitest";
import { BookingApi, DEMO_PATIENT, Ledger, seedCall } from "../src/clinic";
import { allSlots, bookableDates, describeSlot } from "../src/clock";
import { Verifier } from "../src/verifier";
import { memorySql, MONDAY } from "./helpers";

function world(chaos = false) {
  const sql = memorySql();
  const now = () => MONDAY;
  sql.run(`INSERT INTO calls (id, call_sid, started_at, chaos) VALUES ('T1', 'CA1', 0, ?)`, chaos ? 1 : 0);
  seedCall(sql, "T1", MONDAY);
  const ledger = new Ledger(sql, now);
  return { sql, ledger, api: new BookingApi(sql, now), verifier: new Verifier(sql, ledger, now) };
}

describe("clock", () => {
  it("offers the next eight days without Sundays", () => {
    const dates = bookableDates(MONDAY);
    expect(dates[0]).toBe("2026-12-08");
    expect(dates).not.toContain("2026-12-13");
    expect(dates).toHaveLength(8);
    expect(allSlots(MONDAY)).toHaveLength(8 * 16);
    expect(describeSlot("2026-12-08T14:30")).toBe("Tuesday, December 8 at 2:30 PM");
  });
});

describe("seeded clinic", () => {
  it("gives each call the demo patient and some busy slots", () => {
    const { ledger } = world();
    const sam = ledger.byPatient("T1", "sam rivera");
    expect(sam).toHaveLength(1);
    expect(sam[0]!.patient).toBe(DEMO_PATIENT);
    expect(ledger.openings("T1", { limit: 999 }).length).toBeLessThan(allSlots(MONDAY).length - 10);
  });

  it("keeps calls apart", () => {
    const { sql, api, ledger } = world();
    sql.run(`INSERT INTO calls (id, call_sid, started_at) VALUES ('T2', 'CA2', 0)`);
    seedCall(sql, "T2", MONDAY);
    const cancelled = api.cancel("T1", ledger.byPatient("T1", DEMO_PATIENT)[0]!.id);
    expect(cancelled.ok).toBe(true);
    expect(ledger.byPatient("T2", DEMO_PATIENT)[0]!.status).toBe("active");
  });
});

describe("booking system and checker", () => {
  it("verifies a normal booking, move and cancel", () => {
    const { api, verifier, ledger } = world();
    const [a, b] = ledger.openings("T1", { day: "wednesday" });
    const booked = verifier.checkBook("T1", 1, "Ana Lima", a!, api.book("T1", "Ana Lima", a!, "cleaning"));
    expect(booked.verdict).toBe("verified");
    const moved = verifier.checkMove("T1", 2, booked.bookingId!, b!, api.move("T1", booked.bookingId!, b!));
    expect(moved.verdict).toBe("verified");
    const gone = verifier.checkCancel("T1", 3, booked.bookingId!, api.cancel("T1", booked.bookingId!));
    expect(gone.verdict).toBe("verified");
  });

  it("cannot verify a new booking using an existing record with a different ID", () => {
    const { verifier, ledger } = world();
    const sam = ledger.byPatient("T1", DEMO_PATIENT)[0]!;
    const receipt = verifier.checkBook("T1", 1, DEMO_PATIENT, sam.slot, { ok: true, booking_id: "B-missing", message: "ok" });
    expect(receipt.verdict).toBe("failed");
    const partial = verifier.checkBook("T1", 1, "Sam", sam.slot, { ok: true, booking_id: sam.id, message: "ok" });
    expect(partial.verdict).toBe("failed");
  });

  it("refuses a taken slot and the checker records the refusal", () => {
    const { api, verifier, ledger } = world();
    const sam = ledger.byPatient("T1", DEMO_PATIENT)[0]!;
    const result = api.book("T1", "Ana Lima", sam.slot, "cleaning");
    expect(result.ok).toBe(false);
    expect(verifier.checkBook("T1", 1, "Ana Lima", sam.slot, result).verdict).toBe("failed");
  });

  it("catches a write the booking system dropped while saying ok", () => {
    const { api, verifier, ledger, sql } = world(true);
    const slot = ledger.openings("T1", { day: "thursday" })[0]!;
    const result = api.book("T1", "Ana Lima", slot, "cleaning");
    expect(result.ok).toBe(true);
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, result);
    expect(r.verdict).toBe("failed");
    expect(r.detail).toMatch(/no such booking exists/);
    expect(sql.all(`SELECT fault FROM faults WHERE call_id = 'T1'`)).toEqual([{ fault: "dropped" }]);
  });

  it("catches a booking stored at the wrong time", () => {
    const { api, verifier, ledger } = world(true);
    api.book("T1", "Throwaway", ledger.openings("T1", { day: "friday" })[0]!, "x"); // uses up the "dropped" fault
    const slot = ledger.openings("T1", { day: "thursday" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "cleaning"));
    expect(r.verdict).toBe("failed");
    expect(r.detail).toMatch(/but the records show/);
  });

  it("catches a cancel that did not happen", () => {
    const { api, verifier, ledger } = world(true);
    const sam = ledger.byPatient("T1", DEMO_PATIENT)[0]!;
    const r = verifier.checkCancel("T1", 1, sam.id, api.cancel("T1", sam.id));
    expect(r.verdict).toBe("failed");
    expect(ledger.get("T1", sam.id)!.status).toBe("active");
  });
});
