# web

Two tools for Pi: `web_search`, backed by your own [SearXNG](https://docs.searxng.org/) instance
or the [Brave Search API](https://brave.com/search/api/), and `web_fetch`, which reads a URL and
returns it as Markdown. They do roughly what Claude Code's WebSearch and WebFetch do, without
depending on a model vendor's server-side search.

```bash
pi install git:github.com/jedwards1230/pi-extensions@vX.Y.Z
export PI_WEB_SEARXNG_URL=https://search.example.com     # and/or:
export PI_WEB_BRAVE_API_KEY=...                          # Brave Search API key
pi -p "What changed in the latest Node.js release? Cite sources."
```

## Tools

### `web_search`

| Parameter        | Type                                 | Meaning                                                        |
| ---------------- | ------------------------------------ | -------------------------------------------------------------- |
| `query`          | string                               | The search query.                                              |
| `count`          | integer, 1 to `maxResults`           | Results to return. Default `maxResults`.                       |
| `allowedDomains` | string[]                             | Only return results from these domains (subdomains included).  |
| `blockedDomains` | string[]                             | Never return results from these domains.                       |
| `recency`        | `day` \| `week` \| `month` \| `year` | Only recent results (SearXNG `time_range`, Brave `freshness`). |

It returns a numbered list of titles, URLs, snippets and, when the backend knows it, the
publication date. Domain filters are applied to the results; a single allowed domain is also
sent to the backend as a `site:` operator to narrow the search. Blocked domains are never sent as
`-site:` (many SearXNG engines return nothing for it), only filtered locally, and the result says
how many results the filters removed. Duplicates are dropped, comparing URLs without the fragment,
a leading `www.`, a trailing slash, or click-tracking parameters (`utm_*`, `gclid`, `fbclid` and
similar), as are non-http(s) results.

Backends are tried in `backends` order, skipping any that are not configured. If one fails (HTTP
error, timeout, bad response) or, with `fallbackOnEmpty`, returns no usable results (an engine may
not support a filter or the recency), the next is used and the result says so. The tool is
registered only when at least one backend is configured.

### `web_fetch`

| Parameter  | Type                                                             | Meaning                                             |
| ---------- | ---------------------------------------------------------------- | --------------------------------------------------- |
| `url`      | string                                                           | Absolute `http(s)` URL.                             |
| `offset`   | integer, default 0                                               | Character offset into the page text, for paging.    |
| `maxChars` | integer, 100 (or less, if `fetchMaxChars` is) to `fetchMaxChars` | Characters in this window. Default `fetchMaxChars`. |

It returns the final URL, title, content type and up to `fetchMaxChars` characters of text, and
names the next `offset` when there is more. Fetched pages are cached for `fetchCacheTtlMs`, so
paging does not refetch.

- **HTML** is converted to Markdown: headings, paragraphs, links (made absolute), lists, code
  blocks, blockquotes, tables and images with alt text. It reads the page's `<main>`, else its
  longest `<article>`, else `<body>`, and drops scripts, styles, forms, hidden elements, and
  navigation chrome (`<nav>`, `<aside>`, navigation ARIA roles, page-level header and footer,
  and elements whose class or id marks them as a sidebar, dropdown, breadcrumb, skip link or
  cookie banner). Pages that render their content with JavaScript come back mostly empty.
- **Text** (`text/*`, JSON, XML, YAML and similar) is returned as-is.
- **Anything else** (PDF, images, archives) is refused with its content type.

The response is decoded using the charset it declares (UTF-8 otherwise) and decompressed (gzip,
deflate, brotli).

## What it contacts

| Request                                   | When                               | Sends                                                                                         |
| ----------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET {searxngUrl}/search?format=json&q=…` | `web_search`, when SearXNG is used | The query. No credentials.                                                                    |
| `GET {braveBaseUrl}/web/search?q=…`       | `web_search`, when Brave is used   | The query, and the key in `X-Subscription-Token`.                                             |
| `GET {url}`                               | `web_fetch`                        | The configured `User-Agent` and an `Accept` header. Nothing else: no cookies, no credentials. |

Nothing is contacted at startup, and both tools refuse to run when `PI_OFFLINE` is set.

`web_fetch` necessarily reaches URLs the model chooses, which is the point of the tool. To keep
that from becoming a way into your own network, it:

- **refuses non-public addresses** (loopback, RFC 1918, link-local including cloud metadata
  `169.254.169.254`, CGNAT, multicast, reserved, their IPv6 equivalents, and IPv6 addresses
  that embed one of them: IPv4-mapped, IPv4-compatible, NAT64 `64:ff9b::/96` and 6to4
  `2002::/16`) unless `fetchAllowPrivate` is on. Every address a host name resolves to is checked when the
  connection is made, so a name cannot be re-pointed at a private address after a check;
- **follows redirects only within the same host** (a leading `www.` may differ), up to
  `fetchMaxRedirects`. A redirect to another host is returned to the model as a message naming
  the new URL, so fetching it is a separate, visible tool call;
- honors `fetchAllowedDomains` / `fetchBlockedDomains` on the first request and every redirect;
- only fetches `http` and `https`, never URLs with embedded credentials, and stops reading at
  `fetchMaxBytes`.

The search backends are endpoints you configured, so they are reached as configured (including
private addresses) with redirects refused.

Keys and response bodies are never logged, stored, or put in error messages. The extension runs no
child processes and has no dependencies beyond Pi.

**Proxies.** `web_fetch` connects directly and does not use `HTTP_PROXY` / `HTTPS_PROXY`. The
search backends use Node's `fetch`, which follows those variables only when Node's
`NODE_USE_ENV_PROXY=1` is set.

## Settings

Set each value as an environment variable, or in a `web` object in the global
`~/.pi/agent/settings.json` (`$PI_CODING_AGENT_DIR/settings.json` if set). An environment variable
that is set and non-empty wins over the settings file. Project settings (`.pi/settings.json`) are
not read. Lists are arrays in the settings file and comma-separated in environment variables.

| Setting               | Env var                        | Default                                      | Meaning                                                                                                  |
| --------------------- | ------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `searxngUrl`          | `PI_WEB_SEARXNG_URL`           | (none: SearXNG off)                          | Root URL of a SearXNG instance. Its `settings.yml` must list `json` under `search.formats`.              |
| `braveApiKeyEnv`      | `PI_WEB_BRAVE_API_KEY_ENV`     | `PI_WEB_BRAVE_API_KEY`                       | Name of the environment variable holding the Brave Search API key. Unset or empty: Brave is off.         |
| `braveApiKeyFile`     | `PI_WEB_BRAVE_API_KEY_FILE`    | (none)                                       | File whose trimmed contents are the Brave key, used when the env var is unset. Read on each search.      |
| `braveBaseUrl`        | `PI_WEB_BRAVE_BASE_URL`        | `https://api.search.brave.com/res/v1`        | Brave Search API base URL. Contacted only when a Brave key is configured.                                |
| `backends`            | `PI_WEB_BACKENDS`              | `searxng,brave`                              | Order in which configured backends are tried.                                                            |
| `fallbackOnEmpty`     | `PI_WEB_FALLBACK_ON_EMPTY`     | `true`                                       | When a backend returns no usable results, try the next configured backend.                               |
| `maxResults`          | `PI_WEB_MAX_RESULTS`           | `10`                                         | Default and maximum results per search.                                                                  |
| `searchTimeoutMs`     | `PI_WEB_SEARCH_TIMEOUT_MS`     | `10000`                                      | Timeout for one backend request.                                                                         |
| `search`              | `PI_WEB_SEARCH`                | `true`                                       | Register `web_search` (when a backend is configured). `true`/`false`/`1`/`0`.                            |
| `fetch`               | `PI_WEB_FETCH`                 | `true`                                       | Register `web_fetch`.                                                                                    |
| `fetchTimeoutMs`      | `PI_WEB_FETCH_TIMEOUT_MS`      | `20000`                                      | Timeout for one fetch, redirects included.                                                               |
| `fetchMaxBytes`       | `PI_WEB_FETCH_MAX_BYTES`       | `5242880` (5 MiB)                            | Largest decompressed body read; longer pages are cut and the result says so.                             |
| `fetchMaxChars`       | `PI_WEB_FETCH_MAX_CHARS`       | `40000`                                      | Characters of text returned per call: the default and the maximum for `web_fetch`'s `maxChars`.          |
| `fetchCacheTtlMs`     | `PI_WEB_FETCH_CACHE_TTL_MS`    | `900000` (15 min)                            | How long a fetched page is reused (in memory, per Pi process, at most 50 pages). `0` disables the cache. |
| `fetchMaxRedirects`   | `PI_WEB_FETCH_MAX_REDIRECTS`   | `5`                                          | Same-host redirects followed. `0` follows none.                                                          |
| `fetchAllowPrivate`   | `PI_WEB_FETCH_ALLOW_PRIVATE`   | `false`                                      | Let `web_fetch` reach non-public addresses (see above).                                                  |
| `fetchUserAgent`      | `PI_WEB_FETCH_USER_AGENT`      | `Mozilla/5.0 (compatible; pi-web-extension)` | `User-Agent` sent by `web_fetch`.                                                                        |
| `fetchAllowedDomains` | `PI_WEB_FETCH_ALLOWED_DOMAINS` | (none: any)                                  | When set, `web_fetch` only fetches these domains and their subdomains.                                   |
| `fetchBlockedDomains` | `PI_WEB_FETCH_BLOCKED_DOMAINS` | (none)                                       | `web_fetch` never fetches these domains or their subdomains.                                             |

Invalid settings fail the extension's load with a message naming the setting, and no tools are
registered.

Example `~/.pi/agent/settings.json`:

```json
{
  "packages": ["git:github.com/jedwards1230/pi-extensions@vX.Y.Z"],
  "web": {
    "searxngUrl": "https://search.example.com",
    "braveApiKeyFile": "/home/me/.config/brave-search/key",
    "fetchBlockedDomains": ["tracker.example.net"]
  }
}
```

## Data it stores

Nothing on disk. Fetched page text is kept in memory for `fetchCacheTtlMs` and discarded when Pi
exits.
