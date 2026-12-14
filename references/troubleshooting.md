# 排障手册（收不到、发不出、判读错误码）

> 主文件 `SKILL.md` 的子文件。**用户在微信里没收到消息、或要把 `ret` / `errcode` 当成结论说出来时，
> 必须先读本文再答**；未读不得给出「通道正常 / 已修复 / 是参数问题」这类判断。
> 命令里的 `<skill>` 指 skill 安装目录，一律用全路径。

## 前提：这条通道失败时不报错

退出码 0、`message_id`、无报错，都只说明**平台受理了请求**，不等于消息送达。
唯一可靠的确认是**用户在微信中实际看到该消息**。日志应记为「已受理」，而非「已送达」。

## 一、五步分诊（按序）

| 步骤 | 命令 / 判据 | 结论 |
| --- | --- | --- |
| ⓪ **入口是否生效** | `node <skill>/scripts/wb-push.js --hook-status` | 报「未配置任何 hook」或「路径含反斜杠」→ 入口故障，修正 `settings.json` 后重试 |
| ① 凭据是否解析成功 | `node <skill>/scripts/wb-push.js --cred-status` | 来源为 `none` → 凭据问题，按主文件「凭据解析顺序」处理 |
| ② 凭据是否被服务端认可 | 看 `--send` 是否返回 `errcode=-14` | 返回 `-14` → 凭据无效/格式错（不是「登录态过期」） |
| ③ **能否真正投递** | `node <skill>/scripts/wb-push.js --send "自检" "自检"` | 返回 `msg id` 才算通。`ret=-2 prepare failed` → 会话未激活（接收方约 24 小时内没给 bot 发过消息），让对方先发一条消息再重试。`--session-status` 的 `ret=0` 只证明配置可达，**不能据此判定可投递** |
| ④ 内容是否超长 | 统计正文字符数 | >1500 → 静默截断，改用分段助手（`references/sending.md`） |

第 ⓪ 步具有前置性：入口不通时 ①②③ 的结论全部失真——hook 未执行，凭据与会话再正常也不会有消息。
若 `--hook-status` 通过、且已开启 `stopHook`，但 `wb-push.state.json` 始终不生成，
则查 `wb-push.debug.log` 是否留有 error 条目。

第 ③ 步常被跳过。收到 `ret=-2 prepare failed` 或 `ret=-4` 时按以下顺序处置：

1. 让用户在微信里给 clawbot 发一条消息（建立/刷新会话），再重发一条自检确认拿到 `msg id`；
2. 若用户**在微信里找不到 clawbot 会话**，说明换绑流程未完成 → 让用户在 WorkBuddy 中**重新扫码绑定**；
3. 绑定完成后 `--cred-status` 会自动从 claw-state 取到新凭据，无需手工传参。

> **反例**：`settings.json` 的 `requestDeliveries` 里出现 `"status":"delivered"`
> **不能**用来证明文本会话活跃——该记录只对应**文件/产物**的投递。判断能否投递
> 只有 `--send` 实发结果可靠（`--session-status` 的 `ret=0` 同样不能证明）。

## 二、静默失败的三种形态

**① 响应字段名不一致，错误被判成成功。**
同一个 `sendmessage` 接口用**两套**错误字段：

| 错误类别 | 字段 | 实例 |
|---|---|---|
| 业务错误（配额、会话不活跃） | `ret` | `{"ret":-2,"errmsg":"prepare failed"}` |
| 鉴权 / 会话错误（凭据、登录态） | `errcode` | `{"errcode":-14,"errmsg":"session timeout"}` |

两类错误不会同时出现。**如果只判断 `json.ret`**，`errcode` 类错误会完全绕过错误分支，
落到「无 `message_id` 也视为已接受」→ 打印「已发送」、退出码 0。
即：**凭据完全无效时，也可能表现为成功。**

> 本脚本已同时判断 `ret` 与 `errcode`；且当响应里既无 `message_id`、
> 也无显式成功码（`ret` / `errcode` 为 0）时，会向 stderr 打一条「无法确认投递」警告。
> 用无效凭据可复现该分支：
> `WBPUSH_WX_TOKEN=invalid WBPUSH_WX_USER=any node <skill>/scripts/wb-push.js --send t t`
> （应以退出码 1 失败，而非报「已发送」。）

**② 会话不活跃 / 会话未建立 → 返回正常 `message_id`，但实际未投递。**
前者指用户近 24h 未给 bot 发过消息；后者更隐蔽——**换绑后新 bot 凭据已下发（能鉴权、
能拿到 `message_id`），但用户与该 bot 的会话尚未建立**。客户端升级可能触发 ClawBot 换绑
（日志出现 `claw:weixinQrWait`），此后主动推送均被静默丢弃。判别与处置见本文第一节。

**③ 内容超 1500 字 → 静默截断。** 脚本照常打印「已发送」。见主文件 §1「1500 字截断」。

## 三、错误码实测口径（2026-09-24 逐项探测）

用有效凭据对同一接口发不同报文得到的对照表，排查时按此判读：

| 现象 | 真实含义 | 处理 |
| --- | --- | --- |
| `errcode=-14 session timeout` | **鉴权层**：凭据无效/过期；或请求头中的 token 非字符串（如误将 `$wbEncrypted` 信封当作 token，拼出 `Bearer [object Object]`）。该文案「session timeout」与实际成因不符 | 先 `--cred-status` 确认凭据来源，不要直接重新扫码；claw-state 会自动提供当前绑定的凭据 |
| `ret=-2 prepare failed` | **会话层**：该 bot 下没有可投递的会话，或配额耗尽。**不是参数问题** | 让接收方给 bot 发一条消息，再重试 |
| `ret=-2 invalid arguments` | **参数层**：缺必填字段（实测缺 `to_user_id`） | 核对 `msg.to_user_id` |
| `ret=-3 invalid arguments` | **报文档位**：字段齐全仍被拒。实测三种诱因：① 缺有效 `context_token`；② 用的是已换绑/退役 bot 账号的 token（重新扫码后 `accountId` 变了）；③ `message_type`/`item_list` 枚举不符 | 先给机器人发消息激活会话；确认 token 归属账号与当前 `accountId` 一致 |
| `ret=-4 GetTypingTicket rpc failed` | **业务层**：该 bot 下没有活跃会话（`getconfig` 探测的返回） | 让用户给机器人发一条消息；找不到会话则重新扫码绑定（见本文第一节第 3 步） |
| 鉴权通过但无法投递 | 旧 token 仍被服务器「认识」，只是绑定的会话已不存在；或新 bot 会话尚未建立 | 换绑后旧 token 作废；用 `--send` 实发确认 |

**换绑会换账号**：每次微信扫码绑定都会生成新的 `accountId`（形如 `xxxxxxxxxxxx@im.bot`，
可在 `settings.json` 里读到明文），旧的 botToken 随之作废。所以「备份里的明文 token」
只在未换绑时才有回收价值；而 **claw-state 游标会自动跟到新账号**（文件名即 `accountId`），
换绑后无需任何手工操作。

## 四、原生通道（服务号）的诊断边界

原生投递走 `wechatmp` 侧（`accountId=wechatmp-passive`）。
客户端日志 `ClawService.pushAutomationResult sent successfully` 只代表 HTTP 请求被受理
（带 `notificationId` 与 `attempts`），**不产生送达回执**；`settings.json` 的
`requestDeliveries` 中也不会出现 `wechatmp-*` 条目——该字段只记录文件/产物投递。

所以「任务输出没到微信」在本机可查的仅两件事：

1. 开关是否真的触发了投递——搜 `~/.workbuddy/logs/<日期>/workbuddyMainThread__*.log`
   的 `Pushing automation result via wechatmpProxy/push`；出现即说明 `pushToWeChat` 已开。
2. `wechatkf` 网关是否配置完整——缺 `CODEBUDDY_GATEWAY_WECHAT_KF_CORP_ID` /
   `CORP_SECRET` / `TOKEN` / `ENCODING_AES_KEY` 时会打印 `WechatKfAdapter Not configured`。

再往下的投递结果需服务端或用户在微信侧确认（该通道依赖用户与服务号的会话状态）。
需要一条**可自证**的测试链路时，改用脚本的 iLink 通道。

## 五、文件通道排查（在判定「发不了文件」之前）

1. 读 `~/.workbuddy/settings.json` → `claw.users.<uid>.requestDeliveries`；按
   `updatedAt` 排序，找最近的 `weixinClawBot` 条目、看是否有 `"status":"delivered"`。
2. 查 daemon 日志 `~/.workbuddy/logs/daemon.log`，看是否有与那个 `updatedAt`
   同一秒的 `wb:conversations:artifacts` / `:files` 调用。
3. 只有两者都不存在，才去探索其它通道。

## 六、常见误用（会做错的动作 → 正确做法）

| 会做错的动作 | 正确做法 |
|---|---|
| 看到 `ret=-2` 就去核对 `to_user_id` | 先看 `errmsg`：`prepare failed` 是会话未激活，`invalid arguments` 才是参数问题 |
| 用 `--session-status` 的 `ret=0` 下结论「通道正常」 | 只有 `--send` 拿到 `msg id` 才算通；两者可以同时成立而消息仍不可投递 |
| 用 `requestDeliveries` 的 `delivered` 证明文本会话活跃 | 该字段只记录文件/产物投递，与文本会话无关 |
| 认为 `automation_update` 能开「推送到微信」 | 该字段接口不接受也不回显，只能去界面确认开关 |
| 想让服务号通道「现在发一条」 | 服务号通道没有手动入口，只能用脚本 `--send`（发送方是 clawbot） |
| 内容超 1500 字仍用 `--send` | 会被静默截断，改用 `wb-push-long.py` 分段 |
| 用户反馈没收到，先重装或重新扫码 | 按五步分诊从 ⓪ 开始；重扫码会换 `accountId`，旧凭据作废，反而新增变量 |
| 改完 `settings.json` 的 hook，当轮结束就以为该验证到推送 | hook 配置在每轮开始时读取快照，轮内改动下一轮才生效。判定是否真被执行，看 `wb-push.debug.log` 当轮有无对应 `"ev"` 记录——`--hook-status` 只校验磁盘配置，不代表已被加载 |
