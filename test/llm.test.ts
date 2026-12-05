import { describe, expect, it } from "vitest";
import { type LlmEvent, OpenAiCompatibleLlm, parseChunks, sseData } from "../src/llm";

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
}

async function collect(parts: string[]): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const e of parseChunks(sseData(streamOf(parts)))) out.push(e);
  return out;
}

describe("streaming parser", () => {
  it("joins text and tool-call pieces split across network chunks", async () => {
    const chunk = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
    const body = [
      chunk({ content: "Let me " }),
      chunk({ content: "check." }),
      chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "find_", arguments: '{"day":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { name: "openings", arguments: '"tuesday"}' } }] }),
      "data: [DONE]\n\n",
    ].join("");
    const events = await collect([body.slice(0, 37), body.slice(37, 150), body.slice(150)]);
    expect(events).toEqual([
      { type: "text", text: "Let me " },
      { type: "text", text: "check." },
      { type: "tool_calls", calls: [{ id: "call_1", name: "find_openings", arguments: '{"day":"tuesday"}' }] },
    ]);
  });

  it("posts a streaming tool-calling request and reads the reply", async () => {
    let sent: { url: string; auth: string | null; body: Record<string, unknown> } | null = null;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent = {
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      };
      return new Response(streamOf([`data: {"choices":[{"delta":{"content":"Hi."}}]}\n\ndata: [DONE]\n\n`]));
    }) as typeof fetch;
    const llm = new OpenAiCompatibleLlm("https://llm.example/v1/", "k", "some-model", fetcher);
    const events: LlmEvent[] = [];
    for await (const e of llm.stream([{ role: "user", content: "hello" }], [], new AbortController().signal)) events.push(e);
    expect(events).toEqual([{ type: "text", text: "Hi." }]);
    expect(sent).toMatchObject({
      url: "https://llm.example/v1/chat/completions",
      auth: "Bearer k",
      body: { model: "some-model", stream: true, tool_choice: "auto", reasoning_effort: "none" },
    });
  });

  it("raises a model error sent in the stream", async () => {
    await expect(collect([`data: {"error":{"message":"rate limited"}}\n\n`])).rejects.toThrow(/rate limited/);
  });
});
