# DClilt

Singing (SVS) for chat agents: learn a score file into a local song library once, then let the agent inspect,
edit and sing it from any conversation.

**Install (agent or human): [INSTALL.md](INSTALL.md)** — one-shot install for AstrBot and DeepSeek Harness,
with copyable commands, verification and the failure table.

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
import { createSvs, editSong } from 'dsh-dclilt/core'

const svs = createSvs({
  dataDir: '/var/lib/mybot/svs',                  // where the library lives (default: $SVS_HOME, $DSH_HOME/svs, ~/.svs)
  mediaUrl: (name) => `https://bot.example/svs/media/${name}`,  // omit when the base uploads files itself
  effect: (fn) => myLifecycle.track(fn),          // default: run now, keep the disposer
})

for (const tool of svs.tools) myBase.registerTool(tool)   // name/description/JSON-Schema/execute/render
await svs.invoke('svs_sing', { songId, lines: [{ line: 1, syllables: 'wan feng qing qing chui guo' }] }, { signal })  // or call the catalog directly

// A panel (or a CLI) edits the document through the same function:
editSong(id, { expectedUpdatedAt, breaks, syllableEdits, tempo, title, intro, annotations })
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
| `svs` | the whole library command line: import (learn a score) / compose a song, build a variant (`edit`), list / show / rename / intro / copy / breaks / delete, lyrics and notes by line, line annotations, quota `usage`, `audio`, `guide` (read bundled core skills) |
| `svs_sing` | render a song or variant from per-note syllables and an explicit language (zh pinyin; other languages follow the voicebank), one entry per line — **waits for a real singing protocol** |

```
svs caps
svs guide [list|<name>] [--json]  # skill inventory + read one SKILL.md guide
svs guide install <folder|file.md|url> [--name N] [--force]  # add a user skill (URL = raw SKILL.md)
svs guide remove <name>            # remove a user skill; bundled skills stay
svs compose                        # reads one JSON score from stdin
svs edit <id> [--name N] [--ops JSON]   # reads one ops JSON array from stdin or --ops; builds a variant
svs usage [--json]                 # the synth account's quota and usage
svs import analyze <file|sha256> [--json]
svs import learn <sha256> <candidateId> [--title T] [--name FILE] [--transpose N] [--json]
svs song brief <id|title> [--variant v2]   # what one singing call needs, on one screen
svs song list [--limit N] [--json]
svs song show <id> [--json]
svs song rename <id> <new title>
svs song intro <id> [<intro>]
svs song copy <id> [--title <title>]
svs song breaks <id> [<note>,...] [--gap <beats> | --none] [--dry-run] [--json]
svs song retime <id> [--from-source]   # reports the stored score's tempo; --from-source repairs a legacy import
svs song delete <id> --yes
svs lyrics show <id> [--lines 1,3-5] [--json]
svs lyrics update <id>            # reads # START_UPDATE blocks on stdin
svs notes show <id> [--lines 1,3-5] [--json] [--full]   # the pitch view; singing never needs it
svs annotations show <id> [--lines 1,3-5] [--json]
svs annotations add <id> --line <n> [--kind sing|section|general] <text>
svs annotations update <id> <annotationId> [--line <n>] [--kind ...] [<text>]
svs annotations remove <id> <annotationId>
svs annotations clear <id> [--line <n>] --yes
```

Learning a song from an upload is two steps: `import analyze` lists the singable lines of a score (one per track
and channel) with the facts measured for each, and `import learn` stores the one a human picked. Which line is the
melody is the one judgement the importers deliberately never make, so the model presents the list and asks. Any
note created without a lyric — an imported line with no lyric event, or a composed line without `lyrics` — gets
the default lyric `呐`, so a newly stored score always carries one syllable per note.

A song can also be **written directly** instead of imported: `svs compose` (one JSON score on stdin) takes a title,
tempo and explicit `lines`. Each line's `notes` is a whitespace-separated run of
`pitch:beats` tokens — `E4:1 G4:1 A4:0.5 R:1`; a pitch is a scientific name (`C4`, `F#4`, `Bb3`) or a MIDI number
(`60`), `R` is a rest (it advances time without sounding), and `beats` may be a decimal or a fraction (`1/2`),
defaulting to 1. Notes are laid end to end on one monophonic timeline, so no caller computes `start`; a line's
optional `lyrics` must give exactly one syllable per note of that line (omitting it fills every note of the line
with `呐`; optional `annotation` becomes a `sing` hint). The written song is an ordinary record — canonical
`score` plus explicit `breaks` set by the line entries —
so `song brief`, `lyrics`, `breaks`, `annotations`, `svs edit` and `svs_sing` all apply. The same title/score
returns the existing song instead of storing a copy; a rest before the first note or after the last one is refused.

The craft of composing lives in a bundled core skill, `skills/compose/SKILL.md`, not in the tool description: tempo,
syllable density (most notes at 0.25–0.5 beats, long notes only at phrase ends), melodic phrasing, a check list and a
worked example.

Skills are a small core inventory rather than one hardcoded guide: **bundled** skills ship in the package's
`skills/<name>/SKILL.md`, **user** skills live in `<data dir>/skills/<name>/SKILL.md` (a user skill with the same
name overrides the bundled one). `svs guide` / `svs guide list` lists both sources, `svs guide <name>` reads one,
`svs guide install <source> [--name N] [--force]` adds a user skill — from a local skill folder (its resources are
copied too), a single `SKILL.md` file, or an `http(s)://` URL returning the raw `SKILL.md` text — and
`svs guide remove <name>` deletes a user skill (revealing the bundled copy if it was overridden). Finding a skill
on the internet is left to the user or the host's web search: there is no built-in marketplace; once a raw
`SKILL.md` URL is known, `guide install` stores it locally. Any host reads guides through `svs guide <name>`; hosts
with a native skill system can surface the same files directly — the AstrBot package installs the bundled `compose`
skill under the plugin's `skills/` directory.

`song brief` is the view a singing turn starts from: one line per line — lyric, note count and span, the silence
after each note, the hints under it — and a last line carrying the two arguments `svs_sing` will ask for
(`sing: range "p1..p11" · 11 entries · syllables 6/6/9/… · breathe 21, 33, 42`). `song show` stays the metadata view, `lyrics show` the
reading view, and `notes show` prints pitch alone (`--full` adds midi/start/dur for the panel's sake). A model that
reads that one screen has everything the next call needs, so it does not have to join three commands to sing.

Four rules keep it predictable:

- **Lines are 1-based.** `--lines 1,3-5` is what a person counts, stored variant ranges use the same numbering
  (library version 1 records are migrated on read), and `song breaks <id> 5,9` starts line 2 at note 5 and line 3
  at note 9. Note 1 always starts line 1.
- **A song is named the way the conversation names it.** Wherever an `<id>` is expected, the song's title works:
  exact id wins, then an exact title, then a unique title prefix. Two songs that both match are refused with both
  ids, because singing the wrong one costs a render.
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

### `svs_sing` is a job, not a call

Rendering takes seconds to minutes, which is longer than a pleasant tool call. The tool therefore starts a job,
waits a bounded time, and reports one of three states:

```js
{ status: 'ready',   title, notes, seconds, provider, rests?, breaths?, warning?, url? , file? }
{ status: 'pending', jobId, etaSeconds?, hint }
{ status: 'failed',  error }
```

**Pronunciation is an input, never a guess.** `svs_sing` takes `lines`: one entry per line of the sung range,
`{ line: 3, syllables: "wan feng chuan guo" }`, with one syllable per note of that line, plus an explicit
`language` argument (required, e.g. `zh`, `en`; must be one the selected voicebank can sing). `zh` takes toneless
pinyin and refuses a hanzi anywhere in the tokens, because the service's own dictionary would decide the reading;
other languages write one syllable per note in that language — English is one note per syllable, so split
multi-syllable words (`hel lo`). Those tokens go out verbatim as `notes[].lyric`. `svs song brief` prints each
line's note count and the `range` to sing (`--variant` reads a variant's lines); translate the text into the
singing language yourself — the stored lyric lines stay display text. `variantId` may be left out or empty to
sing the original score; an unknown id is refused with the ids the song has (and a song without variants says so).
The whole sequence in one string is still
accepted when a caller already has it. `range` may be left out: the lines a caller names *are* the range it wants,
so `lines: 1…11` sings the verse of a seventeen-line song instead of being refused for the lines it left out.

**Silence is kept, and lines are sung one at a time.** The silence between two notes is nothing to write. Before
a request leaves, it is compiled ([core/compile.js](core/compile.js)): silence inside a line becomes an explicit
`SP` rest, and the range is cut into one phrase per line wherever the score is silent at a line boundary. Each
phrase is sent to the service on its own and the answers are laid on the score's timeline
([core/timeline.js](core/timeline.js)), so the silence between two lines, an interlude of any length, is written
locally and never has to be sung. Write `SP` only to silence one note of the song, and `AP` to make one note a
breath; `svs_sing` also takes `breatheAfter`, note numbers to breathe after in the silence that follows them —
and `song brief` ends its last line with the numbers that can hold one (`· breathe 21, 33, 42`), by the
compiler's own rule: a silence inside a line needs 0.15 s, while a line end first gives the next phrase its
0.3 s lead and so needs 0.45 s. A breath that would not fit is refused before anything is sent, and the
message names the positions that do.
Two notes that start at the same beat are refused, because a singing line takes one note at a time. The service
needs a little silence at both ends of a request — without it the first note is squeezed at the front and the last
one cut at the back — so the rendered audio keeps a 0.3 s lead before the score's beat 0 and a 0.3 s tail after
its last note.

Three rules make that safe:

- **The job owns its own `AbortSignal`.** A tool timeout, a user interrupt or a cancelled wait ends the *wait*
  only; the render keeps going. `core/jobs.js` is the only place that decides this.
- **One key, one job.** The same (song, variant, range, voice, provider, syllable sequence) returns the first job
  instead of paying for a second render, so a retrying model is harmless. A finished job stays reusable for ten
  minutes.
- **A pending answer is collectable.** `svs_sing { jobId }` returns the result whenever the base comes back.
  Bases with a push channel can do better: the adapter may pass `context.onSettled`, and the dsh adapter turns
  that into `agent.steer(...)`, which wakes an idle conversation with the audio.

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
requiredness as a boolean on the property and rejects the array form outright, and requires every `object` node
to state `additionalProperties` as an explicit boolean, so the dsh adapter converts on the way out
([`dsh-schema.js`](dsh-schema.js)). A base with a different dialect translates there; the catalog stays one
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

> 收录声明：本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

The package supports DeepSeek Harness 0.2.x and 0.3.x (`engines.dsh` in `package.json`). On 0.3.x the WebServer
admits routes through `webserver/authorize` before dispatch and defaults them to authenticated access: the `/svs`
route declares an explicit auth rule so loopback stays anonymous (the connection's origin fence still applies) while
a remote host needs an authenticated Peer, such as a DSH 0.3 remote-access session. The 0.2 host gate
(`connection.requestRejection`) is still used when present.

```sh
dsh plugin --profile web add dsh-dclilt
```

Open **设置 → 歌声合成**. Choose **编辑** next to a song in **曲库**, or upload a score under **导入曲谱**
and choose its melody. Configure the synth endpoint separately under **合成服务设置**.

- **工具栏** sits between the song info and the first lyric line, with **按静音自动分句** (opens the
  silence threshold and a preview of the resulting line count before applying), **整篇填词** (maps one
  whole lyric to every note after its syllable count matches the note count; Han characters can be
  entered together and other syllables are separated with spaces) and **调整 BPM** (1–300). New imports
  start as a single line instead of being split automatically; **撤销上次分句** restores the previous
  breaks.
- **歌词行** lists each line with a lyric preview, start time, and how many notes have lyrics. Edit or
  clear individual notes directly in their lyric cells; **从此拆分** starts a new line at any note, and
  the current line can also merge into the previous line or move its starting boundary by one note.
- **行内注释** adds a one-line hint to the active line. The panel edits its text only (new hints are
  stored as `sing`; existing `sing` / `section` / `general` values stay intact). The panel shows the
  hints under the line's notes; `lyrics show` prints them, so the model reads them before choosing
  pinyin, breaths or a range. They are hints only and are never synthesized.

Lyrics stay attached to their notes when breaks change. **保存修改** (or **保存到曲库** for a new import)
writes lyrics, breaks, tempo, title, intro and annotations together. **There is no re-learn** — a learned
line is edited, never imported over.

The page is a client of the core edit: it posts
`{ expectedUpdatedAt, breaks, syllableEdits, tempo, title, intro, annotations }` to
`PATCH /svs/api/songs?id=…`, and `core/editing.js` validates the whole patch before writing once. The
same breaks are editable from chat without a panel (`svs song breaks sq_1a2b3c 5,9`), so a base that
never renders this page still owns the capability. The page itself lives in
[`web/svs-panel.js`](web/svs-panel.js); `client.js` only mounts it.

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

Singing and variants use the DCsynth v1 score synthesis API. Configure a voicebank and paste the Bearer credential in **合成服务设置**. The credential is a core setting (`core/settings.js`): the panel is one editor, `svs config set dcsynthToken --stdin` is another, and both validate and write the same file. It is saved only in the local dclilt config file; public config responses report `dcsynthTokenConfigured` and never return the value. Every note must have a lyric, and every `svs_sing` call must carry an explicit `language` plus one syllable per note in `syllables` (zh: toneless pinyin; other languages follow the voicebank's supported `singingLanguages`); use `SP` for rests and `AP` for breaths. The same credential reads the account's side of the deal: `svs usage` asks `GET /v1/usage` for the plan, the quota window, the credits spent and left and the window's counters (calls, audio, GPU time), so a model can say how much room is left before a long render or after a 429. It only counts, so asking never spends anything. The call must name the language itself — there is no saved language setting and no server-side guess. An environment variable named by `synthKeyEnv` (default `DCSYNTH_API_TOKEN`) remains available as a server-side fallback.

```
把第二段副歌降两个半音再唱一遍
→ svs edit sq_1a2b3c  (ops: [{ kind: 'transpose', range: 'p5..p8', semitones: -2 }]) → v3
→ svs_sing  { songId: 'sq_1a2b3c', variantId: 'v3', range: 'p5..p8', language: 'zh', lines: [{ line: 5, syllables: 'wan feng …' }] } → audio URL, or a jobId to collect
```

## AstrBot (blocking)

`adapters/astrbot/` packages the same router as an AstrBot 4.29+ plugin. It registers `svs`
(read-only by default) and `svs_sing`, which waits for a real render and sends the audio into the
calling conversation; `allow_writes` unlocks the write verbs of `svs` (compose, edit and the library writes). It also serves the shared panel as a WebUI page
(**SVS 曲库**): two plugin Web APIs call `bin/svs-api.mjs` for list/edit/import and synth settings,
with writes tied to the logged-in WebUI user. It needs Node.js 22.19+ on the AstrBot host and its
own persistent `data_dir` — do not point it at a library a running DSH instance is writing.

Two ways in: run `python tools/install-astrbot.py` (add `--astrbot-root <dir>` when AstrBot's
`data/plugins` is not found automatically), or install the ready-made plugin
`https://github.com/suzvka/astrbot_plugin_dclilt` from the AstrBot WebUI (the plugin market packages the
same tree). Both are
described in [INSTALL.md](INSTALL.md). To build the ZIP by hand:

```sh
npm install                         # runtime dependency: @yungui/omni-score
python tools/package-astrbot.py     # -> astrbot_plugin_dclilt.zip (vendors the runtime deps)
python tools/astrbot-check.py       # unpacks the ZIP and checks tools, page API and packaging
```

Upload the ZIP, enable the plugin, then open the plugin detail → **SVS 曲库** to import and configure.
The model still has no import/config tools, by design. The CLI remains available for scripted setup:

```sh
cd <AstrBot>/data/plugins/astrbot_plugin_dclilt
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs import song.mid --dry-run
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs import song.mid --candidate t1c0 --title 晚风
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs config set dcsynthSinger YOUR_VOICE
node vendor/bin/svs.mjs --data-dir /AstrBot/data/svs song list --json
```

Every note needs a lyric; a new score fills missing notes with `呐` by default, and `lyrics update` rewrites lines
on stdin, `song breaks <id> 5,9` moves line breaks, or do both in the DSH panel. `svs_sing` additionally takes
`lines` (one syllable token per note, one entry per line) and an explicit `language` because the service never converts characters — see the
pronunciation rule above.
Blocking calls never return pending: `--wait` is a total deadline in milliseconds, and a miss is a failed result,
not a `jobId`. See [installation, configuration and caveats](adapters/astrbot/README.md).

## Data

```
<dataDir>/                 default: $SVS_HOME, else $DSH_HOME/svs, else ~/.svs
├── config.json            synth selection + endpoint + ingest defaults
├── library.json           song manifest, version 6 (atomic rewrite)
├── sources/<sha>.mid      uploaded bytes, content-addressed
└── media/<sha>.<ext>      audio the service returned inline
```

Bundled example songs ship in the package's `examples/<name>/` folder: `song.json` is one stored
record (canonical `score` + `breaks` + host metadata) and `source.mid` the original score bytes it
names. A fresh data directory — no `library.json` yet — is seeded from them once on adapter/CLI
start, so an installation opens with 《小星星》 (42 notes, 6 lines) already in its library. An
existing library is never reseeded, so editing or deleting the example sticks.

A song is a document. Its musical content lives in a canonical `score` — a neutral `ScoreDoc` from
[`@yungui/omni-score`](https://www.npmjs.com/package/@yungui/omni-score):
`{ version: 1, name, tempo, ticksPerBeat, notes: [{ id, start, length, midi, lyric, pinyin, groupId, phonemes? }] }`.
Positions are ticks at 1000 ticks per beat, so the importer's three-decimal beats round-trip exactly. The only
other stored musical field is `breaks`, the 0-based note indices that begin a line. Host metadata sits beside
them: `title`, `intro`, `breaks`, `annotations`, `segmentation`, `variants`, `source`, `meter`,
`durationSec`, `createdAt`, `updatedAt` and a `manual` record of which fields a human or agent wrote. MIDI is an
import format, not the stored representation. An annotation is `{ id, line, kind, text }`, where `line` is
1-based, `kind` is `sing`, `section` or `general`, and `text` is one line. Moving breaks remaps each hint to the
new line containing the first note of its old line. API responses (the panel and `bin/svs-api.mjs`) add the
projected beat-note `notes`, `bpm` and `lines` views for existing clients.

- **`lines`, `notes` and `bpm` are projections, not stored.** `score` is the single musical truth and `breaks`
  the single line truth. On read, `lines` is rebuilt from `score` + `breaks`, and `notes` and `bpm` from `score`;
  none of them is written to `library.json`, so an edit cannot leave a stale copy behind. `notes` and `bpm` are
  read-only accessors, and `lines` is a derived accessor whose setter only records breaks (for spread copies).
  Lines are `[{ i, first, last, start, beats, notes, low, high, lyric, pitches }]` over the document's notes,
  1-based. The gap heuristic proposes breaks once, at ingest; nothing recomputes them afterwards, so `p3` means
  the same notes tomorrow. `segmentation` remembers whether the human confirmed the proposal or moved it.
- **Ids.** An imported song id derives from `sha256 + candidateId + transpose`, and re-importing it is refused (409)
  rather than silently overwriting: you edit the existing song. A copied song gets a fresh random id and a
  `copiedFrom` back-reference, because a copy is a new document.

`pipelineVersion` is stored per song: when normalization changes, sources can be re-derived without asking anyone
to upload again. Library records are migrated on read: version 1 (0-based lines, no intro) shifts indices, version 2
(`phrases`) becomes `lines` with a `segmentation` record, version 4 adds an empty `annotations` list, version 5
replaces the beat-note `notes`/`bpm` fields with `score: ScoreDoc`, and version 6 replaces the materialized `lines`
summary with `breaks` (recovered from the old lines). The next write stores version 6.

## Known limitations

- **A human picks the line and its breaks.** There is no automatic melody detection, by design; batch/unattended
  ingest is out of scope.
- **Annotations are line-level hints.** They are not structure the compiler applies: the model reads them and
  decides how to sing. A variant is re-segmented by its own edits, so base-song hints are not shown against a
  variant; read the base song's `lyrics show` before singing one.
- **Per-note lyric cells and the picker live in the panel.** The document edit behind them is core
  (`core/editing.js`: breaks, `syllableEdits`, annotations, `tempo`, title, intro) and `song breaks` exposes the
  break part from any base; the DSH page is the renderer, not the owner of the rule.
- **MIDI is the only importer.** MusicXML/USTX/SVP are the next registrations, not core changes.
- **Lyrics are display text; singing takes a pronunciation.** Lyric editing keeps one token per note and refuses
  a count mismatch, but `svs_sing` never reuses those characters as pronunciation: it requires an explicit language
  and an explicit syllable per note (toneless pinyin for zh; other languages follow the voicebank's singing
  languages). There is no automatic G2P anywhere, by design — a polyphonic character is resolved by whoever writes
  the sequence, not by the service dictionary.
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
  diagnostic; later sections will not be in time. `svs song retime <id>` reports what the stored score says;
  `svs song retime <id> --from-source` repairs a legacy import once from its original score file. A tempo set by
  an edit (`editSong` with `tempo`, or a repair) is marked `manual.tempo`, and source repair then refuses to
  overwrite it.
- **One library per process.** Use one instance per isolation boundary; there is no per-group ownership.
- **The library is reached through `svs`.** A base either registers the one tool or shells out to `bin/svs.mjs`;
  there is no separate command layer to maintain.
- **No search.** `lyrics show` prints every line; finding a line is the caller's job for now.

## Development

```sh
npm install                    # runtime dependency used by the canonical score document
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
`@deepseek-ai/dsh-tools` (0.2 or 0.3) when one is resolvable next to the package and otherwise installs a
throwaway stub for the run, removing it afterwards; the compose validation checks await the async `execute` that
the real SDK returns.

For `contract-check.mjs`, make that dependency resolvable first (the check also covers the DSH 0.3
output-schema rules and the route auth rule):

```powershell
New-Item -ItemType Junction -Path node_modules\@deepseek-ai\dsh-tools -Target <dsh-checkout>\packages\core\tools
```
