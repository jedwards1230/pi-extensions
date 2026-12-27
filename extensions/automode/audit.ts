import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

const filename = `${randomUUID()}.jsonl`;

/** Follow neither an existing trace symlink nor an untrusted trace directory. */
export function appendTrace(dir: string, row: unknown, key?: string): void {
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
    const line = JSON.stringify({ version: 1, at: new Date().toISOString(), row });
    const escaped = key ? JSON.stringify(key).slice(1, -1) : undefined;
    appendFileSync(fd, `${escaped ? line.replaceAll(escaped, "[redacted]") : line}\n`);
  } finally {
    closeSync(fd);
  }
}
