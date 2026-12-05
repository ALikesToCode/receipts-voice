// Plays a caller against a running worker over the Conversation Relay protocol,
// so the agent can be tried without a phone. Start `pnpm dev` first.
//
//   node scripts/sim-call.mjs                       # default script
//   node scripts/sim-call.mjs --chaos               # press 9 first: the booking system fails on purpose
//   node scripts/sim-call.mjs --chaos --blind       # and press 8: the model can't see the checker either
//   node scripts/sim-call.mjs "Book me Friday" ...  # your own lines; "8" or "9" presses that key
//
// Env: RELAY_URL (default ws://127.0.0.1:8787/relay)

const url = process.env.RELAY_URL ?? "ws://127.0.0.1:8787/relay";
const args = process.argv.slice(2);
const chaos = args.includes("--chaos");
const blind = args.includes("--blind");
const custom = args.filter((a) => a !== "--chaos" && a !== "--blind");

const script = custom.length
  ? custom
  : [
      "Hi, I'd like to book a cleaning on Tuesday morning. My name is Ana Lima.",
      "The first one, please.",
      "Yes, book it.",
      "Also, can you move Sam Rivera's appointment to Thursday afternoon?",
      "The earliest one.",
      "Yes.",
      "What's my receipt code?",
      "That's all, thanks. Bye.",
    ];
if (blind) script.unshift("8");
if (chaos) script.unshift("9");

const callSid = `CAsim${Date.now().toString(36)}${crypto.randomUUID().slice(0, 8)}`;
const ws = new WebSocket(url);
let waiting = null;
let reply = "";

function nextReply(timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no reply in time")), timeoutMs);
    waiting = (text) => {
      clearTimeout(timer);
      resolve(text);
    };
  });
}

ws.addEventListener("message", (event) => {
  const msg = JSON.parse(String(event.data));
  if (msg.type === "end") {
    console.log("[agent ended the call]");
    ws.close();
    return;
  }
  if (msg.type !== "text") return;
  reply += msg.token;
  if (msg.last) {
    const text = reply.trim();
    reply = "";
    waiting?.(text);
    waiting = null;
  }
});

ws.addEventListener("open", async () => {
  ws.send(JSON.stringify({ type: "setup", callSid, from: "+15550100199", to: "+15550100100" }));
  console.log(`call ${callSid}`);
  try {
    for (const line of script) {
      const pending = nextReply();
      if (line === "8" || line === "9") {
        console.log(`caller: [presses ${line}]`);
        ws.send(JSON.stringify({ type: "dtmf", digit: line }));
      } else {
        console.log(`caller: ${line}`);
        ws.send(JSON.stringify({ type: "prompt", voicePrompt: line, lang: "en-US", last: true }));
      }
      const started = Date.now();
      const text = await pending;
      console.log(`agent:  ${text}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    }
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
  setTimeout(() => ws.close(), 3500);
});

ws.addEventListener("close", () => {
  const http = url.replace(/^ws/, "http").replace(/\/relay$/, "");
  console.log(`receipts: ${http}/ (find the call under Recent calls)`);
});
ws.addEventListener("error", (event) => {
  console.error("socket error", event.message ?? "");
  process.exitCode = 1;
});
