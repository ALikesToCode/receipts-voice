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
.steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;padding:0;list-style:none;counter-reset:s}
.steps li{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;counter-increment:s}
.steps li::before{content:counter(s);display:inline-grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--ink);color:var(--bg);font-size:.8rem;font-weight:700;margin-right:8px}
table{width:100%;border-collapse:collapse;font-size:.95rem}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:500}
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

function page(title: string, body: string, refresh = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${refresh ? '<meta http-equiv="refresh" content="4">' : ""}<title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function modes(c: CallSummary): string {
  return [c.chaos ? "test" : "", c.blind ? "blind" : ""].filter(Boolean).join(", ") || "off";
}

function when(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function landingPage(phone: string, calls: CallSummary[]): string {
  const number = phone
    ? `<a class="phone" href="tel:${esc(phone.replace(/[^+\d]/g, ""))}">${esc(phone)}</a>`
    : `<span class="phone">Number coming soon</span>`;
  const rows = calls.length
    ? calls
        .map(
          (c) => `<tr><td><a class="mono" href="/r/${esc(c.id)}">${esc(c.id)}</a></td><td>${esc(when(c.started_at))}</td>
<td>${c.checks - c.failed} passed${c.failed ? `, <span class="pill bad">${c.failed} failed</span>` : ""}</td>
<td>${c.blocked ? `<span class="pill warn">${c.blocked} blocked</span>` : "none"}</td><td>${modes(c)}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="5" class="muted">No calls yet.</td></tr>`;
  return page(
    "Receipts: a phone agent that proves it",
    `<h1>Receipts</h1>
<p class="lede">A phone agent that only says <strong>"done"</strong> when the records prove it. Call Juno, the assistant at a made-up dental clinic, and ask to book, move or cancel an appointment.</p>
${number}
<h2>How it works</h2>
<ol class="steps">
<li>Juno uses the clinic's booking system, which, like many real integrations, can report success when the write did not happen.</li>
<li>After every change, a separate checker reads the records itself and writes a receipt: verified or failed.</li>
<li>Before each sentence is spoken, a gate checks any claim of "booked", "moved", "cancelled" or "all set", including the day and time, against those receipts.</li>
</ol>
<h2>Try it</h2>
<ul>
<li>"Hi, I'm Sam Rivera. Can you move my cleaning to Friday afternoon?"</li>
<li>"Book me a check-up for next Tuesday morning."</li>
<li><strong>Press 9</strong> during the call to make the booking system fail on purpose, then ask for a change. Juno has to catch it.</li>
<li><strong>Press 8</strong> as well to hide the checker's results from Juno. It will then believe the booking system, and only the claim gate stands between you and a false "done".</li>
<li>Ask for your receipt code, then find your call below.</li>
</ul>
<h2>Recent calls</h2>
<table><thead><tr><th>Receipt</th><th>Started</th><th>Checks</th><th>Claims blocked</th><th>Modes</th></tr></thead><tbody>${rows}</tbody></table>
<footer>Calls on this demo are listed publicly for judging, kept for 14 days, and show only the last two digits of the caller's number. Don't share real personal details. All patients and the clinic are invented.</footer>`,
  );
}

type Item = { at: number; order: number; html: string };

export function callPage(d: CallDetail): string {
  const items: Item[] = [];
  for (const l of d.lines) {
    const html =
      l.role === "system"
        ? `<li class="sys">${esc(l.text)}</li>`
        : `<li class="row"><div class="say ${l.role === "caller" ? "caller" : ""}">${esc(l.text)}</div></li>`;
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
      html: `<li class="sys">Behind the scenes, test mode made the booking system misbehave: ${esc(f.op)} ${esc(f.fault.replace("_", " "))} (${esc(f.detail)}).</li>`,
    });
  }
  items.sort((a, b) => a.at - b.at || a.order - b.order);
  const c = d.call;
  const live = !c.ended_at;
  return page(
    `Receipt ${c.id}`,
    `<p><a href="/">← All calls</a></p>
<h1 class="mono">${esc(c.id)}</h1>
<p class="lede">Call started ${esc(when(c.started_at))}${c.from_tail ? ` from a number ending ${esc(c.from_tail)}` : ""}. ${live ? '<span class="pill warn">live</span>' : "Ended."}
${c.chaos ? " Test mode was on." : ""}${c.blind ? " Blind mode was on." : ""} ${c.checks} checks, ${c.failed} failed, ${c.blocked} claims blocked.</p>
<ul class="tl">${items.map((i) => i.html).join("") || '<li class="muted">Nothing yet.</li>'}</ul>
<footer>Model: ${esc(c.model || "unknown")}. The checker only reads the clinic's records; it never trusts what the booking system said.</footer>`,
    live,
  );
}
