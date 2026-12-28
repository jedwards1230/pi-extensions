# pi-extensions

Extensions for the [Pi coding agent](https://pi.dev), one directory per extension under
[`extensions/`](extensions/). The whole repo installs as one Pi package.

| Extension                                 | What it does                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [`ask`](extensions/ask/README.md)         | `ask`: multiple-choice questions for the user, in the terminal and over RPC.                                              |
| [`litellm`](extensions/litellm/README.md) | A `litellm` provider that discovers the models your LiteLLM proxy key can use, with metadata, and keeps the list current. |
| [`web`](extensions/web/README.md)         | `web_search` (your SearXNG, or the Brave Search API) and `web_fetch` (a URL as Markdown) tools.                           |

Each extension's `README.md` describes what it does, what it contacts, and its settings.

The [omp auto-mode extension](extensions/automode/README.md) is loaded separately by Oh My Pi;
it is not part of Pi's package glob.

## Install

Pin a release tag (see [Releases](https://github.com/jedwards1230/pi-extensions/releases)):

```bash
pi install git:github.com/jedwards1230/pi-extensions@vX.Y.Z
```

That loads every extension in the repo. To load only some, edit the entry Pi wrote to
`~/.pi/agent/settings.json` into the object form and list the ones you want:

```json
{
  "packages": [
    {
      "source": "git:github.com/jedwards1230/pi-extensions@vX.Y.Z",
      "extensions": ["extensions/litellm/index.ts"]
    }
  ]
}
```

The repo is public, so installing needs `git` and HTTPS access to github.com, but no GitHub
credentials. A tag is pinned: Pi does not move it on `pi update`; change the tag to upgrade. Try
an extension for one run without installing it with
`pi -e git:github.com/jedwards1230/pi-extensions@vX.Y.Z`.

Extensions use no runtime dependencies beyond the packages Pi provides, and are tested against
the Pi version pinned in [`package.json`](package.json) (`devDependencies`).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the toolchain, checks, and PR flow, and
[AGENTS.md](AGENTS.md) for the invariants and traps in this repo.

## License

[MIT](LICENSE)
