/**
 * Low-level HTTP for web_fetch: one request at a time over node:http(s), with
 *   - every resolved address checked at connect time (so a hostname can't be rebound to a
 *     private address between a check and the connection),
 *   - no automatic redirects (the caller decides),
 *   - a decompressed-size cap, a deadline and an abort signal.
 *
 * Search backends use the global fetch instead: they are endpoints the user configured.
 */

import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** Addresses that are not on the public internet (RFC 6890 and friends). */
const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NON_PUBLIC.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  NON_PUBLIC.addSubnet(net, prefix, "ipv6");
}

/** True for loopback, private, link-local, CGNAT, documentation, multicast and reserved addresses. */
/** The eight 16-bit groups of an IPv6 address (a trailing dotted IPv4 part is folded in). */
export function ipv6Groups(address: string): number[] | undefined {
  let text = address.toLowerCase().replace(/%.*$/, ""); // drop a zone id
  const v4 = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string | undefined) => (part ? part.split(":").map((g) => Number.parseInt(g, 16)) : []);
  const head = parse(halves[0]);
  const tail = parse(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...new Array<number>(Math.max(0, fill)).fill(0), ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined;
}

const v4Of = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/**
 * The IPv4 address an IPv6 address carries, for the forms that reach an IPv4 host:
 * IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), NAT64 well-known (64:ff9b::/96)
 * and 6to4 (2002::/16).
 */
export function embeddedIpv4(groups: number[]): string | undefined {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (zero4 && (g5 === 0xffff || g5 === 0)) return v4Of(g6, g7);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return v4Of(g6, g7);
  if (g0 === 0x2002) return v4Of(g1, g2);
  return undefined;
}

/** True for loopback, private, link-local, CGNAT, documentation, multicast and reserved addresses. */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return NON_PUBLIC.check(address, "ipv4");
  if (family === 6) {
    if (NON_PUBLIC.check(address, "ipv6")) return true;
    const groups = ipv6Groups(address);
    if (!groups) return true;
    const v4 = embeddedIpv4(groups);
    return v4 !== undefined && NON_PUBLIC.check(v4, "ipv4");
  }
  return true; // not an IP at all: refuse
}

export class FetchError extends Error {
  override name = "FetchError";
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A dns.lookup replacement that refuses non-public answers unless `allowPrivate`. */
export function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "");
      const list = addresses as LookupAddress[];
      const blocked = !allowPrivate && list.some((a) => isNonPublicAddress(a.address));
      if (blocked || list.length === 0) {
        const e = new FetchError(`${hostname} resolves to a non-public address; refusing to connect`);
        return callback(e as NodeJS.ErrnoException, "");
      }
      if (options.all) return callback(null, list);
      const first = list[0] as LookupAddress;
      callback(null, first.address, first.family);
    });
  };
}

export interface RawResponse {
  status: number;
  headers: IncomingMessage["headers"];
  /** Decompressed body, at most `maxBytes`. */
  body: Buffer;
  /** True when the body was cut at `maxBytes`. */
  truncated: boolean;
}

export interface RequestOptions {
  headers: Record<string, string>;
  maxBytes: number;
  allowPrivate: boolean;
  signal: AbortSignal;
  /** Skip reading the body (for redirects). */
  discardBody?: (status: number) => boolean;
}

/** One GET, no redirects followed. Rejects with FetchError for network and policy failures. */
export function getOnce(url: URL, opts: RequestOptions): Promise<RawResponse> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(new FetchError(`only http and https URLs can be fetched (got ${url.protocol})`));
  }
  if (url.username || url.password) {
    return Promise.reject(new FetchError("URLs with embedded credentials are not fetched"));
  }
  // Node skips `lookup` for IP literals, so check those here.
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal) && !opts.allowPrivate && isNonPublicAddress(literal)) {
    return Promise.reject(new FetchError(`${literal} is a non-public address; refusing to connect`));
  }
  if (opts.signal.aborted) return Promise.reject(abortError(opts.signal));

  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<RawResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener("abort", onAbort);
      fn();
    };
    const req = send(url, {
      method: "GET",
      headers: { ...opts.headers, "accept-encoding": "gzip, deflate, br" },
      lookup: guardedLookup(opts.allowPrivate) as never,
      agent: false,
    });
    const onAbort = () => {
      req.destroy();
      finish(() => reject(abortError(opts.signal)));
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => finish(() => reject(err instanceof FetchError ? err : new FetchError(netMessage(err)))));
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      if (opts.discardBody?.(status)) {
        res.resume();
        req.destroy();
        return finish(() => resolve({ status, headers: res.headers, body: Buffer.alloc(0), truncated: false }));
      }
      const stream = decoder(res);
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      stream.on("data", (chunk: Buffer) => {
        if (truncated) return;
        const room = opts.maxBytes - size;
        if (chunk.length >= room) {
          chunks.push(chunk.subarray(0, room));
          size += room;
          truncated = true;
          req.destroy();
          finish(() => resolve({ status, headers: res.headers, body: Buffer.concat(chunks), truncated }));
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      stream.on("end", () =>
        finish(() => resolve({ status, headers: res.headers, body: Buffer.concat(chunks), truncated })),
      );
      stream.on("error", (err) =>
        finish(() => reject(new FetchError(`could not read the response: ${(err as Error).message}`))),
      );
      res.on("aborted", () => finish(() => reject(new FetchError("the connection closed before the response ended"))));
    });
    req.end();
  });
}

function decoder(res: IncomingMessage): NodeJS.ReadableStream {
  const encoding = String(res.headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return res.pipe(createGunzip());
  if (encoding === "deflate") return res.pipe(createInflate());
  if (encoding === "br") return res.pipe(createBrotliDecompress());
  return res;
}

function abortError(signal: AbortSignal): FetchError {
  const reason = signal.reason;
  if (reason instanceof Error && reason.name === "TimeoutError") return new FetchError("timed out");
  return new FetchError("cancelled");
}

/** Error text without anything from a response body. */
function netMessage(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "the host name could not be resolved";
  if (code === "ECONNREFUSED") return "the connection was refused";
  if (code === "ECONNRESET") return "the connection was reset";
  if (code === "ETIMEDOUT") return "the connection timed out";
  if (code?.startsWith("ERR_TLS") || code?.includes("CERT")) return `TLS error (${code})`;
  return code ? `network error (${code})` : err.message;
}
