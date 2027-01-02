import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { appendWindowsTrace } from "./audit-windows.ts";

const filename = `${randomUUID()}.jsonl`;

/**
 * The commit a module was loaded from, if an installer put it in a directory named after the full hash.
 * Read it at load time: the installed link can move to another release while a session keeps running this one.
 */
export function releaseCommit(moduleUrl: string): string | undefined {
  try {
    const folders = dirname(realpathSync(fileURLToPath(moduleUrl))).split(sep);
    return folders.findLast((name) => /^[0-9a-f]{40}$/.test(name));
  } catch {
    return undefined;
  }
}

/** Follow neither an existing trace symlink nor an untrusted trace directory. */
export function appendTrace(dir: string, row: unknown, key?: string): void {
  const line = JSON.stringify({ version: 1, at: new Date().toISOString(), row });
  const escaped = key ? JSON.stringify(key).slice(1, -1) : undefined;
  const record = `${escaped ? line.replaceAll(escaped, "[redacted]") : line}\n`;
  if (process.platform === "win32") {
    appendWindowsTrace(resolve(dir), record);
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || folder.uid !== uid || (folder.mode & 0o077) !== 0) {
    throw new Error("unsafe auto-mode trace directory");
  }
  const fd = openSync(
    join(dir, filename),
    constants.O_NOFOLLOW | constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o077) !== 0) {
      throw new Error("unsafe auto-mode trace file");
    }
    appendFileSync(fd, record);
  } finally {
    closeSync(fd);
  }
}
