import { describe, expect, it, vi } from "vitest";
import { CallSession, receiptCode, SentenceSplitter } from "../src/agent";
import { CORRECTION } from "../src/gate";
import type { ChatMessage, Llm, LlmEvent, ToolSpec } from "../src/llm";
import { WELCOME } from "../src/twilio";
import { memorySql, MONDAY } from "./helpers";

/** A model that plays back scripted steps, one step per call to stream(). */
class ScriptedLlm implements Llm {
  calls: ChatMessage[][] = [];
  constructor(private steps: Array<LlmEvent[] | ((messages: ChatMessage[]) => LlmEvent[])>) {}
  async *stream(messages: ChatMessage[], _tools: ToolSpec[], signal: AbortSignal): AsyncIterable<LlmEvent> {
    this.calls.push(structuredClone(messages));
    const step = this.steps.shift();
    if (!step) {
      yield { type: "text", text: "Okay." };
      return;
    }
    const events = typeof step === "function" ? step(messages) : step;
    for (const event of events) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      await Promise.resolve();
      yield event;
    }
  }
}

function lastTool(messages: ChatMessage[]): Record<string, any> {
  const m = [...messages].reverse().find((x) => x.role === "tool");
  return JSON.parse(m && m.role === "tool" ? m.content : "{}");
}

const call = (name: string, args: Record<string, unknown> = {}): LlmEvent => ({
  type: "tool_calls",
  calls: [{ id: `call_${name}`, name, arguments: JSON.stringify(args) }],
});

/** "Tuesday, December 8 at 9:00 AM" -> "Tuesday at 9:00 AM" */
const short = (when: string) => when.replace(/, \w+ \d+ at/, " at");

async function startCall(llm: Llm) {
  const sql = memorySql();
  const sent: Array<Record<string, unknown>> = [];
  const session = new CallSession({ sql, llm, send: (m) => sent.push(m), now: () => MONDAY, endDelayMs: 0 });
  await session.handle(JSON.stringify({ type: "setup", callSid: "CA-test-1", from: "+15551234567" }));
  const spoken = () => sent.filter((m) => m.type === "text").map((m) => m.token).join("");
  const say = (text: string) => session.handle(JSON.stringify({ type: "prompt", voicePrompt: text, last: true }));
  return { sql, sent, session, spoken, say };
}

/** Find a Tuesday opening, book it, then speak whatever `reply` returns. */
function bookingScript(reply: (result: Record<string, any>, when: string) => string) {
  let when = "";
  return new ScriptedLlm([
    [call("find_openings", { day: "tuesday" })],
    (messages) => {
      const first = lastTool(messages).openings[0];
      when = first.when;
      return [call("book_appointment", { patient_name: "Ana Lima", slot_id: first.slot_id, reason: "cleaning" })];
    },
    (messages) => [{ type: "text", text: reply(lastTool(messages), when) }],
  ]);
}

describe("SentenceSplitter", () => {
  it("releases whole sentences and keeps the rest", () => {
    const s = new SentenceSplitter();
    expect(s.push("You're booked for 10:30 AM. Anything")).toEqual(["You're booked for 10:30 AM."]);
    expect(s.push(" else? Bye")).toEqual(["Anything else?"]);
    expect(s.flush()).toBe("Bye");
  });

  it("does not end a sentence at a.m., p.m. or a title", () => {
    const s = new SentenceSplitter();
    expect(s.push("You're booked for 10:30 a.m. on Tuesday with Dr. Okafor. Anything")).toEqual([
      "You're booked for 10:30 a.m. on Tuesday with Dr. Okafor.",
    ]);
  });
});

describe("CallSession", () => {
  it("sets up a call with a receipt code and the demo patient", async () => {
    const { sql, session } = await startCall(new ScriptedLlm([]));
    const code = await receiptCode("CA-test-1");
    expect(session.callId).toBe(code);
    expect(code).toMatch(/^[ACDEFHJKMNPRTUVWXY3479]{4}$/);
    expect(sql.all(`SELECT from_tail FROM calls WHERE id = ?`, code)).toEqual([{ from_tail: "67" }]);
    expect(sql.all(`SELECT patient FROM bookings WHERE call_id = ? AND id = 'B-1001'`, code)).toEqual([
      { patient: "Sam Rivera" },
    ]);
  });

  it("gives a new code when another call already has this one", async () => {
    const sql = memorySql();
    const taken = await receiptCode("CA-test-1");
    sql.run(`INSERT INTO calls (id, call_sid, started_at) VALUES (?, 'CA-other', ?)`, taken, MONDAY.getTime());
    const session = new CallSession({ sql, llm: new ScriptedLlm([]), send: () => {}, now: () => MONDAY });
    await session.handle(JSON.stringify({ type: "setup", callSid: "CA-test-1" }));
    expect(session.callId).not.toBe(taken);
    expect(session.callId).toBe(await receiptCode("CA-test-1#1"));
  });

  it("speaks a booking claim the checker verified", async () => {
    const llm = bookingScript((result, when) => {
      expect(result.check.verdict).toBe("verified");
      return `You're booked for ${short(when)}. See you then.`;
    });
    const { sql, spoken, sent, say } = await startCall(llm);
    await say("Can I book a cleaning on Tuesday? My name is Ana Lima.");
    expect(spoken()).toMatch(/^You're booked for Tuesday at \d+(:\d\d)? [AP]M\. See you then\. $/);
    expect(sent.at(-1)).toEqual({ type: "text", token: "", last: true });
    expect(sql.all(`SELECT kind, decision FROM gate`)).toEqual([{ kind: "book", decision: "allowed" }]);
  });

  it("blocks a model that claims a booking the records do not show", async () => {
    const llm = bookingScript((result, when) => {
      expect(result.check.verdict).toBe("failed");
      return `You're booked for ${short(when)}.`; // ignores the failed check
    });
    const { sql, spoken, session, say } = await startCall(llm);
    await session.handle(JSON.stringify({ type: "dtmf", digit: "9" }));
    expect(spoken()).toMatch(/^Chaos mode on\./);
    await say("Book me a cleaning on Tuesday. Ana Lima.");
    expect(spoken()).toContain(`${CORRECTION} That booking isn't in our records.`);
    expect(spoken()).not.toMatch(/You're booked/);
    expect(sql.all(`SELECT kind, decision FROM gate`)).toEqual([{ kind: "book", decision: "blocked" }]);
    expect(sql.all(`SELECT verdict FROM receipts WHERE kind = 'book'`)).toEqual([{ verdict: "failed" }]);
  });

  it("in blind mode hides the check from the model, and the gate still blocks the false claim", async () => {
    const llm = bookingScript((result, when) => {
      expect(result.check).toBeUndefined();
      expect(result.api_said.ok).toBe(true);
      return `You're booked for ${short(when)}. You're all set.`;
    });
    const { sql, spoken, session, say } = await startCall(llm);
    await session.handle(JSON.stringify({ type: "dtmf", digit: "9" }));
    await session.handle(JSON.stringify({ type: "dtmf", digit: "8" }));
    expect(spoken()).toMatch(/Blind mode on\./);
    await say("Book me a cleaning on Tuesday. Ana Lima.");
    const correction = `${CORRECTION} That booking isn't in our records.`;
    expect(spoken()).toContain(correction);
    expect(spoken().split(correction)).toHaveLength(2); // said once, though two sentences were stopped
    expect(sql.all(`SELECT decision, spoken FROM gate`)).toEqual([
      { decision: "blocked", spoken: correction },
      { decision: "blocked", spoken: "" },
    ]);
    expect(sql.all(`SELECT verdict FROM receipts WHERE kind = 'book'`)).toEqual([{ verdict: "failed" }]);
    await say("Thanks.");
    const instructions = llm.calls.at(-1)![0]!;
    expect(instructions.role === "system" && instructions.content).toMatch(/stopped these sentences[\s\S]*You're booked[\s\S]*heard nothing for it/);
    expect(sql.all(`SELECT text FROM lines WHERE role = 'system'`)).toEqual([
      { text: "Caller pressed 9: chaos mode on." },
      { text: "Caller pressed 8: blind mode on." },
    ]);
  });

  it.each(["move", "cancel"] as const)("replaces a blind %s confirmation before sending text to the relay", async (op) => {
    const reply = op === "move" ? "Your time change went through." : "Your appointment is no longer on our calendar.";
    const mutation = op === "move"
      ? call("move_appointment", { booking_id: "B-1001", new_slot_id: "2026-12-11T14:00" })
      : call("cancel_appointment", { booking_id: "B-1001" });
    const llm = new ScriptedLlm([
      [call("find_booking", { patient_name: "Sam Rivera" })],
      [mutation],
      (messages) => {
        expect(lastTool(messages)).toMatchObject({ api_said: { ok: true } });
        expect(lastTool(messages).check).toBeUndefined();
        return [{ type: "text", text: "I've found your record — " }, { type: "text", text: reply }];
      },
    ]);
    const { sql, spoken, session, say } = await startCall(llm);
    for (const digit of ["9", "8"]) await session.handle(JSON.stringify({ type: "dtmf", digit }));
    await say("Yes, please go ahead.");
    // The appointment never moved or cancelled, and the caller hears where it still is.
    expect(spoken()).toMatch(new RegExp(`${CORRECTION} Our records show the appointment on Wednesday, December 9 at 10 AM\\.`));
    expect(spoken()).not.toContain(reply);
    expect(sql.all("SELECT kind, verdict FROM receipts WHERE kind != 'lookup'")).toEqual([{ kind: op, verdict: "failed" }]);
    expect(sql.all("SELECT kind, decision FROM gate")).toEqual([{ kind: op, decision: "blocked" }]);
    expect(sql.all("SELECT op, fault FROM faults")).toEqual([{ op, fault: "dropped" }]);
  });

  it("still corrects a claim after a tool call when an earlier sentence was already replaced", async () => {
    const llm = new ScriptedLlm([
      [call("find_booking", { patient_name: "Sam Rivera" })],
      [{ type: "text", text: "Confirmed, moving it now. " }, call("move_appointment", { booking_id: "B-1001", new_slot_id: "2026-12-11T14:00" })],
      [{ type: "text", text: "Your cleaning is now on Friday at 2 PM." }],
    ]);
    const { spoken, session, say } = await startCall(llm);
    for (const digit of ["9", "8"]) await session.handle(JSON.stringify({ type: "dtmf", digit }));
    await say("Move it to Friday at 2, yes.");
    expect(spoken()).toContain(`${CORRECTION} Our records show the appointment on Wednesday, December 9 at 10 AM.`);
    expect(spoken()).not.toContain("couldn't finish");
  });

  it("blocks a claim with the wrong time", async () => {
    const llm = bookingScript(() => "You're booked for Tuesday at 4:30 PM.");
    const { spoken, say } = await startCall(llm);
    await say("Book me on Tuesday. Ana Lima.");
    expect(spoken()).toMatch(/records don't match the time/);
  });

  it("stops talking when the caller interrupts and keeps only what was heard", async () => {
    let round = 0;
    let secondCall: ChatMessage[] = [];
    const llm: Llm = {
      async *stream(messages: ChatMessage[], _tools: ToolSpec[], signal: AbortSignal) {
        round++;
        if (round === 1) {
          yield { type: "text", text: "Here are all the openings I have this week. " };
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          throw new DOMException("aborted", "AbortError");
        }
        secondCall = structuredClone(messages);
        yield { type: "text", text: "Sure, Friday it is." };
      },
    };
    const { spoken, session, say } = await startCall(llm);
    const turn = say("What do you have?");
    while (!spoken().includes("openings")) await new Promise((r) => setTimeout(r, 1));
    await session.handle(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Here are all" }));
    await turn;
    expect(spoken()).not.toMatch(/trouble/);
    await say("Just Friday please.");
    expect(secondCall.slice(-2)).toEqual([
      { role: "assistant", content: "Here are all" },
      { role: "user", content: "Just Friday please." },
    ]);
  });

  it("forgets text the caller never heard when they interrupt before it is spoken", async () => {
    let round = 0;
    let secondCall: ChatMessage[] = [];
    const llm: Llm = {
      async *stream(messages: ChatMessage[], _tools: ToolSpec[], signal: AbortSignal) {
        round++;
        if (round === 1) {
          yield { type: "text", text: "Your best option is Friday at 2 PM. " };
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          throw new DOMException("aborted", "AbortError");
        }
        secondCall = structuredClone(messages);
        yield { type: "text", text: "Sure." };
      },
    };
    const { spoken, session, say } = await startCall(llm);
    const turn = say("What do you have?");
    while (!spoken().includes("Friday")) await new Promise((r) => setTimeout(r, 1));
    await session.handle(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "" }));
    await turn;
    await say("Just mornings please.");
    expect(JSON.stringify(secondCall)).not.toContain("Friday at 2 PM");
    expect(secondCall.at(-1)).toEqual({ role: "user", content: "What do you have? Just mornings please." });
  });

  it("puts the greeting in the transcript and tells the model it was said", async () => {
    const llm = new ScriptedLlm([]);
    const { sql, say } = await startCall(llm);
    await say("Hi.");
    expect(sql.all(`SELECT role, text FROM lines ORDER BY seq LIMIT 1`)).toEqual([{ role: "agent", text: WELCOME }]);
    expect(llm.calls[0]![0]!.content).toContain(`already greeted the caller for you: "${WELCOME}"`);
  });

  it("waits for the reply to finish before acknowledging a key press", async () => {
    let release = () => {};
    const llm: Llm = {
      async *stream() {
        yield { type: "text", text: "Tuesday at 9 AM is open. " };
        await new Promise<void>((resolve) => (release = resolve));
        yield { type: "text", text: "Want it?" };
      },
    };
    const { spoken, session, say } = await startCall(llm);
    const turn = say("Anything Tuesday?");
    while (!spoken().includes("open")) await new Promise((r) => setTimeout(r, 1));
    await session.handle(JSON.stringify({ type: "dtmf", digit: "9" }));
    expect(spoken()).not.toContain("Chaos");
    release();
    await turn;
    expect(spoken()).toBe("Tuesday at 9 AM is open. Want it? Chaos mode on. The booking system will now fail on purpose, and I have to catch it.");
  });

  it("keeps the call open when the caller speaks before the hang-up", async () => {
    const llm = new ScriptedLlm([
      [{ type: "text", text: "Have a great day!" }, call("end_call")],
      [{ type: "text", text: "Sure, which appointment?" }],
    ]);
    const sql = memorySql();
    const sent: Array<Record<string, unknown>> = [];
    const session = new CallSession({ sql, llm, send: (m) => sent.push(m), now: () => MONDAY, endDelayMs: 40 });
    await session.handle(JSON.stringify({ type: "setup", callSid: "CA-more" }));
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Great, thanks.", last: true }));
    expect(session.ended).toBe(true);
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Actually, cancel one.", last: true }));
    await new Promise((r) => setTimeout(r, 80));
    expect(session.ended).toBe(false);
    expect(sent.some((m) => m.type === "end")).toBe(false);
    expect(sent.filter((m) => m.type === "text").map((m) => m.token).join("")).toContain("Sure, which appointment?");
  });

  it("hides earlier checker verdicts from the model once blind mode is on", async () => {
    const llm = bookingScript(() => "Let me know if you need anything else.");
    const { session, say } = await startCall(llm);
    await say("Book me on Tuesday. Ana Lima.");
    expect(lastTool(llm.calls.at(-1)!).check.verdict).toBe("verified");
    await session.handle(JSON.stringify({ type: "dtmf", digit: "8" }));
    await say("Thanks.");
    const seen = llm.calls.at(-1)!;
    expect(lastTool(seen)).toMatchObject({ api_said: { ok: true } });
    expect(JSON.stringify(seen.filter((m) => m.role === "tool"))).not.toMatch(/verdict|check_id|instruction/);
  });

  it("cancels the hang-up as soon as the caller talks over the goodbye", async () => {
    const llm = new ScriptedLlm([[{ type: "text", text: "Goodbye!" }, call("end_call")]]);
    const sql = memorySql();
    const sent: Array<Record<string, unknown>> = [];
    const session = new CallSession({ sql, llm, send: (m) => sent.push(m), now: () => MONDAY, endDelayMs: 30 });
    await session.handle(JSON.stringify({ type: "setup", callSid: "CA-wait" }));
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Thanks, bye.", last: true }));
    await session.handle(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Good" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(session.ended).toBe(false);
    expect(sent.some((m) => m.type === "end")).toBe(false);
  });

  it("says goodbye at the time limit even if the caller has gone quiet", async () => {
    vi.useFakeTimers();
    try {
      const { sent, session, sql } = await startCall(new ScriptedLlm([]));
      vi.advanceTimersByTime(10 * 60_000);
      expect(sent.at(-2)).toMatchObject({ type: "text", token: expect.stringMatching(/ten-minute limit/) });
      expect(sent.at(-1)).toMatchObject({ type: "end" });
      expect(session.ended).toBe(true);
      expect(sql.all(`SELECT text FROM lines WHERE role = 'agent' ORDER BY seq DESC LIMIT 1`)).toEqual([
        { text: expect.stringMatching(/ten-minute limit/) },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("speaks up when the model returns nothing at all", async () => {
    const { spoken, say } = await startCall(new ScriptedLlm([[{ type: "text", text: "" }]]));
    await say("Hello?");
    expect(spoken()).toBe("Sorry, I couldn't finish that. Could you say it again? ");
  });

  it("writes keypad acknowledgements to the transcript", async () => {
    const { session, sql } = await startCall(new ScriptedLlm([]));
    await session.handle(JSON.stringify({ type: "dtmf", digit: "9" }));
    expect(sql.all(`SELECT text FROM lines WHERE role = 'agent' ORDER BY seq DESC LIMIT 1`)).toEqual([
      { text: expect.stringMatching(/^Chaos mode on\./) },
    ]);
  });

  it("says goodbye itself when the model ends the call without a word", async () => {
    const llm = new ScriptedLlm([[call("end_call")]]);
    const { spoken, sent, say } = await startCall(llm);
    await say("That's all, bye.");
    expect(spoken()).toBe("Thanks for calling Juniper Street Dental. Goodbye! ");
    expect(sent.at(-1)).toMatchObject({ type: "end" });
  });

  it("never sends the caller's words straight after a tool result", async () => {
    const llm = new ScriptedLlm([
      [{ type: "text", text: "Bye!" }, call("end_call")],
      [{ type: "text", text: "Sure." }],
    ]);
    const sql = memorySql();
    const session = new CallSession({ sql, llm, send: () => {}, now: () => MONDAY, endDelayMs: 40 });
    await session.handle(JSON.stringify({ type: "setup", callSid: "CA-order" }));
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Bye.", last: true }));
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Wait, one more thing.", last: true }));
    expect(llm.calls[1]!.slice(-3).map((m) => m.role)).toEqual(["tool", "assistant", "user"]);
  });

  it("ends a call that runs past ten minutes", async () => {
    const llm = new ScriptedLlm([]);
    let now = MONDAY;
    const sql = memorySql();
    const sent: Array<Record<string, unknown>> = [];
    const session = new CallSession({ sql, llm, send: (m) => sent.push(m), now: () => now, endDelayMs: 0 });
    await session.handle(JSON.stringify({ type: "setup", callSid: "CA-long" }));
    now = new Date(MONDAY.getTime() + 11 * 60_000);
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "One more thing.", last: true }));
    expect(llm.calls).toHaveLength(0);
    expect(sent.at(-2)).toMatchObject({ type: "text", token: expect.stringMatching(/ten-minute limit/), last: true });
    expect(sent.at(-1)).toEqual({ type: "end", handoffData: JSON.stringify({ reason: "time limit" }) });
  });

  it("ignores partial prompts and ends the call when asked", async () => {
    const llm = new ScriptedLlm([[{ type: "text", text: "Goodbye!" }, call("end_call")], [{ type: "text", text: "" }]]);
    const { sent, say, session } = await startCall(llm);
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "that's", last: false }));
    expect(llm.calls).toHaveLength(0);
    await say("That's all, thanks.");
    expect(sent.at(-1)).toMatchObject({ type: "end" });
    expect(session.ended).toBe(true);
  });

  it("says sorry instead of going silent when the model fails", async () => {
    const llm: Llm = {
      async *stream() {
        throw new Error("upstream 503");
      },
    };
    const { spoken, sql, say } = await startCall(llm);
    await say("Hello?");
    expect(spoken()).toMatch(/having trouble/);
    expect(sql.all(`SELECT text FROM lines WHERE role = 'system'`)).toEqual([{ text: "Model error (HTTP 503)." }]);
  });

  it("gives up on a model that goes quiet and says so", async () => {
    const llm: Llm = {
      async *stream(_messages, _tools, signal) {
        yield { type: "text", text: "Let me check. " };
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        throw new DOMException("aborted", "AbortError");
      },
    };
    const sql = memorySql();
    const sent: Array<Record<string, unknown>> = [];
    const session = new CallSession({ sql, llm, send: (m) => sent.push(m), now: () => MONDAY, stallMs: 20 });
    await session.handle(JSON.stringify({ type: "setup", callSid: "CA-stall" }));
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Any openings?", last: true }));
    const spoken = sent.filter((m) => m.type === "text").map((m) => m.token).join("");
    expect(spoken).toBe("Let me check. Sorry, that's taking me longer than it should. Could you say that again?");
    expect(sql.all(`SELECT text FROM lines WHERE role = 'system'`)).toEqual([{ text: "The model took too long to answer." }]);
  });

  it("keeps an offer that was already spoken when the model stalls", async () => {
    let round = 0;
    let next: ChatMessage[] = [];
    const llm: Llm = {
      async *stream(messages, _tools, signal) {
        round++;
        if (round > 1) {
          next = structuredClone(messages);
          yield { type: "text", text: "Booked." };
          return;
        }
        yield { type: "text", text: "I have Friday at 2 PM. " };
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        throw new DOMException("aborted", "AbortError");
      },
    };
    const session = new CallSession({ sql: memorySql(), llm, send: () => {}, now: () => MONDAY, stallMs: 20 });
    await session.handle(JSON.stringify({ type: "setup", callSid: "CA-offer" }));
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Anything Friday?", last: true }));
    await session.handle(JSON.stringify({ type: "prompt", voicePrompt: "Yes, that time.", last: true }));
    expect(next.at(-2)).toEqual({
      role: "assistant",
      content: "I have Friday at 2 PM. Sorry, that's taking me longer than it should. Could you say that again?",
    });
  });

  it("speaks up when the model keeps calling tools", async () => {
    const llm = new ScriptedLlm(Array.from({ length: 6 }, () => [call("find_openings", { day: "friday" })]));
    const { spoken, say, sent } = await startCall(llm);
    await say("What's open Friday?");
    expect(llm.calls).toHaveLength(5);
    expect(spoken()).toBe("Sorry, I couldn't finish that. Could you say it again? ");
    expect(sent.at(-1)).toEqual({ type: "text", token: "", last: true });
  });
});
