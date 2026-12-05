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

const PATTERNS: Array<[Exclude<ClaimKind, "none" | "generic">, RegExp]> = [
  ["cancel", /\b(cancel+ed|have cancel+ed|removed (your|the) (appointment|booking))\b/i],
  ["move", /\b(moved|rescheduled|switched (it|you|your appointment)|changed (it|your appointment))\b/i],
  ["book", /\b(booked|scheduled|reserved|confirmed|locked (you )?in|got you (down|in)|have you down|put you down|added you|(is|are|you'?re|you are) (all )?set for|(you'?re|you are) down for|(is|are) on the (books|calendar|schedule))\b/i],
];
const GENERIC = /\b(all set|all done|you'?re set|you are set|taken care of|good to go|that'?s done|it'?s done)\b|\bdone[.!]?\s*$/i;

// Not claims: questions, offers, plans, negations, and "fully booked" style talk about the calendar.
const QUESTION = /\?\s*$/;
const FUTURE = /\b(i'?ll|i will|we'?ll|we will|going to|let me|shall i|should i|would you|do you want|want me to|if you|once i|before i|i can (book|move|cancel|change))\b/i;
const NEGATION = /\b(not|never|unable|failed|cannot|no longer)\b|n't\b/i;
const CALENDAR_TALK = /\b(fully booked|booked (up|solid)|is booked out|are booked out)\b/i;

const CONDITIONAL = /^\s*(once|when|if|as soon as|until|after)\b/i;
// Exclusions apply per clause, so "Don't worry, you're booked" still counts as a claim.
const CLAUSE_SPLIT = /[,;:]|\s(?:and|but|so|then)\s/i;

function classifyClause(clause: string): ClaimKind {
  const c = clause.trim();
  if (!c || QUESTION.test(c) || FUTURE.test(c) || CONDITIONAL.test(c) || NEGATION.test(c) || CALENDAR_TALK.test(c)) {
    return "none";
  }
  for (const [kind, re] of PATTERNS) if (re.test(c)) return kind;
  if (GENERIC.test(c)) return "generic";
  return "none";
}

/** Every kind of claim the sentence makes, one per clause at most. */
export function claimKinds(sentence: string): Array<Exclude<ClaimKind, "none">> {
  const kinds = new Set<Exclude<ClaimKind, "none">>();
  for (const clause of sentence.replace(/[‘’]/g, "'").split(CLAUSE_SPLIT)) {
    const kind = classifyClause(clause);
    if (kind !== "none") kinds.add(kind);
  }
  return [...kinds];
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

function matchesWhen(sentence: string, bookings: Booking[]): boolean {
  const times = mentionedTimes(sentence);
  const days = mentionedWeekdays(sentence);
  if (!times.length && !days.length) return true;
  return bookings.some((b) => {
    const p = parseSlot(b.slot);
    if (!p) return false;
    const timeOk = !times.length || times.includes(p.minutes);
    const dayOk = !days.length || days.includes(weekdayOf(p.date).toLowerCase());
    return timeOk && dayOk;
  });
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
    for (const r of receipts) {
      if (r.verdict !== "verified") continue;
      if (kind === "generic" && (r.turn !== turn || r.kind === "lookup")) continue;
      if (kind === "book" && !["book", "move", "lookup"].includes(r.kind)) continue;
      if (kind === "move" && r.kind !== "move") continue;
      if (kind === "cancel" && r.kind !== "cancel") continue;
      if (r.kind === "lookup") {
        for (const seen of r.observed) {
          const b = this.ledger.get(callId, seen.id);
          if (b && b.status === "active") out.set(b.id, b);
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
    const kinds = claimKinds(sentence);
    if (!kinds.length) return { kind: "none", allow: true, reason: "not a claim", spoken: sentence };
    const reasons: string[] = [];
    for (const kind of kinds) {
      const decision = this.checkKind(callId, kind, sentence, receipts, turn);
      if (!decision.allow) return decision;
      reasons.push(decision.reason);
    }
    return { kind: kinds[0]!, allow: true, reason: reasons.join("; "), spoken: sentence };
  }

  private checkKind(callId: string, kind: ClaimKind, sentence: string, receipts: Receipt[], turn: number): GateDecision {
    const backing = this.backing(callId, kind, receipts, turn);
    if (!backing.length) {
      return { kind, allow: false, reason: `no verified ${kind} receipt backs this`, spoken: BLOCKED_LINE };
    }
    let scope = kind === "cancel" ? backing : backing.filter((b) => b.status === "active");
    const known = new Set(this.ledger.patients(callId));
    for (const r of receipts) if (r.patient) known.add(r.patient);
    const named = mentionedPatients(sentence, [...known]).map((n) => n.toLowerCase());
    if (named.length) {
      scope = scope.filter((b) => named.includes(b.patient.toLowerCase()));
      if (!scope.length) {
        return { kind, allow: false, reason: "no verified receipt backs this for the patient named", spoken: BLOCKED_LINE };
      }
    }
    if (kind !== "cancel" && !matchesWhen(sentence, scope)) {
      return { kind, allow: false, reason: "day or time does not match the records", spoken: MISMATCH_LINE };
    }
    return { kind, allow: true, reason: `backed by ${backing.map((b) => b.id).join(", ")}`, spoken: sentence };
  }
}
