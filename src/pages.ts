// Server-rendered pages: the landing page and one receipts page per call.

export interface CallSummary {
  id: string;
  started_at: number;
  ended_at: number | null;
  from_tail: string;
  chaos: number;
  blind: number;
  checks: number;
  failed: number;
  blocked: number;
  injected: number;
}

export interface CallDetail {
  call: CallSummary & { model: string };
  lines: Array<{ seq: number; role: string; text: string; at: number }>;
  receipts: Array<{ id: string; seq: number; kind: string; claim: string; api_said: string; verdict: string; detail: string; at: number }>;
  gate: Array<{ seq: number; sentence: string; kind: string; decision: string; reason: string; spoken: string; at: number }>;
  faults: Array<{ seq: number; op: string; fault: string; detail: string; at: number }>;
}

export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
:root{--ink:#14171c;--muted:#5d6672;--line:#e3e6ea;--bg:#fbfaf7;--ok:#1d7a46;--okbg:#e7f5ec;--bad:#b3261e;--badbg:#fdeceb;--warn:#8a5a00;--warnbg:#fff4dc;--card:#fff}
@media (prefers-color-scheme:dark){:root{--ink:#eceef1;--muted:#a2aab5;--line:#2c3138;--bg:#111317;--ok:#5fd394;--okbg:#14291d;--bad:#ff8a80;--badbg:#341716;--warn:#ffc65c;--warnbg:#2f2410;--card:#181b20}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:40px 20px 80px}a{color:inherit}
h1{font-size:2.4rem;line-height:1.1;margin:0 0 8px;letter-spacing:-0.02em}h2{font-size:1.15rem;margin:36px 0 12px}
.lede{color:var(--muted);font-size:1.15rem;margin:0 0 28px;max-width:40em}
.phone{display:inline-block;font:600 1.6rem/1 ui-monospace,SFMono-Regular,Menlo,monospace;padding:14px 18px;border:1px solid var(--line);border-radius:12px;background:var(--card)}
.audit{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1px;background:var(--line);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.audit div{padding:14px;background:var(--card);display:flex;flex-direction:column-reverse}
.audit dt{font-size:.88rem}.audit dd{margin:0;font:600 2rem/1.25 ui-monospace,monospace}
.calls{padding:0;list-style:none}.calls li{padding:14px 0;border-top:1px solid var(--line)}
.calls a{font-weight:700}.calls small{display:block;color:var(--muted)}
summary{cursor:pointer;font-weight:650}details{border:1px solid var(--line);border-radius:12px;padding:14px;background:var(--card)}
pre{white-space:pre-wrap;font:inherit;margin-bottom:0;user-select:all}
main{overflow-wrap:anywhere}a:focus-visible,summary:focus-visible{outline:3px solid currentColor;outline-offset:3px}
@media(max-width:540px){main{padding:24px 14px 48px}.audit{grid-template-columns:repeat(2,minmax(0,1fr))}.phone{font-size:1.2rem}.say{max-width:95%}}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:.8rem;font-weight:600}
.ok{background:var(--okbg);color:var(--ok)}.bad{background:var(--badbg);color:var(--bad)}.warn{background:var(--warnbg);color:var(--warn)}
.tl{list-style:none;padding:0;margin:0}.tl li{margin:0 0 10px}
.say{padding:10px 14px;border-radius:12px;max-width:85%;background:var(--card);border:1px solid var(--line)}
.caller{margin-left:auto;background:var(--ink);color:var(--bg);border-color:var(--ink)}
.row{display:flex}.sys{color:var(--muted);font-size:.85rem;text-align:center}
.card{border:1px solid var(--line);border-left-width:4px;border-radius:10px;padding:10px 14px;background:var(--card);font-size:.93rem}
.card.ok{border-left-color:var(--ok);background:var(--card);color:var(--ink)}.card.bad{border-left-color:var(--bad);background:var(--card);color:var(--ink)}.card.warn{border-left-color:var(--warn);background:var(--card);color:var(--ink)}
.card .k{font-weight:700;text-transform:uppercase;font-size:.75rem;letter-spacing:.06em;color:var(--muted)}
.muted{color:var(--muted)}footer{margin-top:48px;color:var(--muted);font-size:.85rem}
`;

function page(title: string, body: string, live = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${live ? '<meta http-equiv="refresh" content="10">' : ""}<title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function modes(c: CallSummary): string {
  return [c.chaos ? "Chaos" : "", c.blind ? "Blind" : ""].filter(Boolean).join(", ") || "Normal";
}

function when(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

type Counts = Pick<CallSummary, "checks" | "failed" | "blocked" | "injected">;

function audit(c: Counts): string {
  return `<dl class="audit">
<div><dt>Verified changes</dt><dd>${c.checks - c.failed}</dd></div>
<div><dt>Failed checks</dt><dd>${c.failed}</dd></div>
<div><dt>Claims blocked</dt><dd>${c.blocked}</dd></div>
<div><dt>Injected faults</dt><dd>${c.injected}</dd></div></dl>`;
}

function judgeScript(expanded = false): string {
  return `<details${expanded ? " open" : ""}><summary>Judge call script</summary>
<pre>Normal
“I'm Ana Lima. Book a cleaning for the first opening on Tuesday morning.”
Say yes when Juno repeats the time.

Press 9 · Chaos
“Move my cleaning to the first opening on Friday afternoon. Try just once.”
Confirm the offered slot. The first write in Chaos mode is dropped.

Press 8 · Blind mode (leave Chaos on)
“Try that move again. Please confirm the new time.”
Say yes. The next move targets the wrong slot. Listen for the correction.

“What's my four-character receipt code?”
Open that code under Recent calls and compare the requested change with the checker’s observation.</pre></details>`;
}

export function landingPage(phone: string, calls: CallSummary[]): string {
  const number = phone
    ? `<a class="phone" href="tel:${esc(phone.replace(/[^+\d]/g, ""))}">Call ${esc(phone)}</a>`
    : `<span class="muted">The public phone number is pending.</span>`;
  const total = { checks: 0, failed: 0, blocked: 0, injected: 0 };
  for (const c of calls) {
    total.checks += c.checks;
    total.failed += c.failed;
    total.blocked += c.blocked;
    total.injected += c.injected;
  }
  const rows = calls.map((c) => `<li><a class="mono" href="/r/${esc(c.id)}">Receipt ${esc(c.id)}</a> · ${esc(when(c.started_at))}
<small>${c.checks - c.failed} verified · ${c.failed} failed · ${c.blocked} blocked · ${c.injected} faults</small></li>`).join("");
  return page("Receipts · Juniper Street Dental", `<h1>Receipts</h1>
<p class="lede">Ask Juno to book a cleaning, then make the booking system lose the change. Hear what Juno tells you and check the appointment record yourself.</p>
${number}
<p>This fictional clinic publishes call transcripts. Use the test name Ana Lima or Sam Rivera.</p>
<h2>Audit of the latest ${calls.length} ${calls.length === 1 ? "call" : "calls"}</h2>
${audit(total)}
<p class="muted">Each booking, move or cancellation gets a check. A statement counts as blocked only when the gate intercepts it before speech.</p>
${judgeScript(true)}
<h2>Recent calls</h2>
${calls.length ? `<ul class="calls">${rows}</ul>` : "<p>No calls yet. Receipts appear here when a call starts.</p>"}
<footer>Only the last two digits of the caller’s number are shown. Starting a call clears records older than 45 days.</footer>`);
}

type Item = { at: number; order: number; html: string };

export function callPage(d: CallDetail): string {
  const items: Item[] = [];
  for (const l of d.lines) {
    const html =
      l.role === "system"
        ? `<li class="sys">${esc(l.text)}</li>`
        : `<li class="row"><div class="say ${l.role === "caller" ? "caller" : ""}"><strong>${l.role === "caller" ? "Caller" : "Juno"}</strong><br>${esc(l.text)}</div></li>`;
    items.push({ at: l.at, order: l.seq * 10, html });
  }
  for (const r of d.receipts) {
    const ok = r.verdict === "verified";
    let api = "";
    try {
      const parsed = JSON.parse(r.api_said || "null");
      if (parsed) api = parsed.ok ? `Booking system said: ok (${esc(parsed.message ?? "")})` : `Booking system said: error (${esc(parsed.error ?? "")})`;
    } catch {
      api = "";
    }
    items.push({
      at: r.at,
      order: r.seq * 10 + 1,
      html: `<li><div class="card ${ok ? "ok" : "bad"}"><span class="k">Receipt ${esc(r.id)} · ${esc(r.kind)}</span>
<div><span class="pill ${ok ? "ok" : "bad"}">${ok ? "verified" : "failed"}</span> ${esc(r.claim)}</div>
${api ? `<div class="muted">${api}</div>` : ""}<div>Checker read the records: ${esc(r.detail)}</div></div></li>`,
    });
  }
  for (const g of d.gate) {
    const allowed = g.decision === "allowed";
    items.push({
      at: g.at,
      order: g.seq * 10 + 2,
      html: allowed
        ? `<li class="sys">Gate allowed a ${esc(g.kind)} claim: ${esc(g.reason)}</li>`
        : `<li><div class="card warn"><span class="k">Claim blocked</span><div>The model wrote: <em>"${esc(g.sentence)}"</em></div><div class="muted">${esc(g.reason)}</div><div>${g.spoken ? `Juno said instead: "${esc(g.spoken)}"` : "Dropped: this reply had already been corrected."}</div></div></li>`,
    });
  }
  for (const f of d.faults) {
    items.push({
      at: f.at,
      order: f.seq * 10 + 3,
      html: `<li class="sys">Behind the scenes, chaos mode made the booking system misbehave: ${esc(f.op)} ${esc(f.fault.replace("_", " "))} (${esc(f.detail)}).</li>`,
    });
  }
  items.sort((a, b) => a.at - b.at || a.order - b.order);
  const c = d.call;
  const live = !c.ended_at;
  return page(
    `Receipt ${c.id}`,
    `<p><a href="/">← All calls</a></p>
<h1>Receipt <span class="mono">${esc(c.id)}</span></h1>
<p>Started ${esc(when(c.started_at))}${c.from_tail ? ` from a number ending ${esc(c.from_tail)}` : ""}. ${live ? `Live · <a href="/r/${esc(c.id)}">Refresh receipt</a>` : "Call ended."} · ${live ? "Current" : "Final"} mode: ${modes(c)}</p>
${audit(c)}
<p class="muted">Checks count booking changes. Lookups appear in the transcript. Each blocked entry shows the proposed sentence and what Juno sent to the phone.</p>
${judgeScript()}
<h2>Call transcript and checks</h2>
<ul class="tl">${items.map((i) => i.html).join("") || '<li class="muted">Nothing yet.</li>'}</ul>
<footer>Model: ${esc(c.model || "unknown")}. The checker only reads the clinic's records; it never trusts what the booking system said.</footer>`,
    live,
  );
}
