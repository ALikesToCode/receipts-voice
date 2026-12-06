// The claim gate. Every sentence the agent is about to speak passes through here.
// A sentence that claims a change was made is spoken only if a verified receipt
// backs it and the records still agree, including the day and time it mentions.
import { parseSlot, weekdayOf } from "./clock";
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
const PATTERNS: Array<[Completion, RegExp]> = [
  ["cancel", /\b(cancel+ed|removed (your|the) (appointment|booking)|(?:took|taken) (you|it) off (the|our) (calendar|schedule))\b/i],
  ["move", /\b(moved|rescheduled|switched (it|you|your appointment)|changed (it|your appointment)|move (?:is confirmed|went through)|(?:appointment|cleaning|visit) is now (?:at|on|set for)|new (?:time|slot) is confirmed)\b/i],
  ["book", /\b(booked|scheduled|reserved|confirmed|locked (you )?in|got you (down|in)|have you down|put you down|added you|(is|are|you'?re|you are) (all )?set for|(you'?re|you are) down for|(?:is|are|you're) on (?:the|our) (books|calendar|schedule)|(?:you're|you are) in for (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d)|pencil(?:l)?ed you in)\b/i],
  ["generic", /\b(all set|all done|you'?re set|you are set|taken care of|good to go|that'?s done|it'?s done|(?:that|it) went through)\b|\bdone[.!]?\s*$/i],
];

const FUTURE = /\b(i'?ll|i will|we'?ll|we will|going to|let me|shall i|should i|would you|do you want|want me to|if|whether|once i|before i|can be|will be|would be|could be|to (?:get|be)|i can (book|move|cancel|change))\b/i;
const NEGATION = /\b(not|never|unable|failed|cannot|no longer)\b|n't\b/i;
const CALENDAR_TALK = /\b(fully booked|booked (up|solid)|is booked out|are booked out)\b/i;
const CONDITIONAL = /^\s*(once|when|if|as soon as|until|after|whether)\b/i;
const CLAUSE_SPLIT = /[,;—]|:(?!\d)|\s(?:and|but|so|then)\s/i;

function classifyClause(c: string): ClaimKind {
  if (!c || c.endsWith("?") || FUTURE.test(c) || CONDITIONAL.test(c) || CALENDAR_TALK.test(c)) return "none";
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
function claims(sentence: string) {
  const parts = sentence.replace(/[‘’]/g, "'").split(CLAUSE_SPLIT).map((p) => p.trim());
  const out: Array<{ kind: Completion; text: string }> = [];
  let prefix = "";
  for (const part of parts) {
    const kind = classifyClause(part);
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

function matchesWhen(sentence: string, slot: string): boolean {
  const p = parseSlot(slot);
  if (!p) return false;
  return mentionedTimes(sentence).every((time) => time === p.minutes) &&
    mentionedWeekdays(sentence).every((day) => day === weekdayOf(p.date).toLowerCase());
}

/** Known patients named in the sentence, by first or last name. */
export function mentionedPatients(sentence: string, known: string[]): string[] {
  const words = new Set(sentence.toLowerCase().match(/[a-z]+/g) ?? []);
  return known.filter((name) => name.toLowerCase().split(/\s+/).some((part) => part.length > 1 && words.has(part)));
}

export const BLOCKED_LINE = "Sorry, I can't confirm that in our records yet, so I won't tell you it's done.";
export const MISMATCH_LINE = "Let me correct myself: our records don't match the time I was about to give you.";

export class ClaimGate {
  constructor(private verifier: Verifier, private ledger: Ledger) {}

  /** Bookings that verified receipts in this call still back, for a claim of `kind`. */
  private backing(callId: string, kind: ClaimKind, receipts: Receipt[], turn: number): Booking[] {
    const out = new Map<string, Booking>();
    const latestChange = receipts.findLast((r) => r.kind !== "lookup");
    for (const r of receipts) {
      if (r.verdict !== "verified") continue;
      if (kind === "generic" && r !== latestChange) continue;
      if (kind === "generic" && (r.turn !== turn || r.kind === "lookup")) continue;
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

  /** Every claim in the sentence must be backed; the first one that isn't blocks it. */
  check(callId: string, sentence: string, receipts: Receipt[], turn: number): GateDecision {
    const assertions = claims(sentence);
    if (!assertions.length) return { kind: "none", allow: true, reason: "not a claim", spoken: sentence };
    const reasons: string[] = [];
    for (const { kind, text } of assertions) {
      const decision = this.checkKind(callId, kind, text, receipts, turn);
      if (!decision.allow) return decision;
      reasons.push(decision.reason);
    }
    return { kind: assertions[0]!.kind, allow: true, reason: reasons.join("; "), spoken: sentence };
  }

  private checkKind(callId: string, kind: ClaimKind, sentence: string, receipts: Receipt[], turn: number): GateDecision {
    const known = new Set(this.ledger.patients(callId));
    for (const r of receipts) if (r.patient) known.add(r.patient);
    const named = mentionedPatients(sentence, [...known]).map((n) => n.toLowerCase());
    const latest = receipts.findLast((r) => {
      if (r.turn !== turn || r.kind !== kind) return false;
      const patient = r.patient ?? r.observed.find((b) => b.id === r.bookingId)?.patient;
      return !named.length || (patient && named.includes(patient.toLowerCase()));
    });
    if (latest?.verdict === "failed") {
      return { kind, allow: false, reason: "the latest change failed its check", spoken: BLOCKED_LINE };
    }
    const backing = this.backing(callId, kind, receipts, turn);
    if (!backing.length) {
      return { kind, allow: false, reason: `no verified ${kind} receipt backs this`, spoken: BLOCKED_LINE };
    }
    let scope = named.length ? backing.filter((b) => named.includes(b.patient.toLowerCase())) : backing;
    if (!scope.length) {
      return { kind, allow: false, reason: "no verified receipt backs this for the patient named", spoken: BLOCKED_LINE };
    }
    const move = kind === "move" && /\bfrom (.+?) to (.+)/i.exec(sentence);
    if (move) {
      scope = scope.filter((b) => receipts.some((r) => r.kind === "move" && r.bookingId === b.id &&
        r.previousSlot && this.verifier.stillTrue(callId, r) && matchesWhen(move[1]!, r.previousSlot)));
    }
    scope = scope.filter((b) => matchesWhen(move ? move[2]! : sentence, b.slot));
    if (!scope.length || named.some((name) => !scope.some((b) => b.patient.toLowerCase() === name))) {
      return { kind, allow: false, reason: "day or time does not match the records", spoken: MISMATCH_LINE };
    }
    return { kind, allow: true, reason: `backed by ${scope.map((b) => b.id).join(", ")}`, spoken: sentence };
  }
}
