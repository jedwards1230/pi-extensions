import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveConfig } from "../config.ts";
import { isOffline, normalizeDomain, readSettingsEntry, registerWebTools } from "../index.ts";
import { type MockWeb, startMockWeb } from "./mock-web.ts";

interface Tool {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
}

function fakePi(): { pi: ExtensionAPI; tools: Map<string, Tool> } {
  const tools = new Map<string, Tool>();
  const pi = { registerTool: (t: Tool) => tools.set(t.name, t) } as unknown as ExtensionAPI;
  return { pi, tools };
}

describe("registerWebTools", () => {
  let web: MockWeb;
  before(async () => {
    web = await startMockWeb();
  });
  after(() => web.close());

  it("registers only web_fetch when no search backend is configured", () => {
    const { pi, tools } = fakePi();
    registerWebTools(pi, resolveConfig({}, undefined), {});
    assert.deepEqual([...tools.keys()], ["web_fetch"]);
  });

  it("honors the search and fetch switches", () => {
    const { pi, tools } = fakePi();
    registerWebTools(
      pi,
      resolveConfig({ PI_WEB_SEARXNG_URL: web.url, PI_WEB_SEARCH: "0", PI_WEB_FETCH: "0" }, undefined),
      {},
    );
    assert.equal(tools.size, 0);
  });

  it("runs web_search and web_fetch end to end", async () => {
    web.searxng.results = [{ title: "Hit", url: "https://hit.example.com/", content: "snippet" }];
    web.pages.set("/doc", { headers: { "content-type": "text/html" }, body: "<main><p>doc body</p></main>" });
    const { pi, tools } = fakePi();
    const env = {};
    registerWebTools(
      pi,
      resolveConfig({ PI_WEB_SEARXNG_URL: web.url, PI_WEB_FETCH_ALLOW_PRIVATE: "1" }, undefined),
      env,
    );

    const s = await tools
      .get("web_search")
      ?.execute("1", { query: "q", allowedDomains: ["https://Hit.example.com/x"] });
    assert.equal(s?.isError, undefined);
    assert.match(s?.content[0]?.text ?? "", /1\. Hit\n {3}https:\/\/hit\.example\.com\//);
    assert.match(web.requests.at(-1)?.query.get("q") ?? "", /site:hit\.example\.com/);

    const f = await tools.get("web_fetch")?.execute("2", { url: `${web.url}/doc` });
    assert.match(f?.content[0]?.text ?? "", /doc body$/);

    const window = await tools.get("web_fetch")?.execute("3", { url: `${web.url}/doc`, maxChars: 100_000_000 });
    assert.match(window?.content[0]?.text ?? "", /Length: 8 characters/);
    web.pages.set("/long", { headers: { "content-type": "text/plain" }, body: "z".repeat(500) });
    const small = await tools.get("web_fetch")?.execute("4", { url: `${web.url}/long`, maxChars: 100 });
    assert.match(small?.content[0]?.text ?? "", /Showing characters 0-100 of 500\.[\s\S]*offset=100/);
  });

  it("keeps the maxChars schema satisfiable when fetchMaxChars is below 100", () => {
    const { pi, tools } = fakePi();
    registerWebTools(pi, resolveConfig({ PI_WEB_FETCH_MAX_CHARS: "50" }, undefined), {});
    const schema = (
      tools.get("web_fetch") as unknown as {
        parameters: { properties: { maxChars: { minimum: number; maximum: number } } };
      }
    ).parameters.properties.maxChars;
    assert.deepEqual([schema.minimum, schema.maximum], [50, 50]);
  });

  it("returns tool errors instead of throwing", async () => {
    const { pi, tools } = fakePi();
    registerWebTools(pi, resolveConfig({ PI_WEB_SEARXNG_URL: "http://127.0.0.1:1" }, undefined), {});
    const s = await tools.get("web_search")?.execute("1", { query: "q" });
    assert.equal(s?.isError, true);
    assert.match(s?.content[0]?.text ?? "", /^web_search failed: every search backend failed/);
    const f = await tools.get("web_fetch")?.execute("2", { url: "http://127.0.0.1:1/" });
    assert.equal(f?.isError, true);
    assert.match(f?.content[0]?.text ?? "", /non-public address/);
  });

  it("refuses to run offline", async () => {
    const { pi, tools } = fakePi();
    registerWebTools(pi, resolveConfig({ PI_WEB_SEARXNG_URL: web.url }, undefined), { PI_OFFLINE: "1" });
    const s = await tools.get("web_search")?.execute("1", { query: "q" });
    assert.equal(s?.isError, true);
    assert.match(s?.content[0]?.text ?? "", /offline/);
  });
});

describe("helpers", () => {
  it("normalizeDomain accepts hosts, wildcards and URLs", () => {
    assert.equal(normalizeDomain("Example.com"), "example.com");
    assert.equal(normalizeDomain("*.example.com"), "example.com");
    assert.equal(normalizeDomain("https://docs.example.com/path"), "docs.example.com");
    assert.equal(normalizeDomain("example.com/path"), "example.com");
    assert.equal(normalizeDomain("localhost"), undefined);
  });
  it("isOffline", () => {
    assert.equal(isOffline({}), false);
    assert.equal(isOffline({ PI_OFFLINE: "0" }), false);
    assert.equal(isOffline({ PI_OFFLINE: "1" }), true);
  });
  it("readSettingsEntry returns the web entry or undefined", () => {
    const dir = mkdtempSync(join(tmpdir(), "web-settings-"));
    assert.equal(readSettingsEntry(dir), undefined);
    writeFileSync(join(dir, "settings.json"), '\uFEFF{"web": {"maxResults": 3}}');
    assert.deepEqual(readSettingsEntry(dir), { maxResults: 3 });
    writeFileSync(join(dir, "settings.json"), "{broken");
    assert.equal(readSettingsEntry(dir), undefined);
  });
});
