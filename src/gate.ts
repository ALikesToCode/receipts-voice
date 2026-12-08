// The claim gate. Every sentence the agent is about to speak passes through here.
// A sentence that claims a change was made is spoken only if a verified receipt
// backs it and the records still agree, including the day and time it mentions.
import { addDays, describeSlot, parseSlot, slotId, weekdayOf } from "./clock";
import type { Booking, Ledger } from "./clinic";
import type { Receipt, Verifier } from "./verifier";

export type ClaimKind = "book" | "move" | "cancel" | "generic" | "none";

export interface GateDecision {
  kind: ClaimKind;
  allow: boolean;
  reason: string;
  spoken: string;
}

type Completion = Exclude<ClaimKind, "none">;

const CANCEL_STATE = /\b(?:you(?:'re| are)|(?:appointment|booking|visit|cleaning) (?:is|was)) (?:now )?(?:off|no longer on) (?:the|our) (?:books|calendar|schedule)\b/i;
const CANCEL_SCHEDULE = /\b(?:you(?:'re| are)|(?:appointment|visit|cleaning) is) no longer (?:booked|scheduled)\b/i;
const OPERATION_RESULT = /\b(cancellation|reschedule|time change|booking) (?:has (?:been )?|is |was )?(?:confirmed|complete|completed|gone through|went through)\b/i;
const SLOT_FRAGMENT = /^(?:(?:at|on|for)\s|\d|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december)\b)/i;
const DAY_WORD = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|january|february|march|april|may|june|july|august|september|october|november|december|\\d)";
const VISIT = "(?:appointment|booking|cleaning|check-?up|visit)";
const PATTERNS: Array<[Completion, RegExp]> = [
  ["cancel", new RegExp(`\\b(cancel+ed|removed (your|the) ${VISIT}|(?:took|taken) (you|it) off (the|our) (calendar|schedule)|was able to cancel|managed to cancel)\\b`, "i")],
  ["move", new RegExp(`\\b(moved|rescheduled|switched (it|you|your ${VISIT})|changed (it|you|(?:your|the) ${VISIT})|changed to|updated (it|you|(?:your|the) ${VISIT})|move (?:is confirmed|went through)|${VISIT} is now (?:at |on |set for |for )?${DAY_WORD}|new (?:${VISIT} )?(?:time|slot) is|(?:was able|managed) to (?:move|reschedule|change|switch))`, "i")],
  ["book", new RegExp(`\\b(booked|scheduled|reserved|confirm(?:ed|s)|locked (you )?in|got you (down|in|on|for)|have you (down|on|for)|put you down|added you|(is|are|you'?re|you are) (all )?set for|(you'?re|you are) down for|(?:is|are|you're) on (?:the|our) (books|calendar|schedule)|(?:you're|you are) (?:in|on) for ${DAY_WORD}|${VISIT} is (?:still )?(?:at|on|for) ${DAY_WORD}|see you (?:on )?${DAY_WORD}|pencil(?:l)?ed you in|(?:was able|managed) to book)`, "i")],
  ["generic", /\b(all set|all done|you'?re set|you are set|taken care of|good to go|that'?s done|it'?s done|(?:that|it|the (?:first |second |last |new )?(?:move|change|booking|cancellation|reschedule)) (?:(?:actually|really|already|did|has|have) )*(?:went|go|gone) through|success(?:ful(?:ly)?)?|(?:that'?s|it'?s|all) sorted|(?:everything|it|that)(?:'s| is| has been) updated)\b|\bdone[.!]?\s*$/i],
];

const FUTURE = /\b(i'?ll|i will|we'?ll|we will|going to|let me|shall i|should i|would you|do you want|want me to|if|whether|once i|before i|can be|will be|would be|could be|to (?:get|be)|i can (book|move|cancel|change)|tried|attempted|try|trying|could|might|prefer|make sure|ensure|double-check)\b/i;
const NEGATION = /\b(not|never|unable|failed|cannot|no longer|instead of|rather than)\b|n't\b/i;
const CALENDAR_TALK = /\b(fully booked|booked (up|solid)|is booked out|are booked out)\b/i;
const CONDITIONAL = /^\s*(once|when|if|as soon as|until|after|whether)\b/i;
const CLAUSE_SPLIT = /[,;—]|:(?!\d)|\s(?:and|but|so|then|since|because)\s|\s(?=(?:instead of|rather than)\s)/i;
// "The booking system said it moved you, but our records still show Tuesday" reports
// what the system said and contradicts it. Without the contrast, it still counts.
const REPORTED = /\b(said|says|reported|reports|claimed|claims|confirms|returned|told me)\b/i;
const CONTRAST = /\b(but|however|though|although|yet|instead)\b/i;
const TODAY_AS_DATE = new RegExp([
  "\\btoday(?=(?:,? (?:morning|afternoon|evening))?,? at \\d)", // "today at 3 PM"
  "\\btoday(?=,? (?:morning|afternoon|evening)\\b)", // "today afternoon"
  "(?<=\\d(?::\\d\\d)?(?: ?[ap]\\.?m\\.?)?,? )today\\b", // "3 PM today"
  "(?<=\\b(?:is|are|'s|'re|’s|’re)(?: still| now)? )today\\b", // "Your appointment is today"
  // "booked for today", but not "all set for today"
  "(?<=\\b(?:booked|scheduled|reserved|down|moved|rescheduled|changed|switched)(?: (?:you|it|(?:your|the) \\w+))? (?:for|to|on) )today\\b",
].join("|"), "gi");
// "I booked your check-up" is about a booking; "Confirmed!" may be about a move.
const NAMES_BOOKING = /\b(?:book(?:ed|ing)?|schedul(?:e|ed)|reserv(?:e|ed))\b/i;
// A plain statement of where a booking is now: "Your cleaning is now at 1:30 PM",
// "You're booked for Tuesday at 9 AM", "See you Friday at 1:30". Not "has been booked"
// or "a new cleaning".
const STATUS = new RegExp(
  "\\b(?:is|are|'s|'re)(?: still| now| currently)?(?: booked| scheduled| set)? (?:for|on|at)\\b" +
  `|\\b(?:is|are|'s|'re) (?:still|now) ${DAY_WORD}|\\bsee you (?:on |at )?${DAY_WORD}`, "i");
const NOT_STATUS = /\b(?:has been|have been|had been|was|were|new|just)\b/i;
// Says the requested change was made, not just where the booking is now.
const ACTION = /\b(?:i|we)(?:'ve| have|'d| had)? (?:just |successfully |already )?(?:moved|rescheduled|switched|changed|updated|booked|scheduled|reserved|put|got)\b|\bas (?:you )?(?:requested|asked)\b|\bsuccessful(?:ly)?\b/i;
const OPENINGS = /\b(open|opening|openings|available|availability|free)\b|^(?:or|either)\b|\b(?:i|we) have\b|\byou (?:want|wanted|asked for|requested)\b|\byou(?:'d| would) like\b|\bto confirm\b/i;
// Future tense that still promises the slot: "We'll see you Friday at 1 PM",
// "Your appointment will be on Friday at 1 PM".
const PROMISED = /\b(?:(?:i'?ll|we'?ll|i will|we will) )?see you\b|\b(?:will|'ll) be (?:on|at|for|in)\b/gi;

function classifyClause(c: string, contrast = false): ClaimKind {
  if (!c || c.endsWith("?") || FUTURE.test(c) || CONDITIONAL.test(c) || CALENDAR_TALK.test(c)) return "none";
  if (contrast && REPORTED.test(c)) return "none";
  for (const cancelled of [CANCEL_STATE, CANCEL_SCHEDULE]) {
    if (cancelled.test(c) && !NEGATION.test(c.replace(cancelled, ""))) return "cancel";
  }
  if (NEGATION.test(c)) return "none";
  const operation = OPERATION_RESULT.exec(c)?.[1]?.toLowerCase();
  if (operation === "cancellation") return "cancel";
  if (operation === "reschedule" || operation === "time change") return "move";
  if (operation === "booking") return "book";
  for (const [kind, re] of PATTERNS) if (re.test(c)) return kind;
  return "none";
}

// Keep vocatives and trailing slot details with their assertion. A question or
// offer in a neighbouring clause supplies no evidence about the assertion.
// "Friday, December 11" is one slot, not two clauses.
const WEEKDAY_COMMA = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday),\s+(?=(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d)/gi;

function clauses(sentence: string): string[] {
  return sentence.replace(/[‘’]/g, "'").replace(WEEKDAY_COMMA, "$1 ").split(CLAUSE_SPLIT).map((p) => (p ?? "").trim());
}

function claims(sentence: string) {
  const contrast = CONTRAST.test(sentence);
  const out: Array<{ kind: Completion; text: string }> = [];
  let prefix = "";
  for (const part of clauses(sentence)) {
    const kind = classifyClause(part, contrast);
    if (kind !== "none") {
      out.push({ kind, text: (prefix + part).trim() });
      prefix = "";
    } else if (SLOT_FRAGMENT.test(part) && !part.endsWith("?") &&
        !FUTURE.test(part) && !NEGATION.test(part) && !CALENDAR_TALK.test(part)) {
      // The model may say "At 4 PM, you're booked" or "You're booked, at 4 PM".
      if (out.length && !prefix) out[out.length - 1]!.text += " " + part;
      else prefix += part + " ";
    } else {
      // A short address such as "Sam Rivera," belongs to the next claim.
      prefix = /^[a-z]+(?: [a-z]+)?$/i.test(part) ? part + " " : "";
    }
  }
  return out;
}

export function claimKinds(sentence: string): Completion[] {
  return [...new Set(claims(sentence).map((claim) => claim.kind))];
}

export function classify(sentence: string): ClaimKind {
  return claimKinds(sentence)[0] ?? "none";
}

const WEEKDAY_RE = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi;
const TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)/gi;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DATE_RE = new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "gi");

export function mentionedTimes(sentence: string): number[] {
  const out: number[] = [];
  for (const m of sentence.matchAll(TIME_RE)) {
    let h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    const pm = /^p/i.test(m[3] ?? "");
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
    out.push(h * 60 + min);
  }
  return out;
}

export function mentionedWeekdays(sentence: string): string[] {
  return [...sentence.matchAll(WEEKDAY_RE)].map((m) => m[1]!.toLowerCase());
}

/** Calendar dates named in the sentence, as "MM-DD". */
export function mentionedDates(sentence: string): string[] {
  return [...sentence.matchAll(DATE_RE)].map((m) =>
    `${String(MONTHS.indexOf(m[1]!.toLowerCase()) + 1).padStart(2, "0")}-${m[2]!.padStart(2, "0")}`);
}

// "Friday morning" names a time; "have a great evening" and "Morning, Ana" do not.
const PART_OF_DAY = /(?<!^\s*|\b(?:good|great|nice|lovely|wonderful|enjoy your|rest of your) )\b(morning|afternoon|evening)\b/gi;

/** Visit types named in the text: "cleaning" or "check-up". */
function visitsIn(text: string): string[] {
  return [...text.matchAll(/\b(cleaning|check-?up)\b/gi)].map((m) => m[1]!.toLowerCase().startsWith("check") ? "check-up" : "cleaning");
}

/** "Your check-up is …" is not about a cleaning. A booking whose reason names no known type matches anything. */
function visitMatches(sentence: string, b: Booking): boolean {
  const kinds = visitsIn(b.reason);
  return !kinds.length || visitsIn(sentence).every((v) => kinds.includes(v));
}

/** Names a time, weekday or date. A part of day alone ("this morning") does not. */
function namesSlot(sentence: string): boolean {
  return mentionedTimes(sentence).length + mentionedWeekdays(sentence).length + mentionedDates(sentence).length > 0;
}

function mentionsWhen(sentence: string): boolean {
  return namesSlot(sentence) || sentence.search(PART_OF_DAY) >= 0;
}

function matchesWhen(sentence: string, slot: string): boolean {
  const p = parseSlot(slot);
  if (!p) return false;
  const part = p.minutes < 12 * 60 ? "morning" : p.minutes < 17 * 60 ? "afternoon" : "evening";
  return mentionedTimes(sentence).every((time) => time === p.minutes) &&
    [...sentence.matchAll(PART_OF_DAY)].every((m) => m[1]!.toLowerCase() === part) &&
    mentionedWeekdays(sentence).every((day) => day === weekdayOf(p.date).toLowerCase()) &&
    mentionedDates(sentence).every((date) => date === p.date.slice(5));
}

function isStatus(sentence: string): boolean {
  const text = sentence.replace(/[‘’]/g, "'");
  return STATUS.test(text) && !NOT_STATUS.test(text) && !ACTION.test(text);
}

/** "I've moved your 10 AM cleaning to Friday at 2 PM": the old and new slot, with or without "from". */
function moveEnds(sentence: string): [string, string] | null {
  const from = /\bfrom (.+?) to (.+)/i.exec(sentence);
  if (from) return [from[1]!, from[2]!];
  const at = sentence.search(/\sto\s(?!.*\sto\s)/i);
  if (at < 0) return null;
  const before = sentence.slice(0, at);
  const after = sentence.slice(at + 4);
  return mentionsWhen(before) && mentionsWhen(after) ? [before, after] : null;
}

/**
 * Clauses with bare slot details ("Friday at 1 PM") joined to the clause after them,
 * or to the one before when they come last.
 */
function segments(sentence: string): string[] {
  const out: string[] = [];
  let prefix = "";
  for (const part of clauses(sentence)) {
    if (!part) continue;
    const rest = part.replace(TIME_RE, "").replace(WEEKDAY_RE, "").replace(DATE_RE, "")
      .replace(/\b(at|on|for|the|in|this|next|morning|afternoon|evening)\b|[.!]/gi, "").trim();
    if (mentionsWhen(part) && !rest) prefix += part + " ";
    else {
      out.push(prefix + part);
      prefix = "";
    }
  }
  if (prefix) {
    if (out.length) out[out.length - 1] += " " + prefix.trim();
    else out.push(prefix.trim());
  }
  return out;
}

/** Known patients named in the sentence, by first or last name. */
export function mentionedPatients(sentence: string, known: string[]): string[] {
  const words = new Set(sentence.toLowerCase().match(/[a-z]+/g) ?? []);
  return known.filter((name) => name.toLowerCase().split(/\s+/).some((part) => part.length > 1 && words.has(part)));
}

export const BLOCKED_LINE = "Sorry, I can't confirm that in our records yet, so I won't tell you it's done.";
export const MISMATCH_LINE = "Let me correct myself: our records don't match the time I was about to give you.";
/** Opens the line spoken in place of a claim about a change that failed its check. */
export const CORRECTION = "Sorry, I can't confirm that.";

export class ClaimGate {
  constructor(private verifier: Verifier, private ledger: Ledger) {}

  /** Bookings that verified receipts in this call still back, for a claim of `kind`. */
  private backing(callId: string, kind: ClaimKind, receipts: Receipt[], turn: number, sentence: string): Booking[] {
    const out = new Map<string, Booking>();
    const latestChange = receipts.findLast((r) => r.kind !== "lookup");
    // "I've moved it" with no time means the latest move, not any earlier one.
    const latestOfKind = (kind === "move" || kind === "cancel") && !namesSlot(sentence)
      ? receipts.findLast((r) => r.kind === kind) : null;
    for (const r of receipts) {
      if (r.verdict !== "verified") continue;
      if (latestOfKind && r !== latestOfKind) continue;
      // "You're all set" refers to the latest change, made in this turn or the one before
      // ("Great, thanks." "You're all set.").
      if (kind === "generic" && r !== latestChange) continue;
      if (kind === "generic" && (r.turn < turn - 1 || r.kind === "lookup")) continue;
      if (kind === "book" && !["book", "move", "lookup"].includes(r.kind)) continue;
      if (kind === "move" && r.kind !== "move") continue;
      if (kind === "cancel" && r.kind !== "cancel") continue;
      if (r.kind === "lookup") {
        for (const seen of r.observed) {
          const b = this.ledger.get(callId, seen.id);
          if (seen.status === "active" && b?.status === "active" && b.slot === seen.slot) out.set(b.id, b);
        }
        continue;
      }
      const b = this.verifier.stillTrue(callId, r);
      if (b) out.set(b.id, b);
    }
    return [...out.values()];
  }

  /** What the caller hears instead of a claim about a failed change: what the records show. */
  private correction(callId: string, r: Receipt): string {
    const b = r.bookingId ? this.ledger.get(callId, r.bookingId) : null;
    if (b?.status === "active") return `${CORRECTION} Our records show the appointment on ${describeSlot(b.slot)}.`;
    if (r.kind === "book") return `${CORRECTION} That booking isn't in our records.`;
    return BLOCKED_LINE;
  }

  /**
   * After a book or move fails its check, a plain statement of the slot it asked for
   * ("See you Friday at 1 PM", "Your new time is Friday at 1 PM") is a claim that it
   * happened, whatever the wording. Questions, offers, negations and reports of what
   * the booking system said are not.
   */
  private restatesFailedSlot(callId: string, sentence: string, receipts: Receipt[]): Receipt | null {
    const last = receipts.findLast((r) => r.kind !== "lookup");
    if (!last || last.verdict !== "failed" || !last.requestedSlot || last.kind === "cancel") return null;
    const now = last.bookingId ? this.ledger.get(callId, last.bookingId) : null;
    const landed = now?.status === "active" ? now.slot : null;
    if (landed === last.requestedSlot) return null;
    const contrast = CONTRAST.test(sentence);
    const restates = (text: string) =>
      !text.endsWith("?") && !FUTURE.test(text.replace(PROMISED, " ")) && !CONDITIONAL.test(text) && !NEGATION.test(text) &&
      !OPENINGS.test(text) && !CALENDAR_TALK.test(text) && !(contrast && REPORTED.test(text)) &&
      // "We'll see you in the afternoon" promises the slot, though "thanks for calling
      // this afternoon" does not.
      (namesSlot(text) || (text.search(PROMISED) >= 0 && text.search(PART_OF_DAY) >= 0)) &&
      matchesWhen(text, last.requestedSlot!) && !(landed && matchesWhen(text, landed));
    return segments(sentence.replace(/[‘’]/g, "'")).some(restates) ? last : null;
  }

  /** An active booking that a receipt in this call touched, at the slot the sentence names. */
  private recordsShow(callId: string, sentence: string, receipts: Receipt[], named: string[]): Booking | null {
    const ids = new Set<string>();
    for (const r of receipts) {
      if (r.bookingId) ids.add(r.bookingId);
      for (const b of r.observed) ids.add(b.id);
    }
    for (const id of ids) {
      const b = this.ledger.get(callId, id);
      if (b?.status !== "active") continue;
      if (named.length && !named.includes(b.patient.toLowerCase())) continue;
      if (matchesWhen(sentence, b.slot) && visitMatches(sentence, b)) return b;
    }
    return null;
  }

  /** Every claim in the sentence must be backed; the first one that isn't blocks it. */
  /** "Tomorrow" and "today" checked as the clinic's actual dates, e.g. "Tuesday, December 8". */
  private resolveRelative(sentence: string): string {
    const day = (offset: number) => describeSlot(slotId(addDays(this.ledger.today(), offset), 0)).split(" at ")[0]!;
    // "All done for today" is about the call, not the appointment: "today" is a date
    // only next to a time ("today at 3 PM", "1 PM today") or as what a booking is on
    // ("Your appointment is today").
    return sentence.replace(/\btomorrow\b/gi, () => day(1))
      .replace(TODAY_AS_DATE, () => day(0));
  }

  check(callId: string, spokenSentence: string, receipts: Receipt[], turn: number): GateDecision {
    const sentence = this.resolveRelative(spokenSentence);
    const failed = this.restatesFailedSlot(callId, sentence, receipts);
    if (failed) {
      return {
        kind: failed.kind as Completion, allow: false,
        reason: `restates ${describeSlot(failed.requestedSlot!)}, which failed its check`,
        spoken: this.correction(callId, failed),
      };
    }
    const assertions = claims(sentence);
    if (!assertions.length) return { kind: "none", allow: true, reason: "not a claim", spoken: spokenSentence };
    const reasons: string[] = [];
    for (const { kind, text } of assertions) {
      const decision = this.checkKind(callId, kind, text, receipts, turn);
      if (!decision.allow) return decision;
      reasons.push(decision.reason);
    }
    return { kind: assertions[0]!.kind, allow: true, reason: reasons.join("; "), spoken: spokenSentence };
  }

  private checkKind(callId: string, kind: ClaimKind, sentence: string, receipts: Receipt[], turn: number): GateDecision {
    const known = new Set(this.ledger.patients(callId));
    for (const r of receipts) if (r.patient) known.add(r.patient);
    const named = mentionedPatients(sentence, [...known]).map((n) => n.toLowerCase());
    // A change that failed this turn speaks against any claim of the same kind, and against
    // a booking claim too: "Confirmed!" right after a failed move is about the move.
    // A move that worked answers "Confirmed!", but not "I booked your check-up".
    // A claim that names no time, day or date ("Confirmed!", "Yes, it's moved this
    // morning") answers about the latest change, whichever turn it was made in,
    // until a later lookup reads that booking again.
    const timeless = !namesSlot(sentence);
    const latest = receipts.findLast((r, i) => {
      if (r.kind === "lookup" || (!timeless && r.turn !== turn)) return false;
      if (r.turn !== turn && r.verdict === "failed" && r.bookingId &&
          receipts.slice(i + 1).some((l) => l.kind === "lookup" && l.observed.some((b) => b.id === r.bookingId))) return false;
      // A retry that worked on the same booking replaces the failure.
      if (r.verdict === "failed" && r.bookingId &&
          receipts.slice(i + 1).some((l) => l.kind === r.kind && l.bookingId === r.bookingId && l.verdict === "verified")) return false;
      if (kind !== "generic" && r.kind !== kind && !(kind === "book" && (r.verdict === "failed" || (r.kind === "move" && !NAMES_BOOKING.test(sentence))))) return false;
      const patient = r.patient ?? r.observed.find((b) => b.id === r.bookingId)?.patient;
      return !named.length || (patient && named.includes(patient.toLowerCase()));
    });
    if (latest?.verdict === "failed") {
      // "Your cleaning is now at 1:30 PM" is true when the change landed in the wrong
      // slot and the records show 1:30. The caller needs to hear that.
      // A dropped move left it where it was, so "I've moved it to <old slot>" is still false,
      // though "Your appointment is still on <old slot>" is true.
      const now = latest.bookingId ? this.ledger.get(callId, latest.bookingId) : null;
      if (kind !== "cancel" && kind !== "generic" && isStatus(sentence) && now?.status === "active" &&
          (kind === "book" || now.slot !== latest.previousSlot) &&
          mentionedTimes(sentence).length && matchesWhen(sentence, now.slot) && visitMatches(sentence, now)) {
        return { kind, allow: true, reason: `matches the records: ${now.id} is at ${describeSlot(now.slot)}`, spoken: sentence };
      }
      return { kind, allow: false, reason: "the latest change failed its check", spoken: this.correction(callId, latest) };
    }
    // "Your appointment is on Friday at 1:30 PM" states where a booking from this call is
    // now. When the records show exactly that, it is true, even if a change failed to
    // put it there: the caller needs to hear it.
    const shown = kind === "book" && isStatus(sentence) && mentionedTimes(sentence).length
      ? this.recordsShow(callId, sentence, receipts, named) : null;
    if (shown) return { kind, allow: true, reason: `matches the records: ${shown.id} is at ${describeSlot(shown.slot)}`, spoken: sentence };
    const backing = this.backing(callId, kind, receipts, turn, sentence);
    if (!backing.length) {
      return { kind, allow: false, reason: `no verified ${kind} receipt backs this`, spoken: BLOCKED_LINE };
    }
    let scope = named.length ? backing.filter((b) => named.includes(b.patient.toLowerCase())) : backing;
    if (!scope.length) {
      return { kind, allow: false, reason: "no verified receipt backs this for the patient named", spoken: BLOCKED_LINE };
    }
    const move = kind === "move" ? moveEnds(sentence) : null;
    if (move) {
      scope = scope.filter((b) => receipts.some((r) => r.kind === "move" && r.bookingId === b.id &&
        r.previousSlot && this.verifier.stillTrue(callId, r) && matchesWhen(move[0], r.previousSlot)));
    }
    scope = scope.filter((b) => matchesWhen(move ? move[1] : sentence, b.slot) && visitMatches(sentence, b));
    if (!scope.length || named.some((name) => !scope.some((b) => b.patient.toLowerCase() === name))) {
      return { kind, allow: false, reason: "day or time does not match the records", spoken: MISMATCH_LINE };
    }
    return { kind, allow: true, reason: `backed by ${scope.map((b) => b.id).join(", ")}`, spoken: sentence };
  }
}
