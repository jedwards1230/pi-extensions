/**
 * In-process mock of the LiteLLM proxy endpoints the extension and Pi use.
 * Used by unit tests (via fetch), the smoke test (via a real `pi` process), and the TUI run
 * (test/tui/), which changes the model list from another terminal through the control routes:
 *
 *   PUT /mock/models    JSON array of ids; replaces the served list (metadata is dropped)
 *   GET /mock/requests  every request recorded so far, control routes excluded, keys omitted
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockModel {
  id: string;
  /** Present → listed in /model/info under model_name = id. */
  info?: Record<string, unknown>;
}

export interface MockOptions {
  key: string;
  models: MockModel[];
  /** Port to listen on. Default: any free port. */
  port?: number;
  /** Extra ids returned by /models without metadata (e.g. wildcard expansions). */
  extraIds?: string[];
  /** Milliseconds to delay /models and /model/info. */
  delayMs?: number;
  /** Force a status code for /models. */
  modelsStatus?: number;
  /** Answer /models with this JSON and status 200 instead of the model list. */
  modelsBody?: unknown;
  /** Force a status code for /model/info. */
  infoStatus?: number;
  /** Redirect /models to this URL. */
  redirectTo?: string;
  /** Stream this many bytes from /models, chunked, with no Content-Length. */
  oversizeBytes?: number;
  /** Set by the mock: bytes of the oversize body written before the client went away. */
  oversizeSent?: number;
  /** Text the chat endpoints stream back. */
  reply?: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  authorization?: string;
  apiKey?: string;
  body?: unknown;
}

export interface MockServer {
  url: string;
  /** OpenAI-compatible base URL (url + /v1). */
  baseUrl: string;
  options: MockOptions;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sse(res: ServerResponse, events: unknown[], named = false): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) {
    if (named) {
      const e = event as { type: string };
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
  }
  if (!named) res.write("data: [DONE]\n\n");
  res.end();
}

function chatCompletion(res: ServerResponse, model: string, text: string): void {
  const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model };
  sse(res, [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}

function anthropicMessage(res: ServerResponse, model: string, text: string): void {
  sse(
    res,
    [
      {
        type: "message_start",
        message: {
          id: "msg_mock",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ],
    true,
  );
}

export async function startMock(options: MockOptions): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://mock").pathname;
    const body = req.method === "POST" ? await readBody(req) : undefined;

    if (req.method === "PUT" && path === "/mock/models") {
      const ids = await readBody(req);
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id !== "")) {
        return json(res, 400, { error: { message: "expected a JSON array of model ids" } });
      }
      options.models = ids.map((id) => ({ id }));
      return json(res, 200, { models: ids });
    }
    if (req.method === "GET" && path === "/mock/requests") {
      return json(
        res,
        200,
        requests.map(({ method, path, body }) => ({ method, path, body })),
      );
    }

    const authorization = req.headers.authorization;
    const apiKey = req.headers["x-api-key"] as string | undefined;
    requests.push({ method: req.method ?? "", path, authorization, apiKey, body });

    const authorized = authorization === `Bearer ${options.key}` || apiKey === options.key;
    if (!authorized) return json(res, 401, { error: { message: "Authentication Error" } });

    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      if (options.delayMs) await sleep(options.delayMs);
      if (options.oversizeBytes) {
        res.writeHead(200, { "content-type": "application/json" }); // chunked: no Content-Length
        const chunk = Buffer.alloc(64 * 1024, 32);
        let sent = 0;
        let gone = false;
        res.once("close", () => {
          gone = true;
        });
        while (sent < options.oversizeBytes && !gone) {
          sent += chunk.length;
          if (!res.write(chunk))
            await new Promise((r) => (gone ? r(undefined) : res.once("drain", r).once("close", r)));
        }
        options.oversizeSent = sent;
        return res.end();
      }
      if (options.redirectTo) {
        res.writeHead(302, { location: options.redirectTo });
        return res.end();
      }
      if (options.modelsStatus) return json(res, options.modelsStatus, { error: { message: "forced" } });
      if (options.modelsBody !== undefined) return json(res, 200, options.modelsBody);
      const ids = [...options.models.map((m) => m.id), ...(options.extraIds ?? [])];
      return json(res, 200, {
        object: "list",
        data: ids.map((id) => ({ id, object: "model", created: 0, owned_by: "openai" })),
      });
    }
    if (req.method === "GET" && (path === "/v1/model/info" || path === "/model/info")) {
      if (options.delayMs) await sleep(options.delayMs);
      if (options.infoStatus) return json(res, options.infoStatus, { error: { message: "forced" } });
      return json(res, 200, {
        data: options.models
          .filter((m) => m.info)
          .map((m) => ({ model_name: m.id, litellm_params: { model: `mock/${m.id}` }, model_info: m.info })),
      });
    }
    if (req.method === "POST" && path === "/v1/chat/completions") {
      const model = (body as { model?: string } | undefined)?.model ?? "unknown";
      return chatCompletion(res, model, options.reply ?? "mock reply");
    }
    if (req.method === "POST" && path === "/v1/messages") {
      const model = (body as { model?: string } | undefined)?.model ?? "unknown";
      return anthropicMessage(res, model, options.reply ?? "mock reply");
    }
    return json(res, 404, { error: { message: `no route ${req.method} ${path}` } });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    baseUrl: `${url}/v1`,
    options,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
