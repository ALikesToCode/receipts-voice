// Twilio request signatures (X-Twilio-Signature) and the TwiML that starts Conversation Relay.

export async function computeSignature(authToken: string, url: string, params: Record<string, string> = {}): Promise<string> {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  let binary = "";
  for (const byte of mac) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Check a signature against each URL form Twilio might have signed. */
export async function isValidSignature(
  authToken: string,
  signature: string | null,
  urls: string[],
  params: Record<string, string> = {},
): Promise<boolean> {
  if (!signature || !authToken) return false;
  for (const url of urls) {
    if (safeEqual(await computeSignature(authToken, url, params), signature)) return true;
  }
  return false;
}

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export const WELCOME =
  "Hi, this is Juno at Juniper Street Dental. This demo publishes a transcript. Use a made-up name. I only say it's done when our records prove it. How can I help?";

export function conversationRelayTwiml(origin: string): string {
  const host = new URL(origin).host;
  const attrs: Record<string, string> = {
    url: `wss://${host}/relay`,
    welcomeGreeting: WELCOME,
    welcomeGreetingInterruptible: "speech",
    interruptible: "speech",
    dtmfDetection: "true",
    language: "en-US",
    // Twilio's documented defaults, named so a platform change can't swap the voice.
    ttsProvider: "ElevenLabs",
    voice: "UgBBYS2sOqTuMpoF3BR0",
    transcriptionProvider: "Deepgram",
    // Names and words a caller is likely to say that speech recognition could miss.
    hints: "Juno, Juniper Street Dental, Ana Lima, Sam Rivera, receipt code, cleaning, check-up, reschedule",
  };
  const attrText = Object.entries(attrs).map(([k, v]) => `${k}="${xmlEscape(v)}"`).join(" ");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response><Connect action="https://${xmlEscape(host)}/voice/after"><ConversationRelay ${attrText} /></Connect></Response>`
  );
}

export const HANGUP_TWIML = `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`;
