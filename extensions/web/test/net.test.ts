import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { FetchError, getOnce, isNonPublicAddress, type RequestOptions } from "../net.ts";
import { type MockWeb, startMockWeb } from "./mock-web.ts";

describe("isNonPublicAddress", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::7f00:1",
    "::10.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b::192.168.0.1",
    "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::",
    "2002:c0a8:101::1",
    "64:ff9b:1::1",
    "fe80::1%eth0",
    "not-an-ip",
  ]) {
    it(`refuses ${ip}`, () => assert.equal(isNonPublicAddress(ip), true));
  }
  for (const ip of [
    "93.184.216.34",
    "8.8.8.8",
    "172.32.0.1",
    "2606:4700::1111",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
    "2002:808:808::1",
  ]) {
    it(`allows ${ip}`, () => assert.equal(isNonPublicAddress(ip), false));
  }
});

describe("getOnce", () => {
  let web: MockWeb;
  before(async () => {
    web = await startMockWeb();
  });
  after(() => web.close());

  const opts = (over: Partial<RequestOptions> = {}): RequestOptions => ({
    headers: {},
    maxBytes: 1_000_000,
    allowPrivate: true,
    signal: new AbortController().signal,
    ...over,
  });

  it("refuses a private IP literal unless allowed", async () => {
    await assert.rejects(getOnce(new URL(`${web.url}/x`), opts({ allowPrivate: false })), (e: Error) => {
      assert.ok(e instanceof FetchError);
      assert.match(e.message, /non-public address/);
      return true;
    });
  });

  it("refuses a host name that resolves to loopback unless allowed", async () => {
    const port = new URL(web.url).port;
    await assert.rejects(getOnce(new URL(`http://localhost:${port}/x`), opts({ allowPrivate: false })), /non-public/);
    web.pages.set("/ok", { body: "fine" });
    const res = await getOnce(new URL(`http://localhost:${port}/ok`), opts());
    assert.equal(res.body.toString(), "fine");
  });

  it("decompresses gzip and caps the body", async () => {
    web.pages.set("/gz", { body: "x".repeat(10_000), gzip: true });
    const full = await getOnce(new URL(`${web.url}/gz`), opts());
    assert.equal(full.body.length, 10_000);
    assert.equal(full.truncated, false);
    const capped = await getOnce(new URL(`${web.url}/gz`), opts({ maxBytes: 100 }));
    assert.equal(capped.body.length, 100);
    assert.equal(capped.truncated, true);
  });

  it("rejects non-http schemes and embedded credentials", async () => {
    await assert.rejects(getOnce(new URL("file:///etc/passwd"), opts()), /only http and https/);
    await assert.rejects(getOnce(new URL("http://u:p@example.com/"), opts()), /credentials/);
  });

  it("honors an aborted signal", async () => {
    const c = new AbortController();
    c.abort();
    await assert.rejects(getOnce(new URL(`${web.url}/x`), opts({ signal: c.signal })), /cancelled/);
  });

  it("reports a refused connection without a stack of internals", async () => {
    await assert.rejects(getOnce(new URL("http://127.0.0.1:1/"), opts()), /connection was refused/);
  });
});
