// OpenAI-compatible streaming chat client (works with the MultiLLM gateway or any
// /v1/chat/completions endpoint).

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type LlmEvent = { type: "text"; text: string } | { type: "tool_calls"; calls: ToolCall[] };

export interface Llm {
  stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<LlmEvent>;
}

/** Split an SSE byte stream into the JSON payloads of its `data:` lines. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          if (data && data !== "[DONE]") yield data;
        }
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      const data = tail.slice(5).trim();
      if (data && data !== "[DONE]") yield data;
    }
  } finally {
    reader.releaseLock();
  }
}

interface Delta {
  content?: string | null;
  tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
}

/** Turn chat-completion chunks into text events and one final tool_calls event. */
export async function* parseChunks(payloads: AsyncIterable<string>): AsyncIterable<LlmEvent> {
  const calls = new Map<number, ToolCall>();
  for await (const payload of payloads) {
    let chunk: { choices?: Array<{ delta?: Delta }>; error?: { message?: string } };
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    if (chunk.error) throw new Error(`model error: ${chunk.error.message ?? "unknown"}`);
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;
    if (delta.content) yield { type: "text", text: delta.content };
    for (const tc of delta.tool_calls ?? []) {
      const index = tc.index ?? 0;
      const current = calls.get(index) ?? { id: "", name: "", arguments: "" };
      if (tc.id) current.id = tc.id;
      if (tc.function?.name) current.name += tc.function.name;
      if (tc.function?.arguments) current.arguments += tc.function.arguments;
      calls.set(index, current);
    }
  }
  if (calls.size) {
    const list = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}` }));
    yield { type: "tool_calls", calls: list };
  }
}

export class OpenAiCompatibleLlm implements Llm {
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private model: string,
    // Wrapped: Workers throws "Illegal invocation" when fetch is called as a method of another object.
    private fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<LlmEvent> {
    const res = await this.fetcher(`${this.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal,
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        stream: true,
        temperature: 0.3,
        max_tokens: 600,
        // No hidden reasoning on a phone call: it adds seconds of silence, and on
        // Claude it used up the token budget before any words were spoken.
        reasoning_effort: "none",
        messages,
        tools,
        tool_choice: "auto",
        parallel_tool_calls: false,
      }),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      throw new Error(`model request failed: ${res.status} ${text.slice(0, 200)}`);
    }
    yield* parseChunks(sseData(res.body));
  }
}
