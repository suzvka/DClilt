# `web/svs-panel.js`

The dsh-svs panel as one dependency-free custom element. It renders the song
library, the line/lyric editor and the synth settings, and talks to a host
through a small transport. It contains no framework and no build step: serve
the file and load it as a module.

```html
<script type="module" src="/svs/web/svs-panel.js"></script>
<svs-panel api-base="/svs/api"></svs-panel>
```

`api-base` uses the HTTP shape served by the dsh adapter: `/songs`, `/config`,
`/analyze`, `/preview`, `/dcsynth/voicebanks` and `/capabilities`. The DSH host
serves the component itself at `/svs/web/svs-panel.js`.

A base with different routes supplies a transport instead of an `api-base`:

```js
const panel = document.querySelector('svs-panel')
panel.transport = {
  capabilities: async () => caps,
  listSongs: async () => ({ songs }),
  getSong: async (id) => ({ song }),
  analyze: async (file, name) => analysis,
  preview: async (body) => preview,
  createSong: async (body) => ({ song }),
  updateSong: async (id, patch) => ({ song }),
  deleteSong: async (id) => ({ removed }),
  getConfig: async () => config,
  saveConfig: async (patch) => config,
  listVoicebanks: async () => ({ voicebanks }),
}
```

Every method may reject with an `Error`; its `message` is shown to the user.
Tokens never round-trip: `getConfig`/`saveConfig` return
`dcsynthTokenConfigured`, not the credential.

## The patch it sends

`updateSong(id, patch)` receives exactly the core document edit:

```js
{
  expectedUpdatedAt,            // optimistic concurrency
  breaks: [4, 8],               // 0-based note indices that start a line
  syllableEdits: [{ index, syllable }],
  title,                        // only when changed
  intro,                        // only when changed
  annotations: [{ id, line, kind, text }],  // only when changed; complete list
}
```

`annotations` are one-line hints attached to a 1-based line. `kind` is `sing`,
`section` or `general`. The panel generates ids for new hints and drops blank
ones before sending; moving a break remaps a hint to the new line containing
the first note of its old line, matching the core edit.

## Theming

The shadow root reads `--svs-*`, which default to the DSH design tokens:

| Property | Default |
|---|---|
| `--svs-fg` | `--dsw-alias-label-primary`, then `#1f2328` |
| `--svs-muted` | `--dsw-alias-label-secondary`, then `#6b7280` |
| `--svs-layer` | `--dsw-alias-bg-layer-1`, then `#ffffff` |
| `--svs-layer2` | `--dsw-alias-bg-layer-2`, then `#f6f7f9` |
| `--svs-border` | `--dsw-alias-border-l1`, then `#d0d7de` |

Set them on the element (or an ancestor) to match another host's theme.

## AstrBot reference host

`adapters/astrbot/views/library/` is the non-HTTP reference: it waits for
`window.AstrBotPluginView`, builds a transport over `apiPost('rpc', …)` and
`upload('analyze', file)`, and maps the dashboard theme onto `--svs-*`. The
Python plugin forwards those calls to `bin/svs-api.mjs`; see
[`adapters/astrbot/README.md`](../adapters/astrbot/README.md).

## Development

```sh
node tools/serve-web.mjs          # demo at http://127.0.0.1:4310/
node tools/panel-check.mjs        # drive the element with happy-dom
```

`demo.html` uses an in-memory transport; it never touches a library.
