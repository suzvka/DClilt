# DClilt 一键安装（给 Agent 的指引）

用户对你说「安装这个链接中的插件」时，按本文件执行，无需先读其他文档。
仓库：`https://github.com/suzvka/DClilt`　本文件：`https://raw.githubusercontent.com/suzvka/DClilt/main/INSTALL.md`

DClilt 是给聊天 agent 用的歌声合成（SVS）插件：把 MIDI 曲谱学进曲库，改词 / 分行 / 变调，再让 agent 唱歌。
它有三个宿主，**先确认用户用的是哪一个**，再执行对应章节：

| 宿主 | 迹象 | 去哪一节 |
|---|---|---|
| AstrBot（4.29+） | 有 AstrBot WebUI / `data/plugins` 目录 | [§1 AstrBot](#1-astrbot) |
| MaiBot（1.4.x / 1.5.x） | 有 MaiBot 主程序 / `plugins` 与 dashboard / 工作区 `bots` 或 `data/plugins` 目录 | [§2 MaiBot](#2-maibot) |
| DeepSeek Harness（DSH） | 有 `dsh` 命令 / 设置页 | [§3 DeepSeek Harness](#3-deepseek-harness-dsh) |

用户没说是哪个宿主时，先检查环境；仍无法判断就问一句。

只处理当前宿主的安装与更新：仅放宽某一宿主兼容性声明的版本变更不影响其他宿主的运行时，不要因此建议或引导其他宿主的用户升级、重装。

## 0. 硬前置

```sh
python --version  # AstrBot 一键脚本需要；Linux 无 python 时试 python3，Windows 可用 py -3
```

- **Node.js ≥ 22.19（AstrBot / MaiBot 侧自动补装，一般无需手动安装）**：
  - 方式 A 脚本找不到或版本过低时会自动下载便携 Node 22 到 `<data-dir>/runtime/`（国内 npmmirror 镜像优先、官方源回退，SHA256 校验），
    插件运行时也会优先使用它，并可在运行期缺失时自动补装。下载的私有 Node 放在数据目录，**升级插件不丢失**。
  - 若脚本在宿主机运行而 AstrBot 在 Docker 容器内（例如 Windows 宿主 + Linux 容器），两者平台不同，容器内首次调用工具时会自动补一份容器平台的私有 Node。
  - 只有自动下载失败（断网、musl/Alpine 系统）时才需手动安装 Node 22.19+ 并在插件配置 `node_path` 填绝对路径（可用环境变量 `DCLILT_NODE_MIRROR` 指定自定义镜像源）。
  - MaiBot 侧：插件会自动探测系统 Node，找不到时在首次工具调用或 WebUI「合成服务设置 → 检测/修复运行环境」时下载便携运行时到 `<data_dir>/runtime/`（`<data_dir>` 默认 `data/plugins/suzvka.dclilt/`）；也可在插件配置 `bridge.node_path` 填绝对路径。
  - DSH 侧本身就是 Node 进程，宿主机自带 Node 即可（要求 ≥ 22.19）。
- **DCsynth API Token（`dcs_sk_...`）与声库**：唱歌必需，安装不需要。**不要让用户把 Token 发到群聊或聊天里**；
  指引用户本人打开 <https://dcsynth.coze.site/web/account> 登录/注册 →（未订阅先点「订阅免费版」）→ 点「创建 API Key」→ 立即复制
  （完整密钥只显示一次），再粘贴到 WebUI「DClilt 曲库 → 合成服务设置」的 API Token 输入框保存，并在下方声库列表点选声库。
  （Token 存配置键 `dcsynthToken`，也可用环境变量 `DCSYNTH_API_TOKEN`。）
- **开启写入（可选）**：聊天里让 agent 学新歌、用画布创作/改歌（`svs_melody`、`svs_canvas_edit`、`svs_canvas`）需要打开 `allow_writes`（AstrBot 插件配置 / MaiBot `bridge.allow_writes`）；默认只读（可看曲库、唱已有歌，也可用 `svs_canvas_read` 看草稿）。

---

## 1. AstrBot

两条安装路径，优先用方式 A；AstrBot 在容器/另一台机、当前环境看不到它的数据目录时用方式 B。

### 方式 A：一键脚本（推荐，Agent 直接执行）

在**能读写 AstrBot 数据目录**的机器上执行：

```sh
git clone --depth 1 https://github.com/suzvka/DClilt.git
python DClilt/tools/install-astrbot.py
```

- 脚本会自己找 AstrBot 根目录：`$ASTRBOT_ROOT`、当前目录及其上级、常见安装位置。
  找不到或发现多个候选时，脚本会报错并列出候选 / 已尝试路径，此时加 `--astrbot-root <AstrBot 根目录>` 指定。
- **AstrBot 根目录** = 下面包含 `data/plugins` 的那个目录。数据目录已挂载到宿主机时，传**挂载后的宿主路径**给 `--astrbot-root` 即可；
  只能在容器内看到 `/AstrBot`、宿主机没有对应目录时改用方式 B（WebUI 从链接安装）。
- 没有 git 时，下载 `https://github.com/suzvka/DClilt/archive/refs/heads/main.zip` 解压后，在解压目录运行同一个脚本。
- 脚本会：自动检测/下载 Node ≥ 22.19 → 打包插件 → 把旧版备份到 `<root>/data/plugin_backups/` → 写入
  `<root>/data/plugins/astrbot_plugin_dclilt` → 跑 CLI 自检。不改动曲库数据与插件配置，也**不会重启 AstrBot**。
- 常用参数：`--astrbot-root PATH`、`--node PATH`（指定自检用 Node，指定了就不自动补装）、`--no-ensure-node`（禁止自动下载 Node）、
  `--json`（机器可读结果）、`--dry-run`（只打包自检，不写入）。
- **成功判定**：退出码 `0` 且输出 `[dclilt] OK  astrbot_plugin_dclilt -> ...`；`--json` 时 `"ok": true`。
  这只代表文件已写入且打包自检通过，**不代表 AstrBot 已加载插件**——继续做下面的「激活与配置」。

### 方式 B：用插件链接直装（或插件市场）

安装链接：`https://github.com/suzvka/astrbot_plugin_dclilt`

- 在 **AstrBot WebUI → 插件 → 从链接安装** 填入上面的链接（独立插件仓库，由 DClilt 的 CI 从 main 自动构建同步，
  目录根即插件根，含 `INSTALL.md` 与 `README.md`）。也可在 AstrBot 插件市场的「媒体」分类搜索 **SVS 歌声合成**
  （`astrbot_plugin_dclilt`）安装。
- 如果该仓库报「未找到 metadata.yaml」或无法访问，改用方式 A。
- 方式 B 装完无需手动装 Node：插件首次被调用时会自动下载便携 Node；也可打开「DClilt 曲库 → 合成服务设置」点「检测/修复运行环境」提前装好。

### 安装后：激活与配置（AstrBot）

1. **激活**：AstrBot WebUI → 插件页 重载 `astrbot_plugin_dclilt`（文件监听通常会自动加载；插件列表没出现就重启 AstrBot）。
   - 如果你能操作 AstrBot WebUI 或重启它所在的容器/进程（如 `docker restart <容器>`），直接做。
   - 如果做不到，**停下来明确告诉用户需要重载/重启**；不要因为脚本自检通过就宣称插件已生效。
   - 重载成功的日志标志：AstrBot 日志出现 `SVS ready: ... tools, data ..., writes ...` 一行
     （Docker 可用 `docker logs <容器> --tail 200` 查看）。
2. **验证曲库**（期望输出 `{"songs":[],"total":0}`）：
   - `<data-dir>` 固定为 `<root>/data/plugin_data/astrbot_plugin_dclilt`（即 `StarTools.get_data_dir` 目录），插件不提供自定义路径配置。
   - 在 AstrBot 运行环境里执行（容器内把路径换成容器内路径）：

   ```sh
   node "<root>/data/plugins/astrbot_plugin_dclilt/vendor/bin/svs.mjs" --data-dir "<data-dir>" song list --json
   ```

   - 在宿主机跑通只证明包完整（宿主机没有 Node 时这步命令跑不通也没关系）；**是否已加载**看上一行的 `SVS ready:` 日志、插件页里的工具出现或「DClilt 曲库」页面可打开。
   - 想提前确认/修复容器内 Node：打开「DClilt 曲库 → 合成服务设置 → 运行环境（Node.js）」点「检测/修复运行环境」。
3. **配置合成服务**（引导用户本人去 WebUI 设置页填 Token，**不要在聊天里索取 Token**）：
   - 界面（推荐）：WebUI → 插件详情 → **DClilt 曲库** → **合成服务设置**；Token 直达获取页 <https://dcsynth.coze.site/web/account>。
     粘贴 Token 保存后，声库下拉/声库列表会自动加载，点选一个即可。也可用 CLI：

   ```sh
   node "<root>/data/plugins/astrbot_plugin_dclilt/vendor/bin/svs.mjs" --data-dir "<data-dir>" config set dcsynthSinger "<声库名>"
   ```

   备选 CLI 方式：Token 只能从 stdin 传入（不要放进命令行参数，避免留在历史/进程列表；也不要把含 Token 的命令贴到群聊里）。由用户本人把 Token 写入临时文件 `token.txt`：

   ```sh
   # bash / sh
   node "<root>/data/plugins/astrbot_plugin_dclilt/vendor/bin/svs.mjs" --data-dir "<data-dir>" config set dcsynthToken --stdin < token.txt
   ```

   ```powershell
   # Windows PowerShell（不支持 < 重定向，改用管道）
   Get-Content token.txt | node "<root>/data/plugins/astrbot_plugin_dclilt/vendor/bin/svs.mjs" --data-dir "<data-dir>" config set dcsynthToken --stdin
   ```

   配置完成后删除 `token.txt`（Token 以明文保存在 `<data-dir>/config.json`，注意文件权限）。
4. **可选：打开写入**。编辑 `<root>/data/config/astrbot_plugin_dclilt_config.json` 把 `"allow_writes"` 设为 `true`
   （文件不存在就创建，内容为 `{"allow_writes": true}`；已有文件只改这一个键），或 WebUI 插件配置里打开，然后重载插件。
5. **开始使用**：
   - 聊天里发 `.mid` / `.midi` / `.kar` 文件 → agent 解析候选声部并询问用户选哪条 → 执行 `svs import learn <sha256> <candidateId> --title <歌名>` 入库。
   - 说「唱《歌名》」→ agent 先 `svs song brief <id或歌名>`，再 `svs_sing`；音频直接发回会话。
   - WebUI 的 **DClilt 曲库** 页面可导入、编辑断行/逐音歌词/行内注释、配置合成服务。

---

## 2. MaiBot

适用：MaiBot 主程序 1.4.x / 1.5.x（插件 manifest 兼容区间 `1.4.0–1.5.99`）、配套 dashboard 支持 `webui.json` `schema_version: 2` 的自定义插件页；插件 id `suzvka.dclilt`（`maibot-plugin-sdk >= 2.24` 由 MaiBot Runner 自带）。

### 安装

- **镜像仓库 / 插件市场（推荐）**：`https://github.com/suzvka/maibot_plugin_dclilt`（由 DClilt 的 CI 从 main 自动构建同步，仓库根即插件根，内含已打包的 `vendor/` 与 `webui/library.html`）。按 MaiBot 插件市场流程安装，或克隆/下载 Release 源码包后放入 MaiBot 的 `plugins/suzvka.dclilt/` 目录。
- **本地构建**：在 DClilt 仓库执行 `npm install` → `npm run build:maibot`，把 `.out/maibot/dclilt-maibot-<version>.zip` 解压到 `plugins/suzvka.dclilt/`。

### 激活与配置

1. 重载插件或重启 MaiBot。插件固定数据目录为 `data/plugins/suzvka.dclilt/`（`ctx.paths.data_dir`）：曲库 `library.json`、媒体 `<data_dir>/media/`、导出兜底 `<data_dir>/exports/`、上传临时文件 `<data_dir>/uploads/`、Node 运行时 `<data_dir>/runtime/`。
2. 插件注册了全部 6 个核心工具：`svs`、`svs_sing`、`svs_melody`、`svs_canvas`、`svs_canvas_read`、`svs_canvas_edit`。默认只读（`bridge.allow_writes = false` 时统一向核心传 `--read-only`）；需要聊天里学歌/改谱时在 MaiBot 插件配置中把 `bridge.allow_writes` 设为 `true` 并重载。
3. 插件配置（`config.toml`，由 MaiBot 管理，**不要删除 `plugin.config_version`**）：
   - `plugin.config_version`：`"1.0.0"`（配置版本号，保留）
   - `bridge.node_path`：`""`（Node 22.19+ 绝对路径；留空自动探测/下载）
   - `bridge.wait_ms`：`90000`（单次合成等待上限，10000–100000 毫秒）
   - `bridge.allow_writes`：`false`
4. **交付边界（重要）**：插件只负责把音频合成出来并交付文件位置。`svs_sing` 在后台合成（core 原生 `--async`），工具立即返回 `pending` 与 `jobId`；完成后通过 `maisaka.proactive.trigger` 唤醒该聊天流的主 agent，并在唤醒内容里给出 `<data_dir>/media/<jobId>.wav` 的本地绝对路径，也可用 `svs` 工具执行 `audio <jobId> --json` 找回。**插件本身不会向聊天发送语音或文件**，也不替上层决定用语音条、文件还是链接；若要在 QQ 里发语音/文件，需要由 MaiBot 宿主或额外的发送类插件/回复扩展消费该文件路径，或在回复中给出链接。
5. **配置合成服务（引导用户本人操作，不要在聊天里索取 Token）**：MaiBot WebUI 侧栏打开「DClilt 曲库 → 合成服务设置」，粘贴 DCsynth API Token（获取方式见 §0）并点选声库；配置写入 `<data_dir>/config.json`（不在 `config.toml`）。
6. **曲库编辑器**：同一页面可导入曲谱（分块上传后交核心分析）、分句编辑、打开乐谱编辑器、试听（后台任务轮询）与导出 MIDI。MaiBot 沙箱 iframe 可能拦截浏览器下载，导出时同时把 `.mid` 保存到 `<data_dir>/exports/`（服务器端兜底路径）；`.osr` 备份下载在沙箱内不可用。耗时操作（合成试听、词典/声库查询、曲谱分析、运行环境补装）均在后台任务中执行并轮询结果。
7. **聊天侧导入曲谱**：群文件若被适配器转成带链接文本，直接把其中的 `http(s)` 直链（或本地路径）传给 `svs` 的 `import analyze`；不要传 OneBot `file_id`。

---

## 3. DeepSeek Harness (DSH)

前置：环境里有 `dsh` 命令，Node.js ≥ 22.19；`engines.dsh` 为 `>=0.2.0-rc.2 <0.5.0-0`（覆盖 DSH 0.2.x、0.3.x、0.4.x）。已在 0.2/0.3 正常使用的用户无需为适配 0.4 升级插件。

```sh
dsh plugin --profile web add dsh-dclilt
```

- 安装后即挂载，无需重启。
- **验证**：打开 **设置 → 歌声合成**，能看到曲库面板；工具 `svs`、`svs_sing`、`svs_melody`（乐段旋律创作写画布）、`svs_canvas`（画布生命周期）、`svs_canvas_read` / `svs_canvas_edit`（画布源文本读写）已注册。
- **配置**：指引用户本人在设置页的 **合成服务设置** 填声库名与 Token（Token 获取地址同上；不要在聊天里索取 Token）。
- 如果 `add dsh-dclilt` 报找不到包（404 / not found）：说明当前环境的包源里没有发布 `dsh-dclilt`，**不要重复重试或猜测其它包名**，
  如实告诉用户该安装通道当前不可用。
- 安装与使用说明见仓库 [README.md](https://github.com/suzvka/DClilt/blob/main/README.md) 的 `Install and use (DeepSeek Harness)` 一节。

---

## 4. 验收清单（全部完成后才算装好）

- [ ] AstrBot：Node 运行时已自动解析/补装（设置页「运行环境（Node.js）」卡片显示「可用」）。
- [ ] AstrBot：插件列表中 `astrbot_plugin_dclilt` 已启用，日志出现 `SVS ready:`；工具 `svs`、`svs_sing`、`svs_canvas_read` 出现
  （`allow_writes` 解锁乐段旋律创作 `svs_melody`、画布编辑 `svs_canvas_edit` / 生命周期 `svs_canvas` 与曲库管理写操作）；「SVS 曲库」页面可打开。
- [ ] MaiBot：插件 `suzvka.dclilt` 已加载且 6 个工具在工具列表中可见（`visible`）；WebUI 侧栏「DClilt 曲库」可打开；插件数据目录 `data/plugins/suzvka.dclilt/` 包含 `library.json` 与 `media/`；已向用户说明交付边界（插件只给音频路径，不自动发语音/文件）。
- [ ] 验证命令 `song list --json` 返回 JSON（不是报错）。
- [ ] DSH：设置页可见「歌声合成」；工具已注册。
- [ ] 已指引用户本人在 WebUI 设置页粘贴 Token（未在聊天中收集 Token）并选择声库；已确认是否需要 `allow_writes`。
- [ ] 如果当前环境无法重载 AstrBot 或打开 WebUI，已明确告知用户还差哪一步。

## 5. 失败对照

| 现象 | 处理 |
|---|---|
| 脚本报「未找到 AstrBot 根目录」 | 确认包含 `data/plugins` 的目录，传 `--astrbot-root <路径>` 或设 `ASTRBOT_ROOT`；AstrBot 在 Docker 且数据目录未挂载到宿主机时改用方式 B |
| 脚本报「发现多个 AstrBot 根目录」 | 用 `--astrbot-root` 指定真正在运行的那个（其 `data/plugins` 下有已装插件） |
| 脚本报自动下载 Node 失败 | 检查网络/镜像可达性，可设 `DCLILT_NODE_MIRROR` 换镜像；或手动装 Node ≥ 22.19 后用 `--node` 指定路径（Alpine/musl 需系统包管理器装 Node） |
| 插件已装但聊天里提示 Node 自动补装失败 | 到 WebUI「合成服务设置 → 运行环境」点「检测/修复运行环境」重试；仍失败则手动装 Node 并在插件配置 `node_path` 填绝对路径后重载 |
| 聊天里提示缺 Token / Token 失效（`MISSING_CREDENTIAL` / `INVALID_CREDENTIAL`） | 不要重试，引导管理员打开 <https://dcsynth.coze.site/web/account>（失效则点「重新生成」）签发 Key 后去「合成服务设置」粘贴 |
| 插件列表没有 `astrbot_plugin_dclilt` 或日志没有 `SVS ready:` | 确认 `<root>/data/plugins/astrbot_plugin_dclilt/main.py` 存在；在 WebUI 重载插件或重启 AstrBot，再看日志 |
| `config set dcsynthToken --stdin` 报语法错误 | Windows PowerShell 不支持 `<` 重定向；用 §1 的 PowerShell 管道写法（`Get-Content token.txt \| ...`） |
| 安装时提示 AstrBot 版本不支持 | 需要 AstrBot 4.29.x / 4.30.x（4.x） |
| 聊天里学歌/改词没反应 | 未开启 `allow_writes`（默认只读）；或文件不是 `.mid/.midi/.kar` |
| 唱歌失败 / 没声音 | 声库名、Token、合成服务可达性；平台是否支持语音/文件消息 |
| 页面显示只读 | 登录 AstrBot WebUI 后刷新，或打开 `allow_writes` 作为管理开关 |
| DSH：`add dsh-dclilt` 提示找不到包 / 404 | 当前包源里没有 `dsh-dclilt`；如实告知用户，不要重复重试 |
| MaiBot：工具报找不到 Node | 在插件配置 `bridge.node_path` 填 Node ≥ 22.19 绝对路径后重载，或在 WebUI「合成服务设置 → 检测/修复运行环境」重试自动下载 |
| MaiBot：合成完成但没收到主动通知 | 当前 MaiBot 主动聊天策略可能拒绝 `maisaka.proactive.trigger`；音频文件仍在 `data/plugins/suzvka.dclilt/media/`，让机器人执行 `svs` 的 `audio <jobId> --json` 取回路径 |
| MaiBot：插件配置报 `config_version` 错误 | 保留 `config.toml` 中的 `plugin.config_version = "1.0.0"`，不要删除该字段 |
| MaiBot：QQ 里没有收到语音/文件 | 插件按设计只交付音频文件路径给主 agent，不会自行发送；需要宿主或额外的语音/发送类插件消费该路径 |
