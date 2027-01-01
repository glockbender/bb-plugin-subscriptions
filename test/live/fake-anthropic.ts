import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Block = { type: string; text?: string; content?: unknown; is_error?: boolean; tool_use_id?: string };
type Message = { role: string; content: string | Block[] };
export type ApiRequest = {
  /** The name Claude Code gives itself, which decides how the subscription is charged. */
  entrypoint: string | undefined;
  body: { model: string; system?: unknown; tools?: { name: string }[]; messages: Message[] };
  /** What the newest message adds: the person's text and the results of tools. */
  text: string;
  results: Block[];
  headers: Record<string, string | string[] | undefined>;
};
export type Reply =
  | { text: string[]; hold?: Promise<unknown> }
  | { tool: string; input: unknown; hold?: Promise<unknown> }
  | { status: number; message: string };

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((block: Block) => block.text ?? textOf(block.content ?? "")).join("\n")
      : "";

/** Answers as the Messages API does, by what the test tells it, and keeps every request of the conversation. */
export async function fakeAnthropic(answer: (request: ApiRequest) => Reply) {
  const requests: ApiRequest[] = [];
  const other: string[] = [];
  let ids = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (piece) => (raw += piece));
    req.on("end", () => {
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) return json(200, {});
      if (req.url.includes("count_tokens")) return json(200, { input_tokens: 10 });
      const body = JSON.parse(raw) as ApiRequest["body"];
      const last = body.messages.filter((message) => message.role === "user").at(-1);
      const blocks = Array.isArray(last?.content) ? last.content : [];
      const request: ApiRequest = {
        entrypoint: /cc_entrypoint=([\w.-]+)/.exec(JSON.stringify(body.system ?? ""))?.[1],
        body,
        text: textOf(typeof last?.content === "string" ? last.content : blocks.filter((b) => b.type === "text")),
        results: blocks.filter((block) => block.type === "tool_result"),
        headers: req.headers,
      };
      const conversation = body.tools?.some((tool) => tool.name === "Bash") ?? false;
      if (conversation) requests.push(request);
      else other.push(request.text);
      const reply = conversation ? answer(request) : { text: ["fine"] };
      if ("status" in reply) {
        return json(reply.status, { type: "error", error: { type: "invalid_request_error", message: reply.message } });
      }
      void stream(res, body.model, reply, () => `${process.pid}_${++ids}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    other,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function stream(res: ServerResponse, model: string, reply: Exclude<Reply, { status: number }>, id: () => string) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, rest: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`);
  send("message_start", {
    message: {
      id: `msg_${id()}`, type: "message", role: "assistant", model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  if ("tool" in reply) {
    send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${id()}`, name: reply.tool, input: {} } });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.input) } });
  } else {
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const [index, text] of reply.text.entries()) {
      if (index > 0) await reply.hold;
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
    }
  }
  send("content_block_stop", { index: 0 });
  if ("tool" in reply) await reply.hold;
  send("message_delta", { delta: { stop_reason: "tool" in reply ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
  send("message_stop", {});
  res.end();
}
