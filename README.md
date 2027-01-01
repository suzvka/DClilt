# DClilt

DPH-CLAIM-c7513e7a291e9972c2405866fd7a064b

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/suzvka/dclilt)

DClilt 是一款为 AI Bot 框架打造的通用唱歌插件。你可以在聊天里给出一个主题，让 AI 写歌唱给你听，也可以带上自己的乐谱，换上新词，试听不同版本。歌曲存进曲库后，下次直接报歌名就能点唱。
> 已支持：
- AstrBot
- DSH
- MaiBot

## 第一次使用

新曲库自带《小星星》。如果聊天助手已经启用 DClilt，直接试试这句话：

> 唱两句《小星星》给我听。

自己安装时，DeepSeek Harness（DSH）用户可直接运行：

```sh
dsh plugin --profile web add dsh-dclilt
```

AstrBot、MaiBot 用户与其他安装方式见[安装指南](INSTALL.md)（缺少 Node 22 时安装脚本与插件运行时会自动补装便携运行时）。装好后到「合成服务设置」（MaiBot 在 WebUI 侧栏「DClilt 曲库 → 合成服务设置」）粘贴 API Token 并点选声库：Token 在 <https://dcsynth.coze.site/web/account> 登录、点「订阅免费版」后点「创建 API Key」获取（只显示一次）。请在设置页填写 Token，不要发到群聊里。

## MaiBot 使用与交付边界

- 安装：把镜像仓库 <https://github.com/suzvka/maibot_plugin_dclilt>（或本地 `npm run build:maibot` 生成的 `.out/maibot/dclilt-maibot-<version>.zip` 解压结果）放进 MaiBot 的 `plugins/` 目录，使用支持 `webui.json` schema v2 的新版 dashboard；详见[安装指南](INSTALL.md#2-maibot)。
- 曲库编辑器：在 MaiBot WebUI 侧栏「DClilt 曲库」打开；DCsynth Token 与声库在该页「合成服务设置」中配置（写入 `data/plugins/suzvka.dclilt/config.json`，不在 `config.toml`）。
- **交付边界**：插件只负责把音频合成出来并交付文件位置——`svs_sing` 立即返回 `pending` 与 `jobId`，完成后通过 `maisaka.proactive.trigger` 唤醒对应聊天流的主 agent，并给出 `<data_dir>/media/<jobId>.wav` 的本地绝对路径（`<data_dir>` 默认 `data/plugins/suzvka.dclilt/`）。**插件本身不会向聊天发送语音或音频文件**；如需在 QQ 里发语音条或文件，请由 MaiBot 宿主或额外的语音/发送类插件消费该文件路径，或让机器人在回复中给出链接。也可随时用 `svs` 工具执行 `audio <jobId> --json` 找回路径。
- 群文件导入优先传 `http(s)` 直链或本地路径给 `svs` 的 `import analyze`，不要传 OneBot `file_id`。WebUI 沙箱若拦截 MIDI 下载，适配层已同步保存到 `<data_dir>/exports/`。

## 从一句话开始写歌

不需要准备乐谱。告诉助手你想唱给谁听、想要什么感觉，或者直接贴出你写好的歌词。助手会在**会话画布**上创作，可直接试听画布草稿，满意后再保存进曲库。修改曲库已有曲目也会先载入画布再改，原曲不动。在 AstrBot 上创作与画布修改需要管理员开启 `allow_writes`。

> 写一首四句的中文晚安歌，叫《窗边的月亮》。唱给小朋友听，节奏慢一点，最后一句唱“月亮也睡着了”。存进曲库，先唱前两句给我听。

听完以后，可以接着改：

> 第二句改成写窗帘被风吹动的样子，旋律不变。把新版本单独保存，原版也留着。

> 把新版从头唱到尾，发成音频文件。

## 用自己的乐谱填词

目前支持导入 **MIDI 乐谱**与 **DSPX 工程**。

1. 把乐谱发给助手，告诉它：“帮我看看这份乐谱里有哪些旋律可以唱。”
2. 从列出的选项里挑出想唱的那一轨，例如：“选第 2 轨，存进曲库。”
3. 贴上歌词，让助手配合旋律分句，先试唱一小段。没有歌词时，也可以先用“呐”哼唱，听听旋律选得对不对。

## 常用说法

曲库里的歌可以直接报歌名点唱，助手不必先逐行看谱；第一次唱某首歌时若还有句子没确认读音，助手会只为缺音节的句子补一次显式音节，之后同曲可直接点唱。

| 想做什么 | 可以这样说 |
| --- | --- |
| 找歌 | 曲库里有哪些歌？把《小星星》的歌词给我看看。 |
| 试听片段 | 只唱《小星星》第 3 到第 6 行。 |
| 调整音高 | 副歌有点高，降两个半音再唱一遍，保留原版。 |
| 纠正读音 | “重逢”的“重”读 chóng，帮我重唱这一句。 |
| 调整换气 | 第二句和第三句之间留点时间换气，再唱一遍。 |
| 找回音频 | 把刚才唱的那一版再发给我，不用重新唱。 |
| 查看额度 | 今天唱歌用了多少额度？还剩多少？ |

想自己逐句修改时，打开「DClilt 曲库」，选中歌曲，就可以改歌词、调整分句和速度，或给副歌加上标记。

## 唱英文歌或中英混唱

每首歌有默认演唱语言（默认中文 `zh`），写新歌时可以指定，例如：

> 写一首简单的英文歌，歌名叫《Moonlight》。

也可以改已有歌曲的语言，或只改某一句：

> 把《小星星》的第二句改成英文，其他句子保持中文，重新唱一遍。

- 面板中打开歌曲后，可以用「演唱语言」设置整首歌的语言；每句还可以单独选「本句语言」，一句话一种语言就能混唱。
- 歌词按该行的语言分词：中文一行逐字拆（一个汉字一个音节），英文等其他语言按空格拆（一个音符一个音节）。
- 没有填写歌词时，中文默认填“呐”，其他语言默认填“la”。
- 所选声库需要支持对应语言；设置页的声库卡片会列出它可演唱的语言，缺少词典或未声明的语言会提示。

## 常见问题

**能唱英文歌吗？** 可以，前提是所选声库支持英语；也可以把某一首歌或某一句设为英语，和中文混唱。想用其他语言演唱时，也要先确认声库支持该语言。

**为什么能点歌，却不能写歌或改词？** 在 AstrBot / MaiBot 上，曲库默认只读（AstrBot 由管理员设置，MaiBot 为插件配置 `bridge.allow_writes`）。请联系管理员确认是否允许在聊天中新增或修改歌曲。

**为什么还没收到歌？** 生成歌声可能需要几秒到几分钟。可以先问助手“刚才那首歌好了吗？”如果聊天平台不支持语音消息，可以试试让助手发音频文件。在 MaiBot 上，插件只把音频文件准备到 `<data_dir>/media/` 并唤醒主 agent，不会自己在群里发送语音或文件，需要宿主或发送类插件消费该路径。

---

收录声明：本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
