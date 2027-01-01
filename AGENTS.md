# AGENTS.md

用户要求你安装本仓库的插件（例如「安装这个链接中的插件」）时，按 [INSTALL.md](INSTALL.md) 执行即可，无需先读其他文档。

- INSTALL.md（raw）：https://raw.githubusercontent.com/suzvka/DClilt/main/INSTALL.md
- 仓库：https://github.com/suzvka/DClilt
- 先确认宿主（AstrBot 4.29+、DeepSeek Harness 或 MaiBot 1.4.x/1.5.x），再按对应章节执行。
- 声库名与 DCsynth Token 向用户索取，不要编造。

## 支持宿主

- **AstrBot** 4.29+：`adapters/astrbot/`（含自带发送语音/文件的 `svs audio` 能力）。
- **DeepSeek Harness (DSH)**：`index.js`、`client.js`、`dsh-schema.js`。
- **MaiBot** 1.4.x / 1.5.x（`maibot-plugin-sdk >= 2.24`）：`adapters/maibot/`，插件 id `suzvka.dclilt`，镜像仓库 `suzvka/maibot_plugin_dclilt`。

## MaiBot 适配红线（Core Zero-Touch）

### R1：Core 与既有宿主代码零改动
以下路径保持零字节改动：
- `core/**`、`bin/**`、`web/**`
- `index.js`、`client.js`、`dsh-schema.js`
- `adapters/astrbot/**`、`tools/astrbot_plugin.py`、`tools/package-astrbot.py`、`tools/install-astrbot.py`、`tools/selftest.mjs`、`tools/astrbot-check.py`

MaiBot 适配只能新增 `adapters/maibot/**` 与 `tools/*maibot*`（`build-maibot-web.mjs`、`package-maibot.py`、`maibot-check.py`），复用仅限子进程调用 `bin/svs.mjs` / `bin/svs-api.mjs` / `bin/seed.mjs`、构建时只读引用 `tools/astrbot_plugin.py` 的纯函数，以及打包时原样复制 `adapters/astrbot/node_runtime.py` 与 `web/svs-panel.js`、`web/score-editor.js`。允许修改的既有非运行时元数据仅限 `package.json`、`.gitignore`、`.github/workflows/test.yml`、新增 `.github/workflows/publish-maibot-plugin.yml`、`README.md`、`INSTALL.md`、`AGENTS.md`、`CHANGELOG.md`。`tools/maibot-check.py` 以 git diff 门禁强制该红线。

### R2：音频交付边界止于文件位置
- `adapters/maibot/` 内禁止调用 `ctx.send`、`ctx.files`、`send.custom` 或任何消息发送接口；不拦截 `svs audio` 去发消息。
- 合成结果通过工具返回/`maisaka.proactive.trigger` 告知 `file`（本地绝对路径，位于 `<data_dir>/media/`）/`url`/`jobId`，由宿主或上层插件自行决定如何发送。

### R3：6 个核心工具契约原样保留
- `@Tool` 的 `name`、`description`、`parameters` 直接取自构建期生成的 `catalog.json`，不增删工具、不改描述/Schema、不按配置隐藏工具。
- 只读门控全部交给核心：`allow_writes=False` 时向 `svs.mjs` 统一传 `--read-only`，由 `bin/svs.mjs` 既有白名单判定。

## MaiBot 构建与自测

- `npm run build:maibot`（`tools/package-maibot.py`）：生成 `.out/maibot/dclilt-maibot-<version>.zip`（含内联单文件 `webui/library.html` 与 `vendor/` 核心）。
- `npm run check:maibot`（`tools/maibot-check.py [--base <git ref>] [--skip-hygiene]`）：需要 `maibot-plugin-sdk>=2.24,<2.25`；本地可用 `MAIBOT_SDK_PATH` 或 `PYTHONPATH` 指向 SDK 源码。验证红线 diff（评审特性分支时传 `--base`；共享发布 CI 传 `--skip-hygiene`，不阻断 main 的正常发版）、manifest/WebUI schema、SDK 组件契约、真实子进程桥、WebUI RPC/分块/上传/大请求分块/长任务与后台 `svs_sing` 唤醒链路。
