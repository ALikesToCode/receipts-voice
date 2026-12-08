import { Clinic, type Env } from "./clinic-do";
import { callPage, landingPage } from "./pages";
import { conversationRelayTwiml, HANGUP_TWIML, isValidSignature } from "./twilio";

export { Clinic };

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:",
      "x-content-type-options": "nosniff",
      // Receipts change during a call; a cached page would hide new checks.
      "cache-control": "no-store",
    },
  });
}

function xml(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/xml; charset=utf-8" } });
}

/** Fail closed: without an auth token, only DEV=1 skips the check. */
async function fromTwilio(request: Request, env: Env, urls: string[], params: Record<string, string> = {}): Promise<boolean> {
  if (!env.TWILIO_AUTH_TOKEN) return env.DEV === "1";
  return isValidSignature(env.TWILIO_AUTH_TOKEN, request.headers.get("x-twilio-signature"), urls, params);
}

async function formParams(request: Request): Promise<Record<string, string> | null> {
  const form = await request.formData().catch(() => null);
  if (!form) return null;
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) if (typeof value === "string") params[key] = value;
  return params;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const clinic = env.CLINIC.get(env.CLINIC.idFromName("clinic"));

    if (url.pathname === "/relay") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected a WebSocket", { status: 426 });
      }
      const forms = [`wss://${url.host}${url.pathname}${url.search}`, `https://${url.host}${url.pathname}${url.search}`];
      if (!(await fromTwilio(request, env, forms))) return new Response("forbidden", { status: 403 });
      return clinic.fetch(request);
    }

    if (url.pathname === "/voice" && request.method === "POST") {
      const params = await formParams(request);
      if (!params) return new Response("expected a form", { status: 400 });
      if (!(await fromTwilio(request, env, [url.href], params))) return new Response("forbidden", { status: 403 });
      return xml(conversationRelayTwiml(url.origin));
    }

    if (url.pathname === "/voice/after" && request.method === "POST") {
      const params = await formParams(request);
      if (!params) return new Response("expected a form", { status: 400 });
      if (!(await fromTwilio(request, env, [url.href], params))) return new Response("forbidden", { status: 403 });
      return xml(HANGUP_TWIML);
    }

    if (request.method !== "GET") return new Response("method not allowed", { status: 405 });

    if (url.pathname === "/") return html(landingPage(env.PUBLIC_PHONE ?? "", await clinic.listCalls()));

    const receipt = /^\/(api\/)?r\/([A-Za-z0-9]{4})$/.exec(url.pathname);
    if (receipt) {
      const detail = await clinic.getCall(receipt[2]!.toUpperCase());
      if (!detail) return html("<p>No call with that receipt code.</p>", 404);
      if (receipt[1]) return Response.json(detail, { headers: { "cache-control": "no-store" } });
      return html(callPage(detail));
    }

    if (url.pathname === "/health") return new Response("ok");
    return html("<p>Not found.</p>", 404);
  },
} satisfies ExportedHandler<Env>;
