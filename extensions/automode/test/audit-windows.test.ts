import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendTrace } from "../audit.ts";

test("Windows traces append privately and reject broad ACLs and junctions", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = mkdtempSync(join(homedir(), "omp-audit-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const systemRoot = process.env.SystemRoot;
  assert(systemRoot);
  const icacls = join(systemRoot, "System32", "icacls.exe");
  // A standard inherit-only creator template and non-inherited read/traverse
  // entry do not let another principal read or mutate our new trace.
  execFileSync(icacls, [root, "/grant", "*S-1-3-0:(OI)(CI)(IO)(F)", "*S-1-5-32-545:(RX)"]);
  const dir = join(root, "trace");
  const key = "not-a-real-key";
  appendTrace(dir, { detail: `Bearer ${key}` }, key);
  appendTrace(dir, { decision: "stop" });
  const [file, unexpected] = readdirSync(dir);
  assert(file);
  assert.equal(unexpected, undefined);
  const rows = readFileSync(join(dir, file), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).row);
  assert.deepEqual(rows, [{ detail: "Bearer [redacted]" }, { decision: "stop" }]);

  const broad = join(root, "broad");
  mkdirSync(broad);
  execFileSync(icacls, [broad, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)"]);
  assert.throws(() => appendTrace(broad, {}));
  assert.deepEqual(readdirSync(broad), []);
  execFileSync(icacls, [broad, "/grant:r", "*S-1-5-32-545:(OI)(CI)(M)"]);
  assert.throws(() => appendTrace(join(broad, "trace"), {}));
  assert.deepEqual(readdirSync(broad), []);

  const alias = join(root, "alias");
  symlinkSync(dir, alias, "junction");
  assert.throws(() => appendTrace(alias, {}));
  assert.deepEqual(readdirSync(dir), [file]);
});
