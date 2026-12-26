# DClilt 一键安装（给 Agent 的指引）

用户对你说「安装这个链接中的插件」时，按本文件执行，无需先读其他文档。
仓库：`https://github.com/suzvka/DClilt`　本文件：`https://raw.githubusercontent.com/suzvka/DClilt/main/INSTALL.md`

DClilt 是给聊天 agent 用的歌声合成（SVS）插件：把 MIDI 曲谱学进曲库，改词 / 分行 / 变调，再让 agent 唱歌。
它有两个宿主，**先确认用户用的是哪一个**，再执行对应章节：

| 宿主 | 迹象 | 去哪一节 |
|---|---|---|
| AstrBot（4.29+） | 有 AstrBot WebUI / `data/plugins` 目录 | [§1 AstrBot](#1-astrbot) |
| DeepSeek Harness（DSH） | 有 `dsh` 命令 / 设置页 | [§2 DeepSeek Harness](#2-deepseek-harness-dsh) |

用户没说是哪个宿主时，先检查环境；仍无法判断就问一句。

## 0. 硬前置（先检查，缺了不要硬装）

```sh
node --version    # 必须 >= v22.19
python --version  # 仅 AstrBot 一键脚本需要；Linux 无 python 时试 python3，Windows 可用 py -3
```

- **Node.js ≥ 22.19 是插件运行时依赖**，必须在 **AstrBot 的运行环境**可用，而不只是装脚本的机器上可用。
  - 普通部署：在当前环境跑 `node --version`。
  - AstrBot 在 Docker 里：执行 `docker exec <容器名> node --version`（容器名用 `docker ps` 查）。
    官方镜像默认不带 Node；容器里没有或版本过低 → 先在容器内安装 Node 22.19+，装好插件后在插件配置
    `node_path` 填 Node 的绝对路径。注意 `install-astrbot.py --node <路径>` 只影响安装脚本自检，**不会**改变插件运行时用的 Node。
- **DCsynth 声库名 + Token**：唱歌必需，安装不需要。装完若用户没给，**向用户索取，不要编造**
  （Token 存配置键 `dcsynthToken`，也可用环境变量 `DCSYNTH_API_TOKEN`）。
- **开启写入（可选）**：聊天里让 agent 学新歌、用画布创作/改歌（`svs_melody`、`svs_canvas_edit`、`svs_canvas`）需要打开 `allow_writes`；默认只读（可看曲库、唱已有歌，也可用 `svs_canvas_read` 看草稿）。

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
- **AstrBot 根目录** = 下面包含 `data/plugins` 的那个目录。注意执行环境：
  - 数据目录已挂载到宿主机：传**挂载后的宿主路径**给 `--astrbot-root`，并在容器内用
    `docker exec <容器> node --version` 确认 Node（见 §0）。
  - 只能在容器内看到 `/AstrBot`、宿主机没有对应目录：改用方式 B（WebUI 从链接安装），并同样先确认容器内有 Node。
- 没有 git 时，下载 `https://github.com/suzvka/DClilt/archive/refs/heads/main.zip` 解压后，在解压目录运行同一个脚本。
- 脚本会：检查 Node ≥ 22.19 → 打包插件 → 把旧版备份到 `<root>/data/plugin_backups/` → 写入
  `<root>/data/plugins/astrbot_plugin_dclilt` → 用临时曲库跑 CLI 自检。不改动曲库数据与插件配置，也**不会重启 AstrBot**。
- 常用参数：`--astrbot-root PATH`、`--node PATH`（安装脚本自检用的 Node）、`--json`（机器可读结果）、
  `--dry-run`（只打包自检，不写入）。
- **成功判定**：退出码 `0` 且输出 `[dclilt] OK  astrbot_plugin_dclilt -> ...`；`--json` 时 `"ok": true`。
  这只代表文件已写入且打包自检通过，**不代表 AstrBot 已加载插件**——继续做下面的「激活与配置」。

### 方式 B：用插件链接直装（或插件市场）

安装链接：`https://github.com/suzvka/astrbot_plugin_dclilt`

- 在 **AstrBot WebUI → 插件 → 从链接安装** 填入上面的链接（独立插件仓库，由 DClilt 的 CI 从 main 自动构建同步，
  目录根即插件根，含 `INSTALL.md` 与 `README.md`）。也可在 AstrBot 插件市场的「媒体」分类搜索 **SVS 歌声合成**
  （`astrbot_plugin_dclilt`）安装。
- 如果该仓库报「未找到 metadata.yaml」或无法访问，改用方式 A。
- 方式 B 不做 Node 检查：装完后如果聊天里提示找不到 Node，按 §0 在 AstrBot 运行环境安装 Node 并设置 `node_path`。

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

   - 在宿主机跑通只证明包完整；**是否已加载**看上一行的 `SVS ready:` 日志、插件页里的工具出现或「SVS 曲库」页面可打开。
3. **配置合成服务**（声库名、Token 向用户索取，不要编造）：
   - 界面：WebUI → 插件详情 → **DClilt 曲库** → **合成服务设置**；或 CLI：

   ```sh
   node "<root>/data/plugins/astrbot_plugin_dclilt/vendor/bin/svs.mjs" --data-dir "<data-dir>" config set dcsynthSinger "<声库名>"
   ```

   Token 只能从 stdin 传入（不要放进命令行参数，避免留在历史/进程列表）。先把 Token 写入临时文件 `token.txt`：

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

## 2. DeepSeek Harness (DSH)

前置：环境里有 `dsh` 命令，Node.js ≥ 22.19；支持 DSH 0.2.0+（含 0.3.0，见 `package.json` 的 `engines.dsh`）。

```sh
dsh plugin --profile web add dsh-dclilt
```

- 安装后即挂载，无需重启。
- **验证**：打开 **设置 → 歌声合成**，能看到曲库面板；工具 `svs`、`svs_sing`、`svs_melody`（乐段旋律创作写画布）、`svs_canvas`（画布生命周期）、`svs_canvas_read` / `svs_canvas_edit`（画布源文本读写）已注册。
- **配置**：在设置页的 **合成服务设置** 填声库名与 Token（同样先向用户索取，不要编造）。
- 如果 `add dsh-dclilt` 报找不到包（404 / not found）：说明当前环境的包源里没有发布 `dsh-dclilt`，**不要重复重试或猜测其它包名**，
  如实告诉用户该安装通道当前不可用。
- 安装与使用说明见仓库 [README.md](https://github.com/suzvka/DClilt/blob/main/README.md) 的 `Install and use (DeepSeek Harness)` 一节。

---

## 3. 验收清单（全部完成后才算装好）

- [ ] AstrBot：插件运行环境有 Node ≥ 22.19（Docker 用 `docker exec <容器> node --version` 验证）。
- [ ] AstrBot：插件列表中 `astrbot_plugin_dclilt` 已启用，日志出现 `SVS ready:`；工具 `svs`、`svs_sing`、`svs_canvas_read` 出现
  （`allow_writes` 解锁乐段旋律创作 `svs_melody`、画布编辑 `svs_canvas_edit` / 生命周期 `svs_canvas` 与曲库管理写操作）；「SVS 曲库」页面可打开。
- [ ] 验证命令 `song list --json` 返回 JSON（不是报错）。
- [ ] DSH：设置页可见「歌声合成」；工具已注册。
- [ ] 已向用户确认：声库名、DCsynth Token（`dcsynthToken` / `DCSYNTH_API_TOKEN`）、是否需要 `allow_writes`。
- [ ] 如果当前环境无法重载 AstrBot 或打开 WebUI，已明确告知用户还差哪一步。

## 4. 失败对照

| 现象 | 处理 |
|---|---|
| 脚本报「未找到 AstrBot 根目录」 | 确认包含 `data/plugins` 的目录，传 `--astrbot-root <路径>` 或设 `ASTRBOT_ROOT`；AstrBot 在 Docker 且数据目录未挂载到宿主机时改用方式 B |
| 脚本报「发现多个 AstrBot 根目录」 | 用 `--astrbot-root` 指定真正在运行的那个（其 `data/plugins` 下有已装插件） |
| 找不到 Node / 版本过低（脚本报错） | 安装 Node.js ≥ 22.19，或用 `--node <可执行文件>` 指向它（只影响安装脚本自检） |
| 插件已装但聊天里「找不到 Node.js」 | AstrBot 运行环境（容器内）没有 Node；按 §0 在容器内安装 Node，并在插件配置里把 `node_path` 设为绝对路径后重载 |
| 插件列表没有 `astrbot_plugin_dclilt` 或日志没有 `SVS ready:` | 确认 `<root>/data/plugins/astrbot_plugin_dclilt/main.py` 存在；在 WebUI 重载插件或重启 AstrBot，再看日志 |
| `config set dcsynthToken --stdin` 报语法错误 | Windows PowerShell 不支持 `<` 重定向；用 §1 的 PowerShell 管道写法（`Get-Content token.txt \| ...`） |
| 安装时提示 AstrBot 版本不支持 | 需要 AstrBot 4.29.x / 4.30.x（4.x） |
| 聊天里学歌/改词没反应 | 未开启 `allow_writes`（默认只读）；或文件不是 `.mid/.midi/.kar` |
| 唱歌失败 / 没声音 | 声库名、Token、合成服务可达性；平台是否支持语音/文件消息 |
| 页面显示只读 | 登录 AstrBot WebUI 后刷新，或打开 `allow_writes` 作为管理开关 |
| DSH：`add dsh-dclilt` 提示找不到包 / 404 | 当前包源里没有 `dsh-dclilt`；如实告知用户，不要重复重试 |
