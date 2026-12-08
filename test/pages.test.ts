import { describe, expect, it } from "vitest";
import { callPage, landingPage, type CallSummary } from "../src/pages";

const summary: CallSummary = {
  id: "A3CF", started_at: 1, ended_at: 2, chaos: 1, blind: 1, from_tail: "",
  checks: 3, failed: 2, blocked: 1, injected: 2,
};

describe("judge pages", () => {
  it("totals just the calls listed and links their receipts", () => {
    const page = landingPage("+1 (555) 0100", [summary, { ...summary, id: "F3CF", checks: 6 }]);
    expect(page).toContain("latest 2 calls");
    expect(page).toContain("Verified changes</dt><dd>5");
    expect(page).toContain("Failed checks</dt><dd>4");
    expect(page).toContain("Claims blocked</dt><dd>2");
    expect(page).toContain("Injected faults</dt><dd>4");
    expect(page).toContain('href="/r/F3CF"');
    expect(page).toContain('href="tel:+15550100"');
    expect(page).toContain("Press 8 · Blind mode (leave Chaos on)");
  });

  it("shows the empty ledger before a number is assigned", () => {
    const page = landingPage("", []);
    expect(page).toContain("number is pending");
    expect(page).toContain("No calls yet");
    expect(page).not.toContain("tel:");
  });

  it("shows the intercepted sentence separately from the relay output", () => {
    const detail = {
      call: { ...summary, model: "test" }, lines: [], receipts: [], faults: [],
      gate: [{ at: 1, seq: 1, kind: "move", decision: "blocked", reason: "failed",
        sentence: "<unverified move>", spoken: "I can't confirm that." }],
    };
    const page = callPage(detail);
    expect(page).toContain("Verified changes</dt><dd>1");
    expect(page).toContain("Injected faults</dt><dd>2");
    expect(page).toContain("&lt;unverified move&gt;");
    expect(page).toContain("Sent to the phone instead");
    expect(page).toContain("Judge call script");
    expect(page).not.toContain("Refresh receipt");
    expect(callPage({ ...detail, call: { ...detail.call, ended_at: null } })).toContain("Refresh receipt");
  });
});
