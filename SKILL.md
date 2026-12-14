---
name: wechat-push
display_name: 微信推送
display_name_en: WeChat Push
description: 把指定内容主动推送到用户微信：标题 + 正文、图片、视频、文件，经 ClawBot / iLink 通道，发送方是 clawbot 机器人。当用户说「把结果推我微信」「发这个文件到我微信」「收不到微信推送」，或需要安装、配置、调试微信推送 hook 与 iLink sendmessage / getuploadurl API 时使用。不用于复刻服务号的「任务状态」反馈——回合结束提醒默认关闭；只在已绑定 ClawBot 的机器上可用；不用于群发或代发。
description_zh: 把指定的文本、图片、视频、文件主动推送到微信，并在高风险操作前提醒确认，可扫码绑定独立机器人自持凭据
description_en: Push WorkBuddy task-completion and approval notifications to WeChat, with text, image, video and file support, plus standalone QR-based bot binding
category: 办公效率
version: 1.4.3
license: MIT
author: 看见星光
---

# 微信推送（wechat-push）

通过 ClawBot（iLink）机器人通道，把 WorkBuddy 的通知推送到用户微信。通知以聊天消息的形式，
由用户在微信里已绑定的机器人（名为 `clawbot`）发出。

下文 `<skill>` 指本 skill 的安装目录，默认是 `~/.workbuddy/skills/wechat-push/`。
命令一律用 `<skill>/scripts/…` 全路径形式——工作目录不一定是 skill 目录，
裸相对路径会报「Cannot find module」。

## 约定：以下字面量是机器契约

被脚本、hook、客户端读取的字面量，**改叙述不得动它们**：

| 字面量 | 用在哪 |
| --- | --- |
| `--hook PermissionRequest` / `--hook Stop` / `--hook Notification` | hook 命令的事件名，与 `settings.json` 的键名逐字一致 |
| `~/.workbuddy/settings.json` 的 `hooks` | 推送入口配置位置 |
| `claw.users.<uid>.channels.weixinClawBot` 的 `botToken` / `accountId` / `userId` | 客户端凭据字段 |
| `~/.workbuddy/claw-state/weixin/<accountId>_im.bot.cursor.json` | 明文凭据来源，文件名即账号 |
| `~/.workbuddy/wb-push.credentials.json` / `wb-push.state.json` / `wb-push.debug.log` / `wb-push.config.json` | 运行时产物，脚本自动重建；`wb-push.config.json` 由用户自建，键 `stopHook` |
| 退出码 `0` / `1` / `2` / `3` | 已受理 / 网络或业务失败 / 用法错误 / 运行前提不满足（凭据不可用，或 `settings.json` 不存在） |
| `ret` 与 `errcode` | iLink 两套错误字段，判读见排障手册 |

## 何时读哪个文件

| 情形 | 读哪里 |
| --- | --- |
| 用户说「没收到」「发不出去」，或要判读 `ret` / `errcode` | `references/troubleshooting.md`——**未读不得给排查结论** |
| 要执行 `--bind*` 扫码绑定、二维码过期 | `references/binding.md`——**未读不得发起绑定** |
| 要部署批量删除防护守护进程或配开机自启 | `references/audit-watch.md`——**未读不得配置常驻** |
| 内容超 1500 字，或要发图片 / 视频 / 文件 | `references/sending.md`——**未读不得发长文本** |
| 要写定时任务，或在自动化里调用本脚本 | `references/automation.md` |
| iLink 报文结构、协议字段 | `references/ilink-protocol.md` |
| 用户要安装 / 装不上，或要转给非技术用户 | `安装指南.md`——面向使用者的分步向导，含验证方法与常见问题 |
| 版本变更史 | `CHANGELOG.md` |

## 定时任务优先用平台原生「推送到微信」

**WorkBuddy 5.6+ 把 `settings.json` 里的 `botToken` / `channelId` 改为加密信封**
（`{"$wbEncrypted":1,"envelope":"<base64>"}`）。密钥由客户端原生层经 IPC 下发给 CLI
进程，**外部脚本无法解密**，本脚本不再尝试解密。

凭据改从客户端轮询游标获取：客户端长轮询时会把
`<accountId>@im.bot:<hex>` 身份串（与 `botToken` 同构）写进
`~/.workbuddy/claw-state/weixin/<accountId>_im.bot.cursor.json`。该文件明文、由客户端持续
刷新、文件名即账号，因此**天然跟随重新绑定**。脚本自动读取它（解析顺序第 4 条），
日常无需手工操作。

| 需求 | 推荐做法 |
| --- | --- |
| **定时任务把结果发到微信** | 用**客户端原生开关**：编辑自动化任务 → 打开「推送到微信」。任务最终输出由平台投递（`POST /v2/backgroundagent/wechatmpProxy/push`，凭据由客户端/服务端管理），**不需要本脚本**。该开关**只能在界面开启**：实测 `automation_update` 的 create / view 均不接受 `pushToWeChat` 字段、也不回显，程序化写入与回读都不可行，开关状态只能靠界面确认 |
| 需要即时/主动通知（hook 触发、把结果推给用户） | 用本脚本 `--send`（凭据自动解析，开箱可用） |
| 需要把文件/图片主动送到微信 | 用本脚本 `--send-file` / `--send-image`（原生通道只在「请求投递」时带文件） |

原生通道查不到送达结果时怎么办，见 `references/troubleshooting.md` 第四节。

## 凭据与自检

凭据解析顺序（`node <skill>/scripts/wb-push.js --cred-status` 可诊断）：

1. 环境变量 `WBPUSH_WX_TOKEN` / `WBPUSH_WX_USER`（可选 `WBPUSH_WX_BASE`、`WBPUSH_WX_CONTEXT_TOKEN`）
2. 本地凭据缓存 `~/.workbuddy/wb-push.credentials.json`（0600）；其中带 `independent: true`
   的条目（`--bind` 写入）**优先于账号一致性校验**——它是脚本自己的绑定，客户端换绑不影响
3. `~/.workbuddy/settings.json` 中的**明文**凭据（客户端明文存储时）
4. **claw-state 轮询游标**（加密客户端下的主用来源）：从
   `~/.workbuddy/claw-state/weixin/<accountId>_im.bot.cursor.json` 的 `get_updates_buf`
   中提取当前绑定的身份串；**仅当账号前缀与当前 `accountId` 一致**时才采纳
5. 自动回收：从历史 `settings.json*` 备份里找最新的明文 `botToken`（同样要求账号一致）

> 第 4、5 条都做账号一致性校验：重新扫码绑定会换 `accountId`，旧来源会被拒绝，
> 而 claw-state 会给出新账号的凭据。若第 4 条也拿不到（目录被清理、或客户端从未完成过
> 一轮轮询），保持客户端运行片刻使其轮询一次即可恢复。

> **`context_token` 的可用性**：该字段仅在环境变量 `WBPUSH_WX_CONTEXT_TOKEN` 或
> 凭据缓存中显式提供时才携带。从 claw-state 与历史备份回收的凭据**不含它**
> （`--cred-status` 的 `context` 行显示「无」）。实测服务端当前接受缺省；
> 若将来变为强制要求，发送会返回 `ret=-3`，届时需补 `WBPUSH_WX_CONTEXT_TOKEN`。

诊断与维护命令：

```bash
node <skill>/scripts/wb-push.js --hook-status              # ⓪ 入口自检：hook 配置与命令路径是否有效
node <skill>/scripts/wb-push.js --cred-status              # ① 凭据解析路径（密钥显示首尾片段）
node <skill>/scripts/wb-push.js --session-status           # ② 会话配置可达性（不能证明可投递）
node <skill>/scripts/wb-push.js --recover-token            # 从 claw-state/历史备份回收凭据写入缓存
node <skill>/scripts/wb-push.js --set-token "<token>" "<userId>"   # 手工写入缓存
```

> 三条 `-status` 命令对应「收不到消息」的三层独立成因，按 **入口 → 凭据 → 会话** 的顺序排查：
> **⓪ 入口未生效**（hook 未配置或路径失效——此时后面全部无从谈起）、
> **① 凭据解析失败**（走不通鉴权）、**② 会话未建立**（鉴权通过、消息仍被静默丢弃）。

> 诊断输出**不含完整密钥**：`botToken` 仅显示首尾片段（形如 `1234abcd…889f (len 58)`）；
> 但 `userId` 与文件路径为完整显示——需要把输出贴到公开渠道时，请先遮蔽这两项。

**入口层为何需要单独自检**：hook 由后台调用，输出不可见；路径写成反斜杠时脚本根本不启动，
无输出、无日志、退出码也不可见。`--hook-status` 校验路径、反斜杠与事件名，其他 skill 的
hook 跳过；未配置的事件按需启用，**不作为错误**报告。

**运行时产物**（均在 `~/.workbuddy/` 下、位于 skill 目录之外；可随时删除，脚本会自动重建）：

| 文件 | 用途 | 上限 |
|------|------|------|
| `wb-push.credentials.json` | 凭据缓存（`--set-token` 或备份回收时写入，权限 `0600`） | — |
| `wb-push-bind.json` | `--bind` 的扫码会话状态（确认后改写为 `confirmed`） | — |
| `wb-push-qrcode.png` | `--bind-start` 渲染出的登录二维码，路径可用 `--png` 覆盖 | — |
| `wb-push.state.json` | Stop 的 5 分钟节流状态（仅启用 `stopHook` 后产生） | — |
| `wb-push.config.json` | 可选行为开关，用户自建；本 skill 只在读取时用它 | — |
| `wb-push.debug.log` | hook 事件的原始 payload 与失败记录，用于回溯「入口静默失效」 | 200 KB |
| `wb-audit-watch.log` | 守护进程运行日志 | 512 KB |
| `wb-audit-watch.state.json` | 守护进程去重集合与文件签名缓存 | seen ≤ 800 |
| `wb-audit-watch.lock` | 守护进程单实例锁 | — |

`wb-push.debug.log` 会记录 `tool_input` 原文；若其中可能含敏感内容，可直接删除该文件，
或不配置触发它的 hook 事件。文件超过上限时保留最近一半。

## 适用场景

- 用户希望把指定内容（结论、报告、文件）主动推到自己的微信。
- 安装或修复 `~/.workbuddy/settings.json` 里的推送 hook。
- 需要发长文本、图片 / 视频 / 文件，或想让脚本自持凭据。

## 使用方法

**授权门槛**：`--send` / `--send-file` / `--send-image` 会在用户微信产生可见消息并消耗配额；`--bind` 会绑定一份脚本自持的凭据；写 hook 会改动全局 `settings.json`。这三类动作须用户明确要求或同意后执行，不得自行发起。

### 1. 手动发送

```bash
node <skill>/scripts/wb-push.js --send "标题" "内容"
```

脚本本身不含任何密钥。凭据按上文顺序解析，先命中先用；
也可用环境变量覆盖：`WBPUSH_WX_TOKEN` / `WBPUSH_WX_USER` / `WBPUSH_WX_BASE`。

另有一个可选的 `WBPUSH_WX_CHANNEL_VERSION`（默认 `cbc-1.0.0`，与 WorkBuddy
客户端内置实现对齐）。服务端当前不校验该字段，正常无需设置；
仅当将来服务端开始校验、需要临时改版本号时用它覆盖。

内容也可以走 stdin（第二个参数为空时，脚本会读 stdin）：

```bash
cat report.md | node <skill>/scripts/wb-push.js --send "今日报告"
```

**⚠️ 关键限制——1500 字截断**：`--send` 内部会执行
`truncate(desp, 1500)`。超过 1500 字的内容会被**静默截断，且不报任何错**，
而脚本照样打印「已发送」。凡超过约 1500 字，必须分段（见 §1b）。
stdin 输入同样受此限制。

### 1b. 长文本（>1500 字）：改用分段助手

超过 1500 字必须走分段助手 `wb-push-long.py`，用法与切分规则见 `references/sending.md`。
未读完那篇不得直接发长文本——`--send` 会静默截断。

### 1c. 发送媒体（图片 / 视频 / 文件）

`--send-file` 按扩展名推断类型，`--send-image` 强制按图片发送；单文件上限 100 MB，
媒体不受 1500 字限制。上传与发送的协议链路（`getuploadurl` → CDN 加密上传 →
`sendmessage` 的 `image_item` / `video_item` / `file_item`）见 `references/sending.md`。

### 1d. 独立扫码绑定（`--bind`）

命令是 `--bind-start` / `--bind-wait` / `--bind`，让脚本自持一份 ClawBot 凭据，
客户端换绑也不失效。

**执行前必读 `references/binding.md`**：二维码有效期只有约 130 秒，取码顺序写错必然失败；
绑定后首次使用前仍需让用户给新机器人发一条消息。

### 2. 通过 hook 自动推送

hook 命令由 **Git Bash** 执行（Windows 上强制，不支持 cmd.exe / PowerShell），
而 hook 子进程**继承 WorkBuddy 进程的 PATH**，内置 Node 目录就在其中。
**所以命令里直接写 `node` 即可，不需要查任何绝对路径：**

```json
{
  "hooks": {
    "PermissionRequest": [
      { "hooks": [ { "type": "command",
          "command": "node \"<skill>/scripts/wb-push.js\" --hook PermissionRequest" } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command",
          "command": "node \"<skill>/scripts/wb-push.js\" --hook Stop" } ] }
    ]
  }
}
```

`<skill>` 换成真实绝对路径（如 `C:/Users/<你>/.workbuddy/skills/wechat-push`）。
`Stop` 段只在你开启了 `stopHook` 时有用，不需要可整段删掉，留空不影响 `PermissionRequest`。

**⚠️ 反斜杠是唯一的失败点。** `C:\Users\…` 里的反斜杠会被 bash 当转义符吃掉，
导致 exit 127 静默失败（无报错、无输出）。必须写成「正斜杠 + 双引号」。

**`node` 找不到时**（罕见）：把开头的 `node` 换成绝对路径
（`~/.workbuddy/binaries/node/versions/<版本>/node.exe`，正斜杠形式）。
但绝对路径在 WorkBuddy 升级内置 Node 后会随版本号变化而失效，**优先用 `node`**。

> ⚠️ **两种环境的区别**：
> - **WorkBuddy 内部**（智能体调用脚本、hook 执行）→ `node` 可用；
> - **用户自己的 cmd / PowerShell** → **`node` 不可用**，因为内置 Node 只在
>   WorkBuddy 进程内可见（它不在持久化的系统 PATH 里）。
>   要在外部终端自测，只能写绝对路径，或自行安装系统版 Node。

配好后自测：`node <skill>/scripts/wb-push.js --send "测试" "内容"`，
能收到说明通道正常；`PermissionRequest` 的推送需触发一次高风险操作才能验证。

### 3. 通知行为（可在脚本内配置）

`PermissionRequest` 是唯一默认推送的事件，只在**高风险**操作时发一条确认提醒。

- `Stop`（回合结束）**默认不推送**：本 skill 的用途是推送指定消息，不是复刻服务号的
  任务状态反馈。每轮结束都发「✅ 任务完成」会按 5 分钟节流持续打扰，且抢共享配额。
  确需时在 `~/.workbuddy/wb-push.config.json` 写 `{"stopHook": true}`，节流才生效。
- `Notification` → 捕获权限提示类通知，同样按高风险规则过滤，需手动加入 `settings.json`。
- `PermissionRequest` → 只对**高风险**操作推送（删除 / 破坏类命令、系统修改类命令、
  写入系统目录）；普通读写静默跳过；高风险确认**永不节流**。
  过滤规则调整见脚本里的 `isHighRisk()`。

### 4. 批量删除防护提示（沙箱层）

WorkBuddy 的「批量删除」防护提示（一次删除 ≥50 个文件）在沙箱层触发，**完全不经过
CLI hook**，需要用审计日志守护进程 `wb-audit-watch.js` 补上。

**部署前必读 `references/audit-watch.md`**：首次常驻前要先跑 `--reset`，否则历史事件会被一次性推到微信。

### 5. 自动化集成——无人值守推送

纯文本结果用客户端原生开关（界面：「编辑任务 → 推送到微信」）；要主动推文件/图片、
或用 hook 式即时通知，才用本脚本。无人值守的退出码语义、摘要长度、静默降级处理见
`references/automation.md`。

## 平台能力：两条独立投递通道

1. **主动推送（本脚本）。** 任意会话可用，含桌面端发起的会话；上传微信 CDN 后发
   `image_item` / `video_item` / `file_item`。
2. **请求投递（Claw 层）。** 只在用户从微信发起的会话里生效，产物随回复送达；
   桌面端发起的会话走这条路不会送达。

**服务号通道（原生推送）没有手动发送入口**：`wechatmpProxy/push` 只响应「自动化任务结束」，
本地也拿不到它的凭据。要「现在发一条」只能用通道 1，发送方是 clawbot 机器人。
通道 2 有没有生效、怎么查，见 `references/troubleshooting.md` 第五节。

## 平台限制

iLink 机器人只能在用户会话活跃时主动推送：

- 用户必须在约 24 小时内给机器人发过消息。
- 单会话下行配额约 10 条；账号限速约 7 条 / 5 分钟。
- 超限时 `sendmessage` 返回 `{"ret":-2,"errmsg":"prepare failed"}`。
  ⚠️ `ret=-2` **不专指配额**：它有两种成因，须结合 `errmsg` 判读——
  `prepare failed` → 会话未激活或配额耗尽；`invalid arguments` → 参数缺失/无效
  （缺 `to_user_id`；`sendtyping` 缺 `ilink_user_id` → `ilink_user_id required`）。
- 恢复：让用户给微信机器人发任意一条消息，即可刷新配额 / 会话。
  这个限制无法从脚本侧绕过。
- **静默不投递**：会话不活跃时（用户约 24 小时内没给机器人发过消息），
  `sendmessage` 可能仍返回 `message_id`（不报错），但消息**并未投递**。
  脚本会把它当成功，并记录 `lastStopPushAt`，导致后续 `Stop` 推送（若已开启）被节流 5 分钟。
  处理：让用户给机器人发消息激活会话，然后往
  `~/.workbuddy/wb-push.state.json` 写入 `{}` 清掉节流状态。

**本通道没有可信的「送达凭证」**：退出码 0、`message_id`、无报错，都只说明平台受理了请求。
唯一可靠的确认是用户在微信中实际看到该消息。
