import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { resolveConfig } from "../config.ts";
import {
  availableBackends,
  braveKey,
  dedupeKey,
  filterResults,
  formatResults,
  type SearchRequest,
  search,
  withSiteOperators,
} from "../search.ts";
import { type MockWeb, startMockWeb } from "./mock-web.ts";

const req = (over: Partial<SearchRequest> = {}): SearchRequest => ({
  query: "pi agent",
  count: 10,
  allowedDomains: [],
  blockedDomains: [],
  ...over,
});
const signal = () => new AbortController().signal;

describe("search", () => {
  let web: MockWeb;
  before(async () => {
    web = await startMockWeb();
  });
  after(() => web.close());
  beforeEach(() => {
    web.requests.length = 0;
    web.searxng = {};
    web.brave = { key: "brave-test-key" };
  });

  const cfgFor = (env: Record<string, string> = {}) =>
    resolveConfig({ PI_WEB_SEARXNG_URL: web.url, PI_WEB_BRAVE_BASE_URL: `${web.url}/res/v1`, ...env }, undefined);
  const braveEnv = { PI_WEB_BRAVE_API_KEY: "brave-test-key" };

  it("queries SearXNG for JSON and maps results", async () => {
    web.searxng.results = [
      {
        title: "<b>Pi</b> docs",
        url: "https://pi.example.com/docs",
        content: "The &amp; docs",
        publishedDate: "2026-01-02",
      },
    ];
    const out = await search(cfgFor(), req({ recency: "week" }), signal(), {});
    assert.equal(out.backend, "searxng");
    assert.deepEqual(out.results, [
      { title: "Pi docs", url: "https://pi.example.com/docs", snippet: "The & docs", published: "2026-01-02" },
    ]);
    const q = web.requests[0]?.query;
    assert.equal(q?.get("format"), "json");
    assert.equal(q?.get("q"), "pi agent");
    assert.equal(q?.get("time_range"), "week");
  });

  it("queries Brave with the key header when it is the only backend", async () => {
    web.brave.results = [
      { title: "B", url: "https://b.example.com/", description: "<strong>bold</strong> desc", age: "2 days ago" },
    ];
    const cfg = resolveConfig({ PI_WEB_BRAVE_BASE_URL: `${web.url}/res/v1` }, undefined);
    const out = await search(cfg, req({ count: 3, recency: "day" }), signal(), braveEnv);
    assert.equal(out.backend, "brave");
    assert.deepEqual(out.results, [
      { title: "B", url: "https://b.example.com/", snippet: "bold desc", published: "2 days ago" },
    ]);
    assert.equal(web.requests[0]?.headers["x-subscription-token"], "brave-test-key");
    assert.equal(web.requests[0]?.query.get("freshness"), "pd");
    assert.equal(web.requests[0]?.query.get("count"), "20");
  });

  it("treats a Brave response without `web` as no results", async () => {
    web.brave.omitWeb = true;
    const out = await search(cfgFor({ PI_WEB_BACKENDS: "brave" }), req(), signal(), braveEnv);
    assert.deepEqual(out.results, []);
  });

  it("falls back to the next backend and says why", async () => {
    web.searxng.status = 500;
    web.brave.results = [{ title: "B", url: "https://b.example.com/" }];
    const out = await search(cfgFor(), req(), signal(), braveEnv);
    assert.equal(out.backend, "brave");
    assert.deepEqual(out.failures, ["searxng: HTTP 500"]);
  });

  it("falls back when a backend returns no usable results, and says so", async () => {
    web.searxng.results = [{ title: "Only blocked", url: "https://blocked.example.com/x" }];
    web.brave.results = [{ title: "B", url: "https://b.example.com/" }];
    const out = await search(cfgFor(), req({ blockedDomains: ["blocked.example.com"] }), signal(), braveEnv);
    assert.equal(out.backend, "brave");
    assert.deepEqual(out.failures, ["searxng: no results (1 removed by domain filters)"]);
    assert.equal(web.requests[0]?.query.get("q"), "pi agent");
  });

  it("returns an empty answer when fallbackOnEmpty is off or every backend is empty", async () => {
    web.searxng.results = [];
    web.brave.results = [];
    const off = await search(cfgFor({ PI_WEB_FALLBACK_ON_EMPTY: "0" }), req(), signal(), braveEnv);
    assert.equal(off.backend, "searxng");
    assert.equal(web.requests.length, 1);
    const all = await search(cfgFor(), req(), signal(), braveEnv);
    assert.equal(all.backend, "brave");
    assert.deepEqual(all.results, []);
    assert.deepEqual(all.failures, ["searxng: no results"]);
  });

  it("keeps an empty first answer when the fallback errors", async () => {
    web.searxng.results = [];
    web.brave.status = 500;
    const out = await search(cfgFor(), req(), signal(), braveEnv);
    assert.equal(out.backend, "searxng");
    assert.deepEqual(out.failures, ["brave: HTTP 500"]);
  });

  it("follows the configured order", async () => {
    web.searxng.results = [{ title: "S", url: "https://s.example.com/" }];
    web.brave.results = [{ title: "B", url: "https://b.example.com/" }];
    const out = await search(cfgFor({ PI_WEB_BACKENDS: "brave,searxng" }), req(), signal(), braveEnv);
    assert.equal(out.backend, "brave");
  });

  it("fails with every reason and never includes a body or key", async () => {
    web.searxng.status = 403;
    web.brave.status = 429;
    await assert.rejects(search(cfgFor(), req(), signal(), braveEnv), (e: Error) => {
      assert.match(e.message, /searxng: HTTP 403 \(is `json` listed/);
      assert.match(e.message, /brave: HTTP 429/);
      assert.doesNotMatch(e.message, /secret-body-text|brave-test-key/);
      return true;
    });
  });

  it("refuses redirects from a backend", async () => {
    web.searxng.redirect = "https://elsewhere.example.com/";
    await assert.rejects(search(cfgFor(), req(), signal(), {}), /searxng: request failed/);
  });

  it("rejects a non-JSON or malformed response", async () => {
    web.searxng.raw = "<html>";
    await assert.rejects(search(cfgFor(), req(), signal(), {}), /not JSON/);
    web.searxng.raw = "{}";
    await assert.rejects(search(cfgFor(), req(), signal(), {}), /no results array/);
  });

  it("times out", async () => {
    const cfg = resolveConfig(
      { PI_WEB_SEARXNG_URL: "http://10.255.255.1:9", PI_WEB_SEARCH_TIMEOUT_MS: "50" },
      undefined,
    );
    await assert.rejects(search(cfg, req(), signal(), {}), /timed out after 50ms|request failed/);
  });

  it("says when nothing is configured", async () => {
    await assert.rejects(search(resolveConfig({}, undefined), req(), signal(), {}), /no search backend is configured/);
  });
});

describe("braveKey / availableBackends", () => {
  it("prefers the env var, then the key file", () => {
    const dir = mkdtempSync(join(tmpdir(), "web-key-"));
    const file = join(dir, "brave");
    writeFileSync(file, "file-key\n");
    const cfg = resolveConfig({ PI_WEB_BRAVE_API_KEY_FILE: file }, undefined);
    assert.equal(braveKey(cfg, {}), "file-key");
    assert.equal(braveKey(cfg, { PI_WEB_BRAVE_API_KEY: "env-key" }), "env-key");
    assert.equal(
      braveKey(resolveConfig({ PI_WEB_BRAVE_API_KEY_FILE: join(dir, "missing") }, undefined), {}),
      undefined,
    );
  });
  it("lists only configured backends, in order", () => {
    assert.deepEqual(availableBackends(resolveConfig({}, undefined), {}), []);
    assert.deepEqual(availableBackends(resolveConfig({ PI_WEB_SEARXNG_URL: "http://s.example.com" }, undefined), {}), [
      "searxng",
    ]);
    assert.deepEqual(
      availableBackends(
        resolveConfig({ PI_WEB_SEARXNG_URL: "http://s.example.com", PI_WEB_BACKENDS: "brave,searxng" }, undefined),
        {
          PI_WEB_BRAVE_API_KEY: "k",
        },
      ),
      ["brave", "searxng"],
    );
  });
});

describe("filterResults / withSiteOperators / formatResults", () => {
  const results = [
    { title: "a", url: "https://docs.example.com/a", snippet: "" },
    { title: "dup", url: "https://docs.example.com/a/#x", snippet: "" },
    { title: "b", url: "https://other.example.org/b", snippet: "" },
    { title: "", url: "https://example.com/c", snippet: "" },
    { title: "bad", url: "javascript:alert(1)", snippet: "" },
    { title: "bad2", url: "not a url", snippet: "" },
  ];
  const titles = (f: { results: { title: string }[] }) => f.results.map((r) => r.title);
  it("drops duplicates, non-http URLs and filtered domains, and counts what the filters removed", () => {
    assert.deepEqual(titles(filterResults(results, req())), ["a", "b", "https://example.com/c"]);
    const allowed = filterResults(results, req({ allowedDomains: ["example.com"] }));
    assert.deepEqual(titles(allowed), ["a", "https://example.com/c"]);
    assert.equal(allowed.filteredOut, 1);
    const blocked = filterResults(results, req({ blockedDomains: ["docs.example.com"], count: 1 }));
    assert.deepEqual(titles(blocked), ["b"]);
    assert.equal(blocked.filteredOut, 1);
  });
  it("treats URLs that differ only by tracking parameters, fragment, www. or trailing slash as duplicates", () => {
    const out = filterResults(
      [
        { title: "1", url: "https://todo.example.com/?utm_source=x&page=2", snippet: "" },
        { title: "2", url: "https://www.todo.example.com/?page=2&gclid=abc#top", snippet: "" },
        { title: "3", url: "https://todo.example.com/?page=3", snippet: "" },
      ],
      req(),
    );
    assert.deepEqual(titles(out), ["1", "3"]);
    assert.equal(dedupeKey(new URL("https://Example.com/a/?b=1&a=2&fbclid=z")), "https://example.com/a?a=2&b=1");
  });
  it("adds site: for a single allowed domain but never -site: (blocked domains are filtered locally)", () => {
    assert.equal(
      withSiteOperators(req({ allowedDomains: ["a.example"], blockedDomains: ["b.example"] })),
      "pi agent site:a.example",
    );
    assert.equal(withSiteOperators(req({ blockedDomains: ["b.example"] })), "pi agent");
    assert.equal(withSiteOperators(req({ allowedDomains: ["a.example", "c.example"] })), "pi agent");
  });
  it("formats results for the model", () => {
    const text = formatResults(req(), {
      backend: "searxng",
      failures: [],
      filteredOut: 0,
      results: [{ title: "T", url: "https://x.example.com/", snippet: "S", published: "2026" }],
    });
    assert.equal(
      text,
      'Search results for "pi agent" (via searxng):\n\n1. T\n   https://x.example.com/\n   Published: 2026\n   S',
    );
    assert.match(
      formatResults(req(), { backend: "brave", failures: ["searxng: HTTP 500"], results: [], filteredOut: 2 }),
      /fell back after: searxng: HTTP 500\)\n\(2 other results were removed by the domain filters\)[\s\S]*No results\./,
    );
  });
});
