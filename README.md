# 微信推送（wechat-push）

> 让 WorkBuddy 的任务进展，直达你的微信 📱

[![version](https://img.shields.io/github/v/release/guoxj-123/wechat-push?label=version&color=blue)](https://github.com/guoxj-123/wechat-push/releases)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
![platform](https://img.shields.io/badge/platform-WorkBuddy-lightgrey)

---

> ## 📢 5.6+ 客户端的推送失效已修复
>
> **修复 WorkBuddy 5.6+ 用户推送失效的问题。** 5.6 起客户端把 `settings.json` 里的
> `botToken` / `channelId` 改为加密信封（`{"$wbEncrypted":1,"envelope":"<base64>"}`），
> 密钥由客户端原生层经 IPC 下发，**外部脚本无法解密**。若把凭据对象直接拼进请求头，
> 会得到 `Bearer [object Object]`，服务端返回具有误导性的 `errcode=-14 session timeout`，
> **消息发不出去**。本脚本改从客户端轮询游标取材，**自动适配，无需手工干预**。
>
> 同时新增 **`--hook-status` 入口自检**——排查「收不到消息」时先确认 hook 是否真的执行：
> 路径若写成反斜杠形式会被 bash 转义吃掉，脚本根本不启动，且**完全静默**（无输出、无日志）。
> 另修复审计守护进程的性能问题（每 2 秒读取量从 6.6 MB 降至接近 0）。
>
> 完整变更 → [CHANGELOG.md](CHANGELOG.md)　·　所有版本 → [Releases](https://github.com/guoxj-123/wechat-push/releases)　·　**要升级？** → [更新到新版本](#更新到新版本)

---

> ## ⚠️ 使用前必读
>
> **本项目不是腾讯或 WorkBuddy 官方项目**，由第三方独立开发，未经其官方支持或认可。
>
> ### 关于所用接口
>
> 本 skill 通过**微信官方的机器人接入服务**（iLink Bot，`ilinkai.weixin.qq.com`）
> 向你的微信推送消息。你的绑定凭据由**你本人扫码、微信官方签发**，本 skill 只是复用它
> 调用同一接口。
>
> 该接口的调用方式（端点、请求头、媒体上传链路、枚举值、错误码）**依据 WorkBuddy
> 客户端实现整理，未经官方确认**——腾讯未公开相关 API 文档，本仓库也不代表其文档。
> 整理中不含任何密钥、证书、签名算法或未公开的加密原语。
>
> ### 使用须知
>
> - **接口可能随时变更**：该接口无公开文档、无版本承诺。腾讯调整后本 skill 可能停止工作，
>   需使用者自行排查或等待更新。
> - **请仅在个人范围内使用**：适用于个人自用场景，请勿用于批量营销、群发、代发等用途。
> - **凭据安全**：请勿在公开渠道分享你的 `botToken` / `userId`——泄露等同于把机器人交给他人。
> - **软件按原样提供**：本项目以 MIT 许可「原样」提供，不附带任何担保。因使用本软件
>   产生的账号限制、消息违规、数据丢失等后果，由使用者自行承担。
>
> 继续使用、复制或分发本仓库内容，即表示你已知悉并接受上述须知。

---

一个轻量级 WorkBuddy skill：把**你指定要发的内容**（结论、报告、文件）主动推到你自己的微信，
或在你不在电脑前时，把**需要你亲自确认的高风险操作**提醒推给你：
通过你微信里的 ClawBot 机器人发出聊天式消息，除文本外也支持图片 / 视频 / 文件。

**核心特性**

- 📤 **主动推送指定内容**：`--send "标题" "正文"`，把结论、报告摘要按你的要求发到微信
- ⚠️ **确认请求提醒**：只对高风险操作推送（删除/危险命令/写入系统目录），
  普通读写查询静默过滤，不刷屏
- 🖼️ **图片 / 视频 / 文件**：`--send-image` / `--send-file` 可直接推送媒体
- 🛡️ **批量删除防护提醒**：WorkBuddy 的「批量删除确认」弹窗走沙箱层、不经过 hook，
  用配套的审计日志守护进程（`scripts/wb-audit-watch.js`）同样推送到微信
- 🔑 **自动适配加密凭据**：WorkBuddy 5.6+ 把 `settings.json` 里的凭据改为加密信封，
  外部无法解密。本 skill 会自动改从客户端轮询游标取材，**无需手工处理**
- 🔗 **可扫码绑定独立机器人**：`--bind` 让脚本自己走 iLink 扫码登录，绑成独立的
  ClawBot 账号并自持凭据——客户端换绑、重置、卸载都不影响它（含零依赖二维码渲染）
- 🧭 **内建分诊工具**：`--hook-status` / `--cred-status` / `--session-status` 三条命令
  按「入口 → 凭据 → 会话」分层排查，不必盲试
- 🔒 **零密钥入仓**：脚本运行时自动读取本机 WorkBuddy 配置（或环境变量），
  仓库内不含任何 token
- 📚 **协议参考与排障手册**：附 iLink 端点、错误码、平台限额与常见问题整理
  （**非官方文档**，详见顶部声明）

**工作原理**

WorkBuddy 系统 hook（`Stop` / `PermissionRequest`）→ `wb-push.js` →
iLink Bot API → 你的微信 ClawBot。

```text
指定内容 ──→ 系统 hook ──→ wb-push.js ──→ ilinkai.weixin.qq.com ──→ 微信 clawbot
                              │                                        │
                              └────────── 「📤 指定消息」 ────────────────┘
```

---

> 下文 `<skill>` 指本 skill 的安装目录，默认是 `~/.workbuddy/skills/wechat-push/`。
> 命令一律用 `<skill>/scripts/…` 全路径形式——工作目录不一定是 skill 目录，
> 裸相对路径会报「Cannot find module」。

## 安装

### 前置条件

1. 已安装 **WorkBuddy 客户端**（Windows 版已验证；脚本仅依赖 Node 内置模块，
   理论上跨平台可用，但仅 Windows 路径经过实测）。
2. 已在 WorkBuddy 中**绑定微信 ClawBot 通道**——微信里能看到名为 `clawbot` 的机器人，
   且 `~/.workbuddy/settings.json` 中存在 `claw.users.*.channels.weixinClawBot` 配置。

### 方式一：把仓库地址发给 WorkBuddy（推荐）

不需要手动下载、解压或复制。在 WorkBuddy 对话框里直接说：

> 到这个仓库帮我安装 skill，装到 `~/.workbuddy/skills/wechat-push`：
> https://github.com/guoxj-123/wechat-push

WorkBuddy 会自行完成下载、解压、放置。装好后**重启一次 WorkBuddy**，让它重新扫描技能目录。

### 方式二：下载 ZIP 手动安装

1. 打开仓库页 → 绿色 **`Code`** 按钮 → **`Download ZIP`**
2. 解压，得到 `wechat-push-main` 文件夹 → **把它重命名为 `wechat-push`**
3. 把整个 `wechat-push` 文件夹复制到 `~/.workbuddy/skills/`（即
   `C:\Users\<你的用户名>\.workbuddy\skills\`）
4. 重启 WorkBuddy

> **第 2 步的重命名不能省。** GitHub 的 ZIP 会把顶层目录命名为「仓库名-分支名」，
> 而 WorkBuddy 按目录名索引 skill；目录名与 `name` 字段不一致会导致文档中的
> 路径引用失配。

### 方式三：已有本地目录

若你已经把本目录放在本地某处，把它的**绝对路径**发给 WorkBuddy 即可：

> 安装这个 skill：`<本目录的绝对路径>`

路径要指到**能看到 `SKILL.md` 的那一层文件夹**。

### 验证安装

**第一步：确认入口生效。** 让 WorkBuddy 执行：

```bash
node <skill>/scripts/wb-push.js --hook-status
```

它会列出 `settings.json` 中已配置的 hook 事件，并逐个校验命令路径是否存在、是否含
反斜杠（写成 `C:\Users\…` 会被 bash 当转义符吃掉，脚本根本不会启动，且没有任何报错）。
**未配置的事件只作提示，不算错误**——`PermissionRequest` 默认启用；`Stop` 即使配置了也**默认不推送**（见下方「通知行为」）。

**第二步：发一条测试消息。** 在对话里说：

> 用微信 ClawBot 推送，给我发一条「通道已打通」

微信收到即安装成功。没收到请看下方 [排障](#排障)。

**仓库文件清单**（17 个文件，缺一不可）：

```text
wechat-push/
├── SKILL.md                      # 技能主体（WorkBuddy 读取此文件）
├── README.md                     # 本文件
├── 安装指南.md                    # 面向非技术用户的分步安装向导
├── CHANGELOG.md                  # 版本变更记录
├── LICENSE                       # MIT
├── .gitignore                    # 凭据兜底忽略规则
├── .gitattributes                # 换行符归一（ZIP 分发用）
├── references/
│   ├── ilink-protocol.md         # iLink 协议参考
│   ├── troubleshooting.md        # 排障手册（五步分诊、错误码、静默失败）
│   ├── binding.md                # 独立扫码绑定（二维码 130 秒）
│   ├── audit-watch.md            # 批量删除防护守护进程
│   ├── sending.md                # 长文本分段与媒体发送链路
│   └── automation.md             # 无人值守推送
└── scripts/
    ├── wb-push.js                # 核心推送脚本（文本 / 图片 / 视频 / 文件）
    ├── wb-push-long.py           # 长文本分段助手（>1500 字）
    ├── wb-qr.js                  # 二维码渲染器（--bind 扫码用，零依赖）
    └── wb-audit-watch.js         # 审计日志守护进程（批量删除防护提醒）
```

---

## 更新到新版本

Skill 本身没有自动更新机制。升级方式与安装相同——**重新走一遍安装流程覆盖旧目录**即可：

1. 让 WorkBuddy 重新拉取并覆盖：说「把这个仓库的最新版本安装/更新到
   `~/.workbuddy/skills/wechat-push`」，并附上仓库地址；
2. 或手动下载新版 ZIP，改名后替换 `~/.workbuddy/skills/wechat-push` 整个目录；
3. **重启 WorkBuddy**。

**升级不会影响你的凭据与 hook 配置**——凭据在 `~/.workbuddy/settings.json`，
hook 配置也在那里，均位于 skill 目录之外，覆盖 skill 不会触及。

> ⚠️ **若 skill 在新版本中改过名字**（目录名变更），旧目录不会自动清除，
> 需手动删除旧目录，否则可能出现两个同名 skill。变更记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 定时任务：优先用客户端原生开关

如果目标是「让定时任务把结果发到微信」，有两条路，优先级不同：

| 需求 | 推荐做法 |
|------|---------|
| **纯文本结果**（日报 / 播报 / 简报） | 用 **WorkBuddy 客户端原生开关**：编辑任务 → 打开「推送到微信」（`pushToWeChat`）。任务最终输出由平台投递，**不需要本脚本、不需要凭据** |
| **主动推送文件 / 图片**，或 **hook 式即时通知** | 用本脚本。原生通道只在「请求投递」时携带文件 |

原生开关的优势是它由平台侧管理凭据，不受客户端凭据加密影响。纯文本场景优先用它。

**无人值守使用脚本时**有两条硬规则：

1. **node、python 和脚本一律写绝对路径**——脚本能在任意工作目录下运行，无需 `npm install`。
2. **只有说明文本受 1500 字上限约束**，文件本身永不截断。一个文件 + 一条说明
   消耗共享配额的 2 条消息。

**退出码**（用于判定无人值守运行的结果）：

| 退出码 | 含义 |
|--------|------|
| `0` | 已受理（**受理 ≠ 送达**，见下方「静默失败」） |
| `1` | 网络 / 协议 / 业务失败 |
| `2` | 用法错误 |
| `3` | **运行前提不满足**（凭据不可用，或 `settings.json` 不存在） |

---

## 诊断命令

`wb-push.js` 提供 5 个诊断与维护开关。**它们不打印完整密钥**——`botToken` 只显示首尾片段
（形如 `1234abcd…889f (len 58)`）；但 `userId` 与文件路径为完整输出，贴到公开渠道前请自行遮蔽。

```bash
node <skill>/scripts/wb-push.js --hook-status      # ⓪ 入口自检：hook 配置与命令路径
node <skill>/scripts/wb-push.js --cred-status      # ① 凭据解析路径
node <skill>/scripts/wb-push.js --session-status   # ② 会话配置可达（不代表可投递）
node <skill>/scripts/wb-push.js --recover-token    # ③ 从 claw-state / 历史备份回收凭据写入缓存
node <skill>/scripts/wb-push.js --set-token "<token>" "<userId>"   # ④ 手工写入凭据缓存
```

**「收不到消息」按五步分诊，先确认入口：**

| 步骤 | 命令 / 判据 | 结论 |
|------|------------|------|
| ⓪ **入口是否生效** | `--hook-status` | 报「未配置任何 hook」或「路径含反斜杠」→ 修正 `settings.json` |
| ① 凭据是否解析成功 | `--cred-status` | 来源为 `none` → 凭据问题 |
| ② 凭据是否被服务端认可 | 看 `--send` 是否返回 `errcode=-14` | 返回 `-14` → 凭据无效/格式错 |
| ③ **能否真正投递** | `--send "自检" "自检"` | 返回 `msg id` 才算通；`ret=-2 prepare failed` → 会话未激活，先让对方给 bot 发一条消息。`--session-status` 的 `ret=0` 只证明配置可达 |
| ④ 内容是否超长 | 统计正文字符数 | >1500 → 静默截断，改分段 |

第 ⓪ 步具有前置性：hook 未执行时，凭据与会话再正常也不会有消息，而它**完全静默**——
无输出、无日志。若 `--hook-status` 通过、且已开启 `stopHook`，但
`~/.workbuddy/wb-push.state.json` 始终不生成，查 `~/.workbuddy/wb-push.debug.log`
是否留有 error 条目。

**第 ③ 步常被跳过**：凭据有效、接口返回 [`message_id`]，消息仍可能不投递。
`ret=-4` 时依次处理：让用户在微信里给 `clawbot` 发一条消息 → 仍不行则
**在 WorkBuddy 中重新扫码绑定**（绑定完成后 `--cred-status` 会自动取到新凭据）。

**凭据解析顺序**（`--cred-status` 可查看实际来源）：

1. 环境变量 `WBPUSH_WX_TOKEN` / `WBPUSH_WX_USER`
2. **独立绑定凭据**（`--bind` 写入，带 `independent: true`）
3. 本地凭据缓存 `~/.workbuddy/wb-push.credentials.json`（写入权限 `0600`）
4. `~/.workbuddy/settings.json` 中的**明文**凭据（客户端明文存储时）
5. **claw-state 轮询游标**（加密客户端下的主用来源）
6. 自动回收：从历史 `settings.json*` 备份中查找最新明文凭据

第 5、6 条均做**账号一致性校验**：重新扫码绑定会更换 `accountId`，旧来源会被拒绝，
而 claw-state 会立即给出新账号的凭据。**第 2 条刻意跳过该校验**——独立绑定的价值正是
与客户端账号解耦，客户端换绑后它依然有效。

`context_token` 仅在环境变量 `WBPUSH_WX_CONTEXT_TOKEN` 或凭据缓存中显式提供时才携带；
从 claw-state 与备份回收的凭据不含它（`--cred-status` 的 `context` 行显示「无」）。
实测服务端当前接受缺省；若将来变为强制，发送会返回 `ret=-3`。

### 独立扫码绑定（`--bind`）

想把脚本彻底从客户端解耦时使用：

```bash
node <skill>/scripts/wb-push.js --bind-start          # 取码，输出二维码 PNG 与登录链接（不阻塞）
node <skill>/scripts/wb-push.js --bind-wait           # 扫码后执行：轮询到确认并写入独立凭据
node <skill>/scripts/wb-push.js --bind                # 一步完成（终端内会打印字符画二维码）
```

- 二维码默认写到 `~/.workbuddy/wb-push-qrcode.png`（可用 `--png <路径>` 改），
  会话状态存 `~/.workbuddy/wb-push-bind.json`。
- **⚠️ 二维码只活约 130 秒**（实测；客户端源码里的 480s 是它自己的等待上限，非二维码寿命）。
  所以**不要提前取码**：终端场景直接用一步式 `--bind`；要转达给别人时，先确认对方已就位再
  `--bind-start`，2 分钟内扫完。过期后 `--bind-wait` 只会返回「已过期」。
- 成功后凭据写入 `wb-push.credentials.json` 并标记 `independent: true`。
- **⚠️ 不绕过活跃会话要求**：接收方仍需近期给机器人发过消息，否则照样静默不投递。
  绑定完成后先让用户给新机器人发一条消息，再用 `--send` 自检——拿到 `msg id` 才算通
  （`--session-status` 的 `ret=0` 只证明配置可达，不足以判定可投递）。
- 二维码由同目录 `scripts/wb-qr.js` 渲染：零依赖（仅用内置 `zlib`）、离线可用，
  支持版本 1–10 / 纠错 L·M·Q·H。**该文件缺失时 `--bind` 会明确报错，其余功能不受影响。**

**运行时产物**（均在 `~/.workbuddy/` 下，位于 skill 目录之外，可随时删除，脚本会自动重建）：

| 文件 | 用途 | 上限 |
|------|------|------|
| `wb-push.credentials.json` | 凭据缓存（权限 `0600`） | — |
| `wb-push.state.json` | Stop 的 5 分钟节流状态（仅启用 `stopHook` 后产生） | — |
| `wb-push.config.json` | 可选行为开关，由你自建（`{"stopHook": true}`） | — |
| `wb-push.debug.log` | hook 事件 payload 与失败记录（含 `tool_input` 原文） | 200 KB |
| `wb-push-bind.json` | 独立绑定的会话状态（确认后改写为 `confirmed: true`，不删除） | — |
| `wb-push-qrcode.png` | 最近一次 `--bind-start` 生成的登录二维码 | — |
| `wb-audit-watch.log` | 守护进程运行日志 | 512 KB |
| `wb-audit-watch.state.json` | 去重集合与文件签名缓存 | seen ≤ 800 |
| `wb-audit-watch.lock` | 守护进程单实例锁 | — |

---

## 操作示例

```bash
# 手动发送一条测试
node <skill>/scripts/wb-push.js --send "测试标题" "测试内容"

# 推送图片 / 文件
node <skill>/scripts/wb-push.js --send-image "C:/path/pic.png" "配图"
node <skill>/scripts/wb-push.js --send-file  "C:/path/report.xlsx" "周报"

# 推送长文本（>1500 字，自动分段）
python <skill>/scripts/wb-push-long.py "report.md" --title "日报"

# 扫码绑定独立机器人（自持凭据，与客户端解耦）
node <skill>/scripts/wb-push.js --bind-start         # 取码 → 生成二维码 PNG
node <skill>/scripts/wb-push.js --bind-wait          # 扫码确认后写入凭据
```

## 配置自动推送（hooks）

hook 命令由 **Git Bash** 执行，其子进程**继承 WorkBuddy 进程的 PATH**（内置 Node 目录在其中）。
**直接写 `node` 即可，无需查绝对路径。** 编辑 `~/.workbuddy/settings.json`，加入：

```json
{
  "hooks": {
    "PermissionRequest": [
      { "hooks": [ { "type": "command",
          "command": "node \"C:/Users/<你>/.workbuddy/skills/wechat-push/scripts/wb-push.js\" --hook PermissionRequest" } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command",
          "command": "node \"C:/Users/<你>/.workbuddy/skills/wechat-push/scripts/wb-push.js\" --hook Stop" } ] }
    ]
  }
}
```

> ⚠️ **反斜杠是唯一的失败点**：`C:\Users\…` 里的反斜杠会被 bash 当转义符吃掉，
> 导致 exit 127 静默失败。必须写成「正斜杠 + 双引号」。
>
> 上面的 `Stop` 段只在你开启 `stopHook` 后才有推送；不想要回合结束提醒，整段删掉即可。
>
> 若 `node` 找不到（罕见），退回绝对路径
> `~/.workbuddy/binaries/node/versions/<版本>/node.exe`；但绝对路径会随 Node 升级失效。
>
> `node` 只在 **WorkBuddy 内部**（智能体 / hook）可用。你自己开 cmd 或
> PowerShell 跑 `wb-push.js` 时 `node` 会报「不是内部或外部命令」——因为内置 Node
> 不在持久的系统 PATH 里。这正是本 skill 使用内置 Node、而非要求用户安装 Node 的原因。

## 通知行为

- `PermissionRequest`（需要确认）：**唯一默认推送的事件**，只对高风险操作推送
  （删除/危险命令、系统修改、写入系统目录），普通操作静默跳过。
  可在 `scripts/wb-push.js` 的 `isHighRisk()` 中调整过滤规则。
- `Stop`（回合结束）：**默认不推送**。本 skill 用来发你指定的内容，不复刻服务号的
  任务状态反馈；每轮都发「✅ 任务完成」会按 5 分钟节流持续打扰，还抢占共享配额。
  确需时在 `~/.workbuddy/wb-push.config.json` 写 `{"stopHook": true}`。

## 排障

⚠️ **本通道有三种静默失败**，其共同特征是
**脚本显示「已发送」、退出码为 0，但手机上收不到**。因此
**「已发送」不等于送达**——唯一可靠的确认是在微信中实际看到该消息。
按上方 [诊断命令](#诊断命令) 的五步分诊定位。

| 现象 | 原因 / 处理 |
|------|-------------|
| 完全收不到 | 检查 hook 路径是否用了正斜杠（反斜杠会被 bash 吃掉）；再用 `--cred-status` 看凭据是否解析成功 |
| `ret=-2 prepare failed` | 主动推送配额用尽或会话过期 → 让用户给微信 clawbot 发任意消息刷新。注意 `ret=-2` **不专指配额**，参数缺失也可能返回它 |
| `errcode=-14 session timeout` | 鉴权错误走 `errcode`、业务错误走 `ret`，是两套字段。**不要直接重新扫码**：先用 `--cred-status` 看凭据来源——请求头中的 token 非字符串（如误将 `$wbEncrypted` 信封当作 token，拼出 `Bearer [object Object]`）也会报该错，其文案与实际成因不符 |
| 脚本显示「已发送」，微信却没收到 | 三种静默失败：① 凭据/登录态无效；② 会话不活跃或**会话根本未建立**（换绑后常见）；③ 超 1500 字被静默截断。分诊顺序见上 |
| 发了几条后突然断 | 账号限速约 7 条/5 分钟，单会话配额约 10 条，稍等或刷新会话 |
| 手动 `--send` 能收到，但开启 `stopHook` 后的「任务完成」收不到 | 会话不活跃时 `sendmessage` 仍返回 `message_id`（不报错）但消息**不投递**；脚本会误记 `lastStopPushAt`，导致后续 Stop 被 5 分钟节流跳过。处理：① 让用户给微信 clawbot 发任意消息激活会话；② 清空 `~/.workbuddy/wb-push.state.json`（内容写 `{}`）解除节流 |

完整的接口细节、错误码对照与限额说明见 [`references/ilink-protocol.md`](references/ilink-protocol.md)。
非技术用户的图文步骤见 [`安装指南.md`](安装指南.md)。

## 版本历史

见 [CHANGELOG.md](CHANGELOG.md)。当前版本 **1.4.3**。

## License

MIT
