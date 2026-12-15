# dsh-svs

Singing (SVS) for chat agents: learn a score file into a local song library once, then let the agent inspect,
edit and sing it from any conversation.

The package is **core + adapters**. `core/` is host-neutral — it owns the contracts, the library, the score math,
the document edit (breaks, per-note lyrics, title, intro), the settings and credential file, the render jobs and
the tool catalog. Everything that knows about a particular bot base lives in an adapter file; DeepSeek Harness is
one of them (`index.js` + `client.js`), not a dependency of the core. AstrBot is the other
(`adapters/astrbot/`, a Python plugin): same catalog, blocking calls, audio delivered through the chat platform.

A panel is a *renderer* over core: the DSH page draws the editor and sends one patch, and `core/editing.js` applies
it. No adapter owns an editing rule, and no adapter writes an HTTP response from inside `core/`.

## Adapter surface

A base provides four things and inherits the whole product:

```js
import { createSvs, editSong } from 'dsh-svs/core'

const svs = createSvs({
  dataDir: '/var/lib/mybot/svs',                  // where the library lives (default: $SVS_HOME, $DSH_HOME/svs, ~/.svs)
  mediaUrl: (name) => `https://bot.example/svs/media/${name}`,  // omit when the base uploads files itself
  effect: (fn) => myLifecycle.track(fn),          // default: run now, keep the disposer
})

for (const tool of svs.tools) myBase.registerTool(tool)   // name/description/JSON-Schema/execute/render
await svs.invoke('svs_sing', { songId }, { signal })        // sings the stored lyrics of a library song
await svs.invoke('svs_sing_score', { notes, bpm: 120 }, { signal })  // sings a score given in full

// A panel (or a CLI) edits the document through the same function:
editSong(id, { expectedUpdatedAt, breaks, syllableEdits, title, intro, annotations })
```

Each catalog entry is plain data plus `execute(args, context)` and `render(value)`. Nothing in `core/` imports a
tool SDK, a web framework or a chat client, so a new base is a file like `index.js`, not a fork.

The document edit and the settings file report failures with a transport-neutral `code` — `invalid`, `not-found`,
`conflict`, `too-large`, `upstream`. The adapter maps a code onto its own failure shape (`index.js` becomes HTTP
400/404/409/…), which is why `core/settings.js` and `core/editing.js` never write a response.

### One tool, many verbs

The library is exposed as a command line rather than a dozen typed tools. `svs help` prints the whole grammar, so
the model discovers operations instead of matching schemas.

| Tool | Purpose |
|---|---|
| `svs` | the song library: list / show / rename / intro / copy / breaks / delete, lyrics and notes by line, line annotations |
| `svs_edit` | build a variant from operations over line ranges |
| `svs_sing` | render a song or variant from its stored lyrics (hanzi → pinyin included), with an optional per-line syllable override |
| `svs_sing_score` | render a score given directly as notes + syllables — no song id, nothing stored |

```
svs caps
svs song list [--limit N] [--json]
svs song show <id> [--json]
svs song rename <id> <new title>
svs song intro <id> [<intro>]
svs song copy <id> [--title <title>]
svs song breaks <id> [<note>,...] [--gap <beats> | --none] [--dry-run] [--json]
svs song retime <id>              # re-reads the tempo of the stored score
svs song delete <id> --yes
svs lyrics show <id> [--lines 1,3-5] [--json]
svs lyrics update <id>            # reads # START_UPDATE blocks on stdin
svs notes show <id> [--lines 1,3-5] [--json]
svs annotations show <id> [--lines 1,3-5] [--json]
svs annotations add <id> --line <n> [--kind sing|section|general] <text>
svs annotations update <id> <annotationId> [--line <n>] [--kind ...] [<text>]
svs annotations remove <id> <annotationId>
svs annotations clear <id> [--line <n>] --yes
```

Three rules keep it predictable:

- **Lines are 1-based.** `--lines 1,3-5` is what a person counts, stored variant ranges use the same numbering
  (library version 1 records are migrated on read), and `song breaks <id> 5,9` starts line 2 at note 5 and line 3
  at note 9. Note 1 always starts line 1.
- **Lyrics are notes.** A line's text is the concatenation of its notes' syllables, so editing lyrics edits notes.
  A syllable/note mismatch is refused with both counts rather than padded or truncated — such a line could not be
  sung anyway.
- **An update is atomic.** Every block is parsed and validated before anything is written, so one bad block leaves
  the song untouched.

A line may also carry **inline annotations**: one-line hints for the model ("副歌加强气息，句尾渐弱"; "从这里进入桥段").
They are stored on the song, printed under their line by `lyrics show`, and readable or editable through
`annotations …`. `--kind` is `sing` (performance, the default), `section` (form) or `general`. They never reach the
synth provider, so they guide the model's pinyin, breath, range and break choices rather than changing the audio
by themselves.

```text
# START_UPDATE 2
晚风轻轻吹过旧站台
# END_UPDATE
```

One block per line; text outside the markers is ignored, so pasting a whole lyric with markers around the changed
lines works too.

The same router is a real command, so any base — or a human — can shell out instead of writing an adapter:

```sh
svs song list --json
svs lyrics update sq_1a2b3c < patch.txt
```

### A render is a job, not a call

Rendering takes seconds to minutes, which is longer than a pleasant tool call. Both render tools therefore start a
job, wait a bounded time, and report one of three states:

```js
{ status: 'ready',   title, notes, seconds, provider, rests?, breaths?, warning?, url? , file? }
{ status: 'pending', jobId, etaSeconds?, hint }
{ status: 'failed',  error }
```

**The provider never guesses a reading; the core converts once.** `svs_sing` sings the syllables stored with the
song's notes, and `svs_sing_score` sings the syllables given per note. Either way the tokens pass through one
conversion step ([core/g2p.js](core/g2p.js)) before the request is built: a han character becomes toneless pinyin
there — in the core, with word context ("银行" is yin hang) — and the service still receives every token verbatim,
which is what keeps its own dictionary out of the pronunciation. Pinyin as written passes through untouched, so a
wrong reading is fixed by writing that note's syllable as pinyin (`svs lyrics update`, the panel's lyric cells, or a
per-line override). A polyphonic character is not guessed at silently: the render's `warning` says which characters
were read from context and which reading each got.

**Silence is kept, and lines are sung one at a time.** The silence between two notes is nothing to write. Before
a request leaves, it is compiled ([core/compile.js](core/compile.js)): silence inside a line becomes an explicit
`SP` rest, and the range is cut into one phrase per line wherever the score is silent at a line boundary. Each
phrase is sent to the service on its own and the answers are laid on the score's timeline
([core/timeline.js](core/timeline.js)), so the silence between two lines, an interlude of any length, is written
locally and never has to be sung. Write `SP` only to silence one note of the song, and `AP` to make one note a
breath; both render tools also take `breatheAfter`, note numbers to breathe after in the silence that follows them.
Two notes that start at the same beat are refused, because a singing line takes one note at a time. The service
needs a little silence at both ends of a request — without it the first note is squeezed at the front and the last
one cut at the back — so the rendered audio keeps a 0.3 s lead before the score's beat 0 and a 0.3 s tail after
its last note.

Three rules make that safe:

- **The job owns its own `AbortSignal`.** A tool timeout, a user interrupt or a cancelled wait ends the *wait*
  only; the render keeps going. `core/jobs.js` is the only place that decides this.
- **One key, one job.** The key is a content hash of the request (provider, notes, syllables, tempo, voice), so a
  retry of the same render returns the first job instead of paying for a second one — and a library song and a
  directly given score share jobs freely when their requests coincide. A finished job stays reusable for ten
  minutes.
- **A pending answer is collectable.** Either render tool with `{ jobId }` returns the result whenever the base
  comes back. Bases with a push channel can do better: the adapter may pass `context.onSettled`, and the dsh adapter
  turns that into `agent.steer(...)`, which wakes an idle conversation with the audio.

## The three extension seams

| Seam | Contract | Built in | Where |
|---|---|---|---|
| **Import** | `ScoreImporter`: bytes → candidates → notes | Standard MIDI File | `core/import/midi-importer.js` |
| **Edit** | `EditOperation`: notes + range → notes | `transpose`, `shift`, `drop`, `setLyrics` | `core/ops.js` |
| **Synth** | `SynthProvider`: notes + lyrics → audio | reference `http`, development `mock` | `core/synth/` |

The contracts — with validators that fail loud at registration — are in [`core/contracts.js`](core/contracts.js) and
[`core/service.js`](core/service.js). One rule keeps the framework honest: the core never learns a format or a
protocol, so a new importer cannot reach into MIDI and a new provider cannot reach into a chat client.

```js
ctx.svs.registerImporter(musicxml)   // → () => void, disposed with your plugin
ctx.svs.registerOperation(quantize)
ctx.svs.registerSynth(myService)
```

Duplicates are rejected, not shadowed. `svs caps` (and `GET /svs/api/capabilities`) reports what the installation
currently offers, so the model discovers operations instead of assuming them.

### Schemas are portable, dialects are the adapter's problem

Catalog schemas are standard JSON Schema (`required: ["a", "b"]`). The DeepSeek Harness tool SDK describes
requiredness as a boolean on the property and rejects the array form outright, so the dsh adapter converts on the
way out ([`dsh-schema.js`](dsh-schema.js)). A base with a different dialect translates there; the catalog stays one
copy of the truth.

### One panel, every base

The panel is a single static file, [`web/svs-panel.js`](web/svs-panel.js): a dependency-free custom element with a
shadow root, no framework and no build step. DSH serves it at `/svs/web/svs-panel.js` and [client.js](client.js)
only mounts it with `api-base="/svs/api"`. A base with different routes hands it a transport instead of copying
the UI:

```js
<svs-panel api-base="/svs/api"></svs-panel>
// or
panel.transport = { listSongs, getSong, updateSong, getConfig, saveConfig, ... }
```

The methods and the exact document patch are documented in [`web/README.md`](web/README.md); theming goes through
`--svs-*` properties that default to the DSH tokens. `node tools/serve-web.mjs` opens a demo with an in-memory
store, and `node tools/panel-check.mjs` drives the element through a mock transport. AstrBot's `views/library/`
is the reference non-HTTP host: it bridges the same component to `bin/svs-api.mjs`.

## Install and use (DeepSeek Harness)

```sh
dsh plugin --profile web add dsh-svs
```

Open **设置 → 歌声合成**. Choose **编辑** next to a song in **曲库**, or upload a score under **导入曲谱**
and choose its melody. Configure the synth endpoint separately under **合成服务设置**.

- **歌词行** lists each line with a lyric preview, start time, and how many notes have lyrics.
- **整行填词** maps text to the selected line after its syllable count matches the note count. Han characters
  can be entered together; separate other syllables with spaces. Edit or clear individual notes directly in
  their lyric cells when the mapping needs adjustment.
- **从此拆行** starts a new line at any note. The current line can also merge into the previous line, or its
  starting boundary can move by one note. **按静音自动分行** previews the resulting line count before applying;
  **撤销上次分行** restores the previous breaks.
- **行内注释** adds a one-line hint to the active line. The kind is **演唱** (performance), **段落** (form) or
  **注释** (anything else). The panel shows the hints under the line's notes; `lyrics show` prints them, so the
  model reads them before choosing pinyin, breaths or a range. They are hints only and are never synthesized.

Lyrics stay attached to their notes when breaks change. **保存修改** (or **保存到曲库** for a new import) writes
lyrics, breaks and annotations together. **There is no re-learn** — a learned line is edited, never imported over.

The page is a client of the core edit: it posts
`{ expectedUpdatedAt, breaks, syllableEdits, title, intro, annotations }` to `PATCH /svs/api/songs?id=…`, and
`core/editing.js` validates the whole patch before writing once. The same breaks
are editable from chat without a panel (`svs song breaks sq_1a2b3c 5,9`), so a base that never renders this page
still owns the capability. The page itself lives in [`web/svs-panel.js`](web/svs-panel.js); `client.js` only mounts
it.

From chat:

```
给《晚风》写一句简介，然后把第二行的歌词换成「晚风轻轻吹过」
→ svs song list
→ svs song intro sq_1a2b3c 一首关于旧站台的歌
→ svs lyrics show sq_1a2b3c --lines 2
→ svs lyrics update sq_1a2b3c   (stdin: # START_UPDATE 2 / 晚风轻轻吹过 / # END_UPDATE)
```

Annotations are hints the model reads before singing:

```
给第二行加一句提示「副歌加强气息」，并标出第五行是桥段
→ svs annotations add sq_1a2b3c --line 2 --kind sing 副歌加强气息
→ svs annotations add sq_1a2b3c --line 5 --kind section 桥段从这里开始
→ svs lyrics show sq_1a2b3c
```

Singing and variants use the DCsynth v1 score synthesis API. Configure a voicebank and paste the Bearer credential in **合成服务设置**. The credential is a core setting (`core/settings.js`): the panel is one editor, `svs config set dcsynthToken --stdin` is another, and both validate and write the same file. It is saved only in the local dsh-svs config file; public config responses report `dcsynthTokenConfigured` and never return the value. Every note must have a lyric; a render takes the stored syllables as they are (han characters are converted to pinyin in the core) and `SP`/`AP` silence a note or turn it into a breath. An environment variable named by `synthKeyEnv` (default `DCSYNTH_API_TOKEN`) remains available as a server-side fallback.

```
把第二段副歌降两个半音再唱一遍
→ svs_edit  [{ kind: 'transpose', range: 'p5..p8', semitones: -2 }] → v3
→ svs_sing  { songId: 'sq_1a2b3c', variantId: 'v3', range: 'p5..p8' } → audio URL, or a jobId to collect
```

## AstrBot (blocking)

`adapters/astrbot/` packages the same router as an AstrBot 4.29+ plugin. It registers `svs`
(read-only by default) and the two render tools `svs_sing` and `svs_sing_score`, which wait for a
real render and send the audio into the calling conversation; `allow_writes` adds `svs_edit`. It
also serves the shared panel as a WebUI page
(**SVS 曲库**): two plugin Web APIs call `bin/svs-api.mjs` for list/edit/import and synth settings,
with writes tied to the logged-in WebUI user. It needs Node.js 22.19+ on the AstrBot host and its
own persistent `data_dir` — do not point it at a library a running DSH instance is writing.

```sh
python tools/package-astrbot.py     # -> astrbot_plugin_svs.zip
python tools/astrbot-check.py       # unpacks the ZIP and checks tools, page API and packaging
```

Upload the ZIP, enable the plugin, then open the plugin detail → **SVS 曲库** to import and configure.
The model still has no import/config tools, by design. The CLI remains available for scripted setup:

```sh
cd <AstrBot>/data/plugins/astrbot_plugin_svs
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs import song.mid --dry-run
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs import song.mid --candidate t1c0 --title 晚风
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs config set dcsynthSinger YOUR_VOICE
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs song list --json
```

Every note needs a lyric; fill lines with `lyrics update` on stdin, move line breaks with
`song breaks <id> 5,9`, or do both in the DSH panel. A render takes the stored syllables as they are (han
characters are converted to pinyin in the core); `svs_sing` also accepts `lines` to override them per line, and
`svs_sing_score` sings a score given directly as notes + syllables.
Blocking calls never return pending: `--wait` is a total deadline in milliseconds, and a miss is a failed result,
not a `jobId`. See [installation, configuration and caveats](adapters/astrbot/README.md).

## Data

```
<dataDir>/                 default: $SVS_HOME, else $DSH_HOME/svs, else ~/.svs
├── config.json            synth selection + endpoint + ingest defaults
├── library.json           song manifest, version 4 (atomic rewrite)
├── sources/<sha>.mid      uploaded bytes, content-addressed
└── media/<sha>.<ext>      audio the service returned inline
```

A song is a document: `title`, `intro`, `notes`, `lines`, `annotations`, `segmentation`, `createdAt`, `updatedAt`
and a `manual` record of which fields a human or agent wrote. An annotation is `{ id, line, kind, text }`, where
`line` is 1-based, `kind` is `sing`, `section` or `general`, and `text` is one line. Moving breaks remaps each hint
to the new line containing the first note of its old line.

- **`lines` are stored, not derived.** `[{ i, first, last, start, beats, notes, lyric }]` over the note list, 1-based.
  The gap heuristic proposes breaks once, at ingest; nothing recomputes them afterwards, so `p3` means the same notes
  tomorrow. `segmentation` remembers whether the human confirmed the proposal or moved it.
- **Ids.** An imported song id derives from `sha256 + candidateId + transpose`, and re-importing it is refused (409)
  rather than silently overwriting: you edit the existing song. A copied song gets a fresh random id and a
  `copiedFrom` back-reference, because a copy is a new document.

`pipelineVersion` is stored per song: when normalization changes, sources can be re-derived without asking anyone
to upload again. Library records are migrated on read: version 1 (0-based lines, no intro) shifts indices, version 2
(`phrases`) becomes `lines` with a `segmentation` record, and version 4 adds an empty `annotations` list.

## Known limitations

- **A human picks the line and its breaks.** There is no automatic melody detection, by design; batch/unattended
  ingest is out of scope.
- **Annotations are line-level hints.** They are not structure the compiler applies: the model reads them and
  decides how to sing. A variant is re-segmented by its own edits, so base-song hints are not shown against a
  variant; read the base song's `lyrics show` before singing one.
- **Per-note lyric cells and the picker live in the panel.** The document edit behind them is core
  (`core/editing.js`: breaks, `syllableEdits`, title, intro) and `song breaks` exposes the break part from any
  base; the DSH page is the renderer, not the owner of the rule.
- **MIDI is the only importer.** MusicXML/USTX/SVP are the next registrations, not core changes.
- **Hanzi become pinyin in the core, with word context and a warning.** The service never resolves characters
  itself: `core/g2p.js` converts a single-hanzi token to toneless pinyin (word context picks the reading, "银行" is
  yin hang), and a polyphonic character is reported in the render's `warning` instead of being resolved silently.
  When the chosen reading is wrong, write that note's syllable as pinyin — the stored lyric, or `svs_sing`'s
  per-line override — and it passes through verbatim. Punctuation or any token that is not exactly one syllable is
  refused, because one note sings one syllable.
- **DCsynth is the production synth provider.** It requires a valid `DCSYNTH_API_TOKEN`, an authorized voicebank,
  and a reachable inference backend. Every note needs a lyric, and every silence between notes is sent as an
  explicit `SP` rest.
- **A rest of five seconds or more is never sent to DCsynth.** A live check in December 2026 found the service
  putting a stray sound inside rests of 8 s and losing the note after a rest of 10 s. Lines are rendered one
  phrase at a time and the compiler also cuts at any rest of 5 s or more, wherever it falls. A single line with no
  such rest goes out whole, however long it is.
- **A song with many lines is many requests.** They are sent a few at a time — `synthConcurrency` in the config,
  three by default — and joined in score order, so a whole-song render no longer waits for each phrase in turn.
  A phrase whose failure looks transient (a rate limit with `Retry-After`, a timeout, a 5xx) is tried again up to
  `synthRetries` times (two by default); a phrase that will never succeed stops the ones still in flight instead of
  paying for the rest of the song. Retrying the whole render reuses the phrases that already came back, so only the
  missing phrase is sent. Both numbers are editable in the panel's synth settings.
- **One tempo per song.** A file that changes tempo mid-song is imported at its opening tempo and reports a
  diagnostic; later sections will not be in time. Songs imported before tempo parsing was fixed can be repaired with
  `svs song retime <id>`, which re-reads the stored score instead of asking for another upload.
- **One library per process.** Use one instance per isolation boundary; there is no per-group ownership.
- **The library is reached through `svs`.** A base either registers the one tool or shells out to `bin/svs.mjs`;
  there is no separate command layer to maintain.
- **No search.** `lyrics show` prints every line; finding a line is the caller's job for now.

## Development

```sh
node tools/selftest.mjs        # core, lines, CLI grammar, jobs, routes and provider adapters
node tools/contract-check.mjs  # validates every tool output against the real defineTool schema
node tools/panel-check.mjs     # drives web/svs-panel.js through a mock transport (needs happy-dom)
node tools/serve-web.mjs       # serves web/demo.html at http://127.0.0.1:4310/
```

`panel-check.mjs` accepts a `node_modules` directory as its argument when happy-dom does not resolve from this
package. The demo page uses an in-memory transport, so neither command touches a real library.

The self-test builds a synthetic MIDI file in memory and covers the surface end to end: the tokenizer and block
parser, every `song`/`lyrics`/`notes` verb, strict syllable counts, atomic multi-block updates, explicit line breaks
(`buildLines`/`assertLines`, `song breaks`, the preview route, POST and PATCH), line annotations (CLI round-trip
and line remapping), the version-1 and version-2 migrations, the coded-error contract of `core/editing.js` and
`core/settings.js`, and that a second import of the same line is refused instead of overwriting. It uses a real
`@deepseek-ai/dsh-tools` when one is resolvable next to the package and otherwise installs a throwaway stub for the
run, removing it afterwards.

For `contract-check.mjs`, make that dependency resolvable first:

```powershell
New-Item -ItemType Junction -Path node_modules\@deepseek-ai\dsh-tools -Target <dsh-checkout>\packages\core\tools
```
