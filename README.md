# Receipts

A phone agent that only says "done" when the records prove it.

Call Juno, the assistant at Juniper Street Dental (a made-up clinic), and ask to book, move or cancel an appointment. Every change Juno makes is checked against the clinic's records by separate code. Juno can only tell you it's done when that check passed. Each call gets a receipt code, and the receipts page shows every check.

Built with Twilio Conversation Relay and Cloudflare Workers.

For the hackathon, see the [judge instructions and submission write-up](docs/DEVPOST_SUBMISSION.md), [demo video script](docs/DEMO_VIDEO_SCRIPT.md) and [launch checklist](docs/LAUNCH_CHECKLIST.md).

## The problem

Voice agents that take actions tend to trust their tools. The booking API returns `ok`, so the agent says "You're all set," and the caller hangs up. But real integrations sometimes return `ok` when the write never happened, or when it landed in the wrong slot. Prompting the model to "be careful" doesn't fix that, because the model only knows what the tool told it.

## How it works

1. **Conversation Relay** turns the call into text and back into speech. The Worker gets each caller turn over a WebSocket.
2. **The model** (any OpenAI-compatible chat API) uses tools to find openings and to book, move and cancel.
3. **The booking system** it calls behaves like a flaky real integration: it can report success when the write did not happen.
4. **The checker** runs after every change. It reads the clinic's records itself and writes a receipt, verified or failed. For a booking it checks the returned ID against the requested patient and slot. The model gets the verdict in the tool result.
5. **The claim gate** checks each proposed sentence before sending it to Twilio. A recognized claim such as booked, moved, cancelled or "all set" goes through only if a verified receipt backs it, for the same patient, day and time, and the records still agree. Otherwise the caller hears a plain correction instead, and the model is told which sentence was stopped.
6. **The receipts page** for each call shows the transcript, each check, each blocked claim and each fault that chaos mode injected.

So there are two layers. The model is told the truth, and the gate stops a false "done" even if the model ignores the truth or never saw it.

## Try it on a call

- "Hi, I'm Sam Rivera. Can you move my cleaning to Friday afternoon?" (Sam Rivera is a test patient who already has a booking.)
- "Book me a check-up for Tuesday morning."
- **Press 9** to turn on chaos mode. The booking system now fails on purpose, in a fixed cycle: one change is dropped, the next lands in a later slot, the next works. Cancels are ignored every other time. Each time it still reports success, and Juno has to catch it.
- **Press 8** as well to turn on blind mode. Juno no longer sees the checker's verdicts and is told to trust the booking system, like an ordinary agent. Now only the claim gate stands between the caller and a false "done".
- Ask for your receipt code, then find your call on the landing page.

## Run it locally

Needs Node 24 or later and pnpm.

```sh
pnpm install
cp .dev.vars.example .dev.vars   # set LLM_API_KEY; DEV=1 skips Twilio signatures locally
pnpm dev                         # http://127.0.0.1:8787
```

You don't need a phone to try it. The simulator speaks the Conversation Relay protocol over a WebSocket and plays a scripted caller:

```sh
pnpm sim                      # book, move, ask for the receipt code
pnpm sim --chaos              # same call with chaos mode on
pnpm sim --chaos --blind      # and blind mode, so the gate has to step in
pnpm sim "Book me Friday at 2 PM, I'm Ana Lima" "Yes"
```

Then open http://127.0.0.1:8787 to see the call and its receipts.

## Deploy

1. `pnpm run deploy` (the Workers free plan is enough; the clinic lives in a SQLite-backed Durable Object).
2. Set the secrets: `pnpm wrangler secret put LLM_API_KEY` and `pnpm wrangler secret put TWILIO_AUTH_TOKEN`.
3. In the Twilio Console, turn on the Predictive and Generative AI/ML Features Addendum (Voice → Settings → Privacy & Security, or General in the classic Console). Conversation Relay needs it.
4. Point your Twilio number's "A call comes in" webhook to `POST https://<your-worker>/voice`.
5. Put the number in `PUBLIC_PHONE` in `wrangler.jsonc` so the landing page shows it, and deploy again.

### Settings

| Name | Where | What |
| --- | --- | --- |
| `LLM_BASE_URL` | `wrangler.jsonc` | OpenAI-compatible base URL, ending in `/v1` |
| `LLM_MODEL` | `wrangler.jsonc` | Model name; it must support streaming tool calls |
| `LLM_API_KEY` | secret | Key for that API |
| `TWILIO_AUTH_TOKEN` | secret | Used to check Twilio's request signatures |
| `PUBLIC_PHONE` | `wrangler.jsonc` | Number shown on the landing page |
| `DEV` | `.dev.vars` only | `1` skips signature checks when no auth token is set |

## Tests

```sh
pnpm test        # vitest, with Node's built-in SQLite standing in for the Durable Object
pnpm typecheck
```

The tests cover:

- **Claim detection:** which sentences are claims, and which are questions, offers or refusals.
- **The gate's decisions:** missing, failed, undone and mismatched receipts, and the wrong patient.
- **The faults:** each fault the booking system can inject, and the checker catching it.
- **Whole calls:** run with a scripted model, including interruptions, blind mode and model errors.
- **Twilio's signature:** the example from Twilio's docs.

## Privacy and safety

- Twilio's signature is checked on `/voice`, `/voice/after` and the WebSocket upgrade. Without an auth token, requests are refused unless `DEV=1`.
- Only the last two digits of the caller's number are stored. Starting a call clears records older than 14 days.
- Juno asks only for a first and last name, never for dates of birth, insurance or other details. All patients and the clinic are invented.
- Calls are listed publicly on the landing page so judges can see them; the page says so.

## Limits

- One Durable Object holds every call. That is fine for a demo, not for a real clinic.
- Claim detection is pattern-based and English-only. It judges each clause on its own, so "Don't worry, you're booked" still counts as a claim, but a phrasing it has no pattern for can slip past. The model still gets the checker's verdict in that case, so the gate is the second layer, not the only one.
- The clinic runs on US Eastern time, Monday to Saturday, 9 AM to 5 PM.

## Code map

| File | What it does |
| --- | --- |
| `src/index.ts` | Worker routes: Twilio webhooks, WebSocket, pages |
| `src/clinic-do.ts` | The Durable Object that hosts calls and records |
| `src/agent.ts` | One call: turns, tools, interruptions, keypad modes |
| `src/llm.ts` | Streaming OpenAI-compatible client |
| `src/clinic.ts` | Records (read-only ledger) and the flaky booking system |
| `src/verifier.ts` | The checker that writes receipts |
| `src/gate.ts` | The claim gate |
| `src/twilio.ts` | Signatures and TwiML |
| `src/pages.ts` | Landing page and receipts pages |
| `scripts/sim-call.mjs` | Phone-free caller simulator |

## License

MIT. See [LICENSE](LICENSE).
