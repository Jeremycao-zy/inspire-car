/**
 * server/admin.mjs — 运营看板 + 管理员后台 API
 *
 * 功能：
 *   1) trackVisit(req, u)  —— 在每个请求入口记录一次访问到 .cache/analytics/visits.jsonl
 *   2) handleAdmin(...)    —— 统一处理 /admin 与 /api/admin 前缀（在 staticServer 之前拦截）：
 *
 *      看板基础（原有）：
 *        GET  /admin                            看板页（未登录显示登录框，已登录显示仪表盘）
 *        POST /api/admin/login                 管理员账号密码登录（另保留应急令牌），成功后种随机 sid cookie
 *        POST /api/admin/logout                销毁服务端会话并清空 cookie
 *        GET  /api/admin/stream                SSE 实时推送运营统计（需鉴权）
 *        GET  /api/admin/stats                 聚合后的运营数据 JSON（需鉴权，返回结构保持不变）
 *
 *      管理 API（全部需鉴权，未授权统一 401 {error:'未授权'}）：
 *        GET  /api/admin/session                          当前管理员 / 角色 / 能力表
 *        GET|POST /api/admin/accounts                     管理员账号列表 / 新建
 *        POST /api/admin/accounts/:id/update|reset-password|delete
 *        GET  /api/admin/overview                         首页卡片计数
 *        POST /api/admin/reports                          管理员手工录单（邮件/电话/12377 转办）
 *        GET  /api/admin/reports                          举报工单列表
 *        GET  /api/admin/reports/:id                      工单详情
 *        POST /api/admin/reports/:id/ack                 受理
 *        POST /api/admin/reports/:id/resolve              处置（通过 / 驳回）
 *        POST /api/admin/reports/:id/appeal-review        申诉复核
 *        GET  /api/admin/forum/topics                     主题列表（含隐藏、支持 q 模糊过滤）
 *        GET  /api/admin/forum/replies                    回复列表（可按 topicId 过滤）
 *        GET  /api/admin/forum/topics/:id                 主题 + 回复详情（含隐藏）
 *        POST /api/admin/forum/topics/:id/hide|restore    隐藏 / 恢复主题
 *        POST /api/admin/forum/replies/:id/hide|restore   隐藏 / 恢复回复
 *        GET  /api/admin/users                            用户列表（脱敏，二次过滤 salt/pw）
 *        POST /api/admin/users/:id/status                 设置账号状态
 *        GET  /api/admin/audit                            审计日志
 *        GET|PUT /api/admin/moderation/words              违禁词库（内置 + 自定义）
 *        GET|PUT /api/admin/compliance                    合规配置
 *        GET|POST /api/admin/announcements                站点公告
 *
 * 鉴权：优先读 ADMIN_TOKEN 环境变量；未设置时首次运行生成随机令牌并写入
 *       .cache/admin-token.txt（因 .cache 在 Fly 卷上，重启后仍稳定）。令牌会打印到启动日志。
 *       登录成功后用 crypto.randomBytes 生成随机 sid 存入模块内会话表，cookie 只携带该 sid；
 *       ?token= 兼容路径保留（此时操作者记为 'admin'）。
 *       所有写操作通过 adminActor(req,u) 取得操作者，写库成功后调用 db.appendAudit 记录
 *       「谁、对什么、凭什么、改了什么、从哪个 IP」，再触发看板 SSE 刷新。
 *
 * 数据来源：
 *   - 访问日志 / 业务资产：.cache 下的 JSON 文件（统计只读，不改动业务数据）
 *   - 管理数据：./db.mjs（举报工单、审计日志、用户状态、内容隐藏、公告、合规配置）
 *   - 违禁词：./moderation.mjs 内置词库 + server/data/banned-words.txt 自定义词库
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
// 论坛内容管理（看板里的删除操作）需要读写业务数据层
import * as db from './db.mjs';
import { BUILTIN_WORDS } from './moderation.mjs';
import { clientIpOf } from './ipRegion.mjs';
import * as adminAccounts from './adminAccounts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, '.cache');
const ANALYTICS_DIR = path.join(CACHE, 'analytics');
const VISITS_FILE = path.join(ANALYTICS_DIR, 'visits.jsonl');
const TOKEN_FILE = path.join(CACHE, 'admin-token.txt');
/** 自定义违禁词文件；允许用环境变量重定向到临时路径，便于隔离自检，不改仓库文件。 */
const WORDS_FILE = process.env.ADMIN_BANNED_WORDS_FILE || path.join(__dirname, 'data', 'banned-words.txt');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 与 cookie Max-Age 一致
const SESSION_MAX = 1000;                        // 会话表防御性上限
const MAX_ADMIN_BODY = 2 * 1024 * 1024;         // 后台请求体上限
const MAX_ID_LEN = 128;                         // 路径 ID 长度上限
const OPEN_REPORT_STATUSES = ['pending', 'processing', 'appealed'];
const REPORT_TYPES = ['content', 'copyright', 'minor', 'other'];
const REPORT_TARGET_TYPES = ['topic', 'reply', 'user', 'plan'];
/** 举报来源：公开站内举报 / 电话 / 邮件 / 12377 或主管部门转办 */
const REPORT_SOURCES = ['onsite', 'phone', 'email', 'authority_transfer'];
const RESOLVE_ACTIONS = [
  'delete_content', 'warn', 'restrict', 'ban', 'reject', 'restore',
  'resolve', 'resolved', 'rejected', // 兼容旧调用方
];

/* 确保目录存在 */
try { fs.mkdirSync(ANALYTICS_DIR, { recursive: true }); } catch {}

/* 解析看板令牌 */
let adminToken = process.env.ADMIN_TOKEN || '';
if (!adminToken) {
  try { adminToken = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
  if (!adminToken) {
    adminToken = crypto.randomBytes(9).toString('base64url');
    try { fs.writeFileSync(TOKEN_FILE, adminToken); } catch {}
  }
  console.log('[admin] 看板令牌未通过 ADMIN_TOKEN 设置，已生成并存入 .cache/admin-token.txt：', adminToken);
} else {
  console.log('[admin] 看板已启用（ADMIN_TOKEN 来自环境变量）');
}

/* ------------------------- 实时推送（SSE） ------------------------- */
/* 看板打开后会建立一条 SSE 长连接；有新访问时服务端立即推送快照，
 * 另外每 5 秒主动推一次（覆盖「新增用户/方案」这类不触发访问记录的资产变化）。 */
const sseClients = new Set();
let broadcastTimer = null;

function broadcastStats() {
  if (sseClients.size === 0) return;
  let payload;
  try { payload = JSON.stringify(buildStats()); } catch { return; }
  const frame = `data: ${payload}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

/* 访问记录触发推送时做 800ms 节流，避免高并发下重复计算 */
function scheduleBroadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcastStats();
  }, 800);
}

/* ------------------------- 访问记录 ------------------------- */

const STATIC_EXT = ['.js', '.css', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.map'];

/**
 * 在请求入口调用。只记录「页面/资源」级 GET 访问（排除 /api 与 /admin 自身）。
 * 写失败静默忽略，绝不干扰主流程。
 */
export function trackVisit(req, u) {
  try {
    if (req.method !== 'GET') return;
    const p = u.pathname;
    if (p.startsWith('/api/') || p.startsWith('/admin')) return;
    // 静态资源（js/css/图片）也记，但单独标注，看板可按需过滤；这里全记，统计"访问量"
    const ip = String(req.headers['x-forwarded-for'] || '')
      .split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    const entry = {
      t: new Date().toISOString(),
      ip,
      path: p,
      ua: req.headers['user-agent'] || '',
      ref: req.headers['referer'] || '',
      asset: STATIC_EXT.some((e) => p.toLowerCase().endsWith(e)),
    };
    fsp.appendFile(VISITS_FILE, JSON.stringify(entry) + '\n').catch(() => {});
    scheduleBroadcast(); // 有新访问 → 立即推给所有看板连接
  } catch { /* 忽略 */ }
}

/* ------------------------- 鉴权辅助 ------------------------- */

/**
 * 服务端会话表：sid -> { operator, loginAt, lastSeenAt, ip }。
 * 旧的固定值 admin_sid=1 允许任何人伪造，且审计日志无法确定操作者，故废弃。
 */
const adminSessions = new Map();

/** 清理过期会话并给表加一个防御性上限，避免长期驻留内存膨胀。 */
function pruneSessions(now = Date.now()) {
  for (const [sid, s] of adminSessions) {
    if (!s || now - s.loginAt > SESSION_TTL_MS) adminSessions.delete(sid);
  }
  if (adminSessions.size > SESSION_MAX) {
    let extra = adminSessions.size - SESSION_MAX;
    for (const sid of adminSessions.keys()) {
      if (extra <= 0) break;
      adminSessions.delete(sid);
      extra -= 1;
    }
  }
}

/** 读取指定 cookie（值做 decodeURIComponent，异常时退回原值）。 */
function cookieValue(req, name) {
  const raw = String((req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    try { return decodeURIComponent(v); } catch { return v; }
  }
  return '';
}

/** 取当前请求对应的会话；不存在或已过期返回 null，并顺带刷新活跃时间。 */
function sessionFromRequest(req) {
  const sid = cookieValue(req, 'admin_sid');
  if (!sid) return null;
  const s = adminSessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.loginAt > SESSION_TTL_MS) {
    adminSessions.delete(sid);
    return null;
  }
  s.lastSeenAt = Date.now();
  return { sid, ...s };
}

function isAuthed(req, u) {
  const q = u.searchParams.get('token');
  if (q && q === adminToken) return true;
  return Boolean(sessionFromRequest(req));
}

/**
 * 返回当前管理操作者名，供所有写操作的审计日志 actor 字段使用。
 * 令牌兼容路径固定为 'admin'；会话路径取登录时提交的 operator。
 * @returns {string}
 */
export function adminActor(req, u) {
  const q = u && u.searchParams ? u.searchParams.get('token') : null;
  if (q && q === adminToken) return 'admin';
  const s = sessionFromRequest(req);
  return (s && s.operator) || 'admin';
}

/**
 * 当前会话摘要（供 /api/admin/session 与账号管理使用）。
 * ?token= 兼容路径视为 owner，保证首次部署 / 应急时不会被角色门禁锁死。
 * @returns {{operator:string,role:string,adminId:(string|null),via:string}|null}
 */
function sessionInfo(req, u) {
  const q = u && u.searchParams ? u.searchParams.get('token') : null;
  if (q && q === adminToken) {
    return { operator: 'admin', role: 'owner', adminId: null, via: 'token' };
  }
  const s = sessionFromRequest(req);
  if (!s) return null;
  return {
    operator: s.operator || 'admin',
    role: s.role || 'owner',
    adminId: s.adminId == null ? null : s.adminId,
    via: s.via || 'token',
  };
}

/** 角色能力判断；依赖模块尚未就绪时放行，避免误伤现有功能。 */
function roleCan(role, cap) {
  try {
    return Boolean(adminAccounts.roleCan(role, cap));
  } catch {
    return true;
  }
}

/** 根据路径判定所需能力；返回空串表示不做额外门禁。 */
function capabilityFor(p) {
  if (p.startsWith('/api/admin/accounts')) return 'accounts';
  if (p === '/api/admin/audit') return 'audit';
  if (p.startsWith('/api/admin/users')) return 'users';
  if (p === '/api/admin/compliance') return 'compliance';
  if (p === '/api/admin/announcements') return 'announcements';
  if (p.startsWith('/api/admin/reports') ||
      p.startsWith('/api/admin/forum') ||
      p === '/api/admin/moderation/words') return 'moderate';
  // session / overview / stats / stream 是所有已登录管理员都可读的公共区
  return '';
}

/** 生成前端所需的完整能力表（始终包含 UI 依赖的六个键）。 */
function capabilitiesOf(role) {
  const caps = ['accounts', 'users', 'compliance', 'announcements', 'moderate', 'audit'];
  const out = {};
  for (const cap of caps) out[cap] = roleCan(role, cap);
  return out;
}

/** 账号对象对外一律走 safeAccount，绝不把密码 / 哈希写进响应或审计。 */
function safeAccountById(id) {
  try {
    const a = adminAccounts.getAdminAccountById(id);
    return a ? adminAccounts.safeAccount(a) : null;
  } catch {
    return null;
  }
}

/** db 层 normalizeReport 暂未保留 source，统一在 API 出口补齐该字段。 */
function reportView(r) {
  if (!r || typeof r !== 'object') return r;
  return { ...r, source: r.source == null ? '' : String(r.source) };
}

function setCookie(res, value, maxAge) {
  res.setHeader('Set-Cookie', `admin_sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendHtml(res, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

/* ------------------------- 统计聚合 ------------------------- */

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function countDirFiles(dir) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
}

function recentPlanFiles(dir, n = 5) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ id: f.replace(/\.json$/, ''), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, n);
  } catch { return []; }
}

/* 判定一次访问是否为「真人页面访问」：排除 Service Worker 心跳、favicon、
 * 静态资源(css/js/图片/字体)、以及爬虫/机器人 UA。这一口径下得到的数字
 * 才接近真实的「人来逛了你的网站」次数，不会被自动轮询和扫描虚高。 */
function isHumanView(e) {
  const p = (e.path || '').toLowerCase();
  if (p === '/sw.js' || p === '/favicon.ico') return false;
  // 常见扫描器/探针路径：即使 UA 不像 bot 也要排除（WP 探测、sitemap、robots、.env、phpmyadmin 等）
  if (p.startsWith('/wp-') || p.startsWith('/wp_') || p === '/xmlrpc.php' ||
      p.startsWith('/sitemap') || p === '/robots.txt' || p.includes('.env') ||
      p.includes('phpmyadmin') || p.startsWith('/.git')) return false;
  if (STATIC_EXT.some((ext) => p.endsWith(ext))) return false;
  const ua = (e.ua || '').toLowerCase();
  if (/bot|crawl|spider|slurp|bingpreview|facebookexternalhit|python-requests|curl|go-http|node-fetch|axios|http-client/.test(ua)) return false;
  return true;
}

function aggregateVisits() {
  const today = new Date().toISOString().slice(0, 10);
  let raw = '';
  try { raw = fs.readFileSync(VISITS_FILE, 'utf8'); } catch { raw = ''; }
  const lines = raw.split('\n').filter(Boolean);
  // 只取末尾 20000 行，避免文件过大时解析过慢
  const tail = lines.length > 20000 ? lines.slice(-20000) : lines;
  const total = tail.length;

  let todayCount = 0;
  let humanTotal = 0;
  let humanToday = 0;
  const uniqToday = new Set();
  const uniqTotal = new Set();
  const humanUniqToday = new Set();
  const humanUniqTotal = new Set();
  const dayMap = new Map(); // date -> {views, ips:Set}
  const pathCount = new Map();
  const recent = [];
  const byHour = new Array(24).fill(0); // 按北京时区(UTC+8)的小时分布
  const byDevice = { mobile: 0, desktop: 0, bot: 0, other: 0 };
  let firstDate = '';

  for (const line of tail) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const d = (e.t || '').slice(0, 10);
    if (!d) continue;
    if (d === today) { todayCount++; if (e.ip) uniqToday.add(e.ip); }
    if (e.ip) uniqTotal.add(e.ip);
    // 真人页面访问（剔除 SW 心跳 / favicon / 静态资源 / 爬虫）
    if (isHumanView(e)) {
      humanTotal++;
      if (d === today) { humanToday++; if (e.ip) humanUniqToday.add(e.ip); }
      if (e.ip) humanUniqTotal.add(e.ip);
    }
    if (!dayMap.has(d)) dayMap.set(d, { views: 0, ips: new Set() });
    const dm = dayMap.get(d); dm.views++; if (e.ip) dm.ips.add(e.ip);
    if (e.path) pathCount.set(e.path, (pathCount.get(e.path) || 0) + 1);
    // 端分布 + 小时分布（北京时区 = UTC+8）
    const ua = (e.ua || '').toLowerCase();
    if (/bot|crawl|spider|slurp|bingpreview|facebookexternalhit|python-requests|curl|go-http|node-fetch|axios|http-client/.test(ua)) byDevice.bot++;
    else if (/iphone|ipod|android|mobile|ipad|tablet|harmonyos|micromessenger/.test(ua)) byDevice.mobile++;
    else if (/macintosh|windows nt|windows|linux|x11|crkey|playstation/.test(ua)) byDevice.desktop++;
    else byDevice.other++;
    const dt = new Date(e.t || '');
    if (!isNaN(dt.getTime())) {
      byHour[(dt.getUTCHours() + 8) % 24]++;
      const fd = (e.t || '').slice(0, 10);
      if (!firstDate || fd < firstDate) firstDate = fd;
    }
    recent.push(e);
  }

  // 最近 14 天（含今天，按日期升序）
  const days = [];
  const base = new Date();
  for (let i = 13; i >= 0; i--) {
    const dt = new Date(base.getTime() - i * 86400000);
    const key = dt.toISOString().slice(0, 10);
    const dm = dayMap.get(key);
    days.push({ date: key, views: dm ? dm.views : 0, uniq: dm ? dm.ips.size : 0 });
  }

  const topPaths = [...pathCount.entries()]
    .filter(([p]) => !STATIC_EXT.some((e) => p.toLowerCase().endsWith(e))) // 热门页只算页面，不算静态资源
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([path, count]) => ({ path, count }));

  const recentVisitors = recent.slice(-25).reverse().map((e) => ({
    t: (e.t || '').replace('T', ' ').slice(0, 19),
    ip: e.ip,
    path: e.path,
    ua: e.ua,
    ref: e.ref,
  }));

  return {
    total,
    today: todayCount,
    uniqueToday: uniqToday.size,
    uniqueTotal: uniqTotal.size,
    humanTotal,
    humanToday,
    humanUniqueToday: humanUniqToday.size,
    humanUniqueTotal: humanUniqTotal.size,
    last14: days,
    topPaths,
    recent: recentVisitors,
    byHour,
    byDevice,
    firstDate,
  };
}

function aggregateAssets() {
  const users = readJsonSafe(path.join(CACHE, 'users', 'users.json'), []);
  const userArr = Array.isArray(users) ? users : [];
  const recentUsers = userArr.slice(-6).reverse().map((u) => ({
    username: u.username || u.id || '(未知)',
    email: u.email || '',
    phone: u.phone || '',
    createdAt: u.createdAt || u.created_at || '',
  }));
  return {
    users: userArr.length,
    plans: countDirFiles(path.join(CACHE, 'plans')),
    wheels: countDirFiles(path.join(CACHE, 'wheels')),
    forumTopics: (readJsonSafe(path.join(CACHE, 'forum', 'topics.json'), []) || []).length,
    forumReplies: (readJsonSafe(path.join(CACHE, 'forum', 'replies.json'), []) || []).length,
    news: (readJsonSafe(path.join(CACHE, 'news', 'news.json'), []) || []).length,
    recentUsers,
    recentPlans: recentPlanFiles(path.join(CACHE, 'plans'), 5),
  };
}

function buildStats() {
  return {
    generatedAt: new Date().toISOString(),
    today: new Date().toISOString().slice(0, 10),
    visits: aggregateVisits(),
    assets: aggregateAssets(),
  };
}

/* ------------------------- 管理 API 通用工具 ------------------------- */

/** 读取后台请求体；JSON 非法 / 超长一律抛错，由 handleAdmin 收敛成 400。 */
function readAdminBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      fn(value);
    };
    const onData = (c) => {
      size += c.length;
      if (size > MAX_ADMIN_BODY) {
        finish(reject, new Error('请求体过大'));
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => {
      try {
        finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        finish(reject, new Error('请求体不是合法 JSON'));
      }
    };
    const onError = (e) => finish(reject, e || new Error('请求体读取失败'));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/** 用户可控字符串统一裁剪，避免超长与换行注入。 */
function cleanText(v, max = 2000) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

/** 路径参数解码 + 长度限制，防超长 / 畸形编码 / 注入。 */
function decodePathId(raw) {
  let id = '';
  try { id = decodeURIComponent(String(raw || '')); }
  catch { throw new Error('非法 ID'); }
  id = id.trim();
  if (!id || id.length > MAX_ID_LEN) throw new Error('非法 ID');
  return id;
}

function pageOf(u) {
  const n = Number(u.searchParams.get('page') || 1);
  return Number.isFinite(n) ? Math.min(100000, Math.max(1, Math.trunc(n))) : 1;
}

function pageSizeOf(u, def = 20) {
  const n = Number(u.searchParams.get('pageSize') || def);
  return Number.isFinite(n) ? Math.min(100, Math.max(1, Math.trunc(n))) : def;
}

function asNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 单个 db 查询失败时降级，保证总览卡片不会因为某个后台能力未就绪而整体 500。 */
async function safeValue(producer, fallback) {
  try {
    const v = await producer();
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

/** 逐页拉取列表用于计数 / 内存过滤，带页数上限防止超大库拖慢请求。 */
async function collectItems(fetchPage, maxPages = 20) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await fetchPage(page);
    const batch = Array.isArray(r && r.items)
      ? r.items
      : Array.isArray(r && r.topics) ? r.topics : [];
    items.push(...batch);
    const size = Number(r && r.pageSize) || batch.length || 0;
    if (batch.length === 0 || batch.length < size) break;
  }
  return items;
}

/** 兼容 db 层可能使用的隐藏标记命名。 */
function isHiddenRecord(t) {
  return Boolean(t && (t.hidden === true || t.hidden === 1 || t.status === 'hidden' || t.hiddenAt));
}

/** 用户列表二次脱敏：即便 db 层未来返回了凭证字段，API 也绝不外泄。 */
function stripUserSecrets(user) {
  if (!user || typeof user !== 'object') return user;
  const out = { ...user };
  const secretKeys = ['salt', 'pw', 'password', 'passwordHash', 'pwHash', 'hash', 'token', 'authToken'];
  for (const k of secretKeys) delete out[k];
  return out;
}

/**
 * 统一审计写入：所有写操作成功后调用。
 * actor 一律取 adminActor(req,u)，同时记 IP、依据与前后状态，随后触发看板 SSE 刷新。
 */
async function recordAudit(req, u, entry) {
  const audit = {
    actor: adminActor(req, u),
    action: String((entry && entry.action) || ''),
    targetType: String((entry && entry.targetType) || ''),
    targetId: String(entry && entry.targetId != null ? entry.targetId : ''),
    reason: cleanText(entry && entry.reason, 500),
    basis: cleanText(entry && entry.basis, 500),
    before: entry && entry.before != null ? entry.before : null,
    after: entry && entry.after != null ? entry.after : null,
    ip: clientIpOf(req),
  };
  await db.appendAudit(audit);
  scheduleBroadcast();
  return audit;
}

/** 读取自定义词库的有效（非注释、非空）行。 */
function readCustomWords(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/* ------------------------- 管理 API 路由 ------------------------- */

/**
 * 后台管理 API 分发。调用前已由 handleAdmin 完成 isAuthed 校验，
 * 所有异常由 handleAdmin 的 try/catch 收敛成 400，不会冒泡成 500 或进程崩溃。
 * @returns {Promise<void>}
 */
async function handleAdminApi(req, res, u) {
  const p = u.pathname;
  const method = req.method;

  /* ---- 角色门禁：只加校验，不改业务逻辑本身 ---- */
  const needed = capabilityFor(p);
  if (needed) {
    const info = sessionInfo(req, u);
    if (!info || !roleCan(info.role, needed)) {
      return sendJson(res, 403, { error: '当前管理员角色无权执行该操作' });
    }
  }

  /* ---- 当前会话（前端据此显示管理员与隐藏无权版块） ---- */
  if (p === '/api/admin/session' && method === 'GET') {
    const info = sessionInfo(req, u);
    if (!info) return sendJson(res, 401, { error: '未授权' });
    return sendJson(res, 200, { ok: true, ...info, capabilities: capabilitiesOf(info.role) });
  }

  /* ---- 管理员账号管理（仅 owner / 具备 accounts 能力） ---- */
  if (p === '/api/admin/accounts' && method === 'GET') {
    // adminAccounts.listAdminAccounts() 返回 {total, items}，不再二次包装
    return sendJson(res, 200, await adminAccounts.listAdminAccounts());
  }

  if (p === '/api/admin/accounts' && method === 'POST') {
    const body = await readAdminBody(req);
    const actor = adminActor(req, u);
    const created = await adminAccounts.createAdminAccount({ ...body, createdBy: actor });
    const after = created ? adminAccounts.safeAccount(created) : null;
    await recordAudit(req, u, {
      action: 'admin_account_created', targetType: 'admin_account',
      targetId: after && after.id != null ? after.id : '',
      reason: '新建管理员账号', basis: (after && after.role) || '',
      before: null, after,
    });
    return sendJson(res, 201, { ok: true, account: after });
  }

  const accountAction = p.match(/^\/api\/admin\/accounts\/([^/]+)\/(update|reset-password|delete)$/);
  if (accountAction && method === 'POST') {
    const id = decodePathId(accountAction[1]);
    const action = accountAction[2];
    const actor = adminActor(req, u);
    const before = safeAccountById(id);
    let auditAction = '';
    let after = null;
    if (action === 'reset-password') {
      const body = await readAdminBody(req);
      const password = String((body && body.password) || '');
      if (!password) return sendJson(res, 400, { error: '缺少 password' });
      await adminAccounts.resetAdminPassword(id, password, actor);
      after = safeAccountById(id);
      auditAction = 'admin_account_password_reset';
    } else if (action === 'update') {
      const body = await readAdminBody(req);
      await adminAccounts.updateAdminAccount(id, body, actor);
      after = safeAccountById(id);
      auditAction = 'admin_account_updated';
    } else {
      await adminAccounts.deleteAdminAccount(id, actor);
      after = null;
      auditAction = 'admin_account_deleted';
    }
    await recordAudit(req, u, {
      action: auditAction, targetType: 'admin_account', targetId: id,
      reason: `管理员账号${action === 'delete' ? '删除' : action === 'update' ? '更新' : '重置密码'}`,
      basis: before && before.role ? before.role : '',
      before, after,
    });
    return sendJson(res, 200, { ok: true, account: after });
  }

  /* ---- 管理员手工录单（邮件 / 电话 / 12377 转办等渠道） ---- */
  if (p === '/api/admin/reports' && method === 'POST') {
    const body = await readAdminBody(req);
    const type = cleanText(body && body.type, 40);
    const targetType = cleanText(body && body.targetType, 40);
    const targetId = cleanText(body && body.targetId, MAX_ID_LEN);
    const rawDetail = String((body && body.detail) || '');
    const source = cleanText(body && body.source, 40) || 'email';
    if (!REPORT_TYPES.includes(type)) {
      return sendJson(res, 400, { error: 'type 必须为 content / copyright / minor / other' });
    }
    if (!REPORT_TARGET_TYPES.includes(targetType)) {
      return sendJson(res, 400, { error: 'targetType 必须为 topic / reply / user / plan' });
    }
    if (!targetId) return sendJson(res, 400, { error: '缺少 targetId' });
    if (!rawDetail.trim() || rawDetail.length > 2000) {
      return sendJson(res, 400, { error: '举报详情必填且不得超过 2000 字' });
    }
    if (!REPORT_SOURCES.includes(source)) {
      return sendJson(res, 400, { error: 'source 必须为 onsite / phone / email / authority_transfer' });
    }
    const category = cleanText(body && body.category, 100);
    const contact = cleanText(body && body.contact, 200);
    const evidence = cleanText(body && body.evidence, 2000);

    // 内容快照：与公开举报一致，便于内容删除后追溯
    let targetSnapshot = null;
    if (targetType === 'topic') {
      const topic = await db.getTopic(targetId);
      if (topic) {
        targetSnapshot = {
          title: String(topic.title || ''), body: String(topic.body || ''),
          username: String(topic.username || ''), createdAt: String(topic.createdAt || ''),
        };
      }
    } else if (targetType === 'reply' && typeof db.getReply === 'function') {
      const reply = await db.getReply(targetId);
      if (reply) {
        targetSnapshot = {
          title: '', body: String(reply.body || ''),
          username: String(reply.username || ''), createdAt: String(reply.createdAt || ''),
        };
      }
    }

    const actor = adminActor(req, u);
    const data = {
      type, targetType, targetId, targetSnapshot,
      // 手工录单没有举报人 uid；createdBy 只用于 timeline 首条 actor，不写 reporterUid。
      reporterUid: null,
      createdBy: actor,
      contact, category, detail: rawDetail.trim(), evidence,
      source, status: 'pending',
      timeline: [{
        at: new Date().toISOString(),
        actor,
        action: 'created',
        note: '管理员手工录单',
      }],
    };
    // 显式 priority / slaDueAt 优先，db.createReport 契约支持调用方覆盖
    if (body && (body.priority === 'urgent' || body.priority === 'normal')) {
      data.priority = body.priority;
    }
    if (body && body.slaDueAt) data.slaDueAt = cleanText(body.slaDueAt, 60);

    // source / priority / slaDueAt / createdBy 均由 db.createReport 直接落库，无需事后 patch
    const created = await db.createReport(data);
    const id = created && created.id ? created.id : '';
    await recordAudit(req, u, {
      action: 'report_manual_created', targetType: 'report', targetId: id,
      reason: category || '管理员手工录单', basis: `source=${source};type=${type}`,
      before: null,
      after: {
        id, source, status: 'pending',
        priority: created && created.priority ? created.priority : null,
        slaDueAt: created && created.slaDueAt ? created.slaDueAt : null,
      },
    });
    return sendJson(res, 201, {
      ok: true,
      id,
      slaDueAt: created && created.slaDueAt ? created.slaDueAt : null,
      priority: created && created.priority ? created.priority : null,
    });
  }

  /* ---- 首页总览卡片 ---- */
  if (p === '/api/admin/overview' && method === 'GET') {
    const stats = buildStats();
    const assets = (stats && stats.assets) || {};
    const pending = await safeValue(
      () => db.listReports({ status: 'pending', page: 1, pageSize: 1 }),
      { total: 0 }
    );
    const now = Date.now();
    const reports = await safeValue(
      () => collectItems((page) => db.listReports({ page, pageSize: 100 }), 10),
      []
    );
    const overdueReports = reports.filter((r) =>
      r && OPEN_REPORT_STATUSES.includes(String(r.status)) &&
      r.slaDueAt && new Date(r.slaDueAt).getTime() < now
    ).length;
    const topics = await safeValue(
      () => collectItems((page) => db.listTopics({ page, pageSize: 100, includeHidden: true }), 20),
      []
    );
    const users = await safeValue(
      () => collectItems((page) => db.listUsersForAdmin({ page, pageSize: 100 }), 20),
      []
    );
    const today = new Date().toISOString().slice(0, 10);
    return sendJson(res, 200, {
      pendingReports: asNumber(pending && pending.total),
      overdueReports,
      hiddenTopics: topics.filter(isHiddenRecord).length,
      bannedUsers: users.filter((x) => String((x && x.status) || '') === 'banned').length,
      todayNewTopics: topics.filter((t) => String((t && t.createdAt) || '').slice(0, 10) === today).length,
      totalTopics: asNumber(assets.forumTopics),
      totalReplies: asNumber(assets.forumReplies),
      totalUsers: asNumber(assets.users),
      generatedAt: new Date().toISOString(),
    });
  }

  /* ---- 举报工单 ---- */
  if (p === '/api/admin/reports' && method === 'GET') {
    const status = cleanText(u.searchParams.get('status'), 40) || undefined;
    const type = cleanText(u.searchParams.get('type'), 40) || undefined;
    const result = await db.listReports({
      status, type, page: pageOf(u), pageSize: pageSizeOf(u),
    });
    return sendJson(res, 200, {
      ...result,
      items: Array.isArray(result && result.items) ? result.items.map(reportView) : [],
    });
  }

  const ackMatch = p.match(/^\/api\/admin\/reports\/([^/]+)\/ack$/);
  if (ackMatch && method === 'POST') {
    const id = decodePathId(ackMatch[1]);
    const body = await readAdminBody(req);
    const before = await db.getReport(id);
    if (!before) return sendJson(res, 404, { error: '工单不存在' });
    const at = new Date().toISOString();
    const actor = adminActor(req, u);
    const assignee = cleanText(body && body.assignee, 100) || actor;
    const timeline = [{ at, action: 'ack', note: '已受理', actor, assignee }];
    await db.updateReport(id, { status: 'processing', acknowledgedAt: at, assignee, timeline });
    const report = await db.getReport(id);
    await recordAudit(req, u, {
      action: 'ack_report', targetType: 'report', targetId: id,
      reason: '受理举报工单', basis: `assignee=${assignee}`,
      before: { status: before.status, assignee: before.assignee },
      after: { status: 'processing', assignee },
    });
    return sendJson(res, 200, { ok: true, report: reportView(report) });
  }

  const resolveMatch = p.match(/^\/api\/admin\/reports\/([^/]+)\/resolve$/);
  if (resolveMatch && method === 'POST') {
    const id = decodePathId(resolveMatch[1]);
    const body = await readAdminBody(req);
    const before = await db.getReport(id);
    if (!before) return sendJson(res, 404, { error: '工单不存在' });
    const action = cleanText(body && body.action, 40).toLowerCase();
    if (!RESOLVE_ACTIONS.includes(action)) {
      return sendJson(res, 400, {
        error: 'action 必须为 delete_content / warn / restrict / ban / reject / restore',
      });
    }
    const rejected = action === 'reject' || action === 'rejected';
    const restored = action === 'restore';
    const status = rejected ? 'rejected' : restored ? 'restored' : 'resolved';
    const at = new Date().toISOString();
    const actor = adminActor(req, u);
    const note = cleanText(body && body.note, 2000);
    const basis = cleanText(body && body.basis, 500);
    const resolution = {
      action, note, basis,
      reportedToAuthority: Boolean(body && body.reportedToAuthority),
      notifyUser: Boolean(body && body.notifyUser),
      resolvedAt: at,
      actor,
      status,
    };
    const timeline = [{
      at,
      action: rejected ? 'reject' : 'resolve',
      note: note || (rejected ? '驳回举报' : '处置完成'),
      actor,
      basis,
    }];
    await db.updateReport(id, { status, resolution, resolvedAt: at, timeline });
    const report = await db.getReport(id);
    await recordAudit(req, u, {
      action: rejected ? 'reject_report' : restored ? 'restore_report' : 'resolve_report',
      targetType: 'report', targetId: id,
      reason: note || (rejected ? '驳回举报' : '处置举报'),
      basis,
      before: { status: before.status, resolution: before.resolution || null },
      after: { status, resolution },
    });
    return sendJson(res, 200, { ok: true, report: reportView(report) });
  }

  const appealMatch = p.match(/^\/api\/admin\/reports\/([^/]+)\/appeal-review$/);
  if (appealMatch && method === 'POST') {
    const id = decodePathId(appealMatch[1]);
    const body = await readAdminBody(req);
    const before = await db.getReport(id);
    if (!before) return sendJson(res, 404, { error: '工单不存在' });
    const result = cleanText(body && body.result, 40).toLowerCase();
    if (!result) return sendJson(res, 400, { error: '缺少 result' });
    // approved / restore 等 = 申诉成立并恢复内容；upheld = 维持原处置（不复原）
    const restored = ['approved', 'restore', 'restored', 'uphold', 'accept', 'accepted', 'sustain'].includes(result);
    const status = restored ? 'restored' : 'resolved';
    const at = new Date().toISOString();
    const actor = adminActor(req, u);
    const reviewNote = cleanText(body && body.reviewNote, 2000);
    const previousAppeal = before.appeal && typeof before.appeal === 'object' ? before.appeal : {};
    const appeal = {
      ...previousAppeal,
      reviewedAt: at, reviewedBy: actor, result, reviewNote, status,
    };
    const timeline = [{
      at,
      action: 'appeal_review',
      note: reviewNote || (restored ? '申诉成立，恢复内容' : '申诉不成立，维持处置'),
      actor,
      result,
    }];
    await db.updateReport(id, { status, appeal, timeline });
    const report = await db.getReport(id);
    await recordAudit(req, u, {
      action: 'appeal_review', targetType: 'report', targetId: id,
      reason: reviewNote || '申诉复核',
      basis: `result=${result}`,
      before: { status: before.status, appeal: previousAppeal },
      after: { status, appeal },
    });
    return sendJson(res, 200, { ok: true, report: reportView(report) });
  }

  const reportDetail = p.match(/^\/api\/admin\/reports\/([^/]+)$/);
  if (reportDetail && method === 'GET') {
    const id = decodePathId(reportDetail[1]);
    const report = await db.getReport(id);
    if (!report) return sendJson(res, 404, { error: '工单不存在' });
    return sendJson(res, 200, { report: reportView(report) });
  }

  /* ---- 论坛内容管理 ---- */
  if (p === '/api/admin/forum/topics' && method === 'GET') {
    const category = cleanText(u.searchParams.get('category'), 40) || undefined;
    const q = cleanText(u.searchParams.get('q'), 200).toLowerCase();
    const includeHidden = u.searchParams.get('includeHidden') !== '0';
    const page = pageOf(u);
    const pageSize = pageSizeOf(u);
    const all = await collectItems(
      (pg) => db.listTopics({ category, page: pg, pageSize: 100, includeHidden }),
      20
    );
    const filtered = q
      ? all.filter((t) => [t && t.title, t && t.body, t && t.username]
        .some((v) => String(v || '').toLowerCase().includes(q)))
      : all;
    const start = (page - 1) * pageSize;
    return sendJson(res, 200, {
      total: filtered.length, page, pageSize,
      topics: filtered.slice(start, start + pageSize),
    });
  }

  /* ---- 回复列表：按 topicId 聚合现有主题详情，省去前端逐帖请求 ---- */
  if (p === '/api/admin/forum/replies' && method === 'GET') {
    const topicId = cleanText(u.searchParams.get('topicId'), 64);
    const page = pageOf(u);
    const pageSize = pageSizeOf(u);
    const all = await collectItems(
      (pg) => db.listTopics({ page: pg, pageSize: 100, includeHidden: true }),
      20
    );
    const ids = all
      .filter((t) => !topicId || String(t && t.id) === topicId)
      .map((t) => t && t.id)
      .filter((id) => id != null)
      .slice(0, 200); // 上限 200 帖，避免 admin 端一次拉取过多
    const replies = [];
    for (const id of ids) {
      const full = await db.getTopic(id, { includeHidden: true });
      const list = Array.isArray(full && full.replies) ? full.replies : [];
      for (const r of list) replies.push({ ...r, topicId: r.topicId != null ? r.topicId : id });
    }
    replies.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const start = (page - 1) * pageSize;
    return sendJson(res, 200, {
      total: replies.length, page, pageSize,
      items: replies.slice(start, start + pageSize),
    });
  }

  const contentAction = p.match(/^\/api\/admin\/forum\/(topics|replies)\/([^/]+)\/(hide|restore)$/);
  if (contentAction && method === 'POST') {
    const kind = contentAction[1] === 'topics' ? 'topic' : 'reply';
    const id = decodePathId(contentAction[2]);
    const verb = contentAction[3];
    const body = await readAdminBody(req);
    const actor = adminActor(req, u);
    const reason = cleanText(body && body.reason, 500);
    const basis = cleanText(body && body.basis, 500);
    if (verb === 'hide' && !reason) {
      return sendJson(res, 400, { error: '请填写处置理由' });
    }
    const meta = { actor, reason, basis, ip: clientIpOf(req) };
    let beforeSnapshot = null;
    if (kind === 'topic') {
      try { beforeSnapshot = await db.getTopic(id, { includeHidden: true }); }
      catch { beforeSnapshot = null; }
    }
    const fnName = `${verb === 'hide' ? 'adminHide' : 'adminRestore'}${kind === 'topic' ? 'Topic' : 'Reply'}`;
    const fn = db[fnName];
    if (typeof fn !== 'function') throw new Error(`db.${fnName} 未实现`);
    const result = await fn(id, meta);
    const after = (result && (result.topic || result.reply)) || null;
    await recordAudit(req, u, {
      action: `${verb}_${kind}`,
      targetType: kind,
      targetId: id,
      reason,
      basis,
      before: (result && result.previous) != null ? result.previous : beforeSnapshot,
      after,
    });
    return sendJson(res, 200, {
      ok: true,
      [kind]: after,
      previous: (result && result.previous) != null ? result.previous : null,
    });
  }

  const topicDetail = p.match(/^\/api\/admin\/forum\/topics\/([^/]+)$/);
  if (topicDetail && method === 'GET') {
    const id = decodePathId(topicDetail[1]);
    const full = await db.getTopic(id, { includeHidden: true });
    if (!full) return sendJson(res, 404, { error: '主题不存在' });
    const { replies = [], ...topic } = full;
    return sendJson(res, 200, { topic, replies });
  }

  /* ---- 用户管理 ---- */
  if (p === '/api/admin/users' && method === 'GET') {
    const q = cleanText(u.searchParams.get('q'), 100) || undefined;
    const r = await db.listUsersForAdmin({ q, page: pageOf(u), pageSize: pageSizeOf(u) });
    const items = Array.isArray(r && r.items) ? r.items.map(stripUserSecrets) : [];
    return sendJson(res, 200, {
      total: Number(r && r.total) || 0,
      page: Number(r && r.page) || pageOf(u),
      pageSize: Number(r && r.pageSize) || pageSizeOf(u),
      items,
    });
  }

  const userStatusMatch = p.match(/^\/api\/admin\/users\/([^/]+)\/status$/);
  if (userStatusMatch && method === 'POST') {
    const uid = decodePathId(userStatusMatch[1]);
    const body = await readAdminBody(req);
    const status = cleanText(body && body.status, 20).toLowerCase();
    if (!['active', 'restricted', 'banned'].includes(status)) {
      return sendJson(res, 400, { error: 'status 必须为 active / restricted / banned' });
    }
    const until = cleanText(body && body.until, 60);
    const reason = cleanText(body && body.reason, 500);
    const actor = adminActor(req, u);
    let before = null;
    try { before = await db.adminUserStatus(uid); } catch { before = null; }
    const changed = await db.setUserStatus(uid, { status, until, reason, actor });
    const after = changed || { status, statusUntil: until, statusReason: reason };
    await recordAudit(req, u, {
      action: 'user_status', targetType: 'user', targetId: uid,
      reason, basis: status, before, after,
    });
    return sendJson(res, 200, { ok: true, status: after });
  }

  /* ---- 审计日志 ---- */
  if (p === '/api/admin/audit' && method === 'GET') {
    const action = cleanText(u.searchParams.get('action'), 60) || undefined;
    return sendJson(res, 200, await db.listAudit({
      action, page: pageOf(u), pageSize: pageSizeOf(u),
    }));
  }

  /* ---- 违禁词库 ---- */
  if (p === '/api/admin/moderation/words' && method === 'GET') {
    let raw = '';
    try { raw = fs.readFileSync(WORDS_FILE, 'utf8'); } catch { raw = ''; }
    return sendJson(res, 200, { builtin: BUILTIN_WORDS, custom: readCustomWords(raw) });
  }

  if (p === '/api/admin/moderation/words' && method === 'PUT') {
    const body = await readAdminBody(req);
    if (!body || !Array.isArray(body.custom)) {
      return sendJson(res, 400, { error: 'custom 必须是字符串数组' });
    }
    const words = [];
    for (const item of body.custom) {
      const w = String(item == null ? '' : item).trim();
      if (!w) continue;
      if (/[\r\n]/.test(w)) return sendJson(res, 400, { error: '每个词不能包含换行' });
      if (w.length > 50) return sendJson(res, 400, { error: '每个词长度不能超过 50 字' });
      words.push(w);
    }
    if (words.length > 2000) return sendJson(res, 400, { error: '词库最多 2000 条' });
    let raw = '';
    try { raw = fs.readFileSync(WORDS_FILE, 'utf8'); } catch { raw = ''; }
    const before = readCustomWords(raw);
    // 保留原有 # 注释头（说明 / 类别参考 / 示例），再追加管理员维护的词
    const header = String(raw)
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('#'))
      .map((l) => l.replace(/\s+$/, ''))
      .join('\n');
    const stamp = `# 由管理员后台更新于 ${new Date().toISOString()}`;
    const content = [header, stamp, ...words].filter(Boolean).join('\n') + '\n';
    await fsp.mkdir(path.dirname(WORDS_FILE), { recursive: true });
    await fsp.writeFile(WORDS_FILE, content, 'utf8');
    await recordAudit(req, u, {
      action: 'update_words', targetType: 'moderation', targetId: 'banned-words',
      reason: '更新违禁词库', basis: `count=${words.length}`,
      before: { custom: before }, after: { custom: words },
    });
    return sendJson(res, 200, {
      ok: true,
      count: words.length,
      // moderation.mjs 的 getRoot() 会缓存 Trie 且不导出 reload，
      // 因此这里如实告知调用方需要重启服务才能生效。
      note: '词库已写入；moderation.mjs 会缓存词库且未提供 reload，重启服务后生效',
    });
  }

  /* ---- 合规配置 ---- */
  if (p === '/api/admin/compliance' && method === 'GET') {
    const config = await db.getComplianceConfig();
    return sendJson(res, 200, config || {});
  }

  if (p === '/api/admin/compliance' && method === 'PUT') {
    const patch = await readAdminBody(req);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return sendJson(res, 400, { error: '请求体必须是配置对象' });
    }
    const before = await db.getComplianceConfig();
    const updated = await db.setComplianceConfig(patch);
    const after = updated || patch;
    await recordAudit(req, u, {
      action: 'update_compliance', targetType: 'config', targetId: 'compliance',
      reason: '更新合规配置', basis: Object.keys(patch).join(','),
      before: before || null, after,
    });
    return sendJson(res, 200, { ok: true, config: after });
  }

  /* ---- 站点公告 ---- */
  if (p === '/api/admin/announcements' && method === 'GET') {
    const items = await db.listAnnouncements();
    return sendJson(res, 200, { items: Array.isArray(items) ? items : [] });
  }

  if (p === '/api/admin/announcements' && method === 'POST') {
    const body = await readAdminBody(req);
    const title = cleanText(body && body.title, 200);
    const text = cleanText(body && body.body, 5000);
    if (!title || !text) return sendJson(res, 400, { error: '标题和正文不能为空' });
    const author = adminActor(req, u);
    const item = await db.createAnnouncement({ title, body: text, author });
    await recordAudit(req, u, {
      action: 'create_announcement', targetType: 'announcement',
      targetId: item && item.id != null ? item.id : '',
      reason: '发布公告', basis: title,
      before: null, after: item || { title, body: text, author },
    });
    return sendJson(res, 201, { ok: true, announcement: item || null });
  }

  return sendJson(res, 404, { error: 'not found' });
}

/* ------------------------- 路由分发 ------------------------- */

const DASHBOARD_HTML = readDashboardHtml();

function readDashboardHtml() {
  try { return fs.readFileSync(path.join(__dirname, 'admin-dashboard.html'), 'utf8'); }
  catch { return '<h1>看板模板缺失：server/admin-dashboard.html</h1>'; }
}

export async function handleAdmin(req, res, u) {
  const p = u.pathname;

  // 登录：多管理员账号密码优先；保留应急令牌兼容路径。忽略手填 operator，
  // 审计操作者一律来自会话中已验证的账号，避免任意伪造。
  if (p === '/api/admin/login' && req.method === 'POST') {
    let body;
    try {
      body = await readAdminBody(req);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    const username = cleanText(body && body.username, 100);
    const password = String((body && body.password) || '');
    let session;

    if (username || password) {
      let result;
      try {
        result = await adminAccounts.verifyAdminLogin(username, password);
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
      if (!result || !result.ok) {
        const reason = result && result.reason;
        const error = reason === 'disabled' ? '账号已停用'
          : reason === 'locked' ? '账号已锁定，请稍后再试'
          : '账号或密码错误'; // not_found / bad_password 同文案，不泄露用户名是否存在
        return sendJson(res, 401, { ok: false, error });
      }
      const account = result.account || {};
      session = {
        operator: String(account.username || username),
        adminId: account.id == null ? null : account.id,
        role: String(account.role || 'moderator'),
        via: 'password',
      };
      try { await adminAccounts.touchAdminLogin(account.id); } catch { /* 不影响登录 */ }
    } else {
      const token = cleanText(body && body.token, 512);
      if (token !== adminToken) return sendJson(res, 401, { ok: false, error: '令牌错误' });
      session = { operator: 'admin', adminId: null, role: 'owner', via: 'token' };
    }

    const sid = crypto.randomBytes(24).toString('base64url');
    pruneSessions();
    adminSessions.set(sid, {
      ...session,
      loginAt: Date.now(),
      lastSeenAt: Date.now(),
      ip: clientIpOf(req),
    });
    setCookie(res, sid, 60 * 60 * 24 * 30);
    return sendJson(res, 200, { ok: true, operator: session.operator, role: session.role, via: session.via });
  }

  // 登出：先销毁服务端会话，再清 cookie（否则旧 sid 还能继续用）
  if (p === '/api/admin/logout') {
    const sid = cookieValue(req, 'admin_sid');
    if (sid) adminSessions.delete(sid);
    setCookie(res, '', 0);
    return sendJson(res, 200, { ok: true });
  }

  // 实时流（SSE）：已登录的看板长连接，持续推送最新运营数据
  if (p === '/api/admin/stream') {
    if (!isAuthed(req, u)) return sendJson(res, 401, { error: '未授权' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write(`data: ${JSON.stringify(buildStats())}\n\n`); // 首帧立即送达
    sseClients.add(res);
    const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000); // 保活
    const tick = setInterval(() => { try { res.write(`data: ${JSON.stringify(buildStats())}\n\n`); } catch {} }, 5000); // 资产变化兜底
    req.on('close', () => { clearInterval(hb); clearInterval(tick); sseClients.delete(res); });
    return;
  }

  // 统计数据（返回结构保持不变，原看板前端依赖它）
  if (p === '/api/admin/stats') {
    if (!isAuthed(req, u)) return sendJson(res, 401, { error: '未授权' });
    return sendJson(res, 200, buildStats());
  }

  // 管理 API 统一分发：先鉴权，再进 try/catch，异常一律收敛成 400
  if (p.startsWith('/api/admin/')) {
    if (!isAuthed(req, u)) return sendJson(res, 401, { error: '未授权' });
    try {
      return await handleAdminApi(req, res, u);
    } catch (e) {
      return sendJson(res, 400, { error: (e && e.message) || '操作失败' });
    }
  }

  // 看板页
  if (p === '/admin' || p === '/admin/') {
    if (!isAuthed(req, u)) return sendHtml(res, loginHtml());
    return sendHtml(res, DASHBOARD_HTML);
  }

  return sendJson(res, 404, { error: 'not found' });
}

function loginHtml() {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>灵感改装 · 管理员登录</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0;min-height:100vh;display:flex;align-items:center;justify-content:center}
.card{background:#1e293b;padding:32px 36px;border-radius:16px;width:380px;box-shadow:0 10px 40px rgba(0,0,0,.4)}
h1{font-size:18px;margin:0 0 6px} p{color:#94a3b8;font-size:13px;margin:0 0 20px}
label{display:block;font-size:13px;margin:14px 0 6px;color:#cbd5e1}
input{width:100%;padding:11px 12px;border-radius:9px;border:1px solid #334155;background:#0f172a;color:#e2e8f0;font-size:14px}
button{margin-top:18px;width:100%;padding:11px;border:0;border-radius:9px;background:#2563eb;color:#fff;font-size:14px;cursor:pointer}
button:hover{background:#1d4ed8}
#msg{color:#fca5a5;font-size:12px;margin-top:12px;min-height:16px}
details{margin-top:20px;border-top:1px solid #334155;padding-top:14px}
summary{cursor:pointer;color:#94a3b8;font-size:12px}
.tip{color:#64748b;font-size:11px;line-height:1.6;margin-top:8px}
</style></head><body><div class="card">
<h1>管理员登录</h1><p>使用管理员账号登录后台，操作将记录到审计日志</p>
<label for="username">管理员账号</label><input id="username" type="text" autocomplete="username" placeholder="用户名">
<label for="pwd">密码</label><input id="pwd" type="password" autocomplete="current-password" placeholder="密码">
<button id="go">登录后台</button><div id="msg"></div>
<details><summary>使用应急令牌登录</summary>
<label for="tok">令牌（首次部署 / ADMIN_TOKEN）</label><input id="tok" type="password" placeholder="粘贴令牌">
<button id="goToken">令牌登录</button>
<div class="tip">应急令牌以 owner 身份登录，仅供首次部署或账号系统不可用时救急。</div>
</details>
</div><script>
const msg=document.getElementById('msg');
async function login(payload){
  msg.textContent='正在登录…';
  try{
    const r=await fetch('/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    let data={};try{data=await r.json();}catch{}
    if(r.ok){location.href='/admin';return;}
    msg.textContent=data.error||'登录失败，请检查账号密码';
  }catch(e){msg.textContent='网络异常，请稍后重试';}
}
document.getElementById('go').onclick=()=>login({
  username:document.getElementById('username').value,
  password:document.getElementById('pwd').value
});
document.getElementById('goToken').onclick=()=>login({token:document.getElementById('tok').value});
document.getElementById('pwd').addEventListener('keydown',e=>{if(e.key==='Enter')document.getElementById('go').click();});
</script></body></html>`;
}
