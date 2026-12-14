# 独立扫码绑定（`--bind`）：让脚本自持凭据

> 主文件 `SKILL.md` 的子文件。**执行 `--bind*` 前必须先读本文**——二维码有效期、取码顺序
> 都在这里，未读不得发起绑定。命令里的 `<skill>` 指 skill 安装目录，一律用全路径。

## 为什么需要它

客户端 5.6+ 把 `settings.json` 的 `botToken` 存成 `$wbEncrypted` 信封（密钥在客户端原生层，
脚本无法解密）。脚本内置了两条绕开路径（claw-state 游标回收、历史备份回收），
但两者本质上仍是「借客户端那一份凭据」。**若要让脚本完全自持凭据**——客户端换绑、
重置、甚至卸载都不影响它——用 `--bind` 走 iLink 官方扫码登录，把脚本自己绑成一个
独立 ClawBot 账号。

## 命令

```bash
node <skill>/scripts/wb-push.js --bind-start [--png <输出路径>]
node <skill>/scripts/wb-push.js --bind-wait [超时秒数]
node <skill>/scripts/wb-push.js --bind [超时秒数]      # 一步完成，适合终端手动操作
```

- `--bind-start`：调用 `GET {base}/ilink/bot/get_bot_qrcode?bot_type=3` 取码，
  把 `qrcode_img_content`（一条 `https://liteapp.weixin.qq.com/q/...` 链接）
  渲染成二维码 PNG，默认写到 `~/.workbuddy/wb-push-qrcode.png`
  （8 px/模块、静区 4 模块），同时把会话写入 `~/.workbuddy/wb-push-bind.json`。
  **不阻塞**，便于把二维码图交给用户扫码。
- `--bind-wait`：长轮询 `GET {base}/ilink/bot/get_qrcode_status?qrcode=<qrcode>`
  （单轮约 35 秒，`status` 取 `wait` / `scaned` / `expired` / `confirmed`），
  整体默认等 8 分钟。`confirmed` 后把 `bot_token` / `ilink_bot_id` / `ilink_user_id`
  写入 `~/.workbuddy/wb-push.credentials.json`，并带 `independent: true` 标记。
- `--bind`：取码 + 终端字符画展示 + 等待，一条命令走完。

## 二维码有效期只有约 130 秒——务必「先就位、后取码」

实测（2026-09-30，逐 4 秒轮询计时）：服务端在**约 130 秒**后把该码置为 `expired`，
此后轮询固定返回过期。客户端源码里那个 `480s` 只是它自己的等待上限，**不是二维码寿命**。
这意味着**提前取码必然失效**——把图贴出去、等用户几分钟后再扫，一定失败。

正确顺序只有两种：

| 场景 | 做法 |
|---|---|
| 人在终端前 | 直接用一步式 `--bind`：出码即可扫，全程同一条命令内完成 |
| 经对话/IM 转达 | **先确认扫码人已就位**，再执行 `--bind-start` 并立刻把图给到对方；2 分钟内完成扫码 |

出错现象：`--bind-wait` 返回「二维码已过期（服务端有效期实测约 130 秒）」。
处置就是等对方就绪后重新 `--bind-start`，不要在过期后再去 `--bind-wait`。

## 凭据优先级与两个前提

**凭据优先级**：带 `independent: true` 的缓存条目**优先于账号一致性校验**——这正是它的
价值所在（客户端换绑只作废客户端那一份，脚本这一份照旧有效）。环境变量仍然最高优先。

**独立绑定不能绕过 iLink 的活跃会话要求。** 平台要求接收方近期给该机器人发过消息，
机器人才能主动投递；换绑后首次使用前，先让用户给新机器人发一条消息，再发一条
自检确认拿到 `msg id`。把「独立绑定」当成「免维护」会误判。

## 二维码渲染器

由同目录的 `scripts/wb-qr.js` 完成：零依赖（只用 Node 内置 `zlib`）、离线可用，
支持二维码版本 1–10、纠错等级 L/M/Q/H，自动选版与掩码择优。
该编码器已对参考实现逐模块比对（版本 1–10 × 4 等级 × 8 掩码，712 例全部一致）
并通过真实解码器扫码验证。该文件缺失时 `--bind` 会明确报错，其余功能不受影响。
