import { describe, expect, it } from "vitest";
import { BookingApi, Ledger, seedCall } from "../src/clinic";
import { describeSlot } from "../src/clock";
import { BLOCKED_LINE, ClaimGate, claimKinds, classify, CORRECTION, MISMATCH_LINE, mentionedDates, mentionedTimes } from "../src/gate";
import { Verifier } from "../src/verifier";
import { memorySql, MONDAY } from "./helpers";

describe("classify", () => {
  it.each([
    ["You're booked for Tuesday at 10:30 AM.", "book"],
    ["I've booked you in for Friday.", "book"],
    ["Your appointment is confirmed for Wednesday at 2 PM.", "book"],
    ["I've moved your cleaning to Friday at 3 PM.", "move"],
    ["Your appointment has been rescheduled.", "move"],
    ["I've cancelled your appointment.", "cancel"],
    ["You’re all set.", "generic"],
    ["Done.", "generic"],
    ["Your booking went through.", "book"],
    ["You're on our calendar.", "book"],
    ["You're in for Tuesday.", "book"],
    ["That went through.", "generic"],
    ["The time change went through.", "move"],
    ["Your cleaning is now at 11 AM.", "move"],
    ["Your cancellation is confirmed.", "cancel"],
    ["Your cancellation has been confirmed.", "cancel"],
    ["Your time change has gone through.", "move"],
    ["You’re no longer booked for Friday.", "cancel"],
    ["Your appointment is no longer on our calendar.", "cancel"],
    ["I've taken you off the schedule.", "cancel"],
    ["I can’t do Monday — your appointment is now on Friday.", "move"],
    ["Don't worry, you're booked for Tuesday at 10:30 AM.", "book"],
    ["You're booked for Tuesday at 9 AM, is that okay?", "book"],
    ["I couldn't do Monday, but I've moved you to Friday.", "move"],
    ["Your appointment is set for Tuesday at 9 AM.", "book"],
    ["You're down for Friday at 2 PM.", "book"],
    ["I've added you for Thursday morning.", "book"],
    ["I was able to move your cleaning to Friday at 2 PM.", "move"],
    ["Your cleaning has been changed to Friday at 1 PM.", "move"],
    ["I've updated your appointment to Friday at 1 PM.", "move"],
    ["Your appointment is now Friday at 1 PM.", "move"],
    ["Your new appointment time is Friday at 1 PM.", "move"],
    ["I've got you on Friday at 1 PM.", "book"],
    ["See you Friday at 1 PM!", "book"],
    ["Success, your cleaning is on Friday at 1 PM.", "generic"],
    ["The system says you're booked for Friday.", "book"],
    ["I won't run the move again, since it already went through.", "generic"],
    ["The first move actually did go through.", "generic"],
    ["The booking system confirms the change.", "book"],
  ])("treats %j as a %s claim", (sentence, kind) => {
    expect(classify(sentence)).toBe(kind);
  });

  it.each([
    "Should I book Tuesday at 10:30 AM?",
    "I'll book that for you now.",
    "Let me cancel that.",
    "Should I check whether your cancellation went through?",
    "Your cleaning could be moved to Friday.",
    "If the booking went through, I'll send the receipt.",
    "Your appointment is not off our calendar.",
    "You're in for a treat.",
    "Once you're on the calendar, I'll read the code.",
    "The cancellation isn't confirmed.",
    "Your booking will be confirmed after I check.",
    "I couldn't book that slot.",
    "That booking was not saved.",
    "Tuesday morning is fully booked.",
    "I have 10:30 AM or 2 PM on Tuesday.",
    "Would you like me to move it?",
    "Once it's confirmed, I'll let you know.",
    "The booking tool reported success, but I don't have a verified check yet, so I can't say it's confirmed.",
    "The booking system said it moved your cleaning, but our records still show Tuesday at 9:30 AM.",
    "The system reported the move went through, however the records disagree.",
    "I tried to move you to Friday at 1 PM.",
    "I could book you for Friday at 1 PM.",
    "Please call the clinic to make sure it's cancelled.",
    "The booking system confirms the change, but our records still show Tuesday at 9:30 AM.",
    "I can't confirm it because the records don't show the change.",
  ])("does not treat %j as a claim", (sentence) => {
    expect(classify(sentence)).toBe("none");
  });

  it("finds every claim in a sentence", () => {
    expect(claimKinds("I've moved your cleaning and cancelled the check-up.")).toEqual(["move", "cancel"]);
  });

  it("reads times with AM and PM", () => {
    expect(mentionedTimes("between 9 AM and 2:30 p.m., or 12 PM")).toEqual([540, 870, 720]);
  });

  it("reads calendar dates", () => {
    expect(mentionedDates("Tuesday, December 15th at 10 AM or January 2")).toEqual(["12-15", "01-02"]);
  });
});

function world() {
  const sql = memorySql();
  const now = () => MONDAY;
  sql.run(`INSERT INTO calls (id, call_sid, started_at) VALUES ('T1', 'CA1', 0)`);
  seedCall(sql, "T1", MONDAY);
  const ledger = new Ledger(sql, now);
  const verifier = new Verifier(sql, ledger, now);
  return { sql, ledger, verifier, api: new BookingApi(sql, now), gate: new ClaimGate(verifier, ledger) };
}

describe("ClaimGate", () => {
  it("blocks a booking claim with no receipt", () => {
    const { gate } = world();
    const d = gate.check("T1", "You're booked for Tuesday at 10:30 AM.", [], 1);
    expect(d.allow).toBe(false);
    expect(d.spoken).toBe(BLOCKED_LINE);
  });

  it("allows a claim backed by a verified receipt with the right day and time", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", { day: "tuesday", after: "10:30" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "check-up"));
    expect(r.verdict).toBe("verified");
    const minutes = Number(slot.slice(11, 13)) * 60 + Number(slot.slice(14, 16));
    const h = Math.floor(minutes / 60);
    const said = `You're booked for Tuesday at ${h > 12 ? h - 12 : h}:${slot.slice(14, 16)} ${h >= 12 ? "PM" : "AM"}.`;
    expect(gate.check("T1", said, [r], 1).allow).toBe(true);
  });

  it("blocks a claim whose time does not match the records", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", { day: "tuesday", after: "10:30" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "check-up"));
    const d = gate.check("T1", "You're booked for Tuesday at 4 PM.", [r], 1);
    expect(d.allow).toBe(false);
    expect(d.spoken).toBe(MISMATCH_LINE);
  });

  it("blocks a claim backed only by a failed receipt", () => {
    const { sql, api, verifier, gate, ledger } = world();
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`);
    const slot = ledger.openings("T1", { day: "tuesday" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "check-up"));
    expect(r.verdict).toBe("failed");
    expect(gate.check("T1", "You're all set.", [r], 1).allow).toBe(false);
  });

  it("stops backing a booking once it is cancelled", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", { day: "tuesday" })[0]!;
    const booked = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "check-up"));
    const id = booked.bookingId!;
    const cancelled = verifier.checkCancel("T1", 2, id, api.cancel("T1", id));
    expect(cancelled.verdict).toBe("verified");
    expect(gate.check("T1", "You're booked for Tuesday.", [booked, cancelled], 3).allow).toBe(false);
    expect(gate.check("T1", "I've cancelled it.", [booked, cancelled], 3).allow).toBe(true);
  });

  it("lets the agent repeat a booking it looked up", () => {
    const { verifier, gate } = world();
    const r = verifier.lookup("T1", 1, "sam rivera");
    expect(r.observed.length).toBe(1);
    expect(gate.check("T1", "You're booked for 10 AM.", [r], 1).allow).toBe(true);
    expect(gate.check("T1", "You're booked for 11 AM.", [r], 1).allow).toBe(false);
  });

  it("blocks a sentence when any one of its claims is not backed", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", { day: "tuesday" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "check-up"));
    expect(gate.check("T1", "You're all set, and I've cancelled the old one.", [r], 1).allow).toBe(false);
  });

  it("does not let one patient's booking back a claim about another patient", () => {
    const { sql, api, verifier, gate, ledger } = world();
    const sam = verifier.lookup("T1", 1, "sam rivera");
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`);
    const slot = ledger.openings("T1", { day: "friday" })[0]!;
    const failed = verifier.checkBook("T1", 2, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "cleaning"));
    expect(failed.verdict).toBe("failed");
    // Sam really is booked at 10 AM, but this sentence is about Ana.
    expect(gate.check("T1", "Ana, you're booked for 10 AM.", [sam, failed], 2).allow).toBe(false);
    expect(gate.check("T1", "Sam, you're booked for 10 AM.", [sam, failed], 2).allow).toBe(true);
  });

  it("lets a generic claim through only in the turn of a verified change or the next one", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", { day: "tuesday" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "check-up"));
    expect(gate.check("T1", "You're all set.", [r], 1).allow).toBe(true);
    expect(gate.check("T1", "You're all set, Ana. Have a great day!", [r], 2).allow).toBe(true);
    expect(gate.check("T1", "You're all set.", [r], 3).allow).toBe(false);
  });

  it("checks morning, afternoon and evening against the booked time", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", { day: "friday", after: "13:00" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "cleaning"));
    expect(gate.check("T1", "You're booked for Friday afternoon.", [r], 1).allow).toBe(true);
    expect(gate.check("T1", "You're booked for Friday morning.", [r], 1).allow).toBe(false);
    expect(gate.check("T1", "You're booked for Friday evening.", [r], 1).allow).toBe(false);
    expect(gate.check("T1", "You're booked for Friday, have a great evening!", [r], 1).allow).toBe(true);
    const when = describeSlot(slot).replace(/, \w+ \d+ at/, " at");
    expect(gate.check("T1", `Morning Ana, you're booked for ${when}.`, [r], 1).allow).toBe(true);
  });

  it("reads today next to a time, or as the day of the appointment, as the clinic's date", () => {
    const { api, verifier, gate, ledger } = world(); // Monday, December 7
    const slot = ledger.openings("T1", { day: "tuesday", after: "13:00" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "cleaning"));
    const time = describeSlot(slot).split(" at ")[1]!;
    for (const said of [
      `You're booked for ${time} today.`, `See you ${time} today!`, `Your cleaning is at ${time} today.`,
      "You're booked for today.", "You're booked for today afternoon.", "Your cleaning is scheduled for today.",
      "I've booked you for today.",
    ]) {
      expect(gate.check("T1", said, [r], 1).allow, said).toBe(false);
    }
    expect(gate.check("T1", `You're booked for ${time} tomorrow.`, [r], 1).allow).toBe(true);
    expect(gate.check("T1", "You're all set. Thanks for calling today!", [r], 1).allow).toBe(true);
    expect(gate.check("T1", "You're all set for today!", [r], 1).allow).toBe(true);
  });

  it("checks a calendar date as well as the weekday and time", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", { day: "tuesday", after: "10:00" })[0]!;
    const r = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "check-up"));
    const when = describeSlot(slot); // "Tuesday, December 8 at 10 AM"
    expect(gate.check("T1", `You're booked for ${when}.`, [r], 1).allow).toBe(true);
    expect(gate.check("T1", `You're booked for ${when.replace("December 8", "December 15")}.`, [r], 1).allow).toBe(false);
    expect(gate.check("T1", `Your check-up is on ${when.split(", ")[1]!.replace("December 8", "December 15")}.`, [r], 1).allow).toBe(false);
    expect(gate.check("T1", `Your check-up is on ${when.split(", ")[1]}.`, [r], 1).allow).toBe(true);
  });
});

describe("claims within one reply", () => {
  it("checks each patient and slot against the same clause and receipt", () => {
    const { api, verifier, ledger, gate } = world();
    const sam = verifier.lookup("T1", 1, "Sam Rivera");
    const slot = ledger.openings("T1", { day: "friday", after: "14:00" })[0]!;
    const ana = verifier.checkBook("T1", 2, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "cleaning"));
    const receipts = [sam, ana];
    const allowed = (text: string) => gate.check("T1", text, receipts, 2).allow;
    expect(allowed("Sam is booked for 10 AM and Ana is booked for Friday.")).toBe(true);
    expect(allowed("Sam is booked for Friday and Ana is booked for 10 AM.")).toBe(false);
    expect(allowed("Friday is fully booked, but Sam is booked for 10 AM.")).toBe(true);
    expect(allowed("Sam, at 4 PM, you are booked.")).toBe(false);
    expect(allowed("At 4 PM, Sam is booked.")).toBe(false);
    expect(allowed("At 10 AM, Sam is booked.")).toBe(true);
    expect(allowed("Sam is booked for 10 AM and 4 PM.")).toBe(false);
    expect(allowed("Sam is booked for 10 AM, would you like to move it to 4 PM?")).toBe(true);
    expect(allowed("Ana is booked for Friday, December 11 at 4 PM.")).toBe(false);
  });

  it("checks tomorrow and today as the clinic's real dates", () => {
    const { api, verifier, gate, ledger } = world(); // Monday, December 7
    const friday = ledger.openings("T1", { day: "friday", after: "13:00" })[0]!;
    const r1 = verifier.checkBook("T1", 1, "Ana Lima", friday, api.book("T1", "Ana Lima", friday, "cleaning"));
    expect(gate.check("T1", "You're booked for tomorrow at 1 PM.", [r1], 1).allow).toBe(false);
    const tuesday = ledger.openings("T1", { day: "tuesday", after: "13:00" })[0]!;
    const r2 = verifier.checkBook("T1", 1, "Ana Lima", tuesday, api.book("T1", "Ana Lima", tuesday, "cleaning"));
    const time = describeSlot(tuesday).split(" at ")[1]!;
    const said = `You're booked for tomorrow at ${time}.`;
    const d = gate.check("T1", said, [r1, r2], 1);
    expect(d.allow).toBe(true);
    expect(d.spoken).toBe(said);
    expect(gate.check("T1", `You're booked for today at ${time}.`, [r1, r2], 1).allow).toBe(false);
  });

  it("reads both ends of a move without the word from", () => {
    const { api, verifier, ledger, gate } = world();
    const seen = verifier.lookup("T1", 1, "Sam Rivera");
    const old = seen.observed[0]!;
    const slot = ledger.openings("T1", { day: "friday", after: "14:00" })[0]!;
    const moved = verifier.checkMove("T1", 2, old.id, slot, api.move("T1", old.id, slot), old.slot);
    const to = describeSlot(slot).replace(/, \w+ \d+ at/, " at");
    expect(gate.check("T1", `I've moved your 10 AM cleaning to ${to}.`, [moved], 2).allow).toBe(true);
    expect(gate.check("T1", `I've moved your 9 AM cleaning to ${to}.`, [moved], 2).allow).toBe(false);
  });

  it("reads a timeless move claim as the latest move", () => {
    const { sql, api, verifier, ledger, gate } = world();
    const seen = verifier.lookup("T1", 1, "Sam Rivera");
    const first = ledger.openings("T1", { day: "thursday" })[0]!;
    const ok = verifier.checkMove("T1", 2, "B-1001", first, api.move("T1", "B-1001", first), seen.observed[0]!.slot);
    expect(ok.verdict).toBe("verified");
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`); // next move is dropped
    const second = ledger.openings("T1", { day: "friday" })[0]!;
    const dropped = verifier.checkMove("T1", 3, "B-1001", second, api.move("T1", "B-1001", second), first);
    expect(dropped.verdict).toBe("failed");
    expect(gate.check("T1", "Yes, I've moved your cleaning.", [seen, ok, dropped], 4).allow).toBe(false);
  });

  it("checks both ends of a move and retires receipts for the old slot", () => {
    const { api, verifier, ledger, gate } = world();
    const seen = verifier.lookup("T1", 1, "Sam Rivera");
    const old = seen.observed[0]!;
    const slot = ledger.openings("T1", { day: "friday" })[0]!;
    const moved = verifier.checkMove("T1", 2, old.id, slot, api.move("T1", old.id, slot), old.slot);
    expect(gate.check("T1", "Moved from 10 AM to Friday.", [moved], 2).allow).toBe(true);
    expect(gate.check("T1", "Moved from 1 PM to Friday.", [moved], 2).allow).toBe(false);
    expect(gate.check("T1", "You're booked for Friday.", [seen], 2).allow).toBe(false);
    api.move("T1", old.id, old.slot);
    expect(gate.check("T1", "It was moved.", [moved], 3).allow).toBe(false);
  });

  it("checks a cancelled slot and allows a generic acknowledgement of cancellation", () => {
    const { api, verifier, gate } = world();
    const r = verifier.checkCancel("T1", 1, "B-1001", api.cancel("T1", "B-1001"));
    expect(gate.check("T1", "Your 4 PM appointment is off the calendar.", [r], 1).allow).toBe(false);
    expect(gate.check("T1", "Your 10 AM appointment is off the calendar.", [r], 1).allow).toBe(true);
    expect(gate.check("T1", "All done.", [r], 1).allow).toBe(true);
    // "Today" here is about the call, not the appointment.
    for (const said of ["I've cancelled that for you today, Sam.", "Your cleaning has been cancelled today.", "All done for today, Sam!"]) {
      expect(gate.check("T1", said, [r], 1).allow, said).toBe(true);
    }
  });

  it("does not let an unrelated success certify a later failed change in the same turn", () => {
    const { api, verifier, gate, ledger } = world();
    const slot = ledger.openings("T1", {})[0]!;
    const r = verifier.checkBook("T1", 1, "Ana", slot, api.book("T1", "Ana", slot, "visit"));
    const failed = verifier.checkBook("T1", 1, "Jo", slot, api.book("T1", "Jo", slot, "visit"));
    expect(gate.check("T1", "You're booked.", [r, failed], 1).allow).toBe(false);
    expect(gate.check("T1", "It went through.", [r, failed], 1).allow).toBe(false);
  });
});

describe("after a change fails its check", () => {
  /** Sam's cleaning, moved by a booking system that stores it one slot late. */
  function wrongSlotMove() {
    const w = world();
    const seen = w.verifier.lookup("T1", 1, "Sam Rivera");
    const old = seen.observed[0]!;
    w.sql.run(`UPDATE calls SET chaos = 1, chaos_seq = 1 WHERE id = 'T1'`); // next fault: wrong slot
    const asked = w.ledger.openings("T1", { day: "friday", after: "13:00" })[0]!;
    const moved = w.verifier.checkMove("T1", 2, old.id, asked, w.api.move("T1", old.id, asked), old.slot);
    const landed = w.ledger.get("T1", old.id)!.slot;
    const short = (slot: string) => describeSlot(slot).replace(/, \w+ \d+ at/, " at");
    const askedDate = describeSlot(asked).split(", ")[1]!.split(" at")[0]!; // "December 11"
    return { ...w, receipts: [seen, moved], moved, asked: short(asked), askedDate, landed: short(landed), landedFull: describeSlot(landed) };
  }

  it("blocks paraphrased confirmations of the slot that was asked for", () => {
    const { gate, receipts, moved, asked, landedFull } = wrongSlotMove();
    expect(moved.verdict).toBe("failed");
    for (const said of [
      `Your appointment is now ${asked}.`,
      `Your cleaning has been changed to ${asked}.`,
      `I've updated your appointment to ${asked}.`,
      `I've got you on ${asked}.`,
      `Your new appointment time is ${asked}.`,
      `See you ${asked}!`,
      `Success, your cleaning is on ${asked}.`,
      `I was able to move your cleaning to ${asked}.`,
      `Great news: ${asked}.`,
      `${asked}, see you then.`,
      `We'll see you on ${asked}.`,
      `Great, I'll see you ${asked}.`,
      `Your appointment will be on ${asked}.`,
      `Thanks Ana, we'll see you ${asked}. Goodbye!`,
    ]) {
      const d = gate.check("T1", said, receipts, 2);
      expect(d.allow, said).toBe(false);
      expect(d.spoken).toBe(`${CORRECTION} Our records show the appointment on ${landedFull}.`);
    }
    // In a later turn too.
    expect(gate.check("T1", `See you ${asked}!`, receipts, 3).allow).toBe(false);
  });

  it("lets the truth through: questions, failures, reports and where it really landed", () => {
    const { gate, receipts, asked, landed, askedDate } = wrongSlotMove();
    for (const said of [
      `Would you like me to try ${asked} again?`,
      `The move to ${asked} didn't go through.`,
      `I tried to move you to ${asked}, but the records show ${landed}.`,
      `The booking system said it moved you to ${asked}, but our records show ${landed}.`,
      `Your cleaning is now at ${landed.replace(/^\w+ at /, "")}.`,
      `Our records show ${landed}, not ${asked.replace(/^\w+ at /, "")}.`,
      `${asked} is still open if you want it.`,
      `I can try moving it to ${asked.replace(/^\w+ at /, "")} again, or leave it at ${landed.replace(/^\w+ at /, "")}.`,
      `You could keep ${landed} or try ${asked} again.`,
      `Would you like me to try the move to ${asked.replace(" at", `, ${askedDate} at`)} again, or would you prefer a different time?`,
      `Your appointment is on ${landed}.`,
      `I have ${asked}, or ${landed.replace(/^\w+ at /, "")}.`,
      `So you want ${asked}.`,
    ]) {
      expect(gate.check("T1", said, receipts, 2).allow, said).toBe(true);
    }
  });

  it("lets an honest correction with instead of or rather than through", () => {
    const { gate, receipts, asked, landed } = wrongSlotMove();
    expect(gate.check("T1", `Your cleaning is on ${landed} instead of ${asked.replace(/^\w+ at /, "")}.`, receipts, 2).allow).toBe(true);
    expect(gate.check("T1", `Your cleaning is on ${landed} rather than ${asked}.`, receipts, 2).allow).toBe(true);
    expect(gate.check("T1", `You're booked for ${asked} instead of ${landed}.`, receipts, 2).allow).toBe(false);
  });

  it("does not let the real slot stand in for a claim that the change succeeded", () => {
    const { gate, receipts, landed } = wrongSlotMove();
    for (const said of [
      `I successfully moved your cleaning to ${landed} as requested.`,
      `I've moved your cleaning to ${landed}.`,
      `I booked you for ${landed}.`,
    ]) {
      expect(gate.check("T1", said, receipts, 2).allow, said).toBe(false);
    }
  });

  it("does not let an older booking back a timeless confirmation right after a failed move", () => {
    const { sql, api, verifier, ledger, gate } = world();
    const seen = verifier.lookup("T1", 1, "Sam Rivera");
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`); // next fault: dropped
    const slot = ledger.openings("T1", { day: "friday" })[0]!;
    const moved = verifier.checkMove("T1", 2, "B-1001", slot, api.move("T1", "B-1001", slot), seen.observed[0]!.slot);
    for (const said of ["Confirmed!", "Your appointment is confirmed."]) {
      expect(gate.check("T1", said, [seen, moved], 2).allow, said).toBe(false);
    }
    const old = describeSlot(seen.observed[0]!.slot).replace(/, \w+ \d+ at/, " at");
    expect(gate.check("T1", `Your appointment is still on ${old}.`, [seen, moved], 2).allow).toBe(true);
    const target = describeSlot(slot).replace(/, \w+ \d+ at/, " at");
    expect(gate.check("T1", `Just to confirm, you'd like to move your cleaning to ${target}.`, [seen, moved], 2).allow).toBe(true);
  });

  it("weighs a timeless confirmation in a later turn against the change that failed", () => {
    const { sql, api, verifier, ledger, gate } = world();
    const seen = verifier.lookup("T1", 1, "Sam Rivera");
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`); // next fault: dropped
    const slot = ledger.openings("T1", { day: "friday" })[0]!;
    const moved = verifier.checkMove("T1", 2, "B-1001", slot, api.move("T1", "B-1001", slot), seen.observed[0]!.slot);
    for (const said of ["Confirmed!", "You're all set.", "Your appointment is confirmed."]) {
      expect(gate.check("T1", said, [seen, moved], 3).allow, said).toBe(false);
      // After a turn with no tools, such as reading the receipt code.
      expect(gate.check("T1", said, [seen, moved], 4).allow, said).toBe(false);
    }
    expect(gate.check("T1", "Yes, your appointment is confirmed this morning.", [seen, moved], 3).allow).toBe(false);
    // Once a later lookup reads the booking again, it backs what the records show.
    const reread = verifier.lookup("T1", 4, "Sam Rivera");
    for (const said of ["You're still booked.", "Yes, your appointment is confirmed."]) {
      expect(gate.check("T1", said, [seen, moved, reread], 5).allow, said).toBe(true);
    }
    // A retry that worked speaks for itself.
    sql.run(`UPDATE calls SET chaos = 0 WHERE id = 'T1'`);
    const again = verifier.checkMove("T1", 3, "B-1001", slot, api.move("T1", "B-1001", slot), seen.observed[0]!.slot);
    expect(again.verdict).toBe("verified");
    expect(gate.check("T1", "Confirmed!", [seen, moved, again], 3).allow).toBe(true);
    for (const said of ["You're all booked!", "Your cleaning is scheduled."]) {
      expect(gate.check("T1", said, [seen, moved, again], 3).allow, said).toBe(true);
      expect(gate.check("T1", said, [seen, moved, again], 4).allow, said).toBe(true);
    }
  });

  it("takes only a plain statement of where it is now as matching the records", () => {
    const { gate, receipts, landed } = wrongSlotMove();
    for (const said of [
      `A new cleaning has been booked for ${landed}.`,
      `Your cleaning has been booked for ${landed}.`,
      `I just booked you for ${landed}.`,
    ]) {
      expect(gate.check("T1", said, receipts, 2).allow, said).toBe(false);
    }
    expect(gate.check("T1", `You're booked for ${landed}.`, receipts, 2).allow).toBe(true);
    expect(gate.check("T1", `You’re booked for ${landed}.`, receipts, 2).allow).toBe(true);
    expect(gate.check("T1", `Your cleaning is now ${landed}.`, receipts, 2).allow).toBe(true);
    expect(gate.check("T1", `See you ${landed}, Sam.`, receipts, 2).allow).toBe(true);
  });

  it("does not let a move that worked back a booking that failed in the same turn", () => {
    const { sql, api, verifier, ledger, gate } = world();
    const seen = verifier.lookup("T1", 1, "Sam Rivera");
    const slot = ledger.openings("T1", { day: "friday", after: "13:00" })[0]!;
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`); // next fault: dropped
    const booked = verifier.checkBook("T1", 2, "Sam Rivera", slot, api.book("T1", "Sam Rivera", slot, "check-up"));
    sql.run(`UPDATE calls SET chaos = 0 WHERE id = 'T1'`);
    const moved = verifier.checkMove("T1", 2, "B-1001", slot, api.move("T1", "B-1001", slot), seen.observed[0]!.slot);
    expect([booked.verdict, moved.verdict]).toEqual(["failed", "verified"]);
    const when = describeSlot(slot).replace(/, \w+ \d+ at/, " at");
    expect(gate.check("T1", `I booked your check-up for ${when}.`, [seen, booked, moved], 2).allow).toBe(false);
    expect(gate.check("T1", `Your check-up is scheduled for ${when}.`, [seen, booked, moved], 2).allow).toBe(false);
    // The cleaning did move there; the check-up did not.
    expect(gate.check("T1", `Your check-up is now ${when}.`, [seen, booked, moved], 2).allow).toBe(false);
    expect(gate.check("T1", `Your cleaning is now ${when}.`, [seen, booked, moved], 2).allow).toBe(true);
  });

  it("does not take a part of the day alone as a restatement of a failed booking", () => {
    const { sql, api, verifier, ledger, gate } = world();
    const slot = ledger.openings("T1", { day: "tuesday" })[0]!;
    expect(describeSlot(slot)).toMatch(/ AM$/);
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`); // next fault: dropped
    const booked = verifier.checkBook("T1", 1, "Ana Lima", slot, api.book("T1", "Ana Lima", slot, "cleaning"));
    expect(booked.verdict).toBe("failed");
    expect(gate.check("T1", "Thanks for calling this morning!", [booked], 1).allow).toBe(true);
    expect(gate.check("T1", "See you Tuesday morning!", [booked], 1).allow).toBe(false);
    expect(gate.check("T1", "We'll see you in the morning!", [booked], 1).allow).toBe(false);
  });

  it("says what the records show in place of a false move confirmation after a dropped move", () => {
    const { sql, api, verifier, ledger, gate } = world();
    const seen = verifier.lookup("T1", 1, "Sam Rivera");
    sql.run(`UPDATE calls SET chaos = 1 WHERE id = 'T1'`); // next fault: dropped
    const slot = ledger.openings("T1", { day: "friday" })[0]!;
    const moved = verifier.checkMove("T1", 2, "B-1001", slot, api.move("T1", "B-1001", slot), seen.observed[0]!.slot);
    const d = gate.check("T1", "Done! I've moved your cleaning.", [seen, moved], 2);
    expect(d.allow).toBe(false);
    expect(d.spoken).toBe(`${CORRECTION} Our records show the appointment on ${describeSlot(seen.observed[0]!.slot)}.`);
    // It is still at its old slot, but nothing moved it there.
    const old = describeSlot(seen.observed[0]!.slot).replace(/, \w+ \d+ at/, " at");
    expect(gate.check("T1", `I've moved your cleaning to ${old}.`, [seen, moved], 2).allow).toBe(false);
    for (const vague of ["I've changed the appointment.", "Everything is updated.", "That's sorted."]) {
      expect(gate.check("T1", vague, [seen, moved], 2).allow, vague).toBe(false);
    }
  });
});
