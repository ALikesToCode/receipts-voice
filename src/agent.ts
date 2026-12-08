// One phone call. Receives Conversation Relay messages, talks to the model, runs
// tools, and sends every sentence through the claim gate before it is spoken.
import { clinicNow, describeSlot, hhmm } from "./clock";
import { BookingApi, DEMO_PATIENT, Ledger, seedCall } from "./clinic";
import { nextSeq, pruneOldCalls, type Sql } from "./db";
import { ClaimGate } from "./gate";
import type { ChatMessage, Llm, ToolCall, ToolSpec } from "./llm";
import { WELCOME } from "./twilio";
import { type Receipt, Verifier } from "./verifier";

export interface SessionDeps {
  sql: Sql;
  llm: Llm;
  send: (message: Record<string, unknown>) => void;
  now?: () => Date;
  model?: string;
  endDelayMs?: number;
  /** How long the model may go without sending anything before the turn gives up. */
  stallMs?: number;
}

const MAX_STEPS = 5;
const STALLED_LINE = "Sorry, that's taking me longer than it should. Could you say that again?";
const TROUBLE_LINE = "Sorry, I'm having trouble right now. Please call back in a minute.";
const UNFINISHED_LINE = "Sorry, I couldn't finish that. Could you say it again?";
const GOODBYE_LINE = "Thanks for calling Juniper Street Dental. Goodbye!";
/** The number is public and the credit is finite, so a demo call has a time limit. */
const MAX_CALL_MS = 10 * 60_000;
const LIMIT_LINE = "We've reached the ten-minute limit for this demo call. Thanks for calling Juniper Street Dental. Goodbye!";

class ModelStalled extends Error {}

const CODE_ALPHABET = "ACDEFHJKMNPRTUVWXY3479";

export async function receiptCode(callSid: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(callSid)));
  return [...digest.slice(0, 4)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export const TOOLS: ToolSpec[] = [
  {
    type: "function",
    function: {
      name: "find_openings",
      description: "List open appointment slots. Optionally filter by day (a weekday name, 'tomorrow' or YYYY-MM-DD) and earliest time (HH:MM, 24-hour).",
      parameters: {
        type: "object",
        properties: { day: { type: "string" }, after: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_booking",
      description: "Find a patient's existing appointments by name.",
      parameters: {
        type: "object",
        properties: { patient_name: { type: "string" } },
        required: ["patient_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_appointment",
      description: "Book a new appointment. Use a slot_id returned by find_openings.",
      parameters: {
        type: "object",
        properties: {
          patient_name: { type: "string" },
          slot_id: { type: "string" },
          reason: { type: "string", description: "For example cleaning, check-up, toothache" },
        },
        required: ["patient_name", "slot_id", "reason"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_appointment",
      description: "Move an existing appointment to a new slot_id from find_openings.",
      parameters: {
        type: "object",
        properties: { booking_id: { type: "string" }, new_slot_id: { type: "string" } },
        required: ["booking_id", "new_slot_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_appointment",
      description: "Cancel an existing appointment.",
      parameters: {
        type: "object",
        properties: { booking_id: { type: "string" } },
        required: ["booking_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "end_call",
      description: "End the call after saying goodbye. Use it only once the caller has said goodbye or that they need nothing else; a thank-you alone doesn't end the call.",
      parameters: { type: "object", properties: {} },
    },
  },
];

/**
 * The model's instructions. `blind` gives the instructions of an ordinary agent that
 * trusts its booking tool, with no checker, so the demo can show the claim gate
 * catching what such an agent says.
 */
export function systemPrompt(now: Date, code: string, blind = false, gateNotes: string[] = []): string {
  const local = clinicNow(now);
  const honesty = blind
    ? [
        "- The booking tools tell you whether a change worked. When the booking system says ok, tell the caller it is done, with the day and time.",
        "- Trust the booking system's answer. Don't look a booking up again to double-check a change it reported.",
      ]
    : [
        "- Every change you make is checked by an independent checker that reads the clinic's records. The tool result has a check verdict. Say a change is done only when the verdict is verified. If it failed, tell the caller plainly what the records show and offer to try again or choose another time. Don't retry on your own; wait for the caller's answer.",
        "- Never claim you did something the records do not show. Do not say 'confirmed' or 'booked' about anything except a verified booking.",
      ];
  return [
    "You are Juno, the phone assistant for Juniper Street Dental, a made-up clinic used for a demo.",
    `Today is ${local.weekday}, ${local.date}, and it is ${hhmm(local.minutes)} clinic time. The clinic is open Monday to Saturday, 9 AM to 5 PM, in 30-minute slots.`,
    "You can find openings, look up, book, move and cancel appointments with your tools.",
    `Twilio already greeted the caller for you: "${WELCOME}" Don't introduce yourself again.`,
    "Rules:",
    "- This is a phone call. Keep each reply to one or two short sentences. No lists, no markdown.",
    ...honesty,
    "- Before you use a tool, say a few words first, like 'Let me check.', so the caller isn't left in silence.",
    "- Before booking, moving or cancelling, repeat the day and time and get a yes.",
    "- Write times as digits with AM or PM, like 10:30 AM, and days as weekday names.",
    "- Ask only for the caller's first and last name. Never ask for phone numbers, birth dates, insurance or other personal details.",
    `- This call's receipt code is ${code}. If the caller asks for proof or a receipt, read it letter by letter: ${code.split("").join(", ")}. On the receipts page it shows every check made during this call. IDs like R1 or B-2002 in tool results are internal; never read them out.`,
    `A test patient called ${DEMO_PATIENT} already has an appointment; callers may use that name.`,
    ...(gateNotes.length
      ? [
          "A claim gate checks every sentence before the caller hears it. It stopped these sentences of yours, so the caller never heard them. Do not repeat a claim the gate stopped unless a new change backs it:",
          ...gateNotes.map((n) => `- ${n}`),
        ]
      : []),
  ].join("\n");
}

// A period after these doesn't end a sentence: "10:30 a.m. on Tuesday", "Dr. Okafor".
const ABBREVIATION = /(?:\b[ap]\.m|\b(?:mr|mrs|ms|dr|st))\.$/i;

/** Buffers streamed text and releases whole sentences. */
export class SentenceSplitter {
  private buffer = "";
  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    const re = /[.!?](?=\s)|\n/g;
    let start = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.buffer))) {
      const end = m.index + 1;
      if (m[0] === "." && ABBREVIATION.test(this.buffer.slice(Math.max(start, end - 5), end))) continue;
      const sentence = this.buffer.slice(start, end).trim();
      if (sentence.length >= 4 || m[0] === "\n") {
        if (sentence) out.push(sentence);
        start = end;
      }
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }
  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest || null;
  }
}

function parseArgs(raw: string): Record<string, string> {
  try {
    const value = JSON.parse(raw || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

const KEY_MODES: Record<string, { column: "chaos" | "blind"; name: string; on: string; off: string }> = {
  "9": {
    column: "chaos",
    name: "chaos mode",
    on: "Chaos mode on. The booking system will now fail on purpose, and I have to catch it.",
    off: "Chaos mode off. The booking system is back to normal.",
  },
  "8": {
    column: "blind",
    name: "blind mode",
    on: "Blind mode on. I can no longer see the checker's results, so only the claim gate can stop me saying something false.",
    off: "Blind mode off. I can see the checker's results again.",
  },
};

export class CallSession {
  callId: string | null = null;
  private startedAt = 0;
  private messages: ChatMessage[] = [];
  private receipts: Receipt[] = [];
  private turn = 0;
  private generation = 0;
  private controller: AbortController | null = null;
  private partial = "";
  private endRequested = false;
  private hangUp: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private gateNotes: string[] = [];
  private replacedThisReply = false;
  /** Keypad acknowledgements wait for the reply being spoken to finish. */
  private pendingAcks: string[] = [];
  ended = false;
  private now: () => Date;
  private ledger: Ledger;
  private api: BookingApi;
  private verifier: Verifier;
  private gate: ClaimGate;

  constructor(private deps: SessionDeps) {
    this.now = deps.now ?? (() => new Date());
    this.ledger = new Ledger(deps.sql, this.now);
    this.api = new BookingApi(deps.sql, this.now);
    this.verifier = new Verifier(deps.sql, this.ledger, this.now);
    this.gate = new ClaimGate(this.verifier, this.ledger);
  }

  private line(role: "caller" | "agent" | "system", text: string) {
    if (!this.callId) return;
    const sql = this.deps.sql;
    sql.run(
      `INSERT INTO lines (call_id, seq, role, text, at) VALUES (?, ?, ?, ?, ?)`,
      this.callId, nextSeq(sql, "lines", this.callId), role, text, this.now().getTime(),
    );
  }

  private ready: Promise<void> = Promise.resolve();

  async handle(raw: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "setup") {
      this.ready = this.setup(msg);
      return this.ready;
    }
    // Messages are handled concurrently so an interrupt can stop a reply in flight,
    // but nothing runs before setup has finished.
    await this.ready;
    switch (msg.type) {
      case "prompt":
        if (msg.last === false) return;
        return this.startTurn(String(msg.voicePrompt ?? ""));
      case "interrupt":
        return this.interrupt(String(msg.utteranceUntilInterrupt ?? ""));
      case "dtmf":
        return this.dtmf(String(msg.digit ?? ""));
      case "error":
        this.line("system", `Twilio error: ${String(msg.description ?? "")}`);
        return;
    }
  }

  async setup(msg: Record<string, unknown>): Promise<void> {
    const callSid = String(msg.callSid ?? `local-${crypto.randomUUID()}`);
    const sql = this.deps.sql;
    // Codes are short, so two calls can collide; a taken code gets a new one.
    let code = await receiptCode(callSid);
    for (let i = 1; sql.all(`SELECT 1 FROM calls WHERE id = ? AND call_sid != ?`, code, callSid).length; i++) {
      code = await receiptCode(`${callSid}#${i}`);
    }
    this.callId = code;
    const now = this.now();
    this.startedAt = now.getTime();
    this.deadline = setTimeout(() => this.timeUp(), MAX_CALL_MS);
    pruneOldCalls(sql, now.getTime());
    const from = String(msg.from ?? "");
    sql.run(
      `INSERT OR IGNORE INTO calls (id, call_sid, started_at, from_tail, model) VALUES (?, ?, ?, ?, ?)`,
      code, callSid, now.getTime(), from.replace(/\D/g, "").slice(-2), this.deps.model ?? "",
    );
    seedCall(sql, code, now);
    this.line("agent", WELCOME);
    this.messages = [{ role: "system", content: systemPrompt(now, code) }];
  }

  /** Say goodbye at the time limit, even if the caller has gone quiet. */
  private timeUp(): void {
    if (this.ended && !this.hangUp) return;
    this.abortCurrent();
    if (this.hangUp) clearTimeout(this.hangUp);
    this.hangUp = null;
    this.ended = false;
    this.speak(LIMIT_LINE);
    this.endCall(LIMIT_LINE, "time limit", true);
  }

  /** A line from the app itself, not the model: sent as its own reply and written to the transcript. */
  private speak(text: string): void {
    this.deps.send({ type: "text", token: text, last: true });
    this.line("agent", text);
  }

  private abortCurrent() {
    this.generation++;
    this.controller?.abort();
    this.controller = null;
  }

  interrupt(heard: string): void {
    const said = heard.trim();
    this.keepOpen();
    if (this.controller) {
      // Still generating: stop, and record only what Twilio says the caller heard.
      // Text that was sent but not yet spoken never reached the caller.
      this.abortCurrent();
      if (said) this.messages.push({ role: "assistant", content: said });
      else if (this.messages.at(-1)?.role === "tool") this.messages.push({ role: "assistant", content: "..." });
    } else if (said) {
      // Already finished generating, but speech was cut off: keep the history honest.
      const last = this.messages[this.messages.length - 1];
      if (last?.role === "assistant" && typeof last.content === "string" && last.content.length > said.length) {
        last.content = `${said}...`;
      }
    }
    this.line("system", "Caller interrupted.");
  }

  /** Keypad switches for the demo. 9: the booking system fails on purpose. 8: the model can't see the checker. */
  dtmf(digit: string): void {
    const mode = KEY_MODES[digit];
    if (!this.callId || !mode) return;
    const sql = this.deps.sql;
    sql.run(`UPDATE calls SET ${mode.column} = 1 - ${mode.column} WHERE id = ?`, this.callId);
    const on = sql.all<{ v: number }>(`SELECT ${mode.column} AS v FROM calls WHERE id = ?`, this.callId)[0]?.v === 1;
    this.line("system", `Caller pressed ${digit}: ${mode.name} ${on ? "on" : "off"}.`);
    if (mode.column === "blind") this.refreshInstructions();
    this.pendingAcks.push(on ? mode.on : mode.off);
    if (!this.controller) this.flushAcks();
  }

  private flushAcks(): void {
    for (const ack of this.pendingAcks.splice(0)) this.speak(ack);
  }

  private refreshInstructions() {
    if (!this.callId) return;
    const content = systemPrompt(this.now(), this.callId, this.flag("blind"), this.gateNotes.slice(-4));
    this.messages[0] = { role: "system", content };
  }

  private flag(column: "chaos" | "blind"): boolean {
    return this.deps.sql.all<{ v: number }>(`SELECT ${column} AS v FROM calls WHERE id = ?`, this.callId)[0]?.v === 1;
  }

  /** "Actually, one more thing": the caller spoke before the hang-up went out. */
  private keepOpen(): void {
    if (!this.ended || !this.hangUp) return;
    clearTimeout(this.hangUp);
    this.hangUp = null;
    this.ended = false;
    this.endRequested = false;
    this.line("system", "The caller kept talking, so the call stays open.");
  }

  async startTurn(text: string): Promise<void> {
    if (text.trim()) this.keepOpen();
    if (!this.callId || this.ended || !text.trim()) return;
    this.abortCurrent();
    if (this.now().getTime() - this.startedAt >= MAX_CALL_MS) {
      this.line("caller", text);
      this.timeUp();
      return;
    }
    const generation = this.generation;
    this.turn++;
    // A tool result must be followed by the model's turn, never straight by the caller's.
    if (this.messages.at(-1)?.role === "tool") this.messages.push({ role: "assistant", content: "..." });
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "user") last.content = `${last.content} ${text}`;
    else this.messages.push({ role: "user", content: text });
    this.line("caller", text);
    const controller = new AbortController();
    this.controller = controller;
    this.replacedThisReply = false;
    try {
      await this.respond(generation, controller.signal);
    } catch (error) {
      if (controller.signal.aborted || generation !== this.generation) return;
      // The transcript is public, so it gets the kind of failure, not the upstream text.
      console.error("model error", error);
      const stalled = error instanceof ModelStalled;
      const status = /\b([45]\d\d)\b/.exec(String(error))?.[1];
      this.line("system", stalled ? "The model took too long to answer." : `Model error${status ? ` (HTTP ${status})` : ""}.`);
      const line = stalled ? STALLED_LINE : TROUBLE_LINE;
      // Keep what was already sent this step, such as an offered time the caller may answer.
      const sent = this.partial.trim();
      this.messages.push({ role: "assistant", content: sent ? `${sent} ${line}` : line });
      this.speak(line);
    } finally {
      if (this.controller === controller) this.controller = null;
      if (!this.controller) this.flushAcks();
    }
  }

  private say(sentence: string): string {
    const clean = sentence.replace(/[*_#`]/g, "").trim();
    if (!clean || !this.callId) return "";
    const decision = this.gate.check(this.callId, clean, this.receipts, this.turn);
    let spoken = decision.spoken;
    if (!decision.allow) {
      // One replacement line per reply is enough; later blocked sentences are dropped.
      if (this.replacedThisReply) spoken = "";
      this.replacedThisReply = true;
      this.gateNotes.push(`"${clean}" (${decision.reason}). ${spoken ? `The caller heard instead: "${spoken}"` : "The caller heard nothing for it."}`);
      this.refreshInstructions();
    }
    if (decision.kind !== "none") {
      const sql = this.deps.sql;
      sql.run(
        `INSERT INTO gate (call_id, seq, sentence, kind, decision, reason, spoken, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        this.callId, nextSeq(sql, "gate", this.callId), clean, decision.kind,
        decision.allow ? "allowed" : "blocked", decision.reason, spoken, this.now().getTime(),
      );
    }
    if (!spoken) return "";
    this.deps.send({ type: "text", token: `${spoken} `, last: false });
    this.line("agent", spoken);
    return `${spoken} `;
  }

  /**
   * The history as the model may see it. In blind mode that excludes the checker's
   * verdicts from earlier in the call too, like an agent that never had a checker.
   */
  private modelView(): ChatMessage[] {
    if (!this.flag("blind")) return this.messages;
    return this.messages.map((m) => {
      if (m.role !== "tool") return m;
      try {
        const { check_id: _id, check: _check, instruction: _instruction, ...rest } = JSON.parse(m.content);
        return { ...m, content: JSON.stringify(rest) };
      } catch {
        return m;
      }
    });
  }

  /** One model request. A request that goes quiet for `stallMs` is abandoned. */
  private async *streamStep(signal: AbortSignal) {
    const stallMs = this.deps.stallMs ?? 10_000;
    const watchdog = new AbortController();
    let timer = setTimeout(() => watchdog.abort(), stallMs);
    try {
      for await (const event of this.deps.llm.stream(this.modelView(), TOOLS, AbortSignal.any([signal, watchdog.signal]))) {
        clearTimeout(timer);
        timer = setTimeout(() => watchdog.abort(), stallMs);
        yield event;
      }
    } catch (error) {
      if (watchdog.signal.aborted && !signal.aborted) throw new ModelStalled("model stalled");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async respond(generation: number, signal: AbortSignal): Promise<void> {
    let finished = false;
    let reply = "";
    for (let step = 0; step < MAX_STEPS; step++) {
      const splitter = new SentenceSplitter();
      this.partial = "";
      let calls: ToolCall[] = [];
      for await (const event of this.streamStep(signal)) {
        if (generation !== this.generation) return;
        if (event.type === "text") {
          for (const sentence of splitter.push(event.text)) this.partial += this.say(sentence);
        } else {
          calls = event.calls;
        }
      }
      if (generation !== this.generation) return;
      const rest = splitter.flush();
      if (rest) this.partial += this.say(rest);
      const spoken = this.partial.trim();
      reply += this.partial;
      if (calls.length) {
        this.messages.push({
          role: "assistant",
          content: spoken || null,
          tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments || "{}" } })),
        });
        for (const call of calls) {
          this.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(this.runTool(call)) });
        }
        this.partial = "";
        // A correction about what the tools just did matters more than one spoken before them.
        this.replacedThisReply = false;
        if (this.endRequested) {
          finished = true;
          break;
        }
        continue;
      }
      this.partial = "";
      // A step with no words and no tools would leave the caller in silence.
      if (!spoken) break;
      this.messages.push({ role: "assistant", content: spoken });
      finished = true;
      break;
    }
    if (generation !== this.generation) return;
    if (!finished) {
      // Every step asked for another tool, or the model said nothing. Say so rather than leave the caller in silence.
      this.messages.push({ role: "assistant", content: UNFINISHED_LINE });
      this.deps.send({ type: "text", token: `${UNFINISHED_LINE} `, last: false });
      this.line("agent", UNFINISHED_LINE);
    }
    if (this.endRequested && !reply.trim()) {
      // The model ended the call without saying goodbye.
      this.deps.send({ type: "text", token: `${GOODBYE_LINE} `, last: false });
      this.line("agent", GOODBYE_LINE);
      reply = GOODBYE_LINE;
    }
    this.deps.send({ type: "text", token: "", last: true });
    if (this.endRequested) this.endCall(reply, "caller finished");
  }

  /**
   * Hang up once Twilio has had time to speak `lastWords`; ending the session cuts speech
   * off. Until then the caller can keep the call open by speaking, unless it is `final`.
   */
  private endCall(lastWords: string, reason: string, final = false): void {
    if (this.ended) return;
    this.ended = true;
    this.line("system", "Agent ended the call.");
    const send = () => {
      this.hangUp = null;
      this.deps.send({ type: "end", handoffData: JSON.stringify({ reason }) });
    };
    // About 14 characters a second of speech, plus time for speech to start.
    const delay = this.deps.endDelayMs ?? Math.min(15_000, 2_500 + lastWords.trim().length * 70);
    if (delay <= 0) send();
    else if (final) setTimeout(send, delay);
    else this.hangUp = setTimeout(send, delay);
  }

  runTool(call: ToolCall): Record<string, unknown> {
    const callId = this.callId!;
    const args = parseArgs(call.arguments);
    // In blind mode the model sees only what the booking system said, like an agent
    // with no checker. The receipt is still written, and the gate still uses it.
    const blind = this.flag("blind");
    const checked = (r: Receipt) => {
      if (blind) return {};
      return {
        check_id: r.id,
        check: { verdict: r.verdict, detail: r.detail },
        instruction:
          r.verdict === "verified"
            ? "The check passed. You may tell the caller this is done."
            : "The check FAILED. Do not say it is done. Tell the caller plainly what the records show, then offer to try again or choose another time. Do not retry until the caller says to.",
      };
    };
    switch (call.name) {
      case "find_openings": {
        const slots = this.ledger.openings(callId, { day: args.day, after: args.after });
        return slots.length
          ? { openings: slots.map((s) => ({ slot_id: s, when: describeSlot(s) })) }
          : { openings: [], note: "No openings match. Try another day." };
      }
      case "find_booking": {
        const r = this.verifier.lookup(callId, this.turn, String(args.patient_name ?? ""));
        this.receipts.push(r);
        const active = r.observed.filter((b) => b.status === "active");
        return {
          bookings: active.map((b) => ({ booking_id: b.id, when: describeSlot(b.slot), reason: b.reason })),
          note: active.length ? undefined : "No active bookings under that name.",
        };
      }
      case "book_appointment": {
        const patient = String(args.patient_name ?? "");
        const slot = String(args.slot_id ?? "");
        const api = this.api.book(callId, patient, slot, String(args.reason ?? ""));
        const r = this.verifier.checkBook(callId, this.turn, patient, slot, api);
        this.receipts.push(r);
        return { api_said: api, ...checked(r) };
      }
      case "move_appointment": {
        const id = String(args.booking_id ?? "");
        const slot = String(args.new_slot_id ?? "");
        const previousSlot = this.ledger.get(callId, id)?.slot;
        const api = this.api.move(callId, id, slot);
        const r = this.verifier.checkMove(callId, this.turn, id, slot, api, previousSlot);
        this.receipts.push(r);
        return { api_said: api, ...checked(r) };
      }
      case "cancel_appointment": {
        const id = String(args.booking_id ?? "");
        const api = this.api.cancel(callId, id);
        const r = this.verifier.checkCancel(callId, this.turn, id, api);
        this.receipts.push(r);
        return { api_said: api, ...checked(r) };
      }
      case "end_call":
        this.endRequested = true;
        return { ok: true };
      default:
        return { error: `unknown tool ${call.name}` };
    }
  }

  close(): void {
    this.abortCurrent();
    if (this.deadline) clearTimeout(this.deadline);
    if (this.hangUp) clearTimeout(this.hangUp);
    if (this.callId) this.deps.sql.run(`UPDATE calls SET ended_at = ? WHERE id = ?`, this.now().getTime(), this.callId);
  }
}
