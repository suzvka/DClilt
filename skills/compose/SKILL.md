---
name: compose
description: 写原创歌曲、给中文歌词配旋律时使用。优先用 svs_melody 按段落目的填参数生成乐段旋律，必要时再微调音符。
---

# 作曲：先定段落意图，再按需微调

目标：把用户的主题或歌词写成**能唱、段落对比清楚、有记忆点**的旋律。首选工具 `svs_melody` 调 DCsynth 旋律模型按乐段生成，**不要一上来逐音手写整曲**；你对音符仍有完整微调能力，但微调放在生成之后、只动需要动的地方。

## 标准流程

1. **分段规划**：根据曲式把整曲拆成若干乐段（如 Verse 1 → Chorus → Verse 2 → Chorus → Bridge → Outro）。确定统一的速度标记 `tempo` 和调性 `key`，并写出每个乐段的中文歌词与段落目的。
2. **逐段生成**：每个乐段单独调一次 `svs_melody`（接口一次只生成一个连续乐段，固定 4/4），按下面「参数指南」填 `intent`。各段保持同一 `key` 和 `tempo`，用音域、情绪、歌词句长制造对比。
3. **挑选与试听**：对某段不满意，先**换 `seed` 重生成**（或微调 `mood` / `vocalRange` / `creativity`），同参数同 `seed` 可复现；满意后用 `svs song brief <songId>` 看每行音符数与可换气位置，用 `svs_sing` 试唱（分段唱即可，或先合并成一首再唱）。
4. **局部微调**：个别句子或音不顺耳时，按「微调音符」做少量修改（生成变体，不动原版），再带 `variantId` 试唱。

## svs_melody 参数指南

必填：`title`（标题）、`lines`（中文歌词数组，一行一句，1–64 行，每行去标点后 1–127 字）。
可选：`intent`（**只能含下列 6 个字段，多传任何其他字段会 422**）、`seed`（0–4294967295 整数，缺省 0）、`melody`（旋律服务 ID，一般省略）。

### 歌词 `lines` 怎么写

- 只写**中文汉字歌词**（标点、空格会被服务端自动去掉，并在 `warning` 里提示）；不支持直接喂英文单词或拼音。
- 一行 = 一句 = 曲库里的一行。句内**字数与句子长短是控制节奏疏密的主要手段**：字多句子密、字少长音多；副歌想有钩子就用短句、重复句或排比句，主歌叙事可稍长、句幅有变化。
- 不要在每行歌词里硬塞 `R` 或休止符；模型自己安排音与音之间的呼吸，句间静音入库后由编译器自动补休止。

### intent 各参数：按段落目的选值

| 字段 | 取值 | 怎么按段落目的填 |
|---|---|---|
| `section` | `verse` / `chorus` / `insertion` / `bridge` / `outro`（缺省 `verse`） | 乐段类型标签。**只是条件标签，模型对标签响应有限**，不能只靠它区分主副歌。没有 pre-chorus 标签：预副歌可用 `bridge` 或 `verse` 并逐步提高音域/情绪推进。 |
| `mood` | `neutral` / `negative` / `positive`（缺省 `neutral`） | 主歌叙事、铺陈常用 `neutral`（冷叙事）或 `negative`（忧郁）；明朗副歌常用 `positive`；苦情爆发副歌可用 `negative` 配更高音域；尾段收束用 `neutral`/`negative`。 |
| `vocalRange` | `[最低 MIDI, 最高 MIDI]`，35 ≤ 最低 < 最高 ≤ 94 | 音区是拉开主副歌最有效的旋钮之一。参考音名：A3=57、C4=60、E4=64、G4=67、A4=69、C5=72、E5=76、G5=79。主歌叙事用中低音区如 `[57,72]`（A3–C5）；副歌高潮比主歌整体上移 3–5 半音，如 `[64,79]`（E4–G5）或 `[62,76]`；桥段可短暂换另一片音区制造反差。省略则用模型默认。 |
| `creativity` | 0–1 数字 | 创意度（映射采样 temperature/top_p），越高越敢跳出常规进行。求稳、抓耳主歌 0.2–0.35；副歌或想要独特走向 0.3–0.5；桥段求意外可到 0.4–0.6；尾段求收稳 0.1–0.25。太散就调低、太平就调高并换 `seed`。 |
| `key` | 调性名字符串，如 `"C"`、`"Am"`、`"G"`、`"F#m"`（缺省 `"C"`） | 只收名字字符串，不收数字 ID。明亮选大调、忧郁选小调。同一首歌各段统一调性；不要靠给每段换调来制造高潮。 |
| `tempo` | 30–300 数字（缺省 90） | **只写入输出乐谱的速度标记，不改变模型生成的节奏型**！明快 110–130、叙事流行 90–110、抒情 70–90。整曲各段请填一致的 `tempo`。 |

### 常用段落搭配示例

- 主歌（verse）：`intent: { "section": "verse", "mood": "neutral", "key": "Am", "tempo": 92, "vocalRange": [57, 72], "creativity": 0.3 }`
- 副歌（chorus）：`intent: { "section": "chorus", "mood": "positive", "key": "Am", "tempo": 92, "vocalRange": [64, 79], "creativity": 0.4 }`
- 桥段/预副歌推进（bridge）：`intent: { "section": "bridge", "mood": "negative", "key": "Am", "tempo": 92, "vocalRange": [60, 76], "creativity": 0.45 }`

## 生成后的检查与微调（保留逐音微调能力）

### 看懂结果与拖音（一字多音）

- `svs_melody` 返回 `songId`、`lineNotes`（每行音符数）和 `hint`。
- 模型可能给一个汉字配多个音符（拖音）。入库后**组内第一个音符带汉字，后续拖音音符歌词为 `-`**；所以一行歌词字数可能少于音符数，`song brief` 会显示如 `云-洲 (5 notes)`。
- 用 `svs notes show <songId> [--lines 2] --full` 看逐音的 `pitch`、`start`、`dur`、歌词与 `rest`（句内静音秒数）。

### 微调手段（生成的是变体 variantId，原曲不变）

用 `svs` 工具 `edit <songId> --name <变体名>`（`input` 或 `--ops` 传 ops JSON 数组），按顺序执行：

- **重写一行/一段的音高、时值、休止（`setNotes`）**：`{"kind":"setNotes","range":"p2","notes":"C4:0.5 D4:0.5 E4:1 R:0.5 G4:1.5"}`。
  - `range` 是 1-based 行范围（`p2`、`p1..p3`、`all`）；`notes` 是 `音高:拍数` token（`C4`、`F#4`、`Bb3` 或 MIDI 数字），`R:拍数` 表示休止（`R` 不写 `SP`/`AP`，也不产音符）。
  - 替换后音符数与原来相同时**逐位保留原歌词**；新增音符自动填默认“呐”，之后用 `lyrics update` 改词。后续行自动平移防止重叠。
- **整段移调（`transpose`）**：`{"kind":"transpose","range":"p2..p3","semitones":-2}`（负降正升半音），适合副歌偏高时整体下移。
- **删行（`drop`）**：`{"kind":"drop","range":"p4"}`；**换音节（`setLyrics`）**：`{"kind":"setLyrics","range":"p1","text":"wan feng..."}` 或汉字串，数量须等于该范围音符数。
- **原地改词（不产生变体）**：`lyrics update <songId>`，`input` 传 `"# START_UPDATE 2\n字 - 词 ...\n# END_UPDATE\n"`，每行 token 数须等于该行音符数（拖音续音符位置写 `-` 并用空格分开最稳）。

### 用 svs_sing 试唱

1. 先 `"svs song brief <songId>"`（读变体用命令 `"song brief <songId> --variant v1"`）确认每行音符数与 range。
2. 调 `svs_sing`：`songId`、`lines: [{ line, syllables }]`（可选 `range` 如 `"p2..p3"`、`variantId`、`breatheAfter`）。
3. `syllables` **每个音符一个 token**（数量 = 该行音符数）：
   - 普通汉字音符写**无声调拼音**（多音字按语境选读音；写汉字会被拒）。
   - **拖音续音符（歌词为 `-`）在对应位置写 `-`**，DCsynth 会把它并入前一个音节的时长预算、不重复发声母韵母。例如“云”唱两音、“洲”唱一音时写 `yun - zhou`。
   - 句间静音已自动处理；换气写进 `breatheAfter`（只能取 `song brief` 末行 `breathe` 列出的音符号），或在个别音符上用 `SP`/`AP`（会占该音符渲染）。
   - `language` 省略即用歌曲默认语言（`zh`）。

## 兜底：手写整份谱面 `svs compose`

只在用户给了明确谱面、必须精确拼接多段成一首曲目，或自动旋律完全不合要求时再用 `svs` 的 `compose`（`input` 传 JSON）：
`{"title","bpm","meter?","language"?,"intro"?,"lines":[{"notes":"C4:1 D4:0.5 R:0.5 E4:1","lyrics":"晚 风 吹 起","language"?,"annotation"?}]}`。
- `notes` token 为 `音高:拍数`（拍数省略=1，可写分数如 `1/2`）或 `R:拍数`；音符连续排布，行界即分行；第 1 行不能以 `R` 开头、最后一行不能以 `R` 结尾。
- `lyrics` 音节数必须等于该行音符数（`zh` 按汉字逐字拆，非 `zh` 按空格拆，省略时填默认“呐”/`la`）。手写多段拼接时把各段生成的音符转成这种 token 合并成一份 `lines` 即可（`notes show --full --json` 可取精确 `start`/`dur`/`midi`）。

## 常见错误

- 给 `intent` 传 `meter`、`style`、`phonemes` 或未列字段 → 422；拍号固定 4/4，只传 6 个允许字段。
- `vocalRange` 顺序写反或超出 35–94、`key` 写成数字 ID、`tempo` 超出 30–300 → 本地或 422 拒绝。
- 以为调 `tempo` 或 `section` 就会明显改变节奏快慢/主副歌对比 → 它们影响有限，要靠歌词句长、`vocalRange`、`mood` 和 `creativity`。
- `svs_sing` 音节数对不上音符数 → 有拖音时漏写了 `-` 续音符；先 `song brief` 或 `notes show` 核对每行音符数。
- 在 `setNotes` 里写 `SP:1` 休止 → 写 `R:1`；`SP`/`AP` 只用于 `svs_sing` 的音节 token。
