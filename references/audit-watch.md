# 批量删除防护守护进程（`wb-audit-watch.js`）

> 主文件 `SKILL.md` 的子文件。**部署常驻、配置开机自启或首次运行前先读本文**——
> `--reset` 的顺序写在后文，跳过它会把历史事件一次性推到微信。

## 它解决什么

WorkBuddy 的「批量删除」防护提示（一次删除 ≥50 个文件）在沙箱层触发，
**完全不经过 CLI hook**，因此主文件里的 hook 推送覆盖不到。用审计日志守护进程来补：

```bash
node <skill>/scripts/wb-audit-watch.js
```

它每 2 秒扫描一次 `~/.workbuddy/audit-log/**/*.jsonl`，寻找
`file-safety.bulk-delete.needs-approval` 事件（以及任何 `*.needs-approval`），
再通过 `wb-push.js` 推送到微信。

## 实现要点

- 去重键：`commandHash|eventType|timestamp`——spool 里的事件**没有 id**
  字段（id 只在合并进日账时才生成）。
- 不追踪文件偏移（spool 文件会被审计系统频繁重写，偏移不可靠），改用**文件签名
  缓存**（`mtime + size`）：往期日账写入后不再变化，整体跳过；spool 文件签名会变，
  仍会重扫。审计目录随使用天数线性增长（实测 45 天 6.6 MB），该缓存把每 2 秒轮询
  的读取量从全量降到接近零（实测 184 ms → 2 ms）。
- 日志上限 512 KB，超出后保留最近一半；状态文件中的已消失文件签名会自动清理。
- 单实例锁（`~/.workbuddy/wb-audit-watch.lock`，内容 `pid|version`）；
  版本号更高者会自动接管旧进程。
- 开机自启：往 Windows 启动文件夹丢一个 `.vbs` 启动器，以隐藏窗口运行脚本
  （任务计划程序 / cscript 可能被安全策略拦截）。
- 状态 / 日志：`~/.workbuddy/wb-audit-watch.state.json` /
  `~/.workbuddy/wb-audit-watch.log`。

## 两个一次性开关（均不取单实例锁，跑完即退出）

- `--once`：执行一轮扫描，**会推送**新事件。
- `--reset`：强制全量扫描但**不推送**，只把现有事件标记为已见。

首次常驻前建议先跑一次 `--reset`，避免一上来就把历史事件全部推到微信。
