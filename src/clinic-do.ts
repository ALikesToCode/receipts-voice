import { DurableObject } from "cloudflare:workers";
import { CallSession } from "./agent";
import { migrate, type Sql } from "./db";
import { OpenAiCompatibleLlm } from "./llm";
import type { CallDetail, CallSummary } from "./pages";

export interface Env {
  CLINIC: DurableObjectNamespace<Clinic>;
  LLM_BASE_URL: string;
  LLM_MODEL: string;
  LLM_API_KEY?: string;
  TWILIO_AUTH_TOKEN?: string;
  PUBLIC_PHONE?: string;
  DEV?: string;
}

/** One Durable Object holds the clinic records and hosts every live call. */
export class Clinic extends DurableObject<Env> {
  private sql: Sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage.sql;
    this.sql = {
      all: <T>(query: string, ...params: unknown[]) => storage.exec(query, ...params).toArray() as T[],
      run: (query: string, ...params: unknown[]) => {
        storage.exec(query, ...params).toArray();
      },
    };
    migrate(this.sql);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    const session = new CallSession({
      sql: this.sql,
      llm: new OpenAiCompatibleLlm(this.env.LLM_BASE_URL, this.env.LLM_API_KEY ?? "", this.env.LLM_MODEL),
      model: this.env.LLM_MODEL,
      send: (message) => {
        try {
          server.send(JSON.stringify(message));
        } catch {
          // The socket closed; nothing to do.
        }
      },
    });
    server.addEventListener("message", (event) => {
      const data = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
      session.handle(data).catch((error) => console.error("session error", error));
    });
    server.addEventListener("close", () => session.close());
    server.addEventListener("error", () => session.close());
    return new Response(null, { status: 101, webSocket: client });
  }

  async listCalls(limit = 25): Promise<CallSummary[]> {
    return this.sql.all<CallSummary>(
      `SELECT c.id, c.started_at, c.ended_at, c.from_tail, c.chaos, c.blind,
              (SELECT COUNT(*) FROM receipts r WHERE r.call_id = c.id AND r.kind != 'lookup') AS checks,
              (SELECT COUNT(*) FROM receipts r WHERE r.call_id = c.id AND r.verdict = 'failed') AS failed,
              (SELECT COUNT(*) FROM gate g WHERE g.call_id = c.id AND g.decision = 'blocked') AS blocked
       FROM calls c ORDER BY c.started_at DESC LIMIT ?`,
      limit,
    );
  }

  async getCall(id: string): Promise<CallDetail | null> {
    const call = this.sql.all<CallDetail["call"]>(
      `SELECT c.id, c.started_at, c.ended_at, c.from_tail, c.chaos, c.blind, c.model,
              (SELECT COUNT(*) FROM receipts r WHERE r.call_id = c.id AND r.kind != 'lookup') AS checks,
              (SELECT COUNT(*) FROM receipts r WHERE r.call_id = c.id AND r.verdict = 'failed') AS failed,
              (SELECT COUNT(*) FROM gate g WHERE g.call_id = c.id AND g.decision = 'blocked') AS blocked
       FROM calls c WHERE c.id = ?`,
      id,
    )[0];
    if (!call) return null;
    return {
      call,
      lines: this.sql.all(`SELECT seq, role, text, at FROM lines WHERE call_id = ? ORDER BY seq`, id),
      receipts: this.sql.all(
        `SELECT id, seq, kind, claim, api_said, verdict, detail, at FROM receipts WHERE call_id = ? ORDER BY seq`, id,
      ),
      gate: this.sql.all(
        `SELECT seq, sentence, kind, decision, reason, spoken, at FROM gate WHERE call_id = ? ORDER BY seq`, id,
      ),
      faults: this.sql.all(`SELECT seq, op, fault, detail, at FROM faults WHERE call_id = ? ORDER BY seq`, id),
    };
  }
}
