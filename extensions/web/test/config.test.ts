import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, DEFAULTS, matchesDomain, resolveConfig } from "../config.ts";

describe("resolveConfig", () => {
  it("uses defaults with no settings", () => {
    const cfg = resolveConfig({}, undefined);
    assert.equal(cfg.searxngUrl, undefined);
    assert.equal(cfg.braveBaseUrl, DEFAULTS.braveBaseUrl);
    assert.equal(cfg.braveApiKeyEnv, "PI_WEB_BRAVE_API_KEY");
    assert.deepEqual(cfg.backends, ["searxng", "brave"]);
    assert.equal(cfg.maxResults, 10);
    assert.equal(cfg.search, true);
    assert.equal(cfg.fetch, true);
    assert.equal(cfg.fetchAllowPrivate, false);
    assert.equal(cfg.fetchMaxChars, 40_000);
    assert.deepEqual(cfg.fetchAllowedDomains, []);
  });

  it("reads the settings entry and lets env win", () => {
    const cfg = resolveConfig(
      { PI_WEB_MAX_RESULTS: "5", PI_WEB_FETCH_ALLOW_PRIVATE: "1" },
      { searxngUrl: "http://search.example.com/", maxResults: 8, fetchAllowPrivate: false, fetchMaxChars: 1000 },
    );
    assert.equal(cfg.searxngUrl, "http://search.example.com");
    assert.equal(cfg.maxResults, 5);
    assert.equal(cfg.fetchAllowPrivate, true);
    assert.equal(cfg.fetchMaxChars, 1000);
  });

  it("treats an empty env var as unset", () => {
    const cfg = resolveConfig({ PI_WEB_SEARXNG_URL: "" }, { searxngUrl: "https://s.example.com" });
    assert.equal(cfg.searxngUrl, "https://s.example.com");
  });

  it("parses backends and domain lists from env strings or arrays", () => {
    const cfg = resolveConfig(
      { PI_WEB_BACKENDS: "brave, searxng", PI_WEB_FETCH_BLOCKED_DOMAINS: "*.Bad.example, worse.example" },
      { fetchAllowedDomains: ["docs.example.com"] },
    );
    assert.deepEqual(cfg.backends, ["brave", "searxng"]);
    assert.deepEqual(cfg.fetchBlockedDomains, ["bad.example", "worse.example"]);
    assert.deepEqual(cfg.fetchAllowedDomains, ["docs.example.com"]);
  });

  it("allows zero for the cache TTL and redirect limit", () => {
    const cfg = resolveConfig({ PI_WEB_FETCH_CACHE_TTL_MS: "0", PI_WEB_FETCH_MAX_REDIRECTS: "0" }, undefined);
    assert.equal(cfg.fetchCacheTtlMs, 0);
    assert.equal(cfg.fetchMaxRedirects, 0);
  });

  for (const [label, env, settings, pattern] of [
    ["non-object settings", {}, "nope", /must be an object/],
    ["bad URL", { PI_WEB_SEARXNG_URL: "not a url" }, undefined, /absolute http/],
    ["non-http URL", { PI_WEB_SEARXNG_URL: "ftp://x.example.com" }, undefined, /http or https/],
    ["URL with credentials", { PI_WEB_SEARXNG_URL: "https://u:p@x.example.com" }, undefined, /credentials/],
    ["URL with query", { PI_WEB_BRAVE_BASE_URL: "https://x.example.com/?a=1" }, undefined, /query string/],
    ["unknown backend", { PI_WEB_BACKENDS: "google" }, undefined, /one of searxng, brave/],
    ["empty backends", {}, { backends: [] }, /at least one/],
    ["zero results", { PI_WEB_MAX_RESULTS: "0" }, undefined, /integer >= 1/],
    ["bad boolean", { PI_WEB_FETCH: "maybe" }, undefined, /boolean/],
    ["bad key env name", { PI_WEB_BRAVE_API_KEY_ENV: "1BAD" }, undefined, /environment variable name/],
    ["bad domain", {}, { fetchBlockedDomains: ["https://x.example.com/path"] }, /domain names/],
    ["dotless domain", {}, { fetchAllowedDomains: ["localhost"] }, /domain names/],
  ] as const) {
    it(`rejects ${label}`, () => {
      assert.throws(
        () => resolveConfig(env as Record<string, string>, settings),
        (e: Error) => {
          assert.ok(e instanceof ConfigError);
          assert.match(e.message, pattern);
          return true;
        },
      );
    });
  }
});

describe("matchesDomain", () => {
  it("matches the domain and its subdomains only", () => {
    assert.equal(matchesDomain("example.com", "example.com"), true);
    assert.equal(matchesDomain("docs.Example.com.", "example.com"), true);
    assert.equal(matchesDomain("badexample.com", "example.com"), false);
    assert.equal(matchesDomain("example.com.evil.test", "example.com"), false);
  });
});
