# Receipts

**Tagline** · A phone receptionist that checks the appointment book before it says “you’re booked.”

**Track** · Track 1, The Voice AI Agent

**Built with** · Twilio Programmable Voice, Twilio Conversation Relay, TypeScript, Cloudflare Workers, Durable Objects, SQLite and a streaming language model (Claude Haiku 5.5 in the demo, through any OpenAI-compatible API).

**Who it's for** · Clinics, salons and other small businesses that put an AI receptionist in front of a scheduling system they don't control, and the callers who show up at the time they were told.

## Inspiration

Someone who hears “I moved your cleaning to Friday” has a good reason to show up on Friday. An integration can return success even when the original appointment is still on the books. The caller usually has no way to spot the mistake. Receipts gives the receptionist a second source of evidence and lets the caller inspect it after hanging up.

AI receptionists are now answering phones for small clinics and shops, usually on top of a booking system someone else wrote. The agent's confidence comes from that system's reply. Receipts is a pattern for making the agent's words depend on the record instead.

## What it does

Juno handles bookings, moves and cancellations at Juniper Street Dental, a fictional clinic. The caller asks for a change in everyday language. Juno offers a time and asks for confirmation. Each write produces a receipt that compares the booking system’s answer with what the clinic actually stored.

You can test the difference on the phone. Press **9** to make the booking system acknowledge a change it lost. Juno can read the failed check and explain what happened. Leave Chaos on and press **8** to hide the checker’s verdict from the model. If the model proposes a false confirmation, the caller hears a correction that says where the records show the appointment, for example "Sorry, I can't confirm that. Our records show the appointment on Friday, December 11 at 1 PM." Ask Juno for the four-character code to see the proposed words, the correction and the evidence on the same page.

## How it works

1. A Twilio number sends the incoming call to the Worker’s `/voice` webhook. Its TwiML connects Conversation Relay to `/relay` over a WebSocket. Twilio handles speech recognition, speech synthesis, caller interruptions and keypad input.
2. A call session sends completed caller turns to a streaming model and runs its tools against a per-call appointment book. The model can look up a patient, find openings, book, move or cancel. A caller interruption stops the in-flight reply.
3. A separate checker reads SQLite after each change. For a booking it looks for the returned booking ID under the requested patient and slot. For a move it checks the destination. For a cancellation it checks the stored status. The receipt records the tool response, verdict and observation. Blind mode hides the verdict from the model while preserving it for the gate.
4. The Worker buffers a sentence before sending it to Twilio. The claim gate checks recognized English confirmations against receipts and the current record, including the weekday, date and time. After a change fails its check, any plain statement of the requested slot counts as a claim too, whatever the verb ("See you Friday at 1 PM"). A failed clause can stop the whole sentence. The replacement tells the caller what the records actually show. If a reply makes the same mistake twice, the caller hears the correction once.
5. The receipt page shows verified changes, failed checks, intercepted statements and injected faults. Lookups appear in the timeline. A failed write can produce zero blocked statements if Juno already described the failure correctly.
6. The call handling around it: barge-in stops the reply and keeps only the words Twilio reports as heard. A model that goes quiet for 10 seconds gets a spoken apology instead of dead air. Keypad acknowledgements wait for the current reply. The hang-up waits for the goodbye to play and is cancelled if the caller keeps talking. Calls end after ten minutes.

The architecture diagram is in the repository at `docs/architecture.png`.

## Challenges and what we learned

“Your appointment is no longer on our calendar” sounds like a negative sentence, but to a caller it confirms a cancellation. “Would you like me to cancel it?” asks permission. The gate needs to distinguish them. Another difficult case was a reply mentioning two patients. Matching either time anywhere in the sentence could attach one person’s receipt to the other’s appointment. Checking each assertion in context made that mistake testable.

Voice adds a timing constraint. Streaming straight to speech can release “you’re booked” before the rest of the sentence reveals a wrong time. Waiting for a sentence boundary gives the gate enough context while letting the next sentence keep streaming.

## What works and where it stops

On December 8, 2026, the judge script and two other calls ran through the phone-protocol simulator with the real model (Claude Haiku 5.5). Twilio's speech layer was not in the loop for these runs. One booking was verified. A dropped move and a move stored at the wrong time both failed their checks. In Blind mode the model wrote "Your cleaning should now be on Friday, December 11 at 12:30 PM." The gate stopped it, and the relay received "Sorry, I can't confirm that. Our records show the appointment on Friday, December 11 at 1 PM." With the checker visible, Juno explained a dropped booking, a booking at the wrong time and an ignored cancellation without one false confirmation. Those runs also turned up honest sentences the gate had stopped, false ones it had missed and a call ended too early; each is fixed and covered by a test. In the last three runs of the judge script, the gate stopped the blind-mode confirmation every time, and the relay received where the appointment really was. The automated suite (139 tests) also exercises interruptions, stalls, cancellations and model errors.

**Live call results:** add the results of the first live call on the Twilio number here (the receipt code, the blocked sentence and what was spoken, and the time from the caller's last word to Juno's first audio).

This is an English-language demo with synthetic records. The checker is independent code reading the same clinic database. A real clinic would need an authoritative scheduling integration, patient authentication and private receipts. The gate recognizes a bounded set of phrases and can miss a paraphrase or stop an ambiguous statement. The transcript records what was sent to the relay, and cannot prove exactly what audio a caller heard. A next step would be to evaluate unfamiliar phrasing and measure the delay to first speech on real calls.

## Testing instructions for judges

Dial the submitted number. Use the invented name Ana Lima. Ask for the first Tuesday morning cleaning and confirm the time. Press **9** and ask to move it to Friday afternoon. Confirm the offered slot. Press **8**, leave Chaos on and ask to try the move again. Ask for the receipt code and open it under **Recent calls** on the demo site. No login is required. The call transcript is public, so please use fictional details.

## Fields to fill at launch

| Devpost field | Entry |
| --- | --- |
| Project name / track | Receipts / Track 1: The Voice AI Agent |
| Project history | The repository begins December 5, 2026. Select **New** if this was the project’s start. Otherwise select **Existed & Updated** and describe the work completed during the event. |
| Main technology requirement | Twilio Conversation Relay carries live caller turns, interruptions and keypad events to a Worker over WebSocket. The Worker streams model output through a record-backed claim gate and returns the allowed speech to Twilio. |
| Phone number | Insert the tested inbound number in international format. |
| Demo URL | https://receipts-voice.cserules.workers.dev |
| Code URL | https://github.com/ALikesToCode/receipts-voice (check that MIT shows in the About section) |
| Architecture diagram | Upload `docs/architecture.png`. |
| Video URL | Insert the public YouTube URL of the live phone demonstration. |
| Entrant fields | The entrant completes residence, eligibility, age, submitter type, affiliation and learning feedback. |

Use the launch checklist to fill in the four live values before submitting. [Twilio Voice AI Hackathon](https://twilio.devpost.com/) · [Official rules](https://twilio.devpost.com/rules)
