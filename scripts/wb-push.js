'use strict';
/**
 * WorkBuddy 手机推送脚本（微信 ClawBot / ilinkai）
 *
 * 用法1（hook 模式，被 WorkBuddy settings.json 的 hooks 调用）:
 *   node wb-push.js --hook <EventName>
 *   从 stdin 读取 hook 事件的 JSON payload
 *
 * 用法2（手动模式，任务完成时由智能体调用）:
 *   node wb-push.js --send "<标题>" "<内容>"
 *   内容也支持从 stdin 读取
 *
 * 用法3（凭据与投递诊断）:
 *   node wb-push.js --hook-status           # 自检 settings.json 的 hooks 配置（入口层）
 *   node wb-push.js --cred-status           # 诊断凭据解析路径（密钥仅显示首尾片段）
 *   node wb-push.js --session-status        # 探测配置可达性（getconfig）；能否投递以 --send 实发为准
 *   node wb-push.js --set-token "<token>" [userId]   # 手动写入本地凭据缓存
 *   node wb-push.js --recover-token         # 从 claw-state/历史 settings.json* 回收明文 token
 *
 * 用法4（独立扫码绑定，与客户端解耦）:
 *   node wb-push.js --bind-start [--png <路径>]   # 取登录二维码，输出二维码 PNG 路径与登录链接
 *   node wb-push.js --bind-wait [超时秒数]        # 轮询扫码结果，成功后把凭据写入本地缓存
 *   node wb-push.js --bind [超时秒数]             # = start + wait，终端内一步完成（会打印字符画二维码）
 *   ⚠️ 二维码有效期实测仅约 130 秒（服务端硬限制），过期后轮询返回 status=expired。
 *      因此不要「提前取码」——须等扫码人到场后再执行 --bind-start，或直接用一步式 --bind。
 *   说明：绑定得到的是属于本脚本自己的 ClawBot 账号，写入
 *   ~/.workbuddy/wb-push.credentials.json 时带 independent:true 标记；该凭据不受
 *   settings.json 加密与客户端换绑影响（换绑只作废客户端那一份）。
 *   ⚠️ 独立绑定不会免除 iLink 的活跃会话要求：仍需用户近期给该机器人发过消息才能投递。
 *
 * 微信 ClawBot 通道：
 *   协议：POST {base}/ilink/bot/sendmessage（与 WorkBuddy 内置 WeixinClawBotClient 一致）
 *   凭据解析顺序（先命中先用）：
 *     1) 环境变量 WBPUSH_WX_TOKEN / WBPUSH_WX_USER / WBPUSH_WX_BASE
 *        （可选 WBPUSH_WX_CONTEXT_TOKEN，被动回复场景需要）
 *     2) 本地凭据缓存 ~/.workbuddy/wb-push.credentials.json（0600）
 *        其中带 independent:true 的条目（由 --bind 写入）优先于账号一致性校验：
 *        它是脚本自己的绑定，刻意与客户端账号解耦，客户端换绑不会使其失效。
 *     3) ~/.workbuddy/settings.json 中的明文凭据（客户端未启用加密存储时）
 *     4) claw-state 长轮询游标 ~/.workbuddy/claw-state/weixin/<accountId>_im.bot.cursor.json
 *        该文件内嵌当前绑定的 <accountId>@im.bot:<hex> 身份串（于 get_updates_buf 的
 *        base64 里），格式与 botToken 同构，由客户端每轮 getupdates 刷新——无需解密，
 *        且天然跟随重新绑定（文件名即账号），是加密客户端下最可靠的自动来源。
 *     5) 自动恢复：从历史 settings.json* 备份回收最新的明文 botToken（仅当账号一致）
 *
 *   ⚠️ WorkBuddy 5.6+ 把 settings.json 的 botToken / channelId 改为加密信封
 *      {"$wbEncrypted":1,"envelope":"<base64>"}。密钥由客户端原生层经 IPC 下发给
 *      CLI，外部脚本无法获取，故无法解密。脚本对此显式识别并报错，改由第 4 条
 *      （claw-state 游标）自动取得当前绑定的有效凭据。
 *      若把信封对象直接拼进请求头，会得到 "Bearer [object Object]"，
 *      iLink 返回 errcode=-14 session timeout —— 该文案与实际成因不符。
 *
 * 调试日志：~/.workbuddy/wb-push.debug.log
 *   hook 由 WorkBuddy 在后台调用，其输出用户不可见。本文件记录 hook 事件的原始
 *   payload 与失败原因，用于排查「入口静默失效」。上限 200 KB，超出后保留最近一半。
 *   可用 `--hook-status` 快速判断入口配置；确认无需追溯时可随时删除本文件。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// ---------- 凭据 ----------
const WB_DIR = path.join(os.homedir(), '.workbuddy');
const CRED_CACHE_FILE = path.join(WB_DIR, 'wb-push.credentials.json');
const LIVE_SETTINGS_FILE = path.join(WB_DIR, 'settings.json');
const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
// botToken 形如 xxxxxxxxxxxx@im.bot:0a1b2c3d...（<accountId>:<hex>）
const BOT_TOKEN_RE = /^[A-Za-z0-9_-]+@[A-Za-z0-9_.-]+:[0-9a-fA-F]{8,}$/;

// 诊断信息（--cred-status 与错误信息用；绝不写入密钥本身）
const credNotes = [];
function note(msg) { credNotes.push(msg); }

function isEncryptedEnvelope(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && v.$wbEncrypted !== undefined;
}

// 从指定 settings 文件里取 weixinClawBot 通道对象（不校验 enabled，便于备份回收）
function readChannelFrom(file) {
  let settings;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
  const users = (settings.claw && settings.claw.users) ? settings.claw.users : {};
  for (const uid of Object.keys(users)) {
    const ch = users[uid] && users[uid].channels ? users[uid].channels.weixinClawBot : null;
    if (ch) return ch;
  }
  return null;
}

function readCredCache() {
  try {
    const c = JSON.parse(fs.readFileSync(CRED_CACHE_FILE, 'utf8'));
    if (c && typeof c.botToken === 'string') return c;
  } catch (e) { /* 无缓存 */ }
  return null;
}

function writeCredCache(obj) {
  try {
    fs.writeFileSync(CRED_CACHE_FILE, JSON.stringify(obj, null, 2), { mode: 0o600 });
    note('已写入凭据缓存 ' + CRED_CACHE_FILE);
    return true;
  } catch (e) {
    note('凭据缓存写入失败: ' + e.message);
    return false;
  }
}

// 从历史 settings.json* 备份里回收最新的「明文」token。
// 只接受与当前账号（accountId / channelId）一致的 token，避免回收成过期账号。
function recoverFromBackups(expectedAccount) {
  let files = [];
  try {
    files = fs.readdirSync(WB_DIR)
      .filter((f) => /^settings\.json($|\.)/.test(f))
      .map((f) => path.join(WB_DIR, f));
  } catch (e) { return null; }
  const cands = [];
  for (const f of files) {
    let ch, mtime;
    try { mtime = fs.statSync(f).mtimeMs; } catch (e) { continue; }
    ch = readChannelFrom(f);
    if (!ch) continue;
    const tok = ch.botToken;
    if (typeof tok !== 'string' || !BOT_TOKEN_RE.test(tok)) continue;
    if (expectedAccount && !tok.startsWith(expectedAccount + ':')) continue;
    cands.push({ file: path.basename(f), mtime, botToken: tok, userId: ch.userId, baseUrl: ch.baseUrl });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => b.mtime - a.mtime);
  return cands[0];
}

// ---------- claw-state 游标凭据回收（WorkBuddy 5.6+ 加密客户端下的主用来源） ----------
// 客户端长轮询 getupdates 时会把 <accountId>@im.bot:<hex> 身份串写进
// claw-state/weixin/<accountId>_im.bot.cursor.json 的 get_updates_buf（base64 包装）。
// 该串与 botToken 同构、可直接用作 Bearer 凭据，且由客户端持续刷新，
// 因此它既能自动跟随重新绑定，也不涉及任何解密。
const CLAW_STATE_DIR = path.join(WB_DIR, 'claw-state', 'weixin');
const CURSOR_TOKEN_RE = /[0-9a-fA-F]{6,}@[A-Za-z0-9_.-]+:[0-9a-fA-F]{8,}/g;
const CURSOR_FILE_RE = /_im\.bot\.cursor\.json$/;

function extractTokenFromCursor(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    const raw = String(c.get_updates_buf || '');
    if (!raw) return null;
    const text = Buffer.from(raw, 'base64').toString('utf8');
    const found = text.match(CURSOR_TOKEN_RE);
    if (!found) return null;
    for (const cand of found) if (BOT_TOKEN_RE.test(cand)) return cand;
    return null;
  } catch (e) { return null; }
}

// expectedAccount 形如 <botId>@im.bot；给了就只认同账号的游标文件，
// 避免在重新绑定后误取旧账号凭据。
function recoverFromClawState(expectedAccount) {
  let files = [];
  try {
    files = fs.readdirSync(CLAW_STATE_DIR)
      .filter((f) => CURSOR_FILE_RE.test(f))
      .map((f) => path.join(CLAW_STATE_DIR, f));
  } catch (e) { return null; }
  const want = expectedAccount ? String(expectedAccount).split('@')[0] : '';
  const cands = [];
  for (const f of files) {
    const base = path.basename(f);
    if (want && !base.startsWith(want + '_')) continue;
    let mtime;
    try { mtime = fs.statSync(f).mtimeMs; } catch (e) { continue; }
    const tok = extractTokenFromCursor(f);
    if (!tok) continue;
    if (expectedAccount && !tok.startsWith(expectedAccount + ':')) continue;
    cands.push({ file: 'claw-state/weixin/' + base, mtime, botToken: tok });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => b.mtime - a.mtime);
  return cands[0];
}

// 统一的「明文 token 回收」入口：先看 claw-state（当前绑定、时效最新），
// 再退回历史 settings.json* 备份。供 loadWeixinCreds 与 --recover-token 共用。
function recoverPlaintextToken(expectedAccount) {
  const cs = recoverFromClawState(expectedAccount);
  if (cs) return { ...cs, origin: 'claw-state' };
  const bk = recoverFromBackups(expectedAccount);
  if (bk) return { ...bk, origin: 'backup' };
  return null;
}

// 会话探测（--session-status）：getconfig 只能证明「配置可达」，不能证明「可投递」。
// 实测（2026-12-14）：ret=0 且 typing_ticket 已下发的同时，sendmessage 仍返回
//   ret=-2 prepare failed；让接收方给 bot 发一条消息后同一条命令立刻通过。
//   ret=0            → 配置可达（不代表可投递，能否投递以 --send 实发为准）
//   ret=-4           → 该 bot 下无活跃会话，主动推送会被静默丢弃（sendmessage 仍返回 message_id）
//   errcode=-14      → 凭据本身无效（先跑 --cred-status）
// requestDeliveries 只记录文件/产物投递，不能用来判断文本会话是否活跃。
async function probeSession(creds) {
  const body = JSON.stringify({
    ilink_user_id: creds.userId,
    base_info: { channel_version: CHANNEL_VERSION }
  });
  console.log('[wb-push] 会话探测（getconfig）:');
  console.log('  凭据来源  : ' + creds.source);
  console.log('  目标 userId: ' + (creds.userId || '(空)'));
  console.log('  baseUrl   : ' + creds.baseUrl);
  let res, txt, json = {};
  try {
    res = await fetch(creds.baseUrl + '/ilink/bot/getconfig', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'Content-Length': String(Buffer.byteLength(body, 'utf-8')),
        Authorization: 'Bearer ' + creds.botToken
      },
      body,
      signal: AbortSignal.timeout(15000)
    });
    txt = await res.text();
  } catch (e) {
    console.log('  请求失败  : ' + e.message);
    return 1;
  }
  try { json = JSON.parse(txt); } catch (e) { /* 非 JSON */ }
  const ret = json.ret;
  const authCode = json.errcode;
  console.log('  返回值    : ' + 'ret=' + (ret === undefined ? '(缺失)' : ret) +
    (authCode ? (' errcode=' + authCode) : '') + (json.errmsg ? (' errmsg=' + json.errmsg) : ''));
  if (authCode === -14) {
    console.log('  判定      : 凭据无效/已过期（鉴权层）→ 先用 --cred-status 确认凭据来源');
    return 1;
  }
  if (ret === 0) {
    console.log('  判定      : 配置可达（不代表可投递）→ 再跑一条 --send 自检，拿到 msg id 才算通');
    console.log('  typing_ticket: ' + (json.typing_ticket ? '已下发' : '未下发'));
    return 0;
  }
  if (ret === -4) {
    console.log('  判定      : 该 bot 下无活跃会话 → 主动推送会被静默丢弃（平台仍返回 message_id，退出码 0）');
    console.log('  处置      : 让用户在微信里给 clawbot 发一条消息以建立/刷新会话；');
    console.log('              若微信里找不到该会话，说明换绑未完成，需在 WorkBuddy 中重新扫码绑定');
    return 1;
  }
  console.log('  判定      : 未识别的返回码，请对照 references/ilink-protocol.md 的错误码表');
  return 1;
}

function loadWeixinCreds() {
  credNotes.length = 0;
  const baseUrlEnv = process.env.WBPUSH_WX_BASE || '';
  const ctxToken = process.env.WBPUSH_WX_CONTEXT_TOKEN || '';

  // 1) 环境变量
  if (process.env.WBPUSH_WX_TOKEN && process.env.WBPUSH_WX_USER) {
    return {
      botToken: process.env.WBPUSH_WX_TOKEN,
      userId: process.env.WBPUSH_WX_USER,
      baseUrl: (baseUrlEnv || DEFAULT_BASE_URL).replace(/\/$/, ''),
      contextToken: ctxToken,
      source: 'env'
    };
  }

  const live = readChannelFrom(LIVE_SETTINGS_FILE);
  let liveAccount = '';
  let liveUserId = '';
  let liveBaseUrl = DEFAULT_BASE_URL;
  let liveTokenState = 'missing';
  if (live) {
    liveAccount = typeof live.accountId === 'string' ? live.accountId
      : (typeof live.channelId === 'string' ? live.channelId : '');
    if (typeof live.userId === 'string') liveUserId = live.userId;
    if (typeof live.baseUrl === 'string' && live.baseUrl) liveBaseUrl = live.baseUrl;
    if (typeof live.botToken === 'string' && live.botToken) liveTokenState = 'plaintext';
    else if (isEncryptedEnvelope(live.botToken)) liveTokenState = 'encrypted';
  }
  note('settings.json: token=' + liveTokenState + (live ? '' : ' (无 weixinClawBot 通道)'));

  // 2) 本地凭据缓存
  const cache = readCredCache();
  if (cache && cache.botToken) {
    // 独立绑定凭据（由 --bind 写入）刻意与客户端账号解耦，因此跳过账号一致性校验。
    // 这正是它相对 settings/claw-state 的价值：客户端重新扫码换绑后它依然有效。
    if (cache.independent) {
      note('命中独立绑定凭据（--bind，账号 ' + (cache.accountId || '未知') + '，绑定于 ' + (cache.boundAt || '未知时间') + '）');
      return {
        botToken: cache.botToken,
        userId: cache.userId || liveUserId,
        baseUrl: (cache.baseUrl || liveBaseUrl).replace(/\/$/, ''),
        contextToken: ctxToken || cache.contextToken || '',
        source: 'bind'
      };
    }
    if (!liveAccount || cache.botToken.startsWith(liveAccount + ':')) {
      note('命中凭据缓存（' + (cache.source || 'unknown') + '，' + (cache.updatedAt || '无时间戳') + '）');
      return {
        botToken: cache.botToken,
        userId: cache.userId || liveUserId,
        baseUrl: (cache.baseUrl || liveBaseUrl).replace(/\/$/, ''),
        contextToken: ctxToken || cache.contextToken || '',
        source: 'cache'
      };
    }
    note('凭据缓存账号与当前账号不一致，已忽略');
  }

  // 3) settings.json 明文
  if (liveTokenState === 'plaintext' && live && live.enabled !== false) {
    note('使用 settings.json 明文凭据');
    return {
      botToken: live.botToken,
      userId: liveUserId,
      baseUrl: liveBaseUrl.replace(/\/$/, ''),
      contextToken: ctxToken,
      source: 'settings'
    };
  }

  // 4) 自动回收：claw-state 游标优先（当前绑定、客户端持续刷新），其次历史备份
  const rec = recoverPlaintextToken(liveAccount);
  if (rec) {
    const recUserId = rec.userId || liveUserId;
    note('回收来源: ' + rec.file + '（' + rec.origin + '，mtime ' + new Date(rec.mtime).toISOString() + '）');
    if (!recUserId) {
      note('回收到的凭据缺 userId，且 settings.json 中亦无 userId，无法使用');
    } else {
      if (rec.origin === 'backup') {
        // 备份是静态时点的，落缓存以备备份文件被清理后仍可用；
        // claw-state 由客户端持续刷新，故不落缓存，避免制造陈旧副本。
        writeCredCache({
          botToken: rec.botToken,
          userId: recUserId,
          baseUrl: (rec.baseUrl || liveBaseUrl),
          source: 'recovered:' + rec.file,
          updatedAt: new Date().toISOString()
        });
      }
      return {
        botToken: rec.botToken,
        userId: recUserId,
        baseUrl: (rec.baseUrl || liveBaseUrl).replace(/\/$/, ''),
        contextToken: ctxToken,
        source: rec.origin + ':' + rec.file
      };
    }
  }

  if (liveTokenState === 'encrypted') {
    note('settings.json 凭据为 $wbEncrypted 加密信封，外部脚本无法解密；claw-state 与历史备份中亦未找到可用明文 token');
  }
  return {
    botToken: '',
    userId: liveUserId,
    baseUrl: liveBaseUrl.replace(/\/$/, ''),
    contextToken: ctxToken,
    source: 'none',
    error:
      '无法获得可用的微信 ClawBot 明文凭据。\n' +
      'WorkBuddy 5.6+ 把 settings.json 里的 botToken 存成了加密信封（密钥在客户端原生层，脚本无法解密），\n' +
      '本脚本的自动回收（claw-state 游标 → 历史备份）也都没找到与当前账号匹配的明文 token。\n' +
      '解决方式（任选其一）：\n' +
      '  A) 让 WorkBuddy 客户端保持运行并至少完成一轮消息轮询，再重试——这会刷新\n' +
      '     ~/.workbuddy/claw-state/weixin/<accountId>_im.bot.cursor.json，脚本即可自动取到凭据；\n' +
      '  B) 定时任务改用客户端原生开关：编辑任务 → 打开「推送到微信」，任务输出由平台直接投递，无需脚本；\n' +
      '  C) 手动指定：WBPUSH_WX_TOKEN=<token> WBPUSH_WX_USER=<userId> node wb-push.js --send ...；\n' +
      '     或 node wb-push.js --set-token "<token>" "<userId>" 写入本地凭据缓存；\n' +
      '     或 node wb-push.js --recover-token 从 claw-state/历史备份回收（需账号一致）。'
  };
}

// 打印凭据诊断（botToken 遮蔽为「前 8 位…后 4 位」，userId 完整显示）
function printCredStatus(creds) {
  const mask = (t) => (!t ? '(空)' : t.length <= 12 ? t : t.slice(0, 8) + '…' + t.slice(-4) + ' (len ' + t.length + ')');
  console.log('[wb-push] 凭据解析路径:');
  for (const n of credNotes) console.log('  - ' + n);
  console.log('  最终来源: ' + creds.source);
  console.log('  botToken: ' + mask(creds.botToken));
  console.log('  userId  : ' + (creds.userId || '(空)'));
  console.log('  baseUrl : ' + creds.baseUrl);
  console.log('  context : ' + (creds.contextToken ? '有' : '无'));
  if (!creds.botToken) console.log('\n' + creds.error);
  return !!creds.botToken;
}

// ---------- 独立扫码绑定（--bind） ----------
// 直接调用 iLink 的取码/轮询接口，与 WorkBuddy 客户端走同一套流程
// （客户端实现见 app.asar 内 packages/workbuddy-server/src/claw/plugins/weixin/weixin-auth.ts）。
// 绑定成功后得到属于本脚本自己的 ClawBot 账号，全程不经过客户端，因此：
//   · 不依赖 settings.json，加密与否都无关（绕开 $wbEncrypted 限制的正当路径）；
//   · 客户端重新扫码换绑只会作废客户端那一份，本脚本的凭据仍然有效。
// 但 iLink 的「活跃会话」要求依然存在：接收方需近期给该机器人发过消息。
const BIND_BOT_TYPE = '3';                // ClawBot 通道固定 bot_type=3
const BIND_STATE_FILE = path.join(WB_DIR, 'wb-push-bind.json');
const DEFAULT_BIND_PNG = path.join(WB_DIR, 'wb-push-qrcode.png');
const QR_POLL_TIMEOUT_MS = 35000;         // 单次长轮询超时（客户端 QR_LONG_POLL_TIMEOUT_MS 同值）
const QR_BIND_TIMEOUT_MS = 8 * 60 * 1000; // 整体等待上限（客户端 48e4 ms 同值）
const QR_APP_CLIENT_VERSION = '1';

function loadQrModule() {
  try {
    return require(path.join(__dirname, 'wb-qr.js'));
  } catch (e) {
    throw new Error('二维码渲染模块不可用（scripts/wb-qr.js）：' + e.message);
  }
}

// 取登录二维码：GET {base}/ilink/bot/get_bot_qrcode?bot_type=3
// 返回 { qrcode, qrContent }，qrContent 是供扫码打开的 URL（需要本地渲染成二维码图）
async function fetchBindQrCode(baseUrl) {
  const base = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const url = base + '/ilink/bot/get_bot_qrcode?bot_type=' + encodeURIComponent(BIND_BOT_TYPE);
  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) throw new Error('取码失败: HTTP ' + res.status + ' ' + truncate(text, 200));
  let json;
  try { json = JSON.parse(text); } catch (e) { throw new Error('取码响应非 JSON: ' + truncate(text, 200)); }
  if (!json.qrcode || !json.qrcode_img_content) {
    throw new Error('取码响应缺少 qrcode / qrcode_img_content 字段: ' + truncate(text, 200));
  }
  return { qrcode: String(json.qrcode), qrContent: String(json.qrcode_img_content), baseUrl: base };
}

// 轮询扫码状态：GET {base}/ilink/bot/get_qrcode_status?qrcode=<qrcode>
// 服务端长轮询（约 35s），本地超时即视为 wait，继续下一轮
async function pollBindStatus(baseUrl, qrcode) {
  const base = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const url = base + '/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QR_POLL_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { 'iLink-App-ClientVersion': QR_APP_CLIENT_VERSION },
      signal: controller.signal
    });
    const text = await res.text();
    if (!res.ok) throw new Error('轮询失败: HTTP ' + res.status + ' ' + truncate(text, 200));
    try { return JSON.parse(text); } catch (e) { throw new Error('轮询响应非 JSON: ' + truncate(text, 200)); }
  } catch (e) {
    if (e && e.name === 'AbortError') return { status: 'wait' };
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 第一阶段：取码 + 渲染 PNG + 落状态文件（供 --bind-wait 续接）
async function bindStart(options) {
  const opts = options || {};
  const qr = await fetchBindQrCode(opts.baseUrl || process.env.WBPUSH_WX_BASE || DEFAULT_BASE_URL);
  const pngPath = opts.pngPath || DEFAULT_BIND_PNG;
  let png = null;
  try {
    const qrMod = loadQrModule();
    const encoded = qrMod.encode(qr.qrContent, { ecLevel: 'M' });
    png = qrMod.writePngFile(encoded.modules, pngPath, { scale: 8, quiet: 4 });
    png.qrVersion = encoded.version;
  } catch (e) {
    note('二维码 PNG 生成失败: ' + e.message);
  }
  fs.writeFileSync(BIND_STATE_FILE, JSON.stringify({
    qrcode: qr.qrcode,
    baseUrl: qr.baseUrl,
    qrContent: qr.qrContent,
    pngPath: png ? png.filePath : '',
    startedAt: new Date().toISOString()
  }, null, 2));
  return { qrcode: qr.qrcode, qrContent: qr.qrContent, baseUrl: qr.baseUrl, png };
}

// 第二阶段：轮询至确认，成功后写入独立凭据
async function bindWait(options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || QR_BIND_TIMEOUT_MS;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(BIND_STATE_FILE, 'utf8'));
  } catch (e) {
    throw new Error('未找到绑定会话状态文件，请先执行 --bind-start（' + BIND_STATE_FILE + '）');
  }
  if (!state.qrcode) throw new Error('绑定会话缺少 qrcode，请重新执行 --bind-start');
  const baseUrl = state.baseUrl || DEFAULT_BASE_URL;
  const deadline = Date.now() + timeoutMs;
  let lastStatus = '';

  while (Date.now() < deadline) {
    const st = await pollBindStatus(baseUrl, state.qrcode);
    const status = String(st.status || '');
    if (status !== lastStatus) {
      if (status === 'scaned') console.error('[wb-push] 已扫码，请在微信中确认登录…');
      lastStatus = status;
    }
    if (status === 'expired') {
      return {
        connected: false,
        message: '二维码已过期（服务端有效期实测约 130 秒）。'
          + '请在扫码人就绪后重新执行 --bind-start 取码，或直接用一步式 --bind。'
      };
    }
    if (status === 'confirmed') {
      if (!st.bot_token || !st.ilink_bot_id) {
        return { connected: false, message: '服务端已确认，但未下发凭据（bot_token / ilink_bot_id 缺失）' };
      }
      const creds = {
        botToken: String(st.bot_token),
        accountId: String(st.ilink_bot_id),
        userId: String(st.ilink_user_id || ''),
        baseUrl: String(st.baseurl || baseUrl)
      };
      writeCredCache({
        botToken: creds.botToken,
        userId: creds.userId,
        accountId: creds.accountId,
        baseUrl: creds.baseUrl,
        independent: true,
        source: 'bind',
        boundAt: new Date().toISOString()
      });
      // 状态文件改写为已绑定（不删除文件——本机对删除类操作有审批拦截）
      try {
        fs.writeFileSync(BIND_STATE_FILE, JSON.stringify({
          qrcode: state.qrcode,
          baseUrl: creds.baseUrl,
          confirmed: true,
          accountId: creds.accountId,
          boundAt: new Date().toISOString()
        }, null, 2));
      } catch (e) { /* 状态文件只影响后续续接，失败不阻断 */ }
      return { connected: true, message: '独立绑定成功', creds };
    }
    await sleep(1000);
  }
  return { connected: false, message: '等待超时（' + Math.round(timeoutMs / 1000) + ' 秒内未完成扫码确认）' };
}

// ---------- 调试日志（hook 事件的 payload 与失败留痕） ----------
// hook 由 WorkBuddy 在后台调用，其 stdout/stderr 对用户不可见——入口层故障
// （命令路径被 bash 转义吃掉、凭据不可用等）因此完全静默、无迹可查。
// 这里把 hook 事件的原始 payload 与失败原因落到 debug 日志，供事后回溯。
const DEBUG_LOG_FILE = path.join(WB_DIR, 'wb-push.debug.log');
const DEBUG_LOG_MAX = 200 * 1024;

function debugLog(obj) {
  try {
    let old = '';
    try { old = fs.readFileSync(DEBUG_LOG_FILE, 'utf8'); } catch (e) { /* 不存在 */ }
    if (old.length > DEBUG_LOG_MAX) old = old.slice(-Math.floor(DEBUG_LOG_MAX / 2));
    fs.writeFileSync(DEBUG_LOG_FILE, old + JSON.stringify(obj) + '\n');
  } catch (e) { /* 忽略 */ }
}

// ---------- hook 配置自检（--hook-status） ----------
// 入口层的故障是静默的：hook 未配置、或命令里的路径被 bash 转义吃掉
// （写成 C:\Users\… 会使路径失效，exit 127 且无任何输出）。此时无论后面
// 的凭据与会话多么正常，用户都收不到消息，且排查方向完全错误。
// 本命令在排查「收不到消息」之前先确认入口本身是通的。
const HOOK_EVENT_HINT = {
  Stop: '每轮对话结束推送「✅ 任务完成」（受 5 分钟节流）',
  PermissionRequest: '高风险操作需确认时推送',
  Notification: '权限提示类通知（按高风险规则过滤）'
};

function checkHooks() {
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(LIVE_SETTINGS_FILE, 'utf8'));
  } catch (e) {
    console.log('[wb-push] hook 自检: 无法读取 ' + LIVE_SETTINGS_FILE);
    console.log('  ' + e.message);
    return 3;
  }
  const hooks = settings.hooks || {};
  const events = Object.keys(hooks);
  console.log('[wb-push] hook 配置自检');
  console.log('  配置文件  : ' + LIVE_SETTINGS_FILE);
  console.log('  已配置事件: ' + (events.length ? events.join(', ') : '（无）'));

  let problems = 0;
  if (!events.length) {
    console.log('  ✗ 未配置任何 hook —— 自动推送不会被触发');
    problems++;
  }

  for (const ev of events) {
    const groups = Array.isArray(hooks[ev]) ? hooks[ev] : [hooks[ev]];
    console.log('  [' + ev + ']');
    for (const g of groups) {
      for (const h of ((g && g.hooks) || [])) {
        const cmd = String(h.command || '');
        console.log('    command: ' + cmd);
        // ⓪ 只管本 skill 的命令：settings.json 里同时挂着其他 skill 的 hook，
        //    拿本 skill 的规则去校验它们会成片误报，把真故障埋掉（实测误报 2 处、退出码 1）。
        if (cmd.indexOf('wb-push') === -1) {
          console.log('      · 非本 skill 的 hook 命令，跳过校验');
          continue;
        }
        // ① 反斜杠：bash 会把 \U 之类当转义符吃掉，路径失效 → exit 127 且无输出
        if (/[A-Za-z]:\\/.test(cmd)) {
          console.log('      ✗ 路径含反斜杠 —— bash 会当转义符吃掉，导致静默失败（exit 127）。');
          console.log('        改为正斜杠形式：' + cmd.replace(/\\/g, '/'));
          problems++;
        }
        // ② 路径存在性
        const paths = cmd.match(/[A-Za-z]:[\\/][^"'\s]*/g) || [];
        if (!paths.length) {
          console.log('      · 未识别到绝对路径（依赖 PATH 上的 node 时属正常）');
        }
        for (const p of paths) {
          const norm = p.replace(/\\/g, '/');
          if (fs.existsSync(norm)) {
            console.log('      ✓ 存在: ' + norm);
          } else {
            console.log('      ✗ 不存在: ' + norm);
            problems++;
          }
        }
        // ③ 事件参数与所在事件是否一致
        if (cmd.indexOf('--hook ' + ev) === -1) {
          console.log('      ✗ 命令里没有 "--hook ' + ev + '"，参数与事件名不一致');
          problems++;
        }
      }
    }
  }

  const missing = Object.keys(HOOK_EVENT_HINT).filter((e) => events.indexOf(e) === -1);
  if (missing.length) {
    console.log('  未配置的事件（按需启用，不配不影响已配置的推送）:');
    for (const e of missing) console.log('    · ' + e + ' —— ' + HOOK_EVENT_HINT[e]);
  }

  if (events.indexOf('Stop') !== -1) {
    const st = loadState();
    if (!stopHookEnabled()) {
      console.log('  · Stop 已配置，但默认不推送（' + CONFIG_FILE + ' 未写 {"stopHook": true}）');
    } else if (st.lastStopPushAt) {
      console.log('  Stop 最近一次成功推送: ' + new Date(st.lastStopPushAt).toISOString());
    } else {
      console.log('  ! Stop 已配置，但尚无成功推送记录（' + STATE_FILE + ' 无 lastStopPushAt）');
      console.log('    刚配置完尚未触发属正常；否则检查上面的路径与反斜杠问题，');
      console.log('    并查看 ' + DEBUG_LOG_FILE + ' 是否记录了 error 条目');
    }
  }

  console.log('  自检结果: ' + (problems ? (problems + ' 处问题需处理') : '未发现问题'));
  return problems ? 1 : 0;
}

// ---------- 工具 ----------
function truncate(s, n) {
  s = String(s == null ? '' : s).trim();
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
    setTimeout(() => resolve(buf), timeoutMs);
  });
}

function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf-8').toString('base64');
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 把 iLink 的错误码翻译成「下一步该怎么做」。未收录的错误码返回空串，保持原始信息不干扰排查。
// 实测口径（2026-09-24 用有效凭据逐项探测）：
//   errcode=-14 鉴权层：凭据无效/过期；或请求头里塞了非字符串 token（如 [object Object]）
//   ret=-2      请求被拒：同一码覆盖两种成因，按 errmsg 分流——
//               "prepare failed" → 会话未激活（接收方约 24 小时内没给 bot 发过消息），不是参数问题；
//               "invalid arguments" → 参数层，缺必填字段（实测缺 to_user_id）
//   ret=-3      报文档位：字段齐全但仍被拒，多为缺少有效的 context_token（新版客户端报文带 context_token）
//   ret=-4      服务端业务：如 getconfig 无活跃会话 → "GetTypingTicket rpc failed"
function wxErrorHint(ret, errmsg) {
  if (ret === -2) {
    const m = String(errmsg || '');
    if (m.indexOf('prepare failed') !== -1) {
      return ' —— 该 bot 下没有可投递的会话：接收方约 24 小时内没给 bot 发过消息。先让对方在微信里发一条消息，再重试；不是参数问题';
    }
    if (m.indexOf('invalid arguments') !== -1) {
      return ' —— 参数缺失/无效（必填字段没给全），核对 msg.to_user_id 等字段';
    }
    return ' —— 请求被拒（ret=-2）：先按「会话未激活」处理，让对方给 bot 发一条消息再重试';
  }
  if (ret === -3) return ' —— 报文被拒：常见原因是缺少有效的 context_token。请先在微信里给机器人发一条消息激活会话，再重试；或改用客户端原生的「推送到微信」开关';
  if (ret === -4) return ' —— 服务端业务失败：当前账号没有活跃会话（先给机器人发一条消息）';
  if (ret === -14) return ' —— 鉴权失败：凭据无效或已过期。若发送头里出现 "[object Object]" 说明读到了加密信封（用 --cred-status 诊断）';
  return '';
}

// ---------- 节流状态（仅限 Stop 完成通知） ----------
// iLink 平台限额：单会话下行配额约 10 条、账号约 7 条/5 分钟。
// 完成通知每回合都推会快速打满配额、饿死「确认请求」推送。
// 因此 Stop 做 5 分钟节流；PermissionRequest 不节流（优先级最高）。
const STATE_FILE = path.join(os.homedir(), '.workbuddy', 'wb-push.state.json');
const CONFIG_FILE = path.join(WB_DIR, 'wb-push.config.json');

// Stop（回合结束）推送默认关闭：本 skill 用于推送指定消息，
// 不复刻服务号的「任务状态」反馈。需要时在 wb-push.config.json 写 {"stopHook": true}。
function stopHookEnabled() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).stopHook === true;
  } catch (e) {
    return false;
  }
}
const STOP_THROTTLE_MS = 5 * 60 * 1000;

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; }
}
function saveState(st) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(st)); } catch (e) { /* 忽略 */ }
}

// ---------- 高风险过滤（确认通知专用） ----------
// 确认通知只推「高风险操作」——删除/破坏类命令、系统修改类命令、
// 对系统目录的写入；普通读写/查询不发。
const SYSTEM_DIR_RE = /(^|[\\/'" ])(c:[\\/](windows|program files( \(x86\))?|system32)|[\\/](etc|usr|system|var|boot|bin|sbin|library)[\\/]|~?[\\/]\.ssh[\\/]|boot\.ini)/i;
const DANGER_CMDS = [
  'rm ', 'rm -', 'rmdir', 'del ', 'del/', '/s /q', '/f /q', 'erase', 'format ',
  'shred', 'remove-item', 'delete-item', 'diskpart', 'reg add', 'reg delete',
  'sc delete', 'taskkill', 'shutdown', 'restart-computer', 'stop-computer',
  'format-volume'
];
const WRITE_VERBS = ['cp ', 'copy', 'mv ', 'move', '>', 'tee', 'curl -o', 'wget -o',
  'out-file', 'set-content', 'add-content', 'new-item'];

// 命令类工具：只有这类工具的输入才做「危险命令」全文匹配。
// mcp__*（connector 工具）、Read/Write 等结构化工具的 tool_input 可能含
// 文档全文，全文里的普通文本（如 "rm"、Markdown 引用 ">"）会被误判为危险命令
// （例如 mcp__github__push_files 的 content 是整篇 README）。
const COMMAND_TOOLS = /^(bash|powershell|shell|cmd|execute|terminal)/i;

// 敏感路径：SSH/AWS/凭据文件。SYSTEM_DIR_RE 的 .ssh 匹配因前缀约束漏掉
// 绝对路径（如 C:/Users/x/.ssh/），故独立匹配。
const SENSITIVE_PATH_RE = /(\.ssh[\\/]|\.aws[\\/]|\.gnupg[\\/]|\.kube[\\/]|id_rsa|id_ed25519|known_hosts)/i;

function isHighRisk(toolName, toolInput) {
  const name = String(toolName || '');
  let inputStr = '';
  try { inputStr = JSON.stringify(toolInput || {}); } catch (e) { inputStr = String(toolInput || ''); }
  const lower = (name + ' ' + inputStr).toLowerCase();

  // 1) 文件类工具直接写入系统目录或敏感路径（如 SSH 密钥）
  if (/^(write|edit|notebookedit|create)/i.test(name)) {
    const fp = toolInput && (toolInput.file_path || toolInput.path || toolInput.filePath);
    if (fp && (SYSTEM_DIR_RE.test(String(fp)) || SENSITIVE_PATH_RE.test(String(fp)))) return true;
  }

  // 2) 命令类工具：删除/破坏类命令，或「写动词 + 系统目录」组合
  if (COMMAND_TOOLS.test(name)) {
    if (DANGER_CMDS.some((c) => lower.includes(c))) return true;
    if (WRITE_VERBS.some((v) => lower.includes(v)) && SYSTEM_DIR_RE.test(lower)) return true;
  }

  return false;
}

// ---------- channel_version ----------
// 发给 iLink 的 base_info.channel_version，用于声明「客户端版本」。
//
// 服务端不校验该字段——任意取值（含空串）均返回 HTTP 200 + message_id，
// 因此它不是失效风险点，无需在运行时去读客户端安装版本。
//
// WorkBuddy 客户端内置实现（cli/dist/codebuddy.js 的 WechatApi.buildBaseInfo）
// 当前使用 'cbc-1.0.0'。这里保持与之对齐；若服务端将来开始校验，
// 可用环境变量覆盖而不必改代码：
//   WBPUSH_WX_CHANNEL_VERSION=cbc-1.0.0
const DEFAULT_CHANNEL_VERSION = 'cbc-1.0.0';
const CHANNEL_VERSION = process.env.WBPUSH_WX_CHANNEL_VERSION || DEFAULT_CHANNEL_VERSION;

// ---------- 通道：微信 ClawBot (ilinkai) ----------
async function sendWeixin(text) {
  const creds = loadWeixinCreds();
  if (!creds.botToken || !creds.userId) {
    const err = new Error(creds.error || '未找到微信 ClawBot 明文凭据（settings.json 中无 enabled 的 weixinClawBot 通道）');
    err.code = 'CREDENTIAL_UNAVAILABLE';
    throw err;
  }
  const msg = {
    from_user_id: '',
    to_user_id: creds.userId,
    client_id: 'wbpush-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    message_type: 2,
    message_state: 2,
    item_list: [{ type: 1, text_item: { text: text } }]
  };
  // 新版 iLink 对缺 context_token 的报文可能返回 ret=-3；有则带上（被动回复场景必须回传）
  if (creds.contextToken) msg.context_token = creds.contextToken;
  const payload = { msg: msg, base_info: { channel_version: CHANNEL_VERSION } };
  const body = JSON.stringify(payload);
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await fetch(creds.baseUrl + '/ilink/bot/sendmessage', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'Content-Length': String(Buffer.byteLength(body, 'utf-8')),
        'X-WECHAT-UIN': randomWechatUin(),
        Authorization: 'Bearer ' + creds.botToken
      },
      body,
      signal: AbortSignal.timeout(15000)
    });
    const respText = await res.text();
    if (!res.ok) throw new Error('微信通道 HTTP ' + res.status + ': ' + respText);
    let json = {};
    try { json = JSON.parse(respText); } catch (e) { /* 非 JSON 响应 */ }
    // 同一个 sendmessage 接口上有两套错误字段：
    //   业务错误 -> ret      例 {"ret":-2,"errmsg":"prepare failed"}（配额耗尽 / 会话不活跃）
    //   鉴权会话 -> errcode  例 {"errcode":-14,"errmsg":"session timeout"}（凭据无效 / 会话过期）
    // 只判断 ret 会漏掉 errcode 类错误，连「凭据完全无效」都会被当成「已发送」。两者都必须判。
    const bizRet = json.ret && json.ret !== 0 ? json.ret : 0;
    const authCode = json.errcode && json.errcode !== 0 ? json.errcode : 0;
    const errCode = bizRet || authCode;
    if (errCode) {
      const field = bizRet ? 'ret' : 'errcode';
      lastErr = new Error('微信通道 ' + field + '=' + errCode + ' ' + (json.errmsg || '') + wxErrorHint(errCode, json.errmsg));
      if (errCode === -2 && attempt === 1) {
        // -2 = 限流或配额耗尽，等 4 秒重试一次
        await sleep(4000);
        continue;
      }
      throw lastErr;
    }
    if (json.message_id) return { channel: 'weixin', messageId: String(json.message_id) };
    // 既无 message_id 也无显式成功码 = 无法确认投递。绝不能静默宣称成功。
    if (!(json.ret === 0 || json.errcode === 0)) {
      console.error('[wb-push] 警告: 微信通道响应异常，无法确认投递 -> ' + respText.slice(0, 200));
    }
    return { channel: 'weixin' };
  }
  throw lastErr || new Error('微信通道未知错误');
}

// ---------- 通道：微信 ClawBot 媒体消息（图片 / 视频 / 文件） ----------
// 媒体消息投递的完整链路：
//   1) 本地读文件 → md5 / 密文长度 / 随机 filekey + aeskey(16B)
//   2) POST {base}/ilink/bot/getuploadurl  → 返回 CDN 上传地址
//   3) AES-128-ECB 加密后 POST 密文到 CDN，响应头 x-encrypted-param 即下载凭据
//   4) POST {base}/ilink/bot/sendmessage，item_list 用 image_item / video_item / file_item
// 注意两套枚举不同：上传用 media_type（image=1/video=2/file=3），发送用 item type（image=2/video=5/file=4）。
const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_MEDIA_TYPE = { image: 1, video: 2, file: 3, voice: 4 };
const OUTBOUND_ITEM_TYPE = { image: 2, video: 5, file: 4 };
const UPLOAD_MAX_RETRIES = 3;

const EXT_TO_MIME = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain', '.csv': 'text/csv', '.md': 'text/markdown', '.json': 'application/json',
  '.zip': 'application/zip', '.tar': 'application/x-tar', '.gz': 'application/gzip', '.7z': 'application/x-7z-compressed',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo'
};

function getMimeFromFilename(f) {
  return EXT_TO_MIME[path.extname(f).toLowerCase()] || 'application/octet-stream';
}

function inferMediaType(filePath) {
  const mime = getMimeFromFilename(filePath);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  return 'file';
}

// AES-128-ECB 采用 PKCS#7 填充，密文长度向上取整到 16 的倍数（至少多 1 字节填充）
function aesEcbPaddedSize(n) { return Math.ceil((n + 1) / 16) * 16; }

function encryptAesEcb(plaintext, key) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

async function getUploadUrl(creds, params) {
  const base = creds.baseUrl.endsWith('/') ? creds.baseUrl : creds.baseUrl + '/';
  const url = new URL('ilink/bot/getuploadurl', base);
  const body = JSON.stringify({
    filekey: params.filekey,
    media_type: params.media_type,
    to_user_id: params.to_user_id,
    rawsize: params.rawsize,
    rawfilemd5: params.rawfilemd5,
    filesize: params.filesize,
    no_need_thumb: true,
    aeskey: params.aeskey,
    base_info: { channel_version: CHANNEL_VERSION }
  });
  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'Content-Length': String(Buffer.byteLength(body, 'utf-8')),
      Authorization: 'Bearer ' + creds.botToken
    },
    body,
    signal: AbortSignal.timeout(15000)
  });
  const respText = await res.text();
  if (!res.ok) throw new Error('getuploadurl HTTP ' + res.status + ': ' + respText);
  let data = {};
  try { data = JSON.parse(respText); } catch (e) { /* 非 JSON */ }
  if (data.errcode && data.errcode !== 0) {
    throw new Error('getuploadurl errcode=' + data.errcode + ' ' + (data.errmsg || ''));
  }
  const uploadFullUrl = (data.upload_full_url || '').trim();
  const uploadParam = data.upload_param;
  if (!uploadFullUrl && !uploadParam) {
    throw new Error('getuploadurl 未返回上传地址: ' + respText.slice(0, 300));
  }
  return { uploadFullUrl, uploadParam };
}

async function uploadMediaToCdn(creds, filePath, toUserId, mediaType) {
  const plaintext = await fs.promises.readFile(filePath);
  if (plaintext.length === 0) throw new Error('文件为空: ' + filePath);
  if (plaintext.length > MEDIA_MAX_BYTES) {
    throw new Error('文件过大: ' + plaintext.length + ' 字节（上限 ' + MEDIA_MAX_BYTES + '）');
  }
  const rawsize = plaintext.length;
  const rawfilemd5 = crypto.createHash('md5').update(plaintext).digest('hex');
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = crypto.randomBytes(16).toString('hex');
  const aeskey = crypto.randomBytes(16);

  const up = await getUploadUrl(creds, {
    filekey,
    media_type: UPLOAD_MEDIA_TYPE[mediaType] || UPLOAD_MEDIA_TYPE.file,
    to_user_id: toUserId,
    rawsize,
    rawfilemd5,
    filesize,
    aeskey: aeskey.toString('hex')
  });

  const cdnUrl = up.uploadFullUrl
    ? up.uploadFullUrl
    : CDN_BASE_URL + '/upload?encrypted_query_param=' + encodeURIComponent(up.uploadParam)
      + '&filekey=' + encodeURIComponent(filekey);

  const ciphertext = encryptAesEcb(plaintext, aeskey);

  let downloadEncryptedQueryParam = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= UPLOAD_MAX_RETRIES; attempt++) {
    try {
      const resp = await fetch(cdnUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(ciphertext),
        signal: AbortSignal.timeout(60000)
      });
      if (resp.status >= 400 && resp.status < 500) {
        const errMsg = resp.headers.get('x-error-message') || (await resp.text().catch(() => ''));
        throw new Error('CDN 上传客户端错误 ' + resp.status + ': ' + errMsg);
      }
      if (resp.status !== 200) throw new Error('CDN 上传服务端错误: ' + resp.status);
      downloadEncryptedQueryParam = resp.headers.get('x-encrypted-param') || null;
      if (!downloadEncryptedQueryParam) throw new Error('CDN 响应缺少 x-encrypted-param 头');
      break;
    } catch (err) {
      lastErr = err;
      if (err instanceof Error && err.message.includes('客户端错误')) throw err;
      if (attempt < UPLOAD_MAX_RETRIES) await sleep(1000 * attempt);
    }
  }
  if (!downloadEncryptedQueryParam) throw lastErr || new Error('CDN 上传失败');

  return {
    filekey,
    downloadEncryptedQueryParam,
    aeskey: aeskey.toString('hex'),
    fileSize: rawsize,
    fileSizeCiphertext: filesize
  };
}

function buildMediaItem(uploaded, mediaType, fileName) {
  // 与官方实现一致：aes_key 传 base64(hex 字符串)，encrypt_type 固定 1
  const aesKeyBase64 = Buffer.from(uploaded.aeskey).toString('base64');
  const media = {
    encrypt_query_param: uploaded.downloadEncryptedQueryParam,
    aes_key: aesKeyBase64,
    encrypt_type: 1
  };
  if (mediaType === 'image') {
    return {
      type: OUTBOUND_ITEM_TYPE.image,
      image_item: { media, mid_size: uploaded.fileSizeCiphertext }
    };
  }
  if (mediaType === 'video') {
    return {
      type: OUTBOUND_ITEM_TYPE.video,
      video_item: { media, video_size: uploaded.fileSizeCiphertext }
    };
  }
  return {
    type: OUTBOUND_ITEM_TYPE.file,
    file_item: {
      media,
      file_name: fileName || 'file',
      len: String(uploaded.fileSize)
    }
  };
}

async function sendWeixinItems(creds, itemList) {
  const msg = {
    from_user_id: '',
    to_user_id: creds.userId,
    client_id: 'wbpush-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    message_type: 2,
    message_state: 2,
    item_list: itemList
  };
  if (creds.contextToken) msg.context_token = creds.contextToken;
  const body = JSON.stringify({
    msg: msg,
    base_info: { channel_version: CHANNEL_VERSION }
  });
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await fetch(creds.baseUrl + '/ilink/bot/sendmessage', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'Content-Length': String(Buffer.byteLength(body, 'utf-8')),
        'X-WECHAT-UIN': randomWechatUin(),
        Authorization: 'Bearer ' + creds.botToken
      },
      body,
      signal: AbortSignal.timeout(20000)
    });
    const respText = await res.text();
    if (!res.ok) throw new Error('微信通道 HTTP ' + res.status + ': ' + respText);
    let json = {};
    try { json = JSON.parse(respText); } catch (e) { /* 非 JSON 响应 */ }
    // 同 sendWeixin()：ret 与 errcode 两套错误字段都要判
    const bizRet = json.ret && json.ret !== 0 ? json.ret : 0;
    const authCode = json.errcode && json.errcode !== 0 ? json.errcode : 0;
    const errCode = bizRet || authCode;
    if (errCode) {
      const field = bizRet ? 'ret' : 'errcode';
      lastErr = new Error('微信通道 ' + field + '=' + errCode + ' ' + (json.errmsg || '') + wxErrorHint(errCode, json.errmsg));
      if (errCode === -2 && attempt === 1) { await sleep(4000); continue; }
      throw lastErr;
    }
    if (json.message_id) return { channel: 'weixin', messageId: String(json.message_id) };
    if (!(json.ret === 0 || json.errcode === 0)) {
      console.error('[wb-push] 警告: 微信通道响应异常，无法确认投递 -> ' + respText.slice(0, 200));
    }
    return { channel: 'weixin' };
  }
  throw lastErr || new Error('微信通道未知错误');
}

async function sendWeixinFile(creds, filePath, mediaType) {
  const fileName = path.basename(filePath);
  const uploaded = await uploadMediaToCdn(creds, filePath, creds.userId, mediaType);
  const item = buildMediaItem(uploaded, mediaType, fileName);
  return sendWeixinItems(creds, [item]);
}

// ---------- 主推送：微信 ClawBot ----------
async function push(title, desp) {
  const text = title + (desp ? '\n\n' + desp : '');
  const r = await sendWeixin(text);
  console.error('[wb-push] 已通过微信 ClawBot 发送' + (r.messageId ? ' (msg ' + r.messageId + ')' : ''));
  return r;
}

async function main() {
  const mode = process.argv[2];
  const arg1 = process.argv[3] || '';
  const arg2 = process.argv[4] || '';

  if (mode === '--hook') {
    const raw = await readStdin(3000);
    let p = {};
    try { if (raw.trim()) p = JSON.parse(raw); } catch (e) { /* 忽略解析错误 */ }
    const ev = arg1 || 'Unknown';

    // 记录原始 payload（排查过滤规则用；位置与上限见 debugLog）
    debugLog({ at: new Date().toISOString(), ev, payload: p });

    let title = 'WorkBuddy 通知';
    let desp = '';
    if (ev === 'PermissionRequest') {
      // 只推高风险操作，普通读写/查询跳过。
      if (!isHighRisk(p.tool_name, p.tool_input)) {
        console.error('[wb-push] 普通操作跳过确认通知: ' + (p.tool_name || '未知'));
        return;
      }
      title = '⚠️ WorkBuddy 需要你的确认';
      let detail = '';
      try { detail = truncate(JSON.stringify(p.tool_input || {}), 400); } catch (e) { /* 忽略 */ }
      desp = '操作: ' + (p.tool_name || '未知') + '\n' + detail;
    } else if (ev === 'Notification') {
      // 权限提示类系统通知（Claude Code 风格 Notification hook）。
      // 部分沙箱层弹窗（如批量删除防护）可能走这个事件——先用捕获日志确认。
      const ntype = String(p.notification_type || '');
      const msg = String(p.message || '');
      if (!/permission|prompt|approval/i.test(ntype + ' ' + msg)) {
        console.error('[wb-push] 非权限类通知，跳过: ' + ntype);
        return;
      }
      const m = msg.match(/to\s+use\s+([A-Za-z_][\w.-]*)/i);
      const toolName = m ? m[1] : '';
      if (!isHighRisk(toolName, { message: msg })) {
        console.error('[wb-push] 普通操作跳过通知: ' + (toolName || ntype || '未知'));
        return;
      }
      title = '⚠️ WorkBuddy 需要你的确认';
      desp = truncate(msg, 400);
    } else if (ev === 'Stop') {
      // 默认不推送：本 skill 的用途是推送指定消息，不是复刻服务号的任务状态反馈。
      // 需要「每轮结束提醒」时，在 ~/.workbuddy/wb-push.config.json 写 {"stopHook": true}。
      if (!stopHookEnabled()) {
        console.error('[wb-push] Stop 推送默认关闭，跳过（开启方式：wb-push.config.json 写 {"stopHook": true}）');
        return;
      }
      const msg = String(p.last_assistant_message || '').trim();
      if (!msg) { console.error('[wb-push] Stop 事件无回复内容，跳过'); return; }
      const st = loadState();
      const last = Number(st.lastStopPushAt) || 0;
      if (Date.now() - last < STOP_THROTTLE_MS) {
        console.error('[wb-push] Stop 节流跳过（距上次成功推送不足5分钟）');
        return;
      }
      const r = await push('✅ 任务完成', '');
      if (r && r.channel === 'weixin') {
        st.lastStopPushAt = Date.now();
        saveState(st);
      }
      return;
    } else {
      title = 'WorkBuddy 事件: ' + ev;
      desp = truncate(JSON.stringify(p), 400);
    }
    const sid = p.session_id || '';
    if (sid && ev !== 'Stop') desp += '\n\n会话: ' + sid;
    await push(title, desp);
  } else if (mode === '--send') {
    const title = arg1 || 'WorkBuddy 通知';
    let desp = arg2 || '';
    if (!desp) {
      const raw = await readStdin(1500);
      if (raw.trim()) desp = raw.trim();
    }
    await push(title, truncate(desp, 1500));
    console.log('[wb-push] 已发送: ' + title);
  } else if (mode === '--send-file' || mode === '--send-image') {
    const filePath = arg1;
    const caption = arg2 || '';
    if (!filePath) {
      console.error('用法: node wb-push.js --send-file "<文件路径>" ["说明文本"]');
      process.exit(2);
    }
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      console.error('[wb-push] 文件不存在: ' + abs);
      process.exit(1);
    }
    const credsF = loadWeixinCreds();
    if (!credsF.botToken || !credsF.userId) {
      console.error('[wb-push] ' + (credsF.error || '未找到微信 ClawBot 明文凭据'));
      process.exit(3);
    }
    const mediaType = mode === '--send-image' ? 'image' : inferMediaType(abs);
    const sizeBytes = fs.statSync(abs).size;
    console.error('[wb-push] 上传中: ' + path.basename(abs) + ' (' + sizeBytes + ' 字节, 类型=' + mediaType + ')');
    const r = await sendWeixinFile(credsF, abs, mediaType);
    const label = mediaType === 'image' ? '图片' : mediaType === 'video' ? '视频' : '文件';
    console.error('[wb-push] 已发送' + label + ': ' + path.basename(abs) + (r.messageId ? ' (msg ' + r.messageId + ')' : ''));
    if (caption) {
      await sleep(1200);
      await push('📎 ' + path.basename(abs), caption);
    }
    console.log('[wb-push] 已发送' + label + ': ' + path.basename(abs));
  } else if (mode === '--hook-status') {
    // 自检入口层：hook 是否配置、命令路径是否会被 bash 转义吃掉
    process.exit(checkHooks());
  } else if (mode === '--cred-status') {
    // 诊断凭据解析路径，不打印完整密钥
    const creds = loadWeixinCreds();
    const ok = printCredStatus(creds);
    process.exit(ok ? 0 : 3);
  } else if (mode === '--session-status') {
    // 探测会话活跃度：分诊「凭据问题」与「会话未建立」这两个都会表现为收不到消息的成因
    const credsS = loadWeixinCreds();
    if (!credsS.botToken) {
      console.error('[wb-push] ' + (credsS.error || '未找到微信 ClawBot 明文凭据'));
      process.exit(3);
    }
    process.exit(await probeSession(credsS));
  } else if (mode === '--set-token') {
    // 手动写入本地凭据缓存：--set-token "<botToken>" [userId]
    const token = (arg1 || '').trim();
    if (!BOT_TOKEN_RE.test(token)) {
      console.error('[wb-push] token 格式不合法，应形如 <accountId>@im.bot:<hex>（当前长度 ' + token.length + '）');
      process.exit(2);
    }
    let userId = (arg2 || '').trim();
    let baseUrl = DEFAULT_BASE_URL;
    const ch = readChannelFrom(LIVE_SETTINGS_FILE);
    if (ch) {
      if (!userId && typeof ch.userId === 'string') userId = ch.userId;
      if (typeof ch.baseUrl === 'string' && ch.baseUrl) baseUrl = ch.baseUrl;
      if (typeof ch.accountId === 'string' && !token.startsWith(ch.accountId + ':')) {
        console.error('[wb-push] 警告: token 账号前缀与 settings.json 的 accountId(' + ch.accountId + ') 不一致，仍按输入写入');
      }
    }
    if (!userId) {
      console.error('[wb-push] 缺少 userId，请用 --set-token "<token>" "<userId>" 显式给出');
      process.exit(2);
    }
    writeCredCache({ botToken: token, userId: userId, baseUrl: baseUrl, source: 'manual', updatedAt: new Date().toISOString() });
    console.log('[wb-push] 已写入凭据缓存: ' + CRED_CACHE_FILE + '（userId=' + userId + '）');
  } else if (mode === '--recover-token') {
    // 回收可用明文 token：claw-state 游标优先（当前绑定），其次历史 settings.json* 备份
    const ch = readChannelFrom(LIVE_SETTINGS_FILE);
    let acc = ch && typeof ch.accountId === 'string' ? ch.accountId : '';
    if (!acc && ch && typeof ch.channelId === 'string') acc = ch.channelId;
    if (!acc) {
      // 5.6+ 客户端下 accountId 可能缺失，或与 channelId 一样被加密：
      // 此时允许不带账号校验地扫描游标，取 mtime 最新者并明确告警。
      console.error('[wb-push] 警告: settings.json 无可读的 accountId，将按最新 mtime 选取 claw-state 游标凭据');
    }
    const rec = recoverPlaintextToken(acc);
    if (!rec) {
      console.error('[wb-push] 未在 claw-state 游标或历史 settings.json* 备份中找到' + (acc ? ('账号 ' + acc + ' 的') : '') + '明文 token');
      process.exit(3);
    }
    const recUserId = rec.userId || (ch && typeof ch.userId === 'string' ? ch.userId : '');
    if (!recUserId) {
      console.error('[wb-push] 来源 ' + rec.file + ' 无 userId，且 settings.json 中亦无，无法写入缓存');
      process.exit(3);
    }
    writeCredCache({
      botToken: rec.botToken,
      userId: recUserId,
      baseUrl: rec.baseUrl || (ch && ch.baseUrl) || DEFAULT_BASE_URL,
      source: 'recovered:' + rec.file,
      updatedAt: new Date().toISOString()
    });
    console.log('[wb-push] 已回收明文 token：来源 ' + rec.file + '（' + rec.origin + '，mtime ' + new Date(rec.mtime).toISOString() + (acc ? ('，账号 ' + acc) : '') + '）');
    console.log('[wb-push] 回收到的 token 是静态时点快照：若客户端此后重新扫码绑定过，它可能已轮换。'
      + '日常以自动回收为准，缓存仅作兜底。');
  } else if (mode === '--bind-start') {
    // 第一阶段：取登录二维码 → 渲染 PNG → 落状态文件。不阻塞等待扫码。
    const pngFlag = process.argv.indexOf('--png');
    const pngPath = pngFlag >= 0 ? (process.argv[pngFlag + 1] || '') : '';
    const started = await bindStart({ pngPath });
    console.log('[wb-push] 登录二维码已生成');
    console.log('  二维码图片: ' + (started.png ? started.png.filePath : '(生成失败，见下方告警)'));
    if (started.png) {
      console.log('  图片规格  : ' + started.png.size + ' 模块（版本 ' + started.png.qrVersion + '），' + started.png.bytes + ' 字节');
    }
    console.log('  登录链接  : ' + started.qrContent);
    console.log('  状态文件  : ' + BIND_STATE_FILE);
    console.log('  ⏱ 有效期  : 约 130 秒（服务端硬限制），请立即扫码，过期需重新取码');
    console.log('  下一步    : 用微信扫描二维码并确认登录，然后执行 --bind-wait');
    for (const n of credNotes) console.error('[wb-push] ' + n);
  } else if (mode === '--bind-wait') {
    // 第二阶段：轮询扫码结果，成功后写入独立凭据
    const secs = Number(arg1) || 0;
    const result = await bindWait({ timeoutMs: secs > 0 ? secs * 1000 : undefined });
    if (!result.connected) {
      console.error('[wb-push] 绑定未完成: ' + result.message);
      process.exit(1);
    }
    console.log('[wb-push] 独立绑定成功');
    console.log('  账号    : ' + result.creds.accountId);
    console.log('  userId  : ' + result.creds.userId);
    console.log('  凭据位置: ' + CRED_CACHE_FILE + '（independent:true）');
    console.log('  注意    : iLink 仍要求接收方近期给该机器人发过消息，否则投递会失败；');
    console.log('            可用 --session-status 先探测会话是否可用。');
  } else if (mode === '--bind') {
    // 一步完成：取码 → 展示 → 等待（适合终端手动操作）
    const secs = Number(arg1) || 0;
    const started = await bindStart({});
    console.log('[wb-push] 请用微信扫描以下二维码并确认登录：');
    console.log('  登录链接  : ' + started.qrContent);
    if (started.png) console.log('  二维码图片: ' + started.png.filePath);
    if (process.stdout.isTTY) {
      // 仅交互式终端打印字符画，避免污染被重定向/管道捕获的输出
      try {
        const qrMod = loadQrModule();
        console.log(qrMod.toTerminal(qrMod.encode(started.qrContent, { ecLevel: 'M' }).modules, { quiet: 2 }));
      } catch (e) { /* 字符画失败不影响绑定流程，PNG 仍在 */ }
    }
    const result = await bindWait({ timeoutMs: secs > 0 ? secs * 1000 : undefined });
    if (!result.connected) {
      console.error('[wb-push] 绑定未完成: ' + result.message);
      process.exit(1);
    }
    console.log('[wb-push] 独立绑定成功：' + result.creds.accountId + '（凭据已写入 ' + CRED_CACHE_FILE + '）');
  } else {
    console.error('用法: node wb-push.js --hook <EventName> | --send "<标题>" "<内容>" | --send-file "<文件路径>" ["说明文本"]');
    console.error('      node wb-push.js --hook-status | --cred-status | --session-status | --recover-token | --set-token "<token>" "<userId>"');
    console.error('      node wb-push.js --bind-start [--png <路径>] | --bind-wait [超时秒数] | --bind [超时秒数]');
    process.exit(2);
  }
}

main().catch((e) => {
  console.error('[wb-push] 发送失败: ' + e.message);
  // hook 模式下的失败对用户不可见，落一条 error 到 debug 日志供事后回溯
  if (process.argv[2] === '--hook') {
    debugLog({ at: new Date().toISOString(), ev: process.argv[3] || 'Unknown', error: e.message });
  }
  // 凭据类失败统一退出码 3（区别于网络/协议失败的 1），便于自动化区分处置
  process.exit(e && e.code === 'CREDENTIAL_UNAVAILABLE' ? 3 : 1);
});
