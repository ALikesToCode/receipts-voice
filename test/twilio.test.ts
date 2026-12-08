import { describe, expect, it } from "vitest";
import { computeSignature, conversationRelayTwiml, isValidSignature } from "../src/twilio";

describe("Twilio", () => {
  it("matches the signature example in Twilio's docs", async () => {
    const params = {
      CallSid: "CA1234567890ABCDE",
      Caller: "+12349013030",
      Digits: "1234",
      From: "+12349013030",
      To: "+18005551212",
    };
    const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
    expect(await computeSignature("12345", url, params)).toBe("0/KCTR6DLpKmkAf8muzZqo1nDgQ=");
    expect(await isValidSignature("12345", "0/KCTR6DLpKmkAf8muzZqo1nDgQ=", ["https://x.test/", url], params)).toBe(true);
    expect(await isValidSignature("12345", "0/KCTR6DLpKmkAf8muzZqo1nDgQ=", [url], { ...params, Digits: "9" })).toBe(false);
    expect(await isValidSignature("", "anything", [url], params)).toBe(false);
  });

  it("points Conversation Relay at this host over wss with keypad detection on", () => {
    const twiml = conversationRelayTwiml("https://receipts.example.dev/voice");
    expect(twiml).toContain('url="wss://receipts.example.dev/relay"');
    expect(twiml).toContain('dtmfDetection="true"');
    expect(twiml).toContain('action="https://receipts.example.dev/voice/after"');
    expect(twiml).toContain("it&apos;s done");
    expect(twiml).toContain('ttsProvider="ElevenLabs"');
    expect(twiml).toContain('transcriptionProvider="Deepgram"');
    expect(twiml).toContain('hints="Juno, Juniper Street Dental, Ana Lima, Sam Rivera,');
  });
});
