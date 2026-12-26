import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type MockServer, startMock } from "./mock-litellm.ts";

const KEY = "sk-test";

describe("mock control routes", () => {
  let mock: MockServer;
  beforeEach(async () => {
    mock = await startMock({ key: KEY, models: [{ id: "alpha", info: {} }, { id: "beta" }] });
  });
  afterEach(() => mock.close());

  const put = (body: string) => fetch(`${mock.url}/mock/models`, { method: "PUT", body });
  const get = async (path: string) =>
    (await fetch(`${mock.url}${path}`, { headers: { authorization: `Bearer ${KEY}` } })).json();
  const served = async () => ((await get("/v1/models")) as { data: { id: string }[] }).data.map((m) => m.id);

  it("replaces the served models", async () => {
    assert.equal((await put('["alpha","gamma"]')).status, 200);
    assert.deepEqual(await served(), ["alpha", "gamma"]);
    assert.deepEqual(await get("/v1/model/info"), { data: [] });
  });

  it("rejects anything but an array of ids and keeps the list", async () => {
    for (const body of ["", "not json", '{"id":"x"}', "[1]", '[""]']) {
      assert.equal((await put(body)).status, 400, body);
    }
    assert.deepEqual(await served(), ["alpha", "beta"]);
  });

  it("reports recorded requests without keys or control calls", async () => {
    await put('["alpha"]');
    await served();
    const requests = await get("/mock/requests");
    assert.deepEqual(requests, [{ method: "GET", path: "/v1/models" }]);
  });
});
