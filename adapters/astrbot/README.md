# AstrBot SVS

![SVS 歌声合成](https://cdn.jsdelivr.net/gh/suzvka/astrbot_plugin_dclilt@main/logo.png)

把 dclilt 的曲库、变调和歌声合成接到 AstrBot 上。插件把共享的 `svs` 路由注册成 LLM 工具；
`svs_sing` 异步提交合成并在完成后唤醒模型，再由模型通过 `svs` 的 `audio <jobId>` 子命令决定发语音还是音频文件。

- 适用：AstrBot 4.29.x / 4.30.x（4.x），Node.js >= 22.19。
- 曲库在插件内是**共享**的：所有会话看到同一批歌曲和变体。
- 首次加载时若还没有 `library.json`，会自动向曲库写入开箱示例《小星星》（6 行 × 7 音符）；已有曲库不受影响。
- 默认**只读**：模型只能看曲库和唱歌；导入、填词、删除等写操作需要打开 `allow_writes`（见下）。
- 用户在聊天里直接发 MIDI 文件即可让模型学新歌：插件解析出候选声部并交给模型转述，**选哪条是旋律仍由用户拍板**。

## 安装

**一键安装（推荐，给 agent 或命令行用）**：在能访问 AstrBot `data/plugins` 的机器上：

```sh
git clone --depth 1 https://github.com/suzvka/DClilt.git
python DClilt/tools/install-astrbot.py
```

脚本会先自动寻找 AstrBot 根目录（`$ASTRBOT_ROOT`、当前目录及上级、常见安装位置），找不到或有多个候选时
再加 `--astrbot-root <AstrBot 根目录>` 指定。脚本检查 Node 版本、打包插件、备份旧版并写入
`<root>/data/plugins/astrbot_plugin_dclilt`，最后用临时曲库自检；`--json` 输出机器可读结果，
`--dry-run` 只打包自检不写入。成功输出 `[dclilt] OK`（只代表已写入且自检通过，不代表 AstrBot 已加载）。

**链接直装 / 插件市场**：AstrBot WebUI → 插件 → 从链接安装，填
`https://github.com/suzvka/astrbot_plugin_dclilt`（独立插件仓库，由 DClilt 的 CI 从 main 自动构建同步，
目录根即插件根，含 `INSTALL.md` 与 `README.md`）；也可在 AstrBot 插件市场搜索 **SVS 歌声合成** 安装。

完整的前置条件、验证与失败对照见 [INSTALL.md](https://github.com/suzvka/DClilt/blob/main/INSTALL.md)。

**手动安装**：

1. 在仓库根目录打包（会把 `bin/`、`core/` 和工具目录一并放进 ZIP）：

   ```sh
   python tools/package-astrbot.py
   ```

   产物是 `astrbot_plugin_dclilt.zip`。

2. 打开 AstrBot WebUI → **插件** → **安装插件** → 上传这个 ZIP，然后启用插件并重载。
3. 在插件配置里按需填写 `node_path` 和 `data_dir`，保存后重载插件。

AstrBot 镜像默认没有 Node.js。确认容器内能执行 `node --version`，否则先安装 Node 22.19+，再把
`node_path` 指到它的绝对路径。

## 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| `node_path` | `node` | Node.js 可执行文件；用绝对路径可避免 PATH 问题 |
| `data_dir` | 空 | 独立曲库的绝对路径，如 `/AstrBot/data/svs`；留空则用 `data/plugin_data/astrbot_plugin_dclilt/svs` |
| `wait_ms` | `90000` | 单次合成的等待上限（毫秒），超时返回失败；工具声明的执行超时会比它多 15 秒 |
| `allow_writes` | `false` | 允许聊天工具用户修改曲库（学习新曲、写谱新建、改词、重命名、简介、删除、创建变体）；不影响 WebUI 的「SVS 曲库」页面 |

并发与重试不在这里配置，而在曲库自己的配置里（`svs` 的「合成服务设置」或 `POST /svs/api/config`）：
`synthConcurrency` 默认 3（同时发出几句），`synthRetries` 默认 2（每句失败后最多再试几次，只对限流、
超时和 5xx 这类可重试的失败生效）。

`data_dir` 应当是持久化目录，并且**不要和正在运行的 DSH 实例共用**：两边都会写 `library.json` 和 `media/`。
需要只读预览时保持 `allow_writes=false` 即可；也可以保留只读默认，再在 AstrBot WebUI 的工具权限里把
`svs` 设为 admin，只让管理员改曲库。

## 导入一首歌

**在聊天里直接发**：打开 `allow_writes` 后，用户把 `.mid` / `.midi` / `.kar` 文件发进会话即可。插件解析曲谱，
把候选声部（每条轨道/通道一行，附音符数、音域、单音比例等客观测量）连同 sha256 句柄注入本轮请求；模型转述
列表、询问用户选哪条，再执行 `svs import learn <sha256> <candidateId> --title <歌名>` 入库。**哪条线是主旋律
由用户拍板**，模型不自行选择；同一条消息被 agent 循环请求多次时只注入一次。

**管理员手动导入**：也可以在 WebUI 的「SVS 曲库」页面完成；或在插件安装目录用 CLI：

```sh
cd /AstrBot/data/plugins/astrbot_plugin_dclilt
export SVS_HOME=/AstrBot/data/svs          # 与 data_dir 保持一致

node vendor/bin/svs.mjs import analyze song.mid
node vendor/bin/svs.mjs import learn <sha256> t1c0 --title 晚风 --name song.mid
node vendor/bin/svs.mjs song list --json
```

`import analyze` 列出候选轨和测量数据（`--json` 给机器可读输出），选定候选 ID 后 `import learn` 入库。
然后配置合成服务：

```sh
export DCSYNTH_API_TOKEN=...               # 供 AstrBot 进程继承
node vendor/bin/svs.mjs config set dcsynthSinger YOUR_VOICE
```

也可以把 token 写进曲库配置（本地明文，注意文件权限）：

```sh
node vendor/bin/svs.mjs config set dcsynthToken --stdin < token.txt      # bash / sh
Get-Content token.txt | node vendor/bin/svs.mjs config set dcsynthToken --stdin   # PowerShell
```

每个音符都必须有歌词；休止和呼吸显式写 `SP` / `AP`。用 `lyrics update` 从标准输入填词：

```sh
node vendor/bin/svs.mjs lyrics update sq_1a2b3c <<'EOF'
# START_UPDATE 1
晚风 轻轻 吹过
# END_UPDATE
EOF
```

分行也可以直接改（音符编号从 1 开始）：

```sh
node vendor/bin/svs.mjs song breaks sq_1a2b3c 5,9        # 第 2 行从第 5 个音开始，第 3 行从第 9 个音开始
node vendor/bin/svs.mjs song breaks sq_1a2b3c --gap 1.5  # 按静音重新分行
node vendor/bin/svs.mjs song breaks sq_1a2b3c --none      # 合并成一行
```

行内注释是给模型看的单行提示（演唱处理或段落划分），不会进入合成请求：

```sh
node vendor/bin/svs.mjs annotations add sq_1a2b3c --line 2 --kind sing "副歌加强气息，句尾渐弱"
node vendor/bin/svs.mjs annotations add sq_1a2b3c --line 5 --kind section "桥段从这里开始"
node vendor/bin/svs.mjs annotations show sq_1a2b3c --json
```

如果同时安装了 dclilt 的 DSH 面板，也可以在面板的「曲库 → 编辑」里完成逐音填词、分行和行内注释；DSH 面板和
AstrBot 的「SVS 曲库」页面走的是同一份 `core/editing.js`，没有第二套规则。

## 曲库管理页面（WebUI）

插件在 AstrBot WebUI 里注册了一个独立页面 **SVS 曲库**（插件详情页打开，源文件在 `views/library/`）。
页面就是 dclilt 的共享组件 `web/svs-panel.js`，通过插件的两个 Web API 调用 `vendor/bin/svs-api.mjs`：

- **曲库**：列表、打开、编辑（断行、逐音歌词、行内注释、标题/简介）、删除；
- **导入曲谱**：选择 MIDI → `analyze` 返回候选轨 → 选一条入库；
- **合成服务设置**：声库、合成地址、Token。Token 只写进曲库的 `config.json`，页面只拿到
  `dcsynthTokenConfigured`，不回传明文。

写操作要求请求带登录用户名；如果 AstrBot 关闭了 WebUI 鉴权（或 4.29 的 Quart 兼容层拿不到用户名），
页面会显示只读提示，此时可以在插件配置里打开 `allow_writes` 作为管理开关——注意它同时会放开聊天工具的
写权限。读取和唱歌不受影响。聊天工具的 `allow_writes` 与页面登录是“或”的关系。

## 模型工具

| 工具 | 作用 |
|---|---|
| `svs` | 曲库与音频命令行：`song brief`（演唱前的一屏）、`audio <jobId> [--mode voice\|file]`（按合成任务 ID 找回缓存音频并以语音或文件发送到当前会话）、`song list/show`、`lyrics show`、`notes show`、`annotations show`、`guide`（技能库：`guide list` 列内置+用户技能、`guide <name>` 读正文、`guide compose` 读内置作曲指南；写入模式下还可用 `guide install <目录\|SKILL.md\|URL> [--name N] [--force]`、`guide remove <name>`）、`caps`、`help`；写入模式下还有 `import analyze/learn`（学习新曲）、`compose`（stdin JSON 写谱）、改名、简介、复制、断行、删除、注释增删改 |
| `svs_compose` | 直接写谱新建曲目：每行一串 `音高:拍数` token（`C4:1 F#4:0.5 R:1`）+ 可选歌词（省略则该行每个音符默认“呐”），返回 songId；仅在 `allow_writes=true` 时注册 |
| `svs_sing` | 异步提交演唱任务，必须带 `lines`（每行一项，每个音符一个发音音节）和 `language`（如 `zh`、`en`，须为声库支持的演唱语言），校验后立即返回 `jobId`，后台合成完成后自动唤醒模型，再由模型调用 `svs` 执行 `audio <jobId>`（可选 `--mode voice\|file`）发送音频；`songId` 可以直接写歌名 |
| `svs_edit` | 按行区间创建变体（变调、移位、删音、改词）；仅在 `allow_writes=true` 时注册 |
| `svs_usage` | 查当前 DCsynth 账户的配额与用量：套餐、额度窗口与刷新时刻、已用/剩余 credits、本窗口调用数与音频/GPU 时长；只读，不消耗额度 |

插件 ZIP 把 core 默认的 `skills/compose/SKILL.md` 放在插件根 `skills/` 下，AstrBot 的 SkillManager 会自动把它列为插件技能 `compose`（只读、默认启用）；模型读到技能描述后，用 `svs` 的 `guide compose` 即可取到同一份正文，不依赖 Computer Use 或文件读取工具。用户在曲库数据目录 `/skills` 下通过 `guide install` 添加的自定义技能由 core 技能库统一管理，通过 `svs guide list` / `guide <name>` 读取；`guide install` 与 `guide remove` 属于写操作，受 `allow_writes` 限制。

示例对话：

```
(用户发来 song.mid) 把这首学进曲库
→ 候选声部已由插件解析并注入：t0c0（12 音，C4–A4，单音 100%）…；问用户哪条是旋律、歌名是什么
→ svs import learn ab12cd34ef t0c0 --title 晚风

列出曲库里的歌
→ svs song list

唱《晚风》的主歌
→ svs song brief sq_1a2b3c
→ svs_sing songId=sq_1a2b3c range=p1..p8 language=zh lines=[{"line":1,"syllables":"wan feng qing qing chui guo …"}]

把《晚风》第二行歌词改成「晚风轻轻吹过」
→ svs lyrics show sq_1a2b3c --lines 2
→ svs lyrics update sq_1a2b3c   (input: # START_UPDATE 2 / 晚风轻轻吹过 / # END_UPDATE)

把副歌降两个半音再唱一遍
→ svs_edit songId=sq_1a2b3c ops=[{"kind":"transpose","range":"p5..p8","semitones":-2}]
→ svs_sing songId=sq_1a2b3c variantId=v1 range=p5..p8 language=zh lines=[{"line":5,"syllables":"wan feng qing qing chui guo …"}]
```

`svs_sing` 按行提交歌词：`lines` 每项对应一行，`syllables` 里每个音符一个发音音节、空格分隔，休止写
`SP`、呼吸写 `AP`；必须显式传 `language`（如 `zh`、`en`，须为所选声库支持的演唱语言）：zh 写无声调拼音
（汉字被拒），其他语言按该语言书写，英文一音符一音节、多音节词拆开写（如 `hel lo`）。
先 `svs song brief sq_xxx` 一屏拿到每行的行号、音符数，以及可直接照抄的 `range`、每行
音节数与可换气的音符号（末行 `· breathe 21, 33, …`：行内静音 ≥0.15 秒即可换气，行末要先让 0.3 秒给下一句，
故需 ≥0.45 秒；brief 只列真正可用的位置，别的位置在送唱前就会被拒绝）；唱变体时 brief 加 `--variant v1`，因为变体的编辑
可能重新分行，行号与音符数会和原曲不同。合成服务只按这串音节发音，不会自己把汉字转成读音，所以多音字要在
这里写对。音节数量不符会被直接拒绝；zh 下序列里出现汉字也会被拒绝。可选的 `breatheAfter` 用一个音符编号列表指定
换气位置，取 brief 末行那份即可。

## 发送行为

- `.wav` 在 `--mode voice`（默认）下走语音消息，`--mode file` 或其他本地格式走文件消息；合成服务若只返回远程地址，则回复链接。
- 成功的回执带上渲染事实（`已以语音形式发送《晚风》到当前会话（jobId: ...）：第 1–3 行，21 个音符，20.4s 音频。`），
  模型据此确认音频真的生成了、范围与音符数对得上；音频短于谱面时再附加一行提示。
- 平台必须支持对应的消息类型和**主动发送**。`Context.send_message` 不支持 QQ 官方 API 平台；
  语音/文件在 OneBot、Telegram 等适配器上的支持程度也不同。
- 每次唱歌启动一个独立 Node 进程，不跨调用去重；同一时间可以有多次合成。曲库命令里只有写操作串行
  （`audio`、`song list/brief/show`、`lyrics show`、`notes show`、`annotations show`、`caps` 不加锁），
  所以模型一轮内并发读谱是真的并发，写曲库仍然一条一条来，`library.json` 不会被两个进程互相覆盖。
- 合成失败、平台拒收、路径越界都会以一条文字结果返回，不会让整轮对话报错。

## 排查

| 现象 | 检查 |
|---|---|
| `SVS 调用或发送失败` | AstrBot 日志里的 `SVS:` 行；先在容器内手动跑一遍 `node vendor/bin/svs.mjs song list` |
| 一直超时 | `wait_ms` 是否太小；提供商是否可达；AstrBot 的全局工具超时是否被调低 |
| `SVS: Read-only library...` | 需要修改时把 `allow_writes` 打开并重载插件 |
| 「SVS 曲库」页面显示只读 | 登录 AstrBot WebUI 后刷新；或在插件配置打开 `allow_writes` 作为管理开关 |
| 「SVS 曲库」页面 404 | 确认 AstrBot 支持插件页面（4.29+），重载插件；查看日志里 `plugin Web APIs are unavailable` |
| 页面导入失败 | 容器内 `node --version`、MIDI 大小是否超过 `maxMidiBytes`；看日志里的 `SVS score analysis failed` |
| 聊天里发了 MIDI 没反应 | `allow_writes` 是否打开；文件后缀是否 `.mid/.midi/.kar`；平台是否把文件作为 File 消息段下发；日志里的 `SVS: score hint failed` |
| 没有声音/文件 | 合成服务 token、音色是否正确；平台是否支持该消息类型 |
| 数据丢失/覆盖 | 确认没有和 DSH 共用 `data_dir` |

## 验证

在 dclilt 仓库根目录运行桥接测试。它会从 ZIP 解压插件，用模拟的 AstrBot 4.29 与 4.30 导入面跑通配置、
只读、写入、发送、路径校验、超时和清理，并用同一套模拟请求检查「SVS 曲库」页面的 RPC、曲谱上传、配置与
鉴权：

```sh
python tools/astrbot-check.py
```
