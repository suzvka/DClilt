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
`/songs/score`, `/songs/midi`, `/canvases`, `/editor/render`, `/editor/predict`,
`/config`, `/analyze`, `/preview`, `/dcsynth/voicebanks`, `/lexicon` and
`/capabilities`. The DSH host
serves the component itself at `/svs/web/svs-panel.js` and the prebuilt score
editor bundle at `/svs/web/score-editor.js`.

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
  predictDurations: async (body, { signal } = {}) => ({ durations }),
}
```

Every method may reject with an `Error`; its `message` is shown to the user.
`exportSong(id)` resolves to the song's Standard MIDI File bytes (a
`Uint8Array`); when a transport omits it the library hides the 导出 MIDI menu
item. Omitting `providerUsage` hides the quota meter; omitting `mediaUsage` or
`clearMediaCache` hides the cache usage summary or the 清理缓存 button.
Tokens never round-trip: `getConfig`/`saveConfig` return
`dcsynthTokenConfigured`, not the credential.

## Song row menu

Each song row is display-only; its `…` button opens a floating menu holding
**分句编辑**, **乐谱编辑** (when `scoreEditor` is available), **导出 MIDI**
(when the transport provides `exportSong`) and **删除曲目**. The menu closes
on outside click, list scroll, window resize, Escape (focus returns to the
trigger) or after choosing an item; Arrow Up/Down, Home and End move between
items.

## Score editor transport

When `capabilities.songEditor` carries `scoreEditor: true`,
**乐谱编辑** appears in every song row's `…` menu. Activating it replaces the
panel content with the score editor (there is no separate 乐谱工作台 tab).
`<svs-panel>` lazy-loads
`./score-editor.js` next to `svs-panel.js` and mounts `<svs-score-editor>` in a
persistent sibling container (never inside the subtree `_render()` replaces).
The editor's top bar carries a **返回曲库** button, and the loading/error status
bar offers the same action, so the library is always one click away.
`<svs-panel>` passes the editor an `onBack` callback and asks its
`confirmLeave()` dialog before discarding unsaved changes. The editor only
edits the single primary vocal track (`vt_main`) of a StudioDoc v2 document and
never touches DCsynth credentials.

| Method | Request | Response |
|---|---|---|
| `listCanvases()` | — | `{ canvases: [{ key, title, bpm, meter, language, noteCount, durationSec, lineCount, breaks, tags, savedSongId, sourceNoteOffset, updatedAt, error? }] }` sorted newest first; never includes `session`, `snapshots` or `score` |
| `getCanvas(key)` | opaque `key` | `{ canvas, score, updatedAt }` (404/`not-found` if absent) |
| `saveCanvas(key, patch)` | `{ score, expectedUpdatedAt, title?, language?, breaks? }` | `{ canvas, score, updatedAt }` |
| `saveSongScore(id, patch)` | `{ score, expectedUpdatedAt, title?, language? }` | `{ song }` (full `songView` with the new `updatedAt`) |
| `renderSegment(body, { signal }?)` | `{ segment, payload, config }` | `{ bytes: Uint8Array, offsetSec }` (built-in HTTP / AstrBot transports; `createEditorBackend` also accepts a bare `Uint8Array` meaning `offsetSec = 0`). WAV comes from `audio/wav` + `x-segment-offset-sec` header over HTTP or `base64` + `offsetSec` over the AstrBot bridge |
| `predictDurations(body, { signal }?)` | `{ segment, payload, config }` | `{ durations: number[] }` — seconds per flattened phoneme token (rests included), same order/length as `payload.syllables` |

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
  for lines that were already sung successfully, without persisting the copy;
  notes that already carry an explicit `syllable.phonemes` spec keep their own
  `pinyin` untouched. The workbench surfaces `pinyin` as the sung syllable and
  prefers a valid syllable over a Hanzi lyric. Opening and saving also give
  every syllable carrier a unique `groupId` (old scores reused per-line ids
  across sections, which omni-score would treat as melisma members) and close
  gaps inside a melisma group so no rest splits the group.
- **Phoneme scope**: `note.syllable` (`SyllableSpec`: explicit phonemes,
  `automation` and `user` duration layers) is domain data of the score editor
  (piano roll) and its dedicated support modules (`segment-render.js`,
  `lexicon.js`, `score-workspace.js`, the `/editor/render`, `/editor/predict`
  and `/lexicon` endpoints, and the provider's `phonemeState` / `predictDurations`
  transport). The line editor, `svs_sing` whole-song singing, agent tools and
  format import/export work on the syllable/lyric layer only and never read or
  build phoneme timelines. Non-editor StudioNote batch replacements through
  `core/document.js`'s `withStudioNotes` (line-editor `syllableEdits` and
  `languageEdits`, canvas `state.notes` writes) centrally strip a note's stored
  `syllable` spec when its `lyric`, `pinyin` or `language` changes. In the other
  direction, `svs_melody` requires `syllables` alongside the lyric lines and
  pre-writes explicit `syllable.phonemes` (from the voicebank lexicon) onto
  canvas carrier StudioNotes for the piano roll to consume; canvas singing and
  editing still read only lyrics/pinyin, and `canvasToSongRecord` preserves
  those phoneme specs when the canvas is saved to the library.
- **Segment render**: the server re-validates every request, maps each segment
  back to DCsynth wire notes (group carrier syllable, `-` for melisma tails,
  `SP`/`AP` for rests, per-note language overrides) and returns a WAV fitted to
  exactly `Math.round((endSec - startSec) * sampleRate)` samples. For the
  phoneme `state` path, `omni-score`'s `buildPhrasePhonemeLayout` pads a 0.1 s
  `SP` context at each non-rest phrase edge (`headPadSeconds`/`tailPadSeconds`,
  forwarded in `segment` and `payload`) and builds DS word groups whose phoneme
  durations sum to each word's note budget (leading consonants before the first
  beat, vowels on note starts). State-path renders keep the head pad in the
  waveform (it contains the first syllable's pre-beat consonants such as `x`),
  crop only the tail SP pad, and report `offsetSec = -headPadSeconds` so
  omni-score schedules them at `segment.startSec - headPadSeconds` (vowels land
  on note starts, `x` sounds before the beat); non-state `notes` renders remain
  body-only (`offsetSec = 0`). Predicted durations have their edge SP tokens
  trimmed so `durations` still matches the unpadded `payload.syllables` tokens.
  Phoneme-lane block positions (`views[].blocks`) and blank-click focus reset /
  right-edge `ew-resize` cursor come from `@yungui/omni-score` defaults without
  local overrides. The render
  config forwards the source's real `meter` (`canvas.meter`, or `song.meter` /
  `score.meter`, falling back to `[4, 4]`). `signal` is honoured: the HTTP
  transport passes it to `fetch`; the AstrBot page bridge rejects immediately on
  abort (the stateless `svs-api.mjs` bridge bounds one render to 100 s, below
  the Python plugin's 120 s wait, and maps the timeout to `upstream`).
- **Automatic duration prediction**: the editor auto-predicts every segment
  whose syllables resolve to real `lang/name` phoneme tokens but have no valid
  edit layer (`syllable.automation` matching the current token/language
  signature). The prediction is written through omni-score's
  `predictPhonemes` → `applyAutomationDurations`, so it lives entirely in
  omni-score's three-layer structure: the raw layer (20% rule) stays derived
  and is never stored, prediction fills the edit layer (which feeds
  `payload.effective` → DCsynth `phonemeDurations` on render), and the user
  layer (`syllable.user` boundary drags) is never overwritten by a re-prediction.
  Auto prediction is skipped for read-only visitors, when the provider is not
  usable, or when syllables are only single legacy tokens (degraded lexicon);
  it debounces 400 ms, avoids retrying the same pending set in one session
  (undo does not loop), and the piano-roll context menu's 音素时长预测 stays
  available for manual re-runs. Server-side, `predictDurations` builds the same
  gap-free `phonemeState` as a render minus `phonemeDurations`, calls the
  provider's `predictDurations` (DCsynth `POST /v1/{engine}`, `op: "duration"`,
  strict score-facts schema) and validates the returned length/values.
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
  AstrBot WebUI like `songs` / `song`; `score.save`, `canvas.save`,
  `segment.render` and `segment.predict` require a logged-in user (or
  `allow_writes`).
- **Leaving with unsaved changes**: the editor draws its own in-element
  dialog (放弃更改并切换 / 先保存再切换 / 取消); `window.confirm` is never used
  because sandboxed AstrBot iframes ignore it. `<svs-panel>` calls
  `hasUnsavedChanges()` / `confirmLeave()` on the element before returning to
  the library or switching pages.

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

## Sizing

`:host` and `.svs-panel` stretch to the height of their parent when it has a
definite height: the library song list grows to fill the remaining panel
instead of capping at a fixed height, and the score editor fills the panel
while it is open. Hosts without a fixed height (for example a settings section
that flows with the page) fall back to content height. The AstrBot view page
and `demo.html` make their own container full-height/full-width so the panel
has room to breathe.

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
| Phrase boundaries | Open **晚风与星辰** via its `…` menu → 分句编辑. The four six-note phrases have gaps of 1, 2 and 1 beats. A threshold of 1 beat gives four phrases, 1.5 gives two and 3 gives one. Merge phrase 2 into phrase 1 and undo. Verify the first phrase has one hint and the second has two again. |
| Missing lyrics | Open **潮汐练习曲** via its `…` menu → 分句编辑, add syllables and an annotation, save and reopen from the row's `…` menu. Check that the new text and phrase assignments persist until reload. |
| Import | Select a test `.mid` or `.midi` file. The mock ignores file contents and always offers a lead with lyrics and a lower harmony without lyrics. Choose a track, change the transposition or boundaries, save and reopen. The new song appears first. This exercises the UI without testing MIDI parsing. |
| Row menu | Press a song row's `…` button: the floating menu lists 分句编辑, 乐谱编辑, 导出 MIDI and 删除曲目. Press Escape or click outside to close it; check that the row itself has no separate action buttons. |
| Configuration | Select a sample voicebank and save. Try setting and clearing a dummy token. Check that the debug list shows only `saveConfig` for each settings write. |
| Empty state | Delete the sample songs, then reload to restore the fixtures. |
| Score editor | Choose a song row's `…` menu → **乐谱编辑** (there is no separate 乐谱工作台 tab). In the sidebar switch between 曲库曲目 and 会话画布 (use 刷新 after background edits), search both lists, and open a canvas draft. Draw/move/resize notes, edit the lyric / pinyin override fields (1 syllable per note), merge/split melisma groups, change BPM and 默认语言, then press 播放 to hear sine-wave segments synthesized on demand. Save, reopen and check the result survives. Press **返回曲库** in the editor's top bar to go back to the library; with unsaved edits the 3-way dialog (放弃 / 先保存 / 取消) appears. To exercise a conflict, edit a song title, then in DevTools run `document.getElementById('panel')._studioEl` … or modify the fixture's `updatedAt` via the debug console and save; the conflict bar offers 下载当前 `.osr` 备份 and 加载最新版. Switch documents with unsaved changes to see the in-element 3-way dialog. Check both light and dark themes, the 390 px width, and that the library list fills the preview height. |
