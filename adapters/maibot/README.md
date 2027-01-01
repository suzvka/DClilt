# DClilt for MaiBot

MaiBot 插件：共享 DClilt 核心的 6 个歌声合成与作曲工具（`svs`、`svs_sing`、`svs_melody`、`svs_canvas`、`svs_canvas_read`、`svs_canvas_edit`），并在 MaiBot WebUI 侧栏挂载 `DClilt 曲库` 页面（曲库管理、分句编辑、乐谱编辑器、合成服务设置）。

## 交付边界（重要）

本插件**只负责把音频合成出来并交付音频文件位置**：

- `svs_sing` 在后台合成（core 原生 `--async`），工具立即返回 `pending` 和 `jobId`；完成后通过 `maisaka.proactive.trigger` 唤醒该聊天流的主 agent，并在唤醒内容里给出音频文件的本地绝对路径（`<data_dir>/media/...`）。
- 已合成的音频可用 `svs` 工具执行 `audio <jobId>`（或 `audio <jobId> --json`）找回路径。
- **插件本身不会向聊天发送语音或音频文件**，也不替上层决定用语音条、文件还是链接。若希望机器人在 QQ 里发出语音/文件，需要由宿主或另外的发送类插件/回复扩展消费该文件路径。

## 安装与要求

- MaiBot 主程序 `1.4.x` / `1.5.x`（Host 兼容区间 `1.4.0–1.5.99`）与配套 dashboard（支持 `webui.json` `schema_version: 2` 插件页）。
- `maibot-plugin-sdk >= 2.24.0`（由 MaiBot Runner 提供，无需额外 Python 依赖）。
- Node.js `>= 22.19`：插件会自动探测系统 `node`；找不到时自动下载便携运行时到 `<data_dir>/runtime/`（`<data_dir>` 默认 `data/plugins/suzvka.dclilt/`），也可在插件配置 `bridge.node_path` 指定绝对路径。
- 从镜像仓库 `https://github.com/suzvka/maibot_plugin_dclilt` 克隆或下载 Release 源码包，放入 MaiBot 的 `plugins/` 目录（仓库根目录即插件根目录，内含已打包的 `vendor/`）。

## 插件配置（`config.toml`，由 MaiBot 管理）

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `plugin.config_version` | `"1.0.0"` | MaiBot 配置版本号（请勿删除） |
| `plugin.enabled` | `true` | 是否启用插件 |
| `bridge.node_path` | `""` | Node 22.19+ 路径；留空自动探测/自动下载 |
| `bridge.wait_ms` | `90000` | 单次合成等待上限（10000–100000 毫秒） |
| `bridge.allow_writes` | `false` | 允许聊天工具写入曲库；关闭时对全部工具传 `--read-only`，由核心拒绝写操作 |

DCsynth Token、声库（singer）、服务商地址、曲库与媒体缓存**不在** `config.toml` 中，直接在 WebUI 的「DClilt 曲库 → 合成服务设置」里配置，写入 `<data_dir>/config.json`。

## WebUI 页面

- 侧栏入口：**DClilt 曲库**（`webui.json` `custom` 页，`layout: viewport`）。
- 页面复用 DClilt 现有的 `<svs-panel>` 与 `<svs-score-editor>` 单文件打包产物；在 MaiBot 沙箱 iframe 下：
  - 曲库查询、分句编辑、乐谱编辑、试听（后台任务 + 轮询）、Token/声库设置均可用；
  - 导入曲谱会把文件按块上传到 `<data_dir>/uploads/` 临时文件后交给核心分析（不受 WebUI 仅支持图片上传的限制）；
  - 「导出 MIDI」在缺少 `allow-downloads` 的沙箱里可能被浏览器拦截，适配层已同步把 `.mid` 保存到 `<data_dir>/exports/` 兜底（服务器端路径，浏览器无法直接取回）；乐谱编辑器的 `.osr` 备份下载在沙箱内不可用。

## 导入曲谱（聊天侧）

`svs` 工具的 `import analyze <本地路径|http(s)直链|sha256>` 可直接使用：

- 群文件如果被适配器转成带链接的文本，直接把其中的 `http(s)` 直链传给 `import analyze`；
- 不要传 OneBot `file_id`，它不是本地路径也不是直链。

## 故障排查

- 工具报找不到 Node：在插件配置 `bridge.node_path` 填入 Node >= 22.19 绝对路径后重载插件，或在 WebUI「合成服务设置 → 检测/修复运行环境」重试自动下载。
- 工具提示 `[MISSING_CREDENTIAL]` / `[INVALID_CREDENTIAL]`：请 bot 管理员在 WebUI「DClilt 曲库 → 合成服务设置」中配置/更新 DCsynth Token 并确认声库。
- 合成完成但未收到主动通知：若当前 MaiBot 主动聊天策略拒绝 `maisaka.proactive.trigger`（日志中有 `proactive trigger rejected / failed`），音频文件仍在 `<data_dir>/media/`，可让机器人执行 `svs` 的 `audio <jobId> --json` 取回路径。
