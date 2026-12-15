# DClilt 一键安装（给 Agent 的指引）

用户对你说「安装这个链接中的插件」时，按本文件执行，无需先读其他文档。
仓库：`https://github.com/suzvka/DClilt`

DClilt 是给聊天 agent 用的歌声合成（SVS）插件：把 MIDI 曲谱学进曲库，改词 / 分行 / 变调，再让 agent 唱歌。
它有两个宿主，**先确认用户用的是哪一个**，再执行对应章节：

| 宿主 | 迹象 | 去哪一节 |
|---|---|---|
| AstrBot（4.29+） | 有 AstrBot WebUI / `data/plugins` 目录 | [§1 AstrBot](#1-astrbot) |
| DeepSeek Harness（DSH） | 有 `dsh` 命令 / 设置页 | [§2 DeepSeek Harness](#2-deepseek-harness-dsh) |

用户没说是哪个宿主时，先检查环境；仍无法判断就问一句。

## 0. 硬前置（先检查，缺了不要硬装）

```sh
node --version    # 必须 >= v22.19（AstrBot 镜像通常自带旧版或没有 Node）
python --version  # 仅 AstrBot 一键脚本需要；AstrBot 本身的环境就有，Linux 无 python 时试 python3
```

- **Node.js ≥ 22.19**：插件运行时依赖。缺失或过低 → 先安装 / 告诉用户，或用 `--node <路径>` 指定。
- **DCsynth 声库名 + Token**：唱歌必需，安装不需要。装完若用户没给，**向用户索取，不要编造**。
- **开启写入（可选）**：聊天里让 agent 学新歌、改词、删歌需要打开 `allow_writes`；默认只读（可看曲库、唱歌）。

---

## 1. AstrBot

两条安装路径，优先用方式 A；AstrBot 在容器/另一台机、看不到它的数据目录时用方式 B。

### 方式 A：一键脚本（推荐，Agent 直接执行）

在**能访问 AstrBot 数据目录**的机器上执行：

```sh
git clone --depth 1 https://github.com/suzvka/DClilt.git
python DClilt/tools/install-astrbot.py --astrbot-root <AstrBot根目录>
```

- `<AstrBot根目录>` = 下面包含 `data/plugins` 的那个目录（Docker 官方镜像通常是 `/AstrBot`）。
  不传 `--astrbot-root` 时，脚本依次尝试 `$ASTRBOT_ROOT`、当前目录及其上级、常见安装位置；找到多个候选时会报错并列出来，此时用 `--astrbot-root` 指定真正在运行的那个。
- 脚本会：检查 Node ≥ 22.19 → 打包插件 → 把旧版备份到 `<root>/data/plugin_backups/` → 写入 `<root>/data/plugins/astrbot_plugin_svs` → 用临时曲库跑 CLI 自检。不改动曲库数据与插件配置。
- 常用参数：`--json`（机器可读结果）、`--dry-run`（只打包自检，不写入）、`--node PATH`。
- **成功判定**：退出码 `0` 且输出 `[dclilt] OK  astrbot_plugin_svs -> ...`；`--json` 时 `"ok": true`。
- 找不到 AstrBot 根目录时脚本会报错并列出已尝试路径：向用户确认根目录后传 `--astrbot-root`，或改用方式 B。

### 方式 B：用插件链接直装

安装链接：`https://github.com/suzvka/DClilt/tree/astrbot-plugin`

- 在 **AstrBot WebUI → 插件 → 从链接安装** 填入上面的链接（该分支由 CI 从 main 自动构建，目录根即插件根）。
- 能调用 AstrBot 插件安装接口的 agent 走同一接口，URL 相同。
- 如果该分支不存在（CI 还没跑过）或报「未找到 metadata.yaml」，改用方式 A。

### 安装后：激活与配置（AstrBot）

1. **激活**：AstrBot WebUI → 插件页 重载 `astrbot_plugin_svs`（文件监听通常会自动加载）；插件列表没出现就重启 AstrBot。
2. **验证**（期望输出 `{"songs":[],"total":0}`）：
   - `<data-dir>` 优先取插件配置的 `data_dir`；未配置时默认为 `<root>/data/plugin_data/astrbot_plugin_svs/svs`。

   ```sh
   node <root>/data/plugins/astrbot_plugin_svs/vendor/bin/svs.mjs --data-dir <data-dir> song list --json
   ```
3. **配置合成服务**（声库名、Token 向用户索取）：
   - 界面：WebUI → 插件详情 → **SVS 曲库** → **合成服务设置**；或 CLI：

   ```sh
   node <root>/data/plugins/astrbot_plugin_svs/vendor/bin/svs.mjs --data-dir <data-dir> config set dcsynthSinger <声库名>
   node <root>/data/plugins/astrbot_plugin_svs/vendor/bin/svs.mjs --data-dir <data-dir> config set dcsynthToken --stdin < token.txt
   ```
4. **可选：打开写入**。编辑 `<root>/data/config/astrbot_plugin_svs_config.json` 把 `"allow_writes"` 设为 `true`（或 WebUI 插件配置里打开），然后重载插件。
5. **开始使用**：
   - 聊天里发 `.mid` / `.midi` / `.kar` 文件 → agent 解析候选声部并询问用户选哪条 → 执行 `svs import learn <sha256> <candidateId> --title <歌名>` 入库。
   - 说「唱《歌名》」→ agent 先 `svs song brief <id或歌名>`，再 `svs_sing`；音频直接发回会话。
   - WebUI 的 **SVS 曲库** 页面可导入、编辑断行/逐音歌词/行内注释、配置合成服务。

---

## 2. DeepSeek Harness (DSH)

```sh
dsh plugin --profile web add dclilt
```

- 安装后即挂载，无需重启。
- **验证**：打开 **设置 → 歌声合成**，能看到曲库面板；工具 `svs`、`svs_edit`、`svs_sing` 已注册。
- **配置**：在设置页的 **合成服务设置** 填声库名与 Token（同样先向用户索取）。
- 安装与使用说明见仓库 [README.md](README.md) 的 `Install and use (DeepSeek Harness)` 一节。

---

## 3. 验收清单（全部完成后才算装好）

- [ ] AstrBot：插件列表中 `astrbot_plugin_svs` 已启用；工具 `svs`、`svs_sing` 出现（`allow_writes` 后多 `svs_edit`）；「SVS 曲库」页面可打开。
- [ ] 验证命令 `song list --json` 返回 JSON（不是报错）。
- [ ] DSH：设置页可见「歌声合成」；工具已注册。
- [ ] 已向用户确认：声库名、`DCSYNTH_API_TOKEN`、是否需要 `allow_writes`。

## 4. 失败对照

| 现象 | 处理 |
|---|---|
| 脚本报「未找到 AstrBot 根目录」 | 确认包含 `data/plugins` 的目录，传 `--astrbot-root <路径>` 或设 `ASTRBOT_ROOT` |
| 脚本报「发现多个 AstrBot 根目录」 | 用 `--astrbot-root` 指定真正在运行的那个（其 `data/plugins` 下有已装插件） |
| 找不到 Node / 版本过低 | 安装 Node.js ≥ 22.19，或用 `--node <可执行文件>` 指向它 |
| 插件列表没有 `astrbot_plugin_svs` | 确认 `<root>/data/plugins/astrbot_plugin_svs/main.py` 存在；在 WebUI 重载插件或重启 AstrBot |
| 安装时提示 AstrBot 版本不支持 | 需要 AstrBot 4.29.x / 4.30.x（4.x） |
| 聊天里学歌/改词没反应 | 未开启 `allow_writes`（默认只读）；或文件不是 `.mid/.midi/.kar` |
| 唱歌失败 / 没声音 | 声库名、Token、合成服务可达性；平台是否支持语音/文件消息 |
| 页面显示只读 | 登录 AstrBot WebUI 后刷新，或打开 `allow_writes` 作为管理开关 |
