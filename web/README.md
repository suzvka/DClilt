# `web/svs-panel.js`

The dclilt panel as one dependency-free custom element. It renders the song
library, the line/lyric editor and the synth settings, and talks to a host
through a small transport. It contains no framework and no build step: serve
the file and load it as a module.

```html
<script type="module" src="/svs/web/svs-panel.js"></script>
<svs-panel api-base="/svs/api"></svs-panel>
```

`api-base` uses the HTTP shape served by the dsh adapter: `/songs`,
`/songs/score`, `/songs/midi`, `/canvases`, `/editor/render`, `/config`,
`/analyze`, `/preview`, `/dcsynth/voicebanks` and `/capabilities`. The DSH host
serves the component itself at `/svs/web/svs-panel.js` and the prebuilt piano
workbench bundle at `/svs/web/score-editor.js`.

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
  exportSong: async (id) => midiBytes,
  getConfig: async () => config,
  saveConfig: async (patch) => config,
  listVoicebanks: async () => ({ voicebanks }),
  providerUsage: async (providerId) => usage,
  mediaUsage: async () => ({ count, bytes }),
  clearMediaCache: async () => ({ removed, freedBytes }),
  // Piano workbench (additive; omit any to hide/disable the matching feature)
  listCanvases: async () => ({ canvases }),
  getCanvas: async (key) => ({ canvas, score, updatedAt }),
  saveCanvas: async (key, patch) => ({ canvas, score, updatedAt }),
  saveSongScore: async (id, patch) => ({ song }),
  renderSegment: async (body, { signal } = {}) => wavBytes,
}
```

Every method may reject with an `Error`; its `message` is shown to the user.
`exportSong(id)` resolves to the song's Standard MIDI File bytes (a
`Uint8Array`); when a transport omits it the library hides the 导出 MIDI action.
Omitting `providerUsage` hides the quota meter; omitting `mediaUsage` or
`clearMediaCache` hides the cache usage summary or the 清理缓存 button.
Tokens never round-trip: `getConfig`/`saveConfig` return
`dcsynthTokenConfigured`, not the credential.

## Piano workbench transport

When `capabilities.songEditor` carries `scoreEditor: true`, `<svs-panel>` shows
a **乐谱工作台** tab and a **钢琴窗** action on every song row. It lazy-loads
`./score-editor.js` next to `svs-panel.js` and mounts `<svs-score-editor>` in a
persistent sibling container (never inside the subtree `_render()` replaces).
The workbench only edits the single primary vocal track (`vt_main`) of a
StudioDoc v2 document and never touches DCsynth credentials.

| Method | Request | Response |
|---|---|---|
| `listCanvases()` | — | `{ canvases: [{ key, title, bpm, meter, language, noteCount, durationSec, lineCount, breaks, tags, savedSongId, sourceNoteOffset, updatedAt, error? }] }` sorted newest first; never includes `session`, `snapshots` or `score` |
| `getCanvas(key)` | opaque `key` | `{ canvas, score, updatedAt }` (404/`not-found` if absent) |
| `saveCanvas(key, patch)` | `{ score, expectedUpdatedAt, title?, language?, breaks? }` | `{ canvas, score, updatedAt }` |
| `saveSongScore(id, patch)` | `{ score, expectedUpdatedAt, title?, language? }` | `{ song }` (full `songView` with the new `updatedAt`) |
| `renderSegment(body, { signal }?)` | `{ segment, payload, config }` | WAV bytes as `Uint8Array` (`audio/wav` over HTTP, base64 over the AstrBot bridge) |

- **Canvas `key` vs `session`**: the canvas directory stores `<key>.json` and
  `<key>.osr`, where `key = sessionKey(session)` (a hash). The workbench only
  ever uses the opaque `key`; it never sees or sends raw session ids.
- **Optimistic concurrency**: `saveCanvas` / `saveSongScore` require a non-empty
  `expectedUpdatedAt`. A stale value must fail with `status: 409` and/or
  `code: 'conflict'` (plus `currentUpdatedAt`); the workbench shows a conflict
  bar offering 加载最新版 and 下载当前 `.osr` 备份 instead of retrying blindly.
- **Direct `.osr` save**: the workbench sends `score` directly as a normalized
  single-track StudioDoc v2 — it must never be round-tripped through legacy
  `beatNotes`/`withMergedCanvasNotes` helpers (which would clobber note ids and
  extension fields). `breaks` / `tags` / `annotations` are remapped server-side
  by surviving note ids unless explicit `breaks` are supplied.
- **Confirmed syllables on open**: `getSong` (HTTP `/songs?id=` and the AstrBot
  `song` op) fills each note's `pinyin` from the confirmed line cache (sidecar)
  for lines that were already sung successfully, without persisting the copy.
  The workbench surfaces `pinyin` as the sung syllable and prefers a valid
  syllable over a Hanzi lyric. Opening and saving also give every syllable
  carrier a unique `groupId` (old scores reused per-line ids across sections,
  which omni-score would treat as melisma members) and close gaps inside a
  melisma group so no rest splits the group.
- **Segment render**: the server re-validates every request, maps each segment
  back to DCsynth wire notes (group carrier syllable, `-` for melisma tails,
  `SP`/`AP` for rests, per-note language overrides) and returns a WAV fitted to
  exactly `Math.round((endSec - startSec) * sampleRate)` samples. The render
  config forwards the source's real `meter` (`canvas.meter`, or `song.meter` /
  `score.meter`, falling back to `[4, 4]`). `signal` is honoured: the HTTP
  transport passes it to `fetch`; the AstrBot page bridge rejects immediately on
  abort (the stateless `svs-api.mjs` bridge bounds one render to 100 s, below
  the Python plugin's 120 s wait, and maps the timeout to `upstream`).
- **Language and title preservation**: `language` is only sent to
  `saveSongScore` / `saveCanvas` when the user actually changed it; any valid
  language code stored on the source (`ja`, `zh-cn`, …) is kept as-is instead of
  being collapsed to `zh`, and unknown codes are appended to the dropdown as
  `原语言 (code)`.
- **Read-only hosts**: when `writable` is false the workbench disables editing
  tools, MIDI import and playback (a click on 播放 reports that synthesis is
  unavailable), overlays the piano roll so notes cannot be edited locally, and
  leaves `.mid` / `.osr` export available. The editor also suspends automatic
  segment prewarming so a read-only visitor never triggers rejected renders.
- **AstrBot access**: `canvases` / `canvas.get` are public read-only in the
  AstrBot WebUI like `songs` / `song`; `score.save`, `canvas.save` and
  `segment.render` require a logged-in user (or `allow_writes`).
- **Leaving with unsaved changes**: the workbench draws its own in-element
  dialog (放弃更改并切换 / 先保存再切换 / 取消); `window.confirm` is never used
  because sandboxed AstrBot iframes ignore it. `<svs-panel>` calls
  `hasUnsavedChanges()` / `confirmLeave()` on the element before switching tabs.

## The patch it sends

`updateSong(id, patch)` receives exactly the core document edit:

```js
{
  expectedUpdatedAt,            // optimistic concurrency
  breaks: [4, 8],               // 0-based note indices that start a line
  syllableEdits: [{ index, syllable }],
  language,                     // song default language, only when changed
  languageEdits: [{ index, language }],  // sparse note overrides; "" clears; only when changed
  tempo,                        // BPM, only when changed
  title,                        // only when changed
  intro,                        // only when changed
  annotations: [{ id, line, kind, text }],  // only when changed; complete list
}
```

`annotations` are one-line hints attached to a 1-based line. `kind` is `sing`,
`section` or `general`; the panel edits the text and saves new hints as `sing`.
The panel generates ids for new hints and drops blank ones before sending;
moving a break remaps a hint to the new line containing the first note of its
old line, matching the core edit. New imports start as one line — the toolbar's
**按静音自动分句** button applies a silence threshold explicitly, while
**整篇填词** fills every note at once and **调整 BPM** edits the tempo.

The song language (default `zh`) and per-line language choices are saved through
`language` / `languageEdits`; `capabilities.songEditor.languages` must be `true`
before those controls persist. The editor splits lyrics by each line's language
and the settings voicebank card reports the languages from `listVoicebanks`
(`singingLanguages`, `defaultLanguage`, `lexiconLanguages`).

## Theming

The shadow root reads `--svs-*`, which default to the DSH design tokens:

| Property | Default |
|---|---|
| `--svs-fg` | `--dsw-alias-label-primary`, then `#1f2328` |
| `--svs-muted` | `--dsw-alias-label-secondary`, then `#6b7280` |
| `--svs-layer` | `--dsw-alias-bg-layer-1`, then `#ffffff` |
| `--svs-layer2` | `--dsw-alias-bg-layer-2`, then `#f6f7f9` |
| `--svs-border` | `--dsw-alias-border-l1`, then `#d0d7de` |

Set `--svs-*` on the element itself to override its `:host` defaults. When a
host sets none of them, the `:host` defaults switch to dark values under
`prefers-color-scheme: dark`, so the panel adapts without host variables. The
demo maps colors from the page onto the element and changes `color-scheme` for
native controls. Its width selector constrains the panel container while
leaving the browser viewport unchanged.

## AstrBot reference host

`adapters/astrbot/views/library/` is the non-HTTP reference: it waits for
`window.AstrBotPluginView`, builds a transport over `apiPost('rpc', …)` and
`upload('analyze', file)`, and maps the dashboard theme onto `--svs-*`. The
Python plugin forwards those calls to `bin/svs-api.mjs`; see
[`adapters/astrbot/README.md`](../adapters/astrbot/README.md).

## Development

```sh
npm run build:web                 # bundle web/editor-src/ -> web/score-editor.js
node tools/serve-web.mjs          # demo at http://127.0.0.1:4310/
node tools/panel-check.mjs <dir>  # drive the element with happy-dom
```

`web/score-editor.js` is generated from `web/editor-src/` (React 19, Konva,
`@yungui/omni-score/react` and `omni-score/style.css` bundled into one ESM file).
It is committed so both npm and the AstrBot plugin zip ship a ready-to-serve
bundle without running npm at install time. Re-run `npm run build:web` after
changing anything under `web/editor-src/`.

### Local preview

[`demo.html`](./demo.html) keeps its library and settings in memory. Reload to
reset all changes. It does not contact DCsynth or a host API. Use dummy text
only in the token field. The mock stores only the configured flag for the
credential. Expand **调试** below the panel to see up to 12 recent operations
without file names, request bodies or configuration values.

| Check | Steps and expected result |
|---|---|
| Theme and width | Switch **外观** between 跟随系统, light and dark. The choice is remembered across reloads. Under **面板**, try wide, 390 and 320 px. Widths are maximum content widths. Switching either control keeps the current draft open. Check the long title beginning with 末班列车 and its long first phrase. |
| Phrase boundaries | Open **晚风与星辰**. The four six-note phrases have gaps of 1, 2 and 1 beats. A threshold of 1 beat gives four phrases, 1.5 gives two and 3 gives one. Merge phrase 2 into phrase 1 and undo. Verify the first phrase has one hint and the second has two again. |
| Missing lyrics | Open **潮汐练习曲**, add syllables and an annotation, save and reopen. Check that the new text and phrase assignments persist until reload. |
| Import | Select a test `.mid` or `.midi` file. The mock ignores file contents and always offers a lead with lyrics and a lower harmony without lyrics. Choose a track, change the transposition or boundaries, save and reopen. The new song appears first. This exercises the UI without testing MIDI parsing. |
| Configuration | Select a sample voicebank and save. Try setting and clearing a dummy token. Check that the debug list shows only `saveConfig` for each settings write. |
| Empty state | Delete the sample songs, then reload to restore the fixtures. |
| Piano workbench | Open the **乐谱工作台** tab or a song row's **钢琴窗** button. In the sidebar switch between 曲库曲目 and 会话画布 (use 刷新 after background edits), search both lists, and open a canvas draft. Draw/move/resize notes, edit the lyric / pinyin override fields (1 syllable per note), merge/split melisma groups, change BPM and 默认语言, then press 播放 to hear sine-wave segments synthesized on demand. Save, reopen and check the result survives. To exercise a conflict, edit a song title, then in DevTools run `document.getElementById('panel')._studioEl` … or modify the fixture's `updatedAt` via the debug console and save; the conflict bar offers 下载当前 `.osr` 备份 and 加载最新版. Switch documents with unsaved changes to see the in-element 3-way dialog (放弃 / 先保存 / 取消). Check both light and dark themes and the 390 px width. |
