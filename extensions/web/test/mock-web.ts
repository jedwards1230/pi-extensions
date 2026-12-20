/**
 * One local HTTP server that plays SearXNG (/search), the Brave Search API (/res/v1/web/search)
 * and arbitrary web pages (anything registered in `pages`). Binds to 127.0.0.1.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

export interface MockPage {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  gzip?: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
}

export interface MockWeb {
  url: string;
  requests: RecordedRequest[];
  pages: Map<string, MockPage>;
  searxng: { status?: number; results?: unknown[]; redirect?: string; raw?: string };
  brave: { key: string; status?: number; results?: unknown[]; omitWeb?: boolean };
  close(): Promise<void>;
}

function send(res: ServerResponse, page: MockPage): void {
  let body = typeof page.body === "string" ? Buffer.from(page.body) : (page.body ?? Buffer.alloc(0));
  const headers: Record<string, string> = { ...(page.headers ?? {}) };
  if (page.gzip) {
    body = gzipSync(body);
    headers["content-encoding"] = "gzip";
  }
  res.writeHead(page.status ?? 200, headers);
  res.end(body);
}

export async function startMockWeb(): Promise<MockWeb> {
  const requests: RecordedRequest[] = [];
  const state: MockWeb = {
    url: "",
    requests,
    pages: new Map(),
    searxng: {},
    brave: { key: "brave-test-key" },
    close: async () => {},
  };

  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://mock");
    requests.push({ method: req.method ?? "", path: u.pathname, query: u.searchParams, headers: req.headers });

    if (u.pathname === "/search") {
      const s = state.searxng;
      if (s.redirect) return send(res, { status: 302, headers: { location: s.redirect } });
      if (s.status) return send(res, { status: s.status, body: "secret-body-text" });
      if (s.raw !== undefined) return send(res, { headers: { "content-type": "application/json" }, body: s.raw });
      return send(res, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: u.searchParams.get("q"), results: s.results ?? [] }),
      });
    }
    if (u.pathname === "/res/v1/web/search") {
      const b = state.brave;
      if (req.headers["x-subscription-token"] !== b.key) return send(res, { status: 401, body: "bad token" });
      if (b.status) return send(res, { status: b.status, body: "secret-body-text" });
      return send(res, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(b.omitWeb ? { type: "search" } : { type: "search", web: { results: b.results ?? [] } }),
      });
    }
    const page = state.pages.get(u.pathname);
    if (page) return send(res, page);
    send(res, { status: 404, headers: { "content-type": "text/plain" }, body: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}
