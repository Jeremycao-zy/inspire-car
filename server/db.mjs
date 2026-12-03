/**
 * server/db.mjs — 用户与轮毂数据的持久化层
 *
 * 双模式（调用方 auth.mjs / wheels.mjs 无需感知当前是哪种）：
 *
 *   · SQL 模式（生产 / 有 DATABASE_URL）：
 *      使用 PostgreSQL（pg）。启动自动建表（users / wheels / plans / models / otp + 唯一/普通索引），
 *      账号、「我的轮毂」索引、整车方案与生成的 GLB 字节真正持久化，Railway 重新部署后数据不丢。
 *      仅当 DATABASE_URL 存在时才动态 import('pg')，所以本地没装 pg 也不会报错。
 *      密码字段 salt/pw 允许为空——手机号验证码登录的用户没有密码。
 *
 *   · JSON 模式（本地开发 / 无数据库）：
 *      回退到 .cache 下的文件存储，行为与历史一致，便于零依赖跑通。
 *      注意：Railway 容器文件系统是临时的，JSON 模式仅适合本地；生产必须配 DATABASE_URL。
 *
 * 设计约束：
 *   · 密码只以 scrypt 哈希（salt+pw）落库，绝不明文。
 *   · 用户名 / 邮箱唯一性按 lower() 比较，大小写不敏感。
 *   · 所有对外函数都是 async，方便未来无缝切换到其它 SQL 实现。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/** 当前模式：'sql' | 'json' */
export let dbMode = 'json';
/** PostgreSQL 连接池（仅 SQL 模式非空） */
let pool = null;

/* ------------------------- 连接与建表 ------------------------- */

/**
 * 初始化数据库。
 * @returns {Promise<{mode:string, note?:string}>}
 */
export async function initDb() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    dbMode = 'json';
    ensureJsonDirs();
    try {
      await seedNewsIfEmpty();
    } catch (e) {
      console.warn('[db] 资讯种子数据写入失败（可忽略）：', e?.message || e);
    }
    return {
      mode: 'json',
      note: 'DATABASE_URL 未设置，使用本地 JSON 文件存储（仅开发可用，Railway 上数据不持久）',
    };
  }
  // 有 DATABASE_URL：优先走 PostgreSQL；但连接失败必须**优雅回退**到 JSON 模式，
  // 绝不能让 DB 抖动把整个服务打挂 —— 否则 Railway 会崩溃重启循环 → 公网持久 502。
  try {
    const pgMod = await import('pg');
    const Pool = pgMod.Pool || (pgMod.default && pgMod.default.Pool);
    if (!Pool) throw new Error('pg 模块未导出 Pool，请确认已 npm install pg');
    // Railway / 多数云 Postgres 连接串带 sslmode=require；统一关闭证书校验（连接已加密）。
    const ssl = /sslmode=require|ssl=true|sslmode=no-verify/i.test(url) || url.startsWith('postgres://')
      ? { rejectUnauthorized: false }
      : false;
    pool = new Pool({ connectionString: url, ssl, max: 10 });
    await pool.query('SELECT 1'); // 探活
    await migrate();
    // 卷模式：启动即迁移（库里 GLB 大对象 → .cache 持久卷），失败不阻塞启动
    if (MODEL_VOLUME) {
      try {
        await hydrateModelsToVolume();
      } catch (e) {
        console.warn('[db] 卷模式迁移失败（不影响启动，下次重试）：', e?.message || e);
      }
    }
    dbMode = 'sql';
    try {
      await seedNewsIfEmpty();
    } catch (e) {
      console.warn('[db] 资讯种子数据写入失败（可忽略）：', e?.message || e);
    }
    return { mode: 'sql' };
  } catch (err) {
    // 连接失败：清空池、回退 JSON 模式，服务照常启动（数据落容器本地，不持久，但站点不挂）
    pool = null;
    dbMode = 'json';
    ensureJsonDirs();
    console.warn(
      '\n  ⚠️  PostgreSQL 连接失败，已回退到本地 JSON 文件存储（服务继续运行，但数据不持久）：\n' +
      '      ' + (err && err.message ? err.message : String(err)) + '\n'
    );
    return { mode: 'json', note: 'DATABASE_URL 存在但连接失败，已回退 JSON 模式' };
  }
}

/** 关闭连接池（进程退出时用） */
export async function closeDb() {
  if (pool) {
    try {
      await pool.end();
    } catch {
      /* ignore */
    }
    pool = null;
  }
}

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id         TEXT PRIMARY KEY,
      username   TEXT NOT NULL,
      email      TEXT,
      phone      TEXT,
      salt       TEXT,
      pw         TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON users (lower(username))'
  );
  await pool.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON users (lower(email)) WHERE email IS NOT NULL'
  );
  // 兼容已上线的旧 users 表：旧表 salt/pw 是 NOT NULL 且可能没有 phone 列。
  // ALTER 用 IF EXISTS / DROP NOT NULL（幂等），重复部署不会报错。
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT');
  await pool.query('ALTER TABLE users ALTER COLUMN salt DROP NOT NULL');
  await pool.query('ALTER TABLE users ALTER COLUMN pw DROP NOT NULL');
  await pool.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS users_phone_lower ON users (lower(phone)) WHERE phone IS NOT NULL'
  );

  // 手机号验证码登录：每个手机号同时只保留一条有效验证码（发送新码即作废旧码）。
  await pool.query(`
    CREATE TABLE IF NOT EXISTS otp (
      phone      TEXT NOT NULL,
      code       TEXT NOT NULL,
      purpose    TEXT NOT NULL DEFAULT 'login',
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    'CREATE INDEX IF NOT EXISTS otp_phone ON otp (phone)'
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wheels (
      id          TEXT PRIMARY KEY,
      owner       TEXT NOT NULL,
      url         TEXT NOT NULL,
      name        TEXT NOT NULL DEFAULT '我的轮毂',
      thumb       TEXT NOT NULL DEFAULT '',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS wheels_owner ON wheels (owner)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS models (
      name TEXT PRIMARY KEY,
      data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // 卷模式（MODEL_VOLUME=1）下 DB 只存元数据，data 允许为 NULL（幂等，重复部署不报错）
  await pool.query('ALTER TABLE models ALTER COLUMN data DROP NOT NULL');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS plans (
      id          TEXT NOT NULL,
      owner       TEXT NOT NULL,
      data        JSONB NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner, id)
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS plans_owner ON plans (owner)');

  // 微信支付：订单 / 幂等通知 / 用户权益。全部 CREATE TABLE IF NOT EXISTS，重复部署安全。
  // status 约定：CREATED → PAYING → PAID → FULFILLED；异常终态 CLOSED / REFUNDED。
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      out_trade_no    TEXT PRIMARY KEY,
      uid             TEXT NOT NULL,
      product_id      TEXT NOT NULL,
      scene           TEXT NOT NULL,
      amount_fen      INTEGER NOT NULL,
      status          TEXT NOT NULL DEFAULT 'CREATED',
      prepay_id       TEXT,
      code_url        TEXT,
      transaction_id  TEXT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      paid_at         TIMESTAMPTZ,
      expires_at      TIMESTAMPTZ
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS orders_uid ON orders (uid)');
  await pool.query('CREATE INDEX IF NOT EXISTS orders_status ON orders (status)');
  // 兼容旧库：若表已存在但缺列，幂等补齐
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS prepay_id TEXT');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS code_url TEXT');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS transaction_id TEXT');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS pay_notifications (
      notification_id TEXT PRIMARY KEY,
      event_type      TEXT,
      out_trade_no    TEXT,
      transaction_id  TEXT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS entitlements (
      uid           TEXT PRIMARY KEY,
      plan          TEXT NOT NULL,
      period_start  TIMESTAMPTZ,
      period_end    TIMESTAMPTZ,
      quota         JSONB NOT NULL DEFAULT '{}'::jsonb,
      used          JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('ALTER TABLE entitlements ADD COLUMN IF NOT EXISTS quota JSONB NOT NULL DEFAULT \'{}\'::jsonb');
  // used：本周期各类型已用次数，与 quota 同构；周期过期由消费侧判定并归零
  await pool.query('ALTER TABLE entitlements ADD COLUMN IF NOT EXISTS used JSONB NOT NULL DEFAULT \'{}\'::jsonb');

  // 社区模块：论坛主题 / 论坛回复 / 资讯（自动更新内容）
  // category 约定：
  //   forum_topics.category ∈ { chat(改装交流), help(求助), show(展示) }
  //   news.category          ∈ { news(改装资讯), race(赛事), event(活动) }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS forum_topics (
      id          SERIAL PRIMARY KEY,
      uid         TEXT NOT NULL,
      title       TEXT NOT NULL,
      body        TEXT NOT NULL,
      category    TEXT NOT NULL DEFAULT 'chat',
      reply_count INT  NOT NULL DEFAULT 0,
      media       TEXT,
      location    TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('ALTER TABLE forum_topics ADD COLUMN IF NOT EXISTS media TEXT');
  await pool.query('ALTER TABLE forum_topics ADD COLUMN IF NOT EXISTS location TEXT');
  await pool.query(
    'CREATE INDEX IF NOT EXISTS forum_topics_created ON forum_topics (created_at DESC)'
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS forum_replies (
      id          SERIAL PRIMARY KEY,
      topic_id    INT NOT NULL,
      uid         TEXT NOT NULL,
      body        TEXT NOT NULL,
      location    JSONB,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  /* 2026-10-23 增量迁移：老库的回复表补 IP 属地列（新库由上面 CREATE 直接带上） */
  await pool.query('ALTER TABLE forum_replies ADD COLUMN IF NOT EXISTS location JSONB');
  await pool.query(
    'CREATE INDEX IF NOT EXISTS forum_replies_topic ON forum_replies (topic_id)'
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS news (
      id           SERIAL PRIMARY KEY,
      title        TEXT NOT NULL,
      summary      TEXT NOT NULL DEFAULT '',
      body         TEXT NOT NULL DEFAULT '',
      category     TEXT NOT NULL DEFAULT 'news',
      cover        TEXT NOT NULL DEFAULT '',
      source       TEXT NOT NULL DEFAULT '',
      published_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    'CREATE INDEX IF NOT EXISTS news_published ON news (published_at DESC)'
  );
  // 资讯富媒体：cover 单图（列表缩略）+ media（JSON 数组，详情页的图片/视频）
  await pool.query('ALTER TABLE news ADD COLUMN IF NOT EXISTS media TEXT');

  /* ---------------- 管理员后台：合规工单 / 审计 / 权限 / 软删除 / 公告 / 合规配置 ----------------
   * 全部使用 CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS，重复部署、旧库升级均安全。
   * reports / audit_log 以 data JSONB 存完整对象，另外冗余少量标量列只用于筛选与排序，
   * 这样 SQL 与 JSON 两种模式对外返回的对象结构完全一致。
   */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reports (
      id          TEXT PRIMARY KEY,
      type        TEXT NOT NULL DEFAULT 'other',
      status      TEXT NOT NULL DEFAULT 'pending',
      target_type TEXT NOT NULL DEFAULT 'topic',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      data        JSONB NOT NULL
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS reports_created ON reports (created_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS reports_status ON reports (status)');
  await pool.query('CREATE INDEX IF NOT EXISTS reports_type ON reports (type)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id     TEXT PRIMARY KEY,
      "at"   TIMESTAMPTZ NOT NULL DEFAULT now(),
      action TEXT NOT NULL DEFAULT '',
      actor  TEXT,
      data   JSONB NOT NULL
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log ("at" DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS audit_log_action ON audit_log (action)');

  // 用户封禁 / 限权：旧库补列，DEFAULT 'active' 保证历史用户完全不受影响。
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS status_until TIMESTAMPTZ');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS status_reason TEXT');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS status_updated_by TEXT');

  // 内容软删除：status 列供查询过滤；moderation JSONB 保存处置元数据（含原文快照相关字段）。
  // 绝不物理删除：被隐藏的帖子 / 回复与其正文仍留在表中，供复核与监管举证。
  await pool.query(`ALTER TABLE forum_topics ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'visible'`);
  await pool.query(`ALTER TABLE forum_topics ADD COLUMN IF NOT EXISTS moderation JSONB NOT NULL DEFAULT '{}'::jsonb`);
  await pool.query(`ALTER TABLE forum_replies ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'visible'`);
  await pool.query(`ALTER TABLE forum_replies ADD COLUMN IF NOT EXISTS moderation JSONB NOT NULL DEFAULT '{}'::jsonb`);
  await pool.query('CREATE INDEX IF NOT EXISTS forum_topics_status ON forum_topics (status)');
  await pool.query('CREATE INDEX IF NOT EXISTS forum_replies_status ON forum_replies (status)');

  // 公告单独成表：news 表由 newsBot 自动抓取写入且没有 type/author/created_at 列，
  // 混入会污染公共资讯流；独立存储既满足「不与资讯混排」，也不改动现有 news 行为。
  await pool.query(`
    CREATE TABLE IF NOT EXISTS announcements (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL DEFAULT '',
      author     TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS announcements_created ON announcements (created_at DESC)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS compliance_config (
      id         INT PRIMARY KEY,
      data       JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

/** 把 news.media 的 JSON 文本安全解析为数组 */
function parseNewsMedia(s) {
  try {
    const a = JSON.parse(String(s || '[]'));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

/* ------------------------- JSON 回退存储 ------------------------- */

const USERS_DIR = path.join(ROOT, '.cache', 'users');
const WHEELS_DIR = path.join(ROOT, '.cache', 'wheels');
const MODELS_DIR = path.join(ROOT, '.cache', 'models');
const PLANS_DIR = path.join(ROOT, '.cache', 'plans');
const OT_DIR = path.join(ROOT, '.cache', 'otp');
const FORUM_DIR = path.join(ROOT, '.cache', 'forum');
const NEWS_DIR = path.join(ROOT, '.cache', 'news');
const PAY_DIR = path.join(ROOT, '.cache', 'pay');
const USERS_FILE = path.join(USERS_DIR, 'users.json');
const FORUM_TOPICS_FILE = path.join(FORUM_DIR, 'topics.json');
const FORUM_REPLIES_FILE = path.join(FORUM_DIR, 'replies.json');
const NEWS_FILE = path.join(NEWS_DIR, 'news.json');
const ORDERS_FILE = path.join(PAY_DIR, 'orders.json');
const PAY_NOTIFICATIONS_FILE = path.join(PAY_DIR, 'notifications.json');
const ENTITLEMENTS_FILE = path.join(PAY_DIR, 'entitlements.json');

/* 管理员后台（合规工单 / 审计日志 / 公告 / 合规配置）的 JSON 回退目录。
 * 导出以便看板/路由层在必要时直接定位文件；业务代码一律走下面导出的 async 函数。 */
export const MODERATION_DIR = path.join(ROOT, '.cache', 'moderation');
export const REPORTS_FILE = path.join(MODERATION_DIR, 'reports.json');
export const AUDIT_FILE = path.join(MODERATION_DIR, 'audit.jsonl');
export const ANNOUNCEMENTS_FILE = path.join(MODERATION_DIR, 'announcements.json');
export const COMPLIANCE_FILE = path.join(MODERATION_DIR, 'compliance.json');

function ensureJsonDirs() {
  try {
    fs.mkdirSync(USERS_DIR, { recursive: true });
    fs.mkdirSync(WHEELS_DIR, { recursive: true });
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    fs.mkdirSync(PLANS_DIR, { recursive: true });
    fs.mkdirSync(OT_DIR, { recursive: true });
    fs.mkdirSync(FORUM_DIR, { recursive: true });
    fs.mkdirSync(NEWS_DIR, { recursive: true });
    fs.mkdirSync(PAY_DIR, { recursive: true });
    fs.mkdirSync(MODERATION_DIR, { recursive: true });
  } catch {
    /* ignore */
  }
}

function readUsersJson() {
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } catch {
    return [];
  }
}
function writeUsersJson(list) {
  fs.mkdirSync(USERS_DIR, { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function wheelFileFor(uid) {
  return path.join(WHEELS_DIR, `${uid}.json`);
}
function readWheelsJson(uid) {
  try {
    const list = JSON.parse(fs.readFileSync(wheelFileFor(uid), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function writeWheelsJson(uid, list) {
  fs.mkdirSync(WHEELS_DIR, { recursive: true });
  const MAX = 60; // 单用户最多保留 60 条，超出丢弃最旧
  if (list.length > MAX) list.length = MAX;
  fs.writeFileSync(wheelFileFor(uid), JSON.stringify(list, null, 2), { mode: 0o600 });
}

/** 把 SQL 行的 timestamptz 统一转成 ISO 字符串（前端与历史 JSON 行为一致） */
function iso(d) {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : String(d);
}

/* ------------------------- 用户 ------------------------- */

export async function userExistsByUsername(username) {
  const lower = String(username || '').toLowerCase();
  if (!lower) return false;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT 1 FROM users WHERE lower(username)=$1', [lower]);
    return r.rowCount > 0;
  }
  return readUsersJson().some((u) => u.username.toLowerCase() === lower);
}

export async function userExistsByEmail(email) {
  const lower = String(email || '').toLowerCase();
  if (!lower) return false;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT 1 FROM users WHERE lower(email)=$1', [lower]);
    return r.rowCount > 0;
  }
  return readUsersJson().some((u) => u.email && u.email.toLowerCase() === lower);
}

export async function userExistsByPhone(phone) {
  const lower = String(phone || '').toLowerCase();
  if (!lower) return false;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT 1 FROM users WHERE lower(phone)=$1', [lower]);
    return r.rowCount > 0;
  }
  return readUsersJson().some((u) => u.phone && u.phone.toLowerCase() === lower);
}

/**
 * 写入新用户（调用方已保证用户名/邮箱/手机号不冲突）。
 * 密码类字段 salt/pw 允许为 null（手机号验证码登录的用户无密码）。
 * @param {{id,username,email?,phone?,salt?,pw?}} record
 */
export async function createUser(record) {
  if (dbMode === 'sql') {
    await pool.query(
      'INSERT INTO users (id, username, email, phone, salt, pw) VALUES ($1,$2,$3,$4,$5,$6)',
      [
        record.id,
        record.username,
        record.email || null,
        record.phone || null,
        record.salt ?? null,
        record.pw ?? null,
      ]
    );
    return;
  }
  const users = readUsersJson();
  users.push({
    id: record.id,
    username: record.username,
    email: record.email || null,
    phone: record.phone || null,
    salt: record.salt ?? null,
    pw: record.pw ?? null,
    createdAt: new Date().toISOString(),
  });
  writeUsersJson(users);
}

/**
 * 按登录名（用户名或邮箱，大小写不敏感）查用户，返回含 salt/pw 的完整记录或 null。
 */
export async function findUserByLogin(login) {
  const lower = String(login || '').toLowerCase();
  if (!lower) return null;
  if (dbMode === 'sql') {
    const r = await pool.query(
      `SELECT id, username, email, phone, salt, pw, created_at
         FROM users WHERE lower(username)=$1 OR lower(email)=$1 OR lower(phone)=$1
         LIMIT 1`,
      [lower]
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      email: row.email,
      phone: row.phone,
      salt: row.salt,
      pw: row.pw,
      createdAt: iso(row.created_at),
    };
  }
  const users = readUsersJson();
  return (
    users.find(
      (u) =>
        u.username.toLowerCase() === lower ||
        (u.email && u.email.toLowerCase() === lower) ||
        (u.phone && u.phone.toLowerCase() === lower)
    ) || null
  );
}

/** 按手机号查完整记录（含 salt/pw，供验证码登录回查） */
export async function findUserByPhone(phone) {
  const lower = String(phone || '').toLowerCase();
  if (!lower) return null;
  if (dbMode === 'sql') {
    const r = await pool.query(
      `SELECT id, username, email, phone, salt, pw, created_at
         FROM users WHERE lower(phone)=$1 LIMIT 1`,
      [lower]
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      email: row.email,
      phone: row.phone,
      salt: row.salt,
      pw: row.pw,
      createdAt: iso(row.created_at),
    };
  }
  const users = readUsersJson();
  return users.find((u) => u.phone && u.phone.toLowerCase() === lower) || null;
}

/** 按 id 查公开用户对象（不含 salt/pw） */
export async function findUserById(id) {
  if (dbMode === 'sql') {
    const r = await pool.query(
      'SELECT id, username, email, phone, created_at FROM users WHERE id=$1',
      [id]
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      email: row.email,
      phone: row.phone,
      createdAt: iso(row.created_at),
    };
  }
  const u = readUsersJson().find((x) => x.id === id);
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    email: u.email || null,
    phone: u.phone || null,
    createdAt: u.createdAt,
  };
}

/* ------------------------- 验证码（OTP） ------------------------- */

/**
 * 写入（并作废旧的）某手机号的验证码。每个手机号同时只保留一条有效记录。
 * @param {string} phone
 * @param {string} code   明文 6 位验证码
 * @param {number} ttlMs  有效期（毫秒）
 */
export async function saveOtp(phone, code, ttlMs) {
  const lower = String(phone || '').toLowerCase();
  if (!lower) return;
  if (dbMode === 'sql') {
    await pool.query('DELETE FROM otp WHERE lower(phone)=$1', [lower]);
    await pool.query(
      'INSERT INTO otp (phone, code, expires_at, created_at) VALUES ($1,$2,now()+$3::int*interval \'1 ms\',$4)',
      [lower, code, ttlMs, new Date().toISOString()]
    );
    return;
  }
  // JSON 回退：存到 .cache/otp/<phone>.json
  const file = path.join(OT_DIR, `${lower}.json`);
  fs.mkdirSync(OT_DIR, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ phone: lower, code, expiresAt: Date.now() + ttlMs, createdAt: Date.now() }),
    { mode: 0o600 }
  );
}

/**
 * 取某手机号当前有效的验证码记录（不含已删除的）。
 * @returns {Promise<{code:string, expiresAt:number, createdAt:number}|null>}
 */
export async function getLatestOtp(phone) {
  const lower = String(phone || '').toLowerCase();
  if (!lower) return null;
  if (dbMode === 'sql') {
    const r = await pool.query(
      `SELECT code, expires_at, created_at FROM otp WHERE lower(phone)=$1 ORDER BY created_at DESC LIMIT 1`,
      [lower]
    );
    const row = r.rows[0];
    if (!row) return null;
    return { code: row.code, expiresAt: new Date(row.expires_at).getTime(), createdAt: new Date(row.created_at).getTime() };
  }
  try {
    const o = JSON.parse(fs.readFileSync(path.join(OT_DIR, `${lower}.json`), 'utf8'));
    return { code: o.code, expiresAt: o.expiresAt, createdAt: o.createdAt };
  } catch {
    return null;
  }
}

/** 作废某手机号的验证码（登录/注册成功后调用，一次性使用） */
export async function deleteOtp(phone) {
  const lower = String(phone || '').toLowerCase();
  if (!lower) return;
  if (dbMode === 'sql') {
    await pool.query('DELETE FROM otp WHERE lower(phone)=$1', [lower]);
    return;
  }
  try {
    fs.unlinkSync(path.join(OT_DIR, `${lower}.json`));
  } catch {
    /* ignore */
  }
}

/* ------------------------- 轮毂 ------------------------- */

/** 取某用户的轮毂列表（按最近使用倒序） */
export async function getWheels(uid) {
  if (dbMode === 'sql') {
    const r = await pool.query(
      `SELECT id, url, name, thumb, created_at, last_used_at
         FROM wheels WHERE owner=$1 ORDER BY last_used_at DESC`,
      [uid]
    );
    return r.rows.map((w) => ({
      id: w.id,
      url: w.url,
      name: w.name,
      thumb: w.thumb,
      createdAt: iso(w.created_at),
      lastUsedAt: iso(w.last_used_at),
    }));
  }
  return readWheelsJson(uid);
}

/**
 * 添加一个轮毂到账户。同一 url 去重（刷新名字/缩略图并提到最前）。
 * @returns {object|null} 新增/已有的轮毂记录
 */
export async function addWheel(uid, { url, name, thumb } = {}) {
  if (!uid || !url) return null;
  if (dbMode === 'sql') {
    const existing = await pool.query(
      'SELECT id, name, thumb FROM wheels WHERE owner=$1 AND url=$2',
      [uid, url]
    );
    if (existing.rowCount > 0) {
      const w = existing.rows[0];
      await pool.query(
        `UPDATE wheels
            SET name = COALESCE(NULLIF($2, ''), name),
                thumb = COALESCE(NULLIF($3, ''), thumb),
                last_used_at = now()
          WHERE id=$1`,
        [w.id, name || null, thumb || null]
      );
      const upd = await pool.query(
        'SELECT id, url, name, thumb, created_at, last_used_at FROM wheels WHERE id=$1',
        [w.id]
      );
      const row = upd.rows[0];
      return {
        id: row.id, url: row.url, name: row.name, thumb: row.thumb,
        createdAt: iso(row.created_at), lastUsedAt: iso(row.last_used_at),
      };
    }
    const id = 'wh-' + crypto.randomBytes(6).toString('hex');
    const r = await pool.query(
      `INSERT INTO wheels (id, owner, url, name, thumb)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id, url, name, thumb, created_at, last_used_at`,
      [id, uid, url, name || '我的轮毂', thumb || '']
    );
    const row = r.rows[0];
    return {
      id: row.id, url: row.url, name: row.name, thumb: row.thumb,
      createdAt: iso(row.created_at), lastUsedAt: iso(row.last_used_at),
    };
  }
  // JSON 回退（保持原有逻辑）
  const list = readWheelsJson(uid);
  const idx = list.findIndex((w) => w.url === url);
  if (idx >= 0) {
    const w = list[idx];
    if (name) w.name = name;
    if (thumb) w.thumb = thumb;
    w.lastUsedAt = new Date().toISOString();
    list.splice(idx, 1);
    list.unshift(w);
    writeWheelsJson(uid, list);
    return w;
  }
  const w = {
    id: 'wh-' + crypto.randomBytes(6).toString('hex'),
    url,
    name: name || '我的轮毂',
    thumb: thumb || '',
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  };
  list.unshift(w);
  writeWheelsJson(uid, list);
  return w;
}

/** 删除一个轮毂，返回删除后的列表 */
export async function removeWheel(uid, id) {
  if (!uid || !id) return [];
  if (dbMode === 'sql') {
    await pool.query('DELETE FROM wheels WHERE owner=$1 AND id=$2', [uid, id]);
    return getWheels(uid);
  }
  const list = readWheelsJson(uid).filter((w) => w.id !== id);
  writeWheelsJson(uid, list);
  return list;
}

/* ------------------------- 模型文件（GLB） ------------------------- */

/** SQL 库里 GLB 缓存的最大保留条数（整车 + BANG 部件都算，1 辆车约 6 条）。
 *  只进不出的落库曾把 Railway Postgres 磁盘写满（No space left on device）。
 *  注意：被任一方案引用的模型（见 pruneModels 的 protect 子查询）永不在此额度内被清，
 *  所以"保存过的车"不会因为生成了几台新车就消失——这是防丢失的主防线。 */
const MODEL_DB_RETENTION = Math.max(4, parseInt(process.env.MODEL_DB_RETENTION || '24', 10) || 24);
/** 小体积索引文件，永不清理 */
const MODEL_DB_KEEP_FOREVER = '__bang-index.json';
/** 卷模式（MODEL_VOLUME=1）：GLB 文件以 .cache 持久卷为真源，DB 只存元数据（data=NULL）。
 *  免费层 Postgres 卷仅 500MB，而单个 GLB 12–44MB，把大对象塞库里必然写满磁盘 → 连接失败 → 502。
 *  开启前需给应用服务挂载持久卷到 /app/.cache（Railway 控制台 Settings → Volumes）。 */
const MODEL_VOLUME = process.env.MODEL_VOLUME === '1';
/** 字节预算（非卷模式的兜底防线）：models 表总字节数超过此值时，从最旧的非保护记录开始删。
 *  现有"条数 LRU"在「方案引用的模型永不驱逐」下会无上限增长，字节预算补上这个洞。 */
const MODEL_DB_MAX_BYTES =
  Math.max(64, parseInt(process.env.MODEL_DB_MAX_MB || '400', 10) || 400) * 1024 * 1024;

/**
 * 从方案对象里取出它引用的 GLB 文件名（basename，兼容 '/api/asset/xxx.glb' 与 'xxx.glb'）。
 * 方案可能用 model / bodyUrl / bodyModelUrl 任一字段指向整车 GLB。
 * @returns {string|null}
 */
function modelNameOfPlan(plan) {
  const ref = plan && (plan.model || plan.bodyUrl || plan.bodyModelUrl);
  if (!ref || typeof ref !== 'string') return null;
  const base = ref.split('/').pop();
  return base && base.toLowerCase().endsWith('.glb') ? base : null;
}

/**
 * 只保留最近 keep 条模型缓存（按 created_at），删除更旧的，防止 Postgres 磁盘被 GLB 写满。
 * 删掉的只是「重新部署后回源用的缓存」——最旧的方案本来也得重新生成才有部件。
 *
 * 关键保护：任一方案（plans 表 data->model/bodyUrl/bodyModelUrl）引用的模型**永不在此额度内被清**，
 * 这样用户"保存过的车"不会因为之后又生成几台新车而被 LRU 挤掉导致打开时 404「模型丢失」。
 * @returns {Promise<number>} 删除的条数
 */
/** 删除卷上的模型文件（卷模式用）；索引等非 GLB 文件不动 */
function unlinkModelFile(name) {
  try {
    const safe = path.basename(String(name));
    if (!safe || safe === MODEL_DB_KEEP_FOREVER) return;
    if (safe.toLowerCase().endsWith('.glb')) fs.unlinkSync(path.join(MODELS_DIR, safe));
  } catch {
    /* 文件可能已不存在，忽略 */
  }
}

export async function pruneModels(keep = MODEL_DB_RETENTION) {
  if (dbMode !== 'sql') return 0;
  // —— 1) 条数 LRU：只保留最近 keep 条非保护记录（原有逻辑）——
  const r = await pool.query(
    `DELETE FROM models
      WHERE name <> $2
        AND name NOT IN (
          SELECT name FROM models WHERE name <> $2
          ORDER BY created_at DESC LIMIT $1
        )
        AND name NOT IN (
          SELECT DISTINCT substring(
            COALESCE(data->>'model', data->>'bodyUrl', data->>'bodyModelUrl') FROM '[^/]+$'
          ) AS nm
          FROM plans
          WHERE (data->>'model' IS NOT NULL OR data->>'bodyUrl' IS NOT NULL OR data->>'bodyModelUrl' IS NOT NULL)
            AND substring(COALESCE(data->>'model', data->>'bodyUrl', data->>'bodyModelUrl') FROM '[^/]+$') LIKE '%.glb'
        )
      RETURNING name`,
    [keep, MODEL_DB_KEEP_FOREVER]
  );
  let n = r.rowCount || 0;
  if (MODEL_VOLUME) for (const row of r.rows) unlinkModelFile(row.name);
  // —— 2) 字节预算兜底：条数 LRU 挡不住「方案引用的模型永不驱逐」的无上限增长，
  //      500MB 小卷会被写满 → PG 拒连 → 502。超预算时从最旧的非保护记录开始删。——
  try {
    const agg = await pool.query(
      'SELECT coalesce(sum(octet_length(data)),0)::bigint AS b FROM models'
    );
    let total = Number(agg.rows[0].b);
    if (total > MODEL_DB_MAX_BYTES) {
      const old = await pool.query(
        `SELECT name, octet_length(data) AS bytes FROM models
          WHERE name <> $1
            AND name NOT IN (
              SELECT DISTINCT substring(
                COALESCE(data->>'model', data->>'bodyUrl', data->>'bodyModelUrl') FROM '[^/]+$'
              ) AS nm
              FROM plans
              WHERE (data->>'model' IS NOT NULL OR data->>'bodyUrl' IS NOT NULL OR data->>'bodyModelUrl' IS NOT NULL)
                AND substring(COALESCE(data->>'model', data->>'bodyUrl', data->>'bodyModelUrl') FROM '[^/]+$') LIKE '%.glb'
            )
          ORDER BY created_at ASC`,
        [MODEL_DB_KEEP_FOREVER]
      );
      for (const row of old.rows) {
        if (total <= MODEL_DB_MAX_BYTES) break;
        const d = await pool.query('DELETE FROM models WHERE name=$1 RETURNING name', [row.name]);
        if (d.rowCount > 0) {
          total -= Number(row.bytes) || 0;
          n++;
          if (MODEL_VOLUME) unlinkModelFile(row.name);
        }
      }
      console.log(
        `[db] models 总量超出字节预算（${Math.round(MODEL_DB_MAX_BYTES / 1048576)}MB），已清理最旧记录，现删 ${n} 条`
      );
    }
  } catch (e) {
    console.warn('[db] 字节预算清理失败（不影响主流程）：', e?.message || e);
  }
  return n;
}

/**
 * 把生成的 GLB 字节持久化到数据库。
 *   · SQL 模式：真正落库（INSERT ... ON CONFLICT DO UPDATE 幂等），
 *     这样 Railway 重新部署把 .cache 清空后，本地缺失的模型能从 DB 取回。
 *   · JSON 模式：no-op——本地 .cache/models 已经是真源，无需重复存。
 *
 * 韧性约定（重要）：落库只是「回源缓存」，写库失败绝不能让一次已经成功的生成被判失败——
 * 磁盘满时先 pruneModels 腾空间重试一次，仍失败则告警跳过。
 *
 * @param {string} name   文件名（含 .glb），作为主键
 * @param {Buffer} buffer GLB 二进制
 */
export async function saveModel(name, buffer) {
  if (dbMode !== 'sql') return;
  if (!name || !Buffer.isBuffer(buffer) || buffer.length < 12) return;
  // 卷模式：文件已由调用方写入 .cache 持久卷（真源），DB 只登记元数据，不再吃 GLB 大对象。
  // 这样免费层 500MB 的 Postgres 卷永远不会被车模写满。
  if (MODEL_VOLUME) {
    try {
      await pool.query(
        `INSERT INTO models (name, data, created_at) VALUES ($1, NULL, now())
         ON CONFLICT (name) DO UPDATE SET created_at = now()`,
        [String(name)]
      );
    } catch {
      /* 元数据登记失败不影响生成结果 */
    }
    return;
  }
  const q = `INSERT INTO models (name, data, created_at) VALUES ($1,$2,now())
       ON CONFLICT (name) DO UPDATE SET data = EXCLUDED.data, created_at = now()`;
  try {
    await pool.query(q, [String(name), buffer]);
  } catch {
    try {
      await pruneModels(); // 大概率是磁盘满：清最旧的缓存腾出空间再试一次
      await pool.query(q, [String(name), buffer]);
    } catch (e2) {
      console.warn('[db] 模型落库失败（已跳过，不影响生成结果）：', e2?.message || e2);
      return;
    }
  }
  try {
    const pruned = await pruneModels();
    if (pruned > 0) console.log(`[db] 模型缓存超出保留额度（${MODEL_DB_RETENTION}），已清理 ${pruned} 条最旧记录`);
  } catch {}
}

/**
 * 从数据库取回 GLB 字节（仅 SQL 模式有意义；JSON 模式返回 null）。
 * @param {string} name
 * @returns {Promise<{data:Buffer, createdAt:string}|null>}
 */
export async function getModel(name) {
  if (dbMode !== 'sql') return null;
  if (!name) return null;
  const r = await pool.query('SELECT data, created_at FROM models WHERE name=$1', [String(name)]);
  const row = r.rows[0];
  if (!row) return null;
  return { data: row.data, createdAt: iso(row.created_at) };
}

/** 模型是否已存库（仅 SQL 模式） */
export async function modelExists(name) {
  if (dbMode !== 'sql') return false;
  if (!name) return false;
  const r = await pool.query('SELECT 1 FROM models WHERE name=$1', [String(name)]);
  return r.rowCount > 0;
}

/**
 * 卷模式一次性迁移：把库里的 GLB 大对象搬到 .cache 持久卷，然后清空表内大对象。
 * 用 TRUNCATE+重插元数据而不是逐行置 NULL——PG 的 DELETE/UPDATE 不归还磁盘空间，
 * VACUUM FULL 又需要约等于表大小的临时空间（99% 满的盘上必然失败），
 * 只有 TRUNCATE 能瞬时把空间还给文件系统。
 * 安全阀：只有「所有行都成功落盘」才执行 TRUNCATE；任何写盘失败都保留库内原数据并告警，
 * 下次启动自动重试（幂等：卷上已存在的文件直接跳过）。
 * @returns {Promise<{skipped?:boolean, rows?:number, written?:number, existing?:number, failed?:number, truncated?:boolean}>}
 */
export async function hydrateModelsToVolume() {
  if (dbMode !== 'sql' || !MODEL_VOLUME) return { skipped: true };
  const r = await pool.query(
    'SELECT name, data FROM models WHERE data IS NOT NULL ORDER BY created_at ASC'
  );
  if (r.rowCount === 0) return { rows: 0, written: 0, existing: 0, truncated: false };
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  let written = 0;
  let existing = 0;
  let failed = 0;
  for (const row of r.rows) {
    const safe = path.basename(String(row.name));
    const file = path.join(MODELS_DIR, safe);
    try {
      if (fs.existsSync(file)) {
        existing++;
      } else {
        fs.writeFileSync(file, row.data);
        written++;
      }
    } catch (e) {
      failed++;
      console.warn('[db] 模型迁移写盘失败（保留库内数据，下次启动重试）：', safe, e?.message || e);
    }
  }
  if (failed > 0) {
    return { rows: r.rowCount, written, existing, failed, truncated: false };
  }
  // 单条 simple query 内多语句 = 同一隐式事务；TRUNCATE 瞬时归还磁盘空间
  await pool.query(`
    CREATE TEMP TABLE _model_meta ON COMMIT DROP AS
      SELECT name, created_at FROM models;
    TRUNCATE models;
    INSERT INTO models (name, data, created_at)
      SELECT name, NULL, created_at FROM _model_meta;
  `);
  console.log(
    `[db] 卷模式迁移完成：${written} 个模型写入持久卷，${existing} 个已存在；models 表大对象已清空，Postgres 磁盘空间已释放`
  );
  return { rows: r.rowCount, written, existing, truncated: true };
}

/**
 * 只读诊断（排查"模型丢失"用）：返回 models 表概况、指定模型是否存在、
 * 最近若干条记录，以及指定方案是否仍存在并引用了哪个模型名。
 * 仅 SQL 模式有意义；JSON 模式返回 { mode:'json' }。
 * @param {string} [modelName]  要查是否存在的 GLB 文件名
 * @param {string} [planId]      要查的方案 id（跨用户按主键查）
 */
export async function diagAsset(modelName, planId) {
  if (dbMode !== 'sql') return { mode: 'json' };
  const out = { mode: 'sql', retention: MODEL_DB_RETENTION };
  const agg = await pool.query(
    'SELECT count(*)::int AS c, coalesce(sum(octet_length(data)),0)::bigint AS b FROM models'
  );
  out.modelCount = Number(agg.rows[0].c);
  out.totalBytes = Number(agg.rows[0].b);
  if (modelName) {
    const m = await pool.query(
      'SELECT name, created_at, octet_length(data) AS bytes FROM models WHERE name=$1',
      [String(modelName)]
    );
    out.target = m.rows[0]
      ? { name: m.rows[0].name, createdAt: iso(m.rows[0].created_at), bytes: Number(m.rows[0].bytes) }
      : null;
  }
  const recent = await pool.query(
    'SELECT name, created_at, octet_length(data) AS bytes FROM models WHERE name <> $1 ORDER BY created_at DESC LIMIT 15',
    [MODEL_DB_KEEP_FOREVER]
  );
  out.recent = recent.rows.map((r) => ({
    name: r.name,
    createdAt: iso(r.created_at),
    bytes: Number(r.bytes),
  }));
  if (planId) {
    const p = await pool.query('SELECT owner, data FROM plans WHERE id=$1', [String(planId)]);
    const row = p.rows[0];
    out.plan = row
      ? {
          owner: row.owner,
          model:
            (row.data && (row.data.model || row.data.bodyUrl || row.data.bodyModelUrl)) || null,
        }
      : null;
  }
  return out;
}

/* ------------------------- 整车方案（按账号） ------------------------- */

function planFileFor(uid) {
  return path.join(PLANS_DIR, `${uid}.json`);
}
function readPlansJson(uid) {
  try {
    const list = JSON.parse(fs.readFileSync(planFileFor(uid), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function writePlansJson(uid, list) {
  fs.mkdirSync(PLANS_DIR, { recursive: true });
  fs.writeFileSync(planFileFor(uid), JSON.stringify(list, null, 2), { mode: 0o600 });
}

/**
 * 取某账号的全部整车方案（按最近更新倒序）。
 * @param {string} uid
 * @returns {Promise<object[]>}
 */
export async function getPlans(uid) {
  if (dbMode !== 'sql' || !uid) return readPlansJson(uid);
  const r = await pool.query(
    'SELECT data, updated_at FROM plans WHERE owner=$1 ORDER BY updated_at DESC',
    [uid]
  );
  return r.rows.map((row) => row.data);
}

/**
 * 写入/更新一个整车方案（按 owner+id 幂等 upsert）。
 * SQL 模式整份存 JSONB；JSON 模式回退到本地文件。
 * @param {string} uid
 * @param {object} plan 含 id 的方案对象
 * @returns {Promise<object|null>}
 */
export async function upsertPlan(uid, plan) {
  if (!uid || !plan || !plan.id) return null;
  if (dbMode === 'sql') {
    await pool.query(
      `INSERT INTO plans (id, owner, data, updated_at, created_at)
       VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (owner, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [String(plan.id), uid, plan]
    );
    // 方案引用的整车 GLB：把它的 created_at 刷到最新，既让它留在 LRU 窗口内，
    // 也确保 pruneModels 的 protect 子查询覆盖它——双保险防「保存的车消失」。
    const mname = modelNameOfPlan(plan);
    if (mname) {
      try {
        await pool.query(
          `UPDATE models SET created_at = now() WHERE name = $1`,
          [mname]
        );
      } catch {
        /* 模型可能尚未落库（生成失败），忽略即可 */
      }
    }
    return plan;
  }
  const list = readPlansJson(uid);
  const idx = list.findIndex((p) => p.id === plan.id);
  if (idx >= 0) list[idx] = plan;
  else list.unshift(plan);
  writePlansJson(uid, list);
  return plan;
}

/** 删除一个方案，返回删除后列表 */
export async function deletePlan(uid, id) {
  if (!uid || !id) return [];
  if (dbMode === 'sql') {
    await pool.query('DELETE FROM plans WHERE owner=$1 AND id=$2', [uid, String(id)]);
    return getPlans(uid);
  }
  const list = readPlansJson(uid).filter((p) => p.id !== id);
  writePlansJson(uid, list);
  return list;
}

/* ------------------------- 社区：论坛 + 资讯 ------------------------- */

/* ---- JSON 回退读写（与 plans 等保持同一风格） ---- */

function readForumTopicsJson() {
  try {
    const list = JSON.parse(fs.readFileSync(FORUM_TOPICS_FILE, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function writeForumTopicsJson(list) {
  fs.mkdirSync(FORUM_DIR, { recursive: true });
  fs.writeFileSync(FORUM_TOPICS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function readForumRepliesJson() {
  try {
    const list = JSON.parse(fs.readFileSync(FORUM_REPLIES_FILE, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function writeForumRepliesJson(list) {
  fs.mkdirSync(FORUM_DIR, { recursive: true });
  fs.writeFileSync(FORUM_REPLIES_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function readNewsJson() {
  try {
    const list = JSON.parse(fs.readFileSync(NEWS_FILE, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function writeNewsJson(list) {
  fs.mkdirSync(NEWS_DIR, { recursive: true });
  fs.writeFileSync(NEWS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}

/** 给一条主题补上作者用户名（JSON 模式靠 findUserById，SQL 模式靠 JOIN） */
function withTopicAuthor(t) {
  return { ...t, username: t.username || '匿名' };
}

/** 论坛主题分类白名单：改装交流 / 求助 / 展示（与前端 FORUM_CATS 一致） */
const FORUM_TOPIC_CATS = ['chat', 'help', 'show'];

/**
 * 兼容两种 includeHidden 传法：布尔 true / { includeHidden: true } / options 对象。
 * 后台管理端需要看到被隐藏内容，公共端一律默认过滤。
 * @param {...any} values
 * @returns {boolean}
 */
function resolveIncludeHidden(...values) {
  return values.some(
    (v) => v === true || (v !== null && typeof v === 'object' && v.includeHidden === true)
  );
}

/** 把 SQL 的 moderation JSONB 还原为与 JSON 模式同名的软删除字段。 */
function moderationFields(value) {
  const moderation = jsonbObject(value);
  return { status: moderation.status || 'visible', ...moderation };
}

/** SQL 行 → 主题对象（含软删除字段，两种模式返回结构一致）。 */
function topicRowToObject(row) {
  return {
    id: Number(row.id),
    uid: row.uid,
    username: row.username || '匿名',
    title: row.title,
    body: row.body,
    category: row.category,
    media: parseJsonField(row.media),
    location: parseJsonField(row.location),
    replyCount: Number(row.reply_count || 0),
    createdAt: iso(row.created_at),
    ...moderationFields(row.moderation),
  };
}

/** SQL 行 → 回复对象（含软删除字段，两种模式返回结构一致）。 */
function replyRowToObject(row) {
  return {
    id: Number(row.id),
    topicId: Number(row.topic_id || row.topicId || 0),
    uid: row.uid,
    username: row.username || '匿名',
    body: row.body,
    location: parseJsonField(row.location),
    createdAt: iso(row.created_at),
    ...moderationFields(row.moderation),
  };
}

/**
 * 论坛主题列表（按 created_at DESC），附带作者用户名。
 *
 * 默认过滤 status === 'hidden' 的软删除内容；后台传 includeHidden: true
 * （或第二个位置参数 true / { includeHidden: true }）可查看全部。
 * 原签名 listTopics({ category, page, pageSize }) 完全兼容。
 *
 * @param {{category?:string, page?:number, pageSize?:number, includeHidden?:boolean}} opts
 * @param {boolean|{includeHidden?:boolean}} [includeHiddenArg]
 * @returns {Promise<{total:number, page:number, pageSize:number, topics:object[]}>}
 */
export async function listTopics(opts = {}, includeHiddenArg = undefined) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const { category, page = 1, pageSize = 20, includeHidden = false } = options;
  const showHidden = resolveIncludeHidden(includeHidden, includeHiddenArg, options);
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  if (dbMode === 'sql') {
    const clauses = [];
    const params = [];
    if (category) {
      params.push(String(category));
      clauses.push(`t.category=$${params.length}`);
    }
    if (!showHidden) clauses.push(`COALESCE(t.status, 'visible') <> 'hidden'`);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const countR = await pool.query(
      `SELECT COUNT(*)::int AS c FROM forum_topics t ${where}`,
      params
    );
    const total = countR.rows[0].c;
    const offset = (safePage - 1) * safeSize;
    const rows = await pool.query(
      `SELECT t.id, t.uid, t.title, t.body, t.category, t.media, t.location,
              t.reply_count, t.created_at, t.status, t.moderation, u.username
       FROM forum_topics t LEFT JOIN users u ON u.id = t.uid
       ${where}
       ORDER BY t.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, safeSize, offset]
    );
    return { total, page: safePage, pageSize: safeSize, topics: rows.rows.map(topicRowToObject) };
  }
  // JSON 模式
  const all = readForumTopicsJson();
  const filtered = all.filter(
    (t) =>
      (!category || t.category === category) &&
      (showHidden || t.status !== 'hidden')
  );
  const sorted = filtered
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const total = sorted.length;
  const start = (safePage - 1) * safeSize;
  const topics = await Promise.all(
    sorted.slice(start, start + safeSize).map(async (t) => {
      const user = await findUserById(t.uid);
      return { ...t, status: t.status || 'visible', username: user?.username || '匿名' };
    })
  );
  return { total, page: safePage, pageSize: safeSize, topics };
}

/* ---------- 论坛 媒体 / 定位 辅助 ---------- */
function parseJsonField(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}
/** 规范化媒体数组：[{type:'image'|'video', url}]，<=9 条，url 限站内 /api/media/ */
function normalizeMedia(media) {
  if (!Array.isArray(media)) return [];
  const out = [];
  for (const m of media) {
    if (out.length >= 9) break;
    const type = m && m.type === 'video' ? 'video' : 'image';
    const url = String((m && m.url) || '');
    if (!/^\/api\/media\/[A-Za-z0-9._-]+$/.test(url)) continue;
    out.push({ type, url });
  }
  return out;
}
/**
 * 规范化定位：只保留「省级 / 国级」行政区标签，绝不存储或回传精确经纬度。
 * 入参约定：{ region: '河北省'|'河北', country: '中国' } —— 由前端逆地理后给出。
 * 若仅有经纬度（旧数据）则直接丢弃，不展示具体坐标，以保护隐私。
 */
function normalizeLocation(location) {
  if (!location || typeof location !== 'object') return null;
  const region = typeof location.region === 'string' && location.region.trim()
    ? location.region.trim().slice(0, 30)
    : null;
  const country = typeof location.country === 'string' && location.country.trim()
    ? location.country.trim().slice(0, 40)
    : null;
  if (!region && !country) return null;
  return { region, country };
}

/**
 * 创建论坛主题。
 * @param {{uid:string, title:string, body:string, category?:string, media?:Array, location?:object}} record
 * @returns {Promise<object>} 新建的主题（含 id / username / createdAt）
 */
export async function createTopic({ uid, title, body, category = 'chat', media, location } = {}) {
  uid = String(uid || '');
  title = String(title || '').trim();
  body = String(body || '').trim();
  category = String(category || 'chat');
  const mediaArr = normalizeMedia(media);
  const loc = normalizeLocation(location);
  // 白名单校验：仅允许 改装交流(chat) / 求助(help) / 展示(show)，
  // 与前端 FORUM_CATS、forumCatLabel 保持一致；越界值直接 400，不落库。
  if (!FORUM_TOPIC_CATS.includes(category)) throw new Error('非法的帖子分类');
  if (!uid) throw new Error('未登录');
  if (!title) throw new Error('标题不能为空');
  if (!body) throw new Error('正文不能为空');
  if (dbMode === 'sql') {
    const r = await pool.query(
      `INSERT INTO forum_topics (uid, title, body, category, media, location)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, uid, title, body, category, media, location, reply_count, created_at`,
      [uid, title, body, category, mediaArr.length ? JSON.stringify(mediaArr) : null, loc ? JSON.stringify(loc) : null]
    );
    const row = r.rows[0];
    const user = await findUserById(uid);
    return {
      id: Number(row.id),
      uid: row.uid,
      username: user?.username || '匿名',
      title: row.title,
      body: row.body,
      category: row.category,
      media: parseJsonField(row.media),
      location: parseJsonField(row.location),
      replyCount: Number(row.reply_count || 0),
      createdAt: iso(row.created_at),
      status: 'visible',
    };
  }
  const topics = readForumTopicsJson();
  const id = topics.reduce((m, t) => Math.max(m, Number(t.id) || 0), 0) + 1;
  const topic = {
    id,
    uid,
    title,
    body,
    category,
    media: mediaArr,
    location: loc,
    replyCount: 0,
    createdAt: new Date().toISOString(),
  };
  topics.unshift(topic);
  writeForumTopicsJson(topics);
  const user = await findUserById(uid);
  return { ...topic, username: user?.username || '匿名', status: 'visible' };
}

/**
 * 取单个主题详情 + 其下所有回复（按 created_at ASC）。
 *
 * 默认：隐藏主题返回 null，隐藏回复不出现在 replies 中；
 * 后台传 getTopic(id, true) / getTopic(id, { includeHidden: true }) 可查看全部。
 * 原签名 getTopic(id) 完全兼容。
 *
 * @param {number|string} id
 * @param {boolean|{includeHidden?:boolean}} [opts]
 * @returns {Promise<object|null>}
 */
export async function getTopic(id, opts = {}) {
  id = Number(id);
  if (!id) return null;
  const showHidden = resolveIncludeHidden(opts);
  if (dbMode === 'sql') {
    const tr = await pool.query(
      `SELECT t.id, t.uid, t.title, t.body, t.category, t.media, t.location,
              t.reply_count, t.created_at, t.status, t.moderation, u.username
       FROM forum_topics t LEFT JOIN users u ON u.id = t.uid
       WHERE t.id=$1`,
      [id]
    );
    const trow = tr.rows[0];
    if (!trow) return null;
    if (!showHidden && (trow.status || 'visible') === 'hidden') return null;
    const replyWhere = showHidden
      ? 'WHERE r.topic_id=$1'
      : `WHERE r.topic_id=$1 AND COALESCE(r.status, 'visible') <> 'hidden'`;
    const rr = await pool.query(
      `SELECT r.id, r.topic_id, r.uid, r.body, r.location, r.created_at,
              r.status, r.moderation, u.username
       FROM forum_replies r LEFT JOIN users u ON u.id = r.uid
       ${replyWhere} ORDER BY r.created_at ASC`,
      [id]
    );
    const replies = rr.rows.map(replyRowToObject);
    return { ...topicRowToObject(trow), replies };
  }
  const topics = readForumTopicsJson();
  const raw = topics.find((t) => Number(t.id) === id);
  if (!raw) return null;
  if (!showHidden && raw.status === 'hidden') return null;
  const user = await findUserById(raw.uid);
  const repliesRaw = readForumRepliesJson()
    .filter((r) => Number(r.topicId) === id)
    .filter((r) => showHidden || r.status !== 'hidden')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const replies = await Promise.all(
    repliesRaw.map(async (r) => {
      const ru = await findUserById(r.uid);
      return {
        ...r,
        username: ru?.username || '匿名',
        location: r.location || null,
        status: r.status || 'visible',
      };
    })
  );
  return {
    ...raw,
    username: user?.username || '匿名',
    location: raw.location,
    status: raw.status || 'visible',
    replyCount: raw.replyCount || 0,
    replies,
  };
}

/**
 * 创建一条回复，并让主题的 reply_count +1。
 * @param {{uid:string, topicId:number|string, body:string}} record
 * @returns {Promise<object>} 新建的回复
 */
export async function createReply({ uid, topicId, body, location } = {}) {
  uid = String(uid || '');
  topicId = Number(topicId);
  body = String(body || '').trim();
  const loc = normalizeLocation(location); // IP 属地标签 {region,country}，由路由层按请求 IP 计算
  if (!uid) throw new Error('未登录');
  if (!topicId) throw new Error('主题不存在');
  if (!body) throw new Error('评论内容不能为空');
  if (dbMode === 'sql') {
    const chk = await pool.query('SELECT 1 FROM forum_topics WHERE id=$1', [topicId]);
    if (chk.rowCount === 0) throw new Error('主题不存在');
    const r = await pool.query(
      `INSERT INTO forum_replies (topic_id, uid, body, location)
       VALUES ($1, $2, $3, $4)
       RETURNING id, topic_id, uid, body, location, created_at`,
      [topicId, uid, body, loc ? JSON.stringify(loc) : null]
    );
    await pool.query('UPDATE forum_topics SET reply_count = reply_count + 1 WHERE id=$1', [
      topicId,
    ]);
    const row = r.rows[0];
    const user = await findUserById(uid);
    return {
      id: Number(row.id),
      topicId: Number(row.topic_id),
      uid: row.uid,
      username: user?.username || '匿名',
      body: row.body,
      location: parseJsonField(row.location),
      createdAt: iso(row.created_at),
      status: 'visible',
    };
  }
  const topics = readForumTopicsJson();
  const topic = topics.find((t) => Number(t.id) === topicId);
  if (!topic) throw new Error('主题不存在');
  const replies = readForumRepliesJson();
  const id = replies.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
  const reply = {
    id,
    topicId,
    uid,
    body,
    location: loc || undefined,
    createdAt: new Date().toISOString(),
  };
  replies.unshift(reply);
  writeForumRepliesJson(replies);
  topic.replyCount = (topic.replyCount || 0) + 1;
  writeForumTopicsJson(topics);
  const user = await findUserById(uid);
  return { ...reply, username: user?.username || '匿名', status: 'visible' };
}

/**
 * 删除主题（仅作者本人或管理员）。
 * @param {number|string} id
 * @param {string} uid 操作者 id（须等于主题 uid 或在 adminUids 内）
 * @param {string[]} adminUids 管理员 id 白名单
 * @returns {Promise<{ok:boolean, id:number}>}
 */
export async function deleteTopic(id, uid, adminUids = []) {
  id = Number(id);
  uid = String(uid || '');
  if (!id) throw new Error('主题不存在');
  if (dbMode === 'sql') {
    const tr = await pool.query('SELECT uid FROM forum_topics WHERE id=$1', [id]);
    if (tr.rowCount === 0) throw new Error('主题不存在');
    if (tr.rows[0].uid !== uid && !adminUids.includes(uid)) throw new Error('无权删除该主题');
    await pool.query('DELETE FROM forum_replies WHERE topic_id=$1', [id]);
    await pool.query('DELETE FROM forum_topics WHERE id=$1', [id]);
    return { ok: true, id };
  }
  const topics = readForumTopicsJson();
  const idx = topics.findIndex((t) => Number(t.id) === id);
  if (idx < 0) throw new Error('主题不存在');
  if (topics[idx].uid !== uid && !adminUids.includes(uid)) throw new Error('无权删除该主题');
  topics.splice(idx, 1);
  writeForumTopicsJson(topics);
  const replies = readForumRepliesJson().filter((r) => Number(r.topicId) !== id);
  writeForumRepliesJson(replies);
  return { ok: true, id };
}

/**
 * 删除回复（仅作者本人或管理员），并同步主题 reply_count -1。
 * @returns {Promise<{ok:boolean, id:number}>}
 */
export async function deleteReply(id, uid, adminUids = []) {
  id = Number(id);
  uid = String(uid || '');
  if (!id) throw new Error('回复不存在');
  if (dbMode === 'sql') {
    const rr = await pool.query('SELECT uid, topic_id FROM forum_replies WHERE id=$1', [id]);
    if (rr.rowCount === 0) throw new Error('回复不存在');
    if (rr.rows[0].uid !== uid && !adminUids.includes(uid)) throw new Error('无权删除该回复');
    const topicId = Number(rr.rows[0].topic_id);
    await pool.query('DELETE FROM forum_replies WHERE id=$1', [id]);
    await pool.query('UPDATE forum_topics SET reply_count = reply_count - 1 WHERE id=$1', [topicId]);
    return { ok: true, id };
  }
  const replies = readForumRepliesJson();
  const idx = replies.findIndex((r) => Number(r.id) === id);
  if (idx < 0) throw new Error('回复不存在');
  if (replies[idx].uid !== uid && !adminUids.includes(uid)) throw new Error('无权删除该回复');
  const topicId = replies[idx].topicId;
  replies.splice(idx, 1);
  writeForumRepliesJson(replies);
  const topics = readForumTopicsJson();
  const topic = topics.find((t) => Number(t.id) === topicId);
  if (topic) {
    topic.replyCount = Math.max(0, (topic.replyCount || 0) - 1);
    writeForumTopicsJson(topics);
  }
  return { ok: true, id };
}

/**
 * 资讯列表（按 published_at DESC）。
 * @param {{category?:string}} opts
 * @returns {Promise<object[]>}
 */
export async function listNews({ category } = {}) {
  if (dbMode === 'sql') {
    const where = category ? 'WHERE category=$1' : '';
    const params = category ? [String(category)] : [];
    const r = await pool.query(
      `SELECT id, title, summary, body, category, cover, source, published_at, media
       FROM news ${where} ORDER BY published_at DESC`,
      params
    );
    return r.rows.map((row) => ({
      id: Number(row.id),
      title: row.title,
      summary: row.summary,
      body: row.body,
      category: row.category,
      cover: row.cover || '',
      media: parseNewsMedia(row.media),
      source: row.source || '',
      publishedAt: iso(row.published_at),
    }));
  }
  const all = readNewsJson();
  const filtered = category ? all.filter((n) => n.category === category) : all;
  return filtered
    .slice()
    .sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)))
    .map((n) => ({ ...n, media: n.media || [] }));
}

/**
 * 创建一条资讯（后台发布用，管理员鉴权在路由层做）。
 * @param {object} record { title, summary?, body?, category?, cover?, source?, publishedAt? }
 * @returns {Promise<object>} 新建的资讯
 */
export async function createNews(record = {}) {
  const title = String(record.title || '').trim();
  const summary = String(record.summary || '').trim();
  const body = String(record.body || '').trim();
  const category = String(record.category || 'news');
  const cover = String(record.cover || '');
  const media = Array.isArray(record.media) ? record.media : [];
  const source = String(record.source || '灵感改装编辑部');
  if (!title) throw new Error('标题不能为空');
  const publishedAt = record.publishedAt
    ? new Date(record.publishedAt).toISOString()
    : new Date().toISOString();
  if (dbMode === 'sql') {
    const r = await pool.query(
      `INSERT INTO news (title, summary, body, category, cover, source, media, published_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, title, summary, body, category, cover, source, media, published_at`,
      [title, summary, body, category, cover, source, JSON.stringify(media), publishedAt]
    );
    const row = r.rows[0];
    return {
      id: Number(row.id),
      title: row.title,
      summary: row.summary,
      body: row.body,
      category: row.category,
      cover: row.cover || '',
      media: parseNewsMedia(row.media),
      source: row.source || '',
      publishedAt: iso(row.published_at),
    };
  }
  const news = readNewsJson();
  const id = news.reduce((m, n) => Math.max(m, Number(n.id) || 0), 0) + 1;
  const item = { id, title, summary, body, category, cover, source, media, publishedAt };
  news.unshift(item);
  writeNewsJson(news);
  return item;
}

/** 构建 5 条示例资讯（2 改装资讯 / 2 赛事 / 1 活动），时间错开最近几天 */
function buildNewsSeed() {
  const now = Date.now();
  const H = 3600 * 1000;
  const D = 24 * H;
  return [
    {
      title: '宽体套件怎么选？碳纤维与玻璃钢的取舍',
      summary:
        '从重量、成本、修复难度三方面对比两类宽体材质，帮你按预算与用途做决定。',
      body:
        '碳纤维宽体轻、强度高、质感好，但价格昂贵且碰撞后几乎无法无损修复；玻璃钢（FRP）便宜、可局部修补，但偏重、韧性一般。日常街道走 Glass Fiber 足够，赛道取向再上碳纤。',
      category: 'news',
      source: '灵感改装编辑部',
      cover: '',
      publishedAt: new Date(now - 6 * H).toISOString(),
    },
    {
      title: '避震改装入门：绞牙与气动怎么选',
      summary: '想降低车身又不想每天“搓底盘”？一文讲清绞牙与气动的适用场景。',
      body:
        '绞牙避震可调高度与阻尼，支撑性好、适合下场；气动（Air Suspension）按按钮升降，姿态玩家最爱，但成本高、维护多。先想清楚用途再掏钱。',
      category: 'news',
      source: '灵感改装编辑部',
      cover: '',
      publishedAt: new Date(now - 1.5 * D).toISOString(),
    },
    {
      title: '2026 场地赛首站落幕，本土车队表现亮眼',
      summary: '新赛季开门红：本土私人车队包揽小组前二，圈速较去年提升明显。',
      body:
        '周末的场地赛首站中，多支本土私人车队凭借自研 ECU 调校与轻量化方案杀入前列。下一站移师南方赛道，期待更多国产改装件登场。',
      category: 'race',
      source: '赛道前线',
      cover: '',
      publishedAt: new Date(now - 2.5 * D).toISOString(),
    },
    {
      title: '漂移锦标赛新赛季规则解读',
      summary: '判罚尺度收紧、双人追走权重上调，车手与技师都得重新适应。',
      body:
        '新赛季漂移锦标赛对“单走失误”扣分更狠，双人追走环节占比提升到 60%。这意味着容错率更低，对车辆一致性与车手心理都是新考验。',
      category: 'race',
      source: '赛道前线',
      cover: '',
      publishedAt: new Date(now - 3.5 * D).toISOString(),
    },
    {
      title: '城市改装文化节下周开幕，免费进场',
      summary: '为期三天的线下改装盛会，云集宽体、低趴、JDM 与电动改装阵营。',
      body:
        '下周起连续三天，城市滨江广场将举办改装文化节，设置静态展示、DIY 工坊与夜场灯光秀。入场免费，现场还有资深技师答疑，欢迎带上你的爱车。',
      category: 'event',
      source: '灵感改装编辑部',
      cover: '',
      publishedAt: new Date(now - 4.5 * D).toISOString(),
    },
  ];
}

/**
 * 若资讯表为空，幂等插入示例数据（开发期零数据也能跑通）。
 * SQL 与 JSON 两种模式都会处理；已存在数据则跳过。
 */
export async function seedNewsIfEmpty() {
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT COUNT(*)::int AS c FROM news');
    if (r.rows[0].c > 0) return;
    for (const n of buildNewsSeed()) {
      await pool.query(
        `INSERT INTO news (title, summary, body, category, cover, source, media, published_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [n.title, n.summary, n.body, n.category, n.cover || '', n.source, JSON.stringify(n.media || []), n.publishedAt]
      );
    }
    return;
  }
  const news = readNewsJson();
  if (news.length > 0) return;
  const seeded = buildNewsSeed().map((n, i) => ({ id: i + 1, media: n.media || [], ...n }));
  writeNewsJson(seeded);
}

/* ------------------------- 微信支付：订单 / 通知 / 权益 ------------------------- */
/*
 * SQL 模式用 orders / pay_notifications / entitlements 三张表（见 migrate）。
 * JSON 模式落 .cache/pay/*.json，三个文件各自整体读写；Node 单线程下同步
 * read→write 不会被打断，因此 notification_id 去重在两种模式下都是原子的。
 */

function readPayJson(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function writePayJson(file, list) {
  fs.mkdirSync(PAY_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 });
}

function orderRow(r) {
  if (!r) return null;
  return {
    outTradeNo: r.out_trade_no,
    uid: r.uid,
    productId: r.product_id,
    scene: r.scene,
    amountFen: Number(r.amount_fen),
    status: r.status,
    prepayId: r.prepay_id || null,
    codeUrl: r.code_url || null,
    transactionId: r.transaction_id || null,
    createdAt: iso(r.created_at),
    paidAt: iso(r.paid_at),
    expiresAt: iso(r.expires_at),
  };
}

/** 创建订单（调用方生成 out_trade_no） */
export async function createPayOrder(record) {
  if (dbMode === 'sql') {
    await pool.query(
      `INSERT INTO orders (out_trade_no, uid, product_id, scene, amount_fen, status, prepay_id, code_url, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9)`,
      [
        record.outTradeNo,
        record.uid,
        record.productId,
        record.scene,
        record.amountFen,
        record.status || 'CREATED',
        record.prepayId || null,
        record.codeUrl || null,
        record.expiresAt || null,
      ]
    );
    return;
  }
  const orders = readPayJson(ORDERS_FILE);
  orders.push({
    out_trade_no: record.outTradeNo,
    uid: record.uid,
    product_id: record.productId,
    scene: record.scene,
    amount_fen: record.amountFen,
    status: record.status || 'CREATED',
    prepay_id: record.prepayId || null,
    code_url: record.codeUrl || null,
    transaction_id: null,
    created_at: new Date().toISOString(),
    paid_at: null,
    expires_at: record.expiresAt || null,
  });
  writePayJson(ORDERS_FILE, orders);
}

/** 按商户订单号查单 */
export async function getPayOrder(outTradeNo) {
  if (!outTradeNo) return null;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT * FROM orders WHERE out_trade_no=$1', [String(outTradeNo)]);
    return orderRow(r.rows[0]);
  }
  const o = readPayJson(ORDERS_FILE).find((x) => x.out_trade_no === String(outTradeNo));
  return orderRow(o);
}

/** 更新下单结果（prepay_id / code_url），不改状态 */
export async function attachPayCredentials(outTradeNo, { prepayId, codeUrl } = {}) {
  if (dbMode === 'sql') {
    await pool.query(
      'UPDATE orders SET prepay_id=$2, code_url=$3, status=$4 WHERE out_trade_no=$1',
      [outTradeNo, prepayId || null, codeUrl || null, 'PAYING']
    );
    return;
  }
  const orders = readPayJson(ORDERS_FILE);
  const o = orders.find((x) => x.out_trade_no === outTradeNo);
  if (!o) return;
  o.prepay_id = prepayId || null;
  o.code_url = codeUrl || null;
  o.status = 'PAYING';
  writePayJson(ORDERS_FILE, orders);
}

/** 下单失败时关单（仅影响未支付订单） */
export async function closePayOrder(outTradeNo) {
  if (dbMode === 'sql') {
    await pool.query(
      "UPDATE orders SET status='CLOSED' WHERE out_trade_no=$1 AND status IN ('CREATED','PAYING')",
      [outTradeNo]
    );
    return;
  }
  const orders = readPayJson(ORDERS_FILE);
  const o = orders.find((x) => x.out_trade_no === outTradeNo);
  if (o && ['CREATED', 'PAYING'].includes(o.status)) {
    o.status = 'CLOSED';
    writePayJson(ORDERS_FILE, orders);
  }
}

/**
 * 状态机：仅 CREATED/PAYING → PAID。返回 true 表示本次真正发生跃迁（可发货）。
 * 已 PAID / 已关闭 / 不存在的订单一律返回 false，保证回调重复到达也不会重复发货。
 */
export async function markPayOrderPaid(outTradeNo, { transactionId, paidAt } = {}) {
  const at = paidAt || new Date().toISOString();
  if (dbMode === 'sql') {
    const r = await pool.query(
      `UPDATE orders SET status='PAID', transaction_id=$2, paid_at=$3
       WHERE out_trade_no=$1 AND status IN ('CREATED','PAYING')`,
      [outTradeNo, transactionId || null, at]
    );
    return r.rowCount > 0;
  }
  const orders = readPayJson(ORDERS_FILE);
  const o = orders.find((x) => x.out_trade_no === outTradeNo);
  if (!o || !['CREATED', 'PAYING'].includes(o.status)) return false;
  o.status = 'PAID';
  o.transaction_id = transactionId || null;
  o.paid_at = at;
  writePayJson(ORDERS_FILE, orders);
  return true;
}

/** 标记权益已发放（PAID → FULFILLED） */
export async function markPayOrderFulfilled(outTradeNo) {
  if (dbMode === 'sql') {
    await pool.query("UPDATE orders SET status='FULFILLED' WHERE out_trade_no=$1 AND status='PAID'", [outTradeNo]);
    return;
  }
  const orders = readPayJson(ORDERS_FILE);
  const o = orders.find((x) => x.out_trade_no === outTradeNo);
  if (o && o.status === 'PAID') {
    o.status = 'FULFILLED';
    writePayJson(ORDERS_FILE, orders);
  }
}

/**
 * 通知幂等插入。返回 true = 首次到达需处理；false = 重复通知直接丢弃。
 */
export async function insertPayNotification(record) {
  if (!record || !record.notificationId) return false;
  if (dbMode === 'sql') {
    const r = await pool.query(
      `INSERT INTO pay_notifications (notification_id, event_type, out_trade_no, transaction_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT (notification_id) DO NOTHING`,
      [
        record.notificationId,
        record.eventType || null,
        record.outTradeNo || null,
        record.transactionId || null,
      ]
    );
    return r.rowCount > 0;
  }
  const list = readPayJson(PAY_NOTIFICATIONS_FILE);
  if (list.some((n) => n.notification_id === record.notificationId)) return false;
  list.push({
    notification_id: record.notificationId,
    event_type: record.eventType || null,
    out_trade_no: record.outTradeNo || null,
    transaction_id: record.transactionId || null,
    created_at: new Date().toISOString(),
  });
  writePayJson(PAY_NOTIFICATIONS_FILE, list);
  return true;
}

/**
 * 免费套餐额度 —— 单一真值。
 * index.mjs 的 PAY_PLANS.free.quota 直接引用本常量，避免两处漂移。
 * 键与消费类型一致：car / wheel / recognize / bang / plans；-1 = 无限。
 */
export const FREE_PLAN_QUOTA = { car: 2, wheel: 0, recognize: -1, bang: 0, plans: 1 };

function entitlementRow(r) {
  if (!r) return null;
  return {
    uid: r.uid,
    plan: r.plan,
    periodStart: iso(r.period_start ?? r.periodStart),
    periodEnd: iso(r.period_end ?? r.periodEnd),
    quota: r.quota && typeof r.quota === 'object' ? r.quota : {},
    used: r.used && typeof r.used === 'object' ? r.used : {},
    updatedAt: iso(r.updated_at ?? r.updatedAt),
  };
}

/** 查用户权益；不存在返回 null（调用方按免费版兜底） */
export async function getEntitlement(uid) {
  if (!uid) return null;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT * FROM entitlements WHERE uid=$1', [String(uid)]);
    return entitlementRow(r.rows[0]);
  }
  return entitlementRow(readPayJson(ENTITLEMENTS_FILE).find((e) => e.uid === String(uid)));
}

/**
 * 发放/更新权益。quotaMode='add' 时与现有额度逐项相加（加油包），否则覆盖（订阅）。
 * 幂等由 notification_id 去重 + 订单状态机保证，这里不再做重复发放判断。
 */
export async function upsertEntitlement(uid, { plan, periodStart, periodEnd, quota, quotaMode } = {}) {
  if (!uid) return null;
  let finalQuota = quota && typeof quota === 'object' ? { ...quota } : {};
  if (quotaMode === 'add') {
    const current = await getEntitlement(uid);
    const merged = { ...(current?.quota || {}) };
    for (const [k, v] of Object.entries(finalQuota)) {
      merged[k] = (Number(merged[k]) || 0) + (Number(v) || 0);
    }
    finalQuota = merged;
  }
  // 订阅（replace）开启新周期 → 已用次数归零；加油包（add）沿用已用
  const resetUsed = quotaMode !== 'add';
  // 加油包只加额度，绝不能改写订阅周期/会员等级（否则 periodEnd 被清成 null → 永不过期，
  // plan 被覆盖成 'pack3' → 会员身份丢失）
  const keepPeriod = quotaMode === 'add';
  if (dbMode === 'sql') {
    await pool.query(
      `INSERT INTO entitlements (uid, plan, period_start, period_end, quota, used, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,'{}'::jsonb,now())
       ON CONFLICT (uid) DO UPDATE SET
         plan=CASE WHEN $6::boolean THEN entitlements.plan ELSE EXCLUDED.plan END,
         period_start=CASE WHEN $6::boolean THEN entitlements.period_start ELSE EXCLUDED.period_start END,
         period_end=CASE WHEN $6::boolean THEN entitlements.period_end ELSE EXCLUDED.period_end END,
         quota=EXCLUDED.quota,
         used=CASE WHEN $7::boolean THEN '{}'::jsonb ELSE entitlements.used END,
         updated_at=now()`,
      [
        String(uid),
        // 加油包不携带会员等级：新建记录时按 free 兜底，已有记录由 ON CONFLICT 分支保留原值
        keepPeriod ? 'free' : String(plan || 'free'),
        periodStart || null,
        periodEnd || null,
        JSON.stringify(finalQuota),
        keepPeriod,
        resetUsed,
      ]
    );
    return getEntitlement(uid);
  }
  const list = readPayJson(ENTITLEMENTS_FILE);
  const idx = list.findIndex((e) => e.uid === String(uid));
  const prev = idx >= 0 ? list[idx] : null;
  const prevUsed = prev?.used && typeof prev.used === 'object' ? prev.used : {};
  const next = {
    uid: String(uid),
    // 加油包不改会员等级：有原记录就保留，没有则回落 free
    plan: keepPeriod ? prev?.plan || 'free' : String(plan || 'free'),
    periodStart: keepPeriod && prev ? (prev.periodStart ?? null) : periodStart || null,
    periodEnd: keepPeriod && prev ? (prev.periodEnd ?? null) : periodEnd || null,
    quota: finalQuota,
    used: resetUsed ? {} : { ...prevUsed },
    updatedAt: new Date().toISOString(),
  };
  if (idx >= 0) list[idx] = next;
  else list.push(next);
  writePayJson(ENTITLEMENTS_FILE, list);
  return entitlementRow(next);
}

/**
 * 「通用额度池」的键名。加油包（PAY_EXTRAS）发放的是 generation:N，
 * 任意 kind 具体桶用尽后都可以用它抵扣（用户既可能拿它生成整车，也可能生成轮毂）。
 */
const GENERATION_POOL = 'generation';

/**
 * 判断本次扣减会落在哪个桶（纯函数，SQL / JSON 两条路径共用同一套判定）。
 *
 * 顺序：
 *   1. quota[kind] === -1 或未定义该 kind → 无限放行（不记 used）
 *   2. 具体桶有剩余 → 扣具体桶（优先消耗订阅额度，符合商业直觉）
 *   3. 具体桶不足但通用池 generation 有剩余 → 扣通用池
 *   4. 都不足 → QUOTA_EXCEEDED
 *
 * @returns {{ok:true, source:'plan'|'generation'|'unlimited', remaining:number}
 *          |{ok:false, remaining:number}}
 */
function pickQuotaBucket(quota, used, key, n) {
  const rawPlan = quota?.[key];
  if (rawPlan === undefined) return { ok: true, source: 'unlimited', remaining: -1 };
  const planLimit = Number(rawPlan);
  if (!Number.isFinite(planLimit) || planLimit === -1) {
    return { ok: true, source: 'unlimited', remaining: -1 };
  }
  const planLeft = planLimit - Number(used?.[key] || 0);
  if (planLeft >= n) return { ok: true, source: 'plan', remaining: planLeft - n };

  // 具体桶不足 → 尝试通用池（加油包）
  const rawGen = quota?.[GENERATION_POOL];
  if (rawGen !== undefined) {
    const genLimit = Number(rawGen);
    if (genLimit === -1) return { ok: true, source: 'generation', remaining: -1 };
    if (Number.isFinite(genLimit)) {
      const genLeft = genLimit - Number(used?.[GENERATION_POOL] || 0);
      if (genLeft >= n) return { ok: true, source: 'generation', remaining: genLeft - n };
    }
  }
  return { ok: false, remaining: Math.max(0, planLeft) };
}

/** 按判定结果把用量记到对应桶上（纯函数） */
function applyQuotaBucket(used, source, key, n) {
  if (source === 'plan') used[key] = Number(used[key] || 0) + n;
  else if (source === 'generation') used[GENERATION_POOL] = Number(used[GENERATION_POOL] || 0) + n;
}

/**
 * 扣减额度（消费侧门禁）。
 *
 * 规则：
 *   · 无权益记录 → 懒创建一条 free，quota=FREE_PLAN_QUOTA、used={}。
 *   · periodEnd 已过期 → 视为订阅失效，回落 free 额度且 used 归零（写回）。
 *   · 具体桶优先，不足时回退到通用池 generation（加油包），见 pickQuotaBucket。
 *   · 剩余不足 → 不扣减，返回 QUOTA_EXCEEDED。
 *
 * 原子性：SQL 用事务 + SELECT ... FOR UPDATE；JSON 回退的 read→write 在 Node
 * 单线程内同步完成，中间不会插入其它请求。
 *
 * @returns {{ok:true, plan, kind, remaining, source:'plan'|'generation'|'unlimited'}
 *          |{ok:false, reason:'QUOTA_EXCEEDED', kind, remaining:0, plan}}
 */
export async function consumeQuota(uid, kind, amount = 1) {
  const key = String(kind || '');
  const n = Math.max(1, Number(amount) || 1);
  if (!uid || !key) {
    return { ok: false, reason: 'INVALID_QUOTA_REQUEST', kind: key, remaining: 0, plan: 'free' };
  }

  if (dbMode === 'sql') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let row = (await client.query('SELECT * FROM entitlements WHERE uid=$1 FOR UPDATE', [String(uid)]))
        .rows[0];
      if (!row) {
        await client.query(
          `INSERT INTO entitlements (uid, plan, period_start, period_end, quota, used, updated_at)
           VALUES ($1,'free',now(),NULL,$2::jsonb,'{}'::jsonb,now())
           ON CONFLICT (uid) DO NOTHING`,
          [String(uid), JSON.stringify(FREE_PLAN_QUOTA)]
        );
        row = (await client.query('SELECT * FROM entitlements WHERE uid=$1 FOR UPDATE', [String(uid)]))
          .rows[0];
      }
      let plan = row.plan;
      let quota = row.quota && typeof row.quota === 'object' ? row.quota : { ...FREE_PLAN_QUOTA };
      let used = row.used && typeof row.used === 'object' ? { ...row.used } : {};
      if (row.period_end && new Date(row.period_end).getTime() < Date.now()) {
        plan = 'free';
        quota = { ...FREE_PLAN_QUOTA };
        used = {};
        await client.query(
          `UPDATE entitlements
             SET plan='free', quota=$2::jsonb, used='{}'::jsonb,
                 period_start=now(), period_end=NULL, updated_at=now()
           WHERE uid=$1`,
          [String(uid), JSON.stringify(FREE_PLAN_QUOTA)]
        );
      }
      const verdict = pickQuotaBucket(quota, used, key, n);
      if (!verdict.ok) {
        await client.query('COMMIT');
        return { ok: false, reason: 'QUOTA_EXCEEDED', kind: key, remaining: verdict.remaining, plan };
      }
      if (verdict.source !== 'unlimited') {
        applyQuotaBucket(used, verdict.source, key, n);
        await client.query('UPDATE entitlements SET used=$2::jsonb, updated_at=now() WHERE uid=$1', [
          String(uid),
          JSON.stringify(used),
        ]);
      }
      await client.query('COMMIT');
      return {
        ok: true,
        plan,
        kind: key,
        remaining: verdict.remaining,
        source: verdict.source,
        unlimited: verdict.source === 'unlimited',
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  const list = readPayJson(ENTITLEMENTS_FILE);
  let idx = list.findIndex((e) => e.uid === String(uid));
  let rec = idx >= 0 ? list[idx] : null;
  if (!rec) {
    rec = {
      uid: String(uid),
      plan: 'free',
      periodStart: new Date().toISOString(),
      periodEnd: null,
      quota: { ...FREE_PLAN_QUOTA },
      used: {},
      updatedAt: new Date().toISOString(),
    };
    list.push(rec);
    idx = list.length - 1;
  }
  if (!rec.quota || typeof rec.quota !== 'object') rec.quota = { ...FREE_PLAN_QUOTA };
  if (!rec.used || typeof rec.used !== 'object') rec.used = {};
  if (rec.periodEnd && new Date(rec.periodEnd).getTime() < Date.now()) {
    rec.plan = 'free';
    rec.quota = { ...FREE_PLAN_QUOTA };
    rec.used = {};
    rec.periodStart = new Date().toISOString();
    rec.periodEnd = null;
  }
  rec.updatedAt = new Date().toISOString();
  const verdict = pickQuotaBucket(rec.quota, rec.used, key, n);
  if (!verdict.ok) {
    writePayJson(ENTITLEMENTS_FILE, list);
    return { ok: false, reason: 'QUOTA_EXCEEDED', kind: key, remaining: verdict.remaining, plan: rec.plan };
  }
  if (verdict.source !== 'unlimited') {
    applyQuotaBucket(rec.used, verdict.source, key, n);
  }
  writePayJson(ENTITLEMENTS_FILE, list);
  return {
    ok: true,
    plan: rec.plan,
    kind: key,
    remaining: verdict.remaining,
    source: verdict.source,
    unlimited: verdict.source === 'unlimited',
  };
}

/**
 * 归还本次预扣的额度（生成失败时调用）。
 *
 * source 必须与 consumeQuota 返回的 source 一致，否则会退错桶：
 *   'plan'       → 退 used[kind]
 *   'generation' → 退 used.generation（加油包通用池）
 *   'unlimited'  → 当初没记 used，无需回滚
 *
 * 目标桶未扣过则直接返回；减到 0 为止，不会变成负数。
 */
export async function refundQuota(uid, kind, amount = 1, source = 'plan') {
  const key = String(kind || '');
  const n = Math.max(1, Number(amount) || 1);
  if (!uid || !key || source === 'unlimited') return;
  const bucket = source === 'generation' ? GENERATION_POOL : key;

  if (dbMode === 'sql') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await client.query('SELECT used FROM entitlements WHERE uid=$1 FOR UPDATE', [String(uid)]))
        .rows[0];
      if (!row) {
        await client.query('COMMIT');
        return;
      }
      const used = row.used && typeof row.used === 'object' ? { ...row.used } : {};
      if (used[bucket] === undefined) {
        await client.query('COMMIT');
        return;
      }
      used[bucket] = Math.max(0, Number(used[bucket] || 0) - n);
      await client.query('UPDATE entitlements SET used=$2::jsonb, updated_at=now() WHERE uid=$1', [
        String(uid),
        JSON.stringify(used),
      ]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return;
  }

  const list = readPayJson(ENTITLEMENTS_FILE);
  const rec = list.find((e) => e.uid === String(uid));
  if (!rec || !rec.used || typeof rec.used !== 'object' || rec.used[bucket] === undefined) return;
  rec.used[bucket] = Math.max(0, Number(rec.used[bucket] || 0) - n);
  rec.updatedAt = new Date().toISOString();
  writePayJson(ENTITLEMENTS_FILE, list);
}

/* ========================================================================== *
 * 管理员后台数据层
 *   合规工单(reports) / 操作审计(audit) / 用户权限(users) /
 *   内容软删除(forum_topics|forum_replies) / 公告(announcements) /
 *   合规资料配置(compliance)
 *
 * 与文件其余部分一致：所有对外函数均为 async；dbMode === 'sql' 走 PostgreSQL，
 * 否则走 .cache/moderation 下的 JSON / JSONL。两种模式返回的对象结构完全一致，
 * 所有 JSON 写入统一 fs.writeFileSync(..., { mode: 0o600 })。
 * ========================================================================== */

/* ------------------------- 通用工具 ------------------------- */

const REPORT_TYPES = ['content', 'copyright', 'minor', 'other'];
const REPORT_TARGET_TYPES = ['topic', 'reply', 'user', 'plan'];
const REPORT_STATUSES = ['pending', 'processing', 'resolved', 'rejected', 'appealed', 'restored'];

/** 紧急举报分类：与 src/ui/reportModal.js 的 URGENT_CATEGORIES 保持一致；type=minor 一律紧急。 */
const URGENT_REPORT_CATEGORIES = new Set([
  '涉违法信息', '淫秽色情', '暴力恐怖', '涉未成年人有害信息',
]);

/**
 * 按分类推导优先级与 SLA 到期时间。
 * 对外承诺：紧急 24 小时内核实，普通 3 个工作日完成初核（跳过周六周日）。
 * 显式传入的 priority / slaDueAt 不会被覆盖，便于后台手工指定。
 */
function reportSla({ type, category } = {}, at = new Date()) {
  const urgent = type === 'minor'
    || URGENT_REPORT_CATEGORIES.has(String(category || '').trim());
  if (urgent) {
    return {
      priority: 'urgent',
      slaDueAt: new Date(at.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    };
  }
  const due = new Date(at);
  let left = 3;
  while (left > 0) {
    due.setUTCDate(due.getUTCDate() + 1);
    const day = due.getUTCDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return { priority: 'normal', slaDueAt: due.toISOString() };
}
const USER_STATUSES = ['active', 'restricted', 'banned'];

/** 生成带前缀的唯一字符串 id（SQL 与 JSON 模式统一使用字符串 id）。 */
function newId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** 深拷贝纯 JSON 数据（审计快照用，避免调用方拿到引用后被后续写入污染）。 */
function deepClone(value) {
  if (value === null || value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

/** 把 pg 的 JSONB（对象或字符串）安全解析成普通对象。 */
function jsonbObject(value) {
  const parsed = parseJsonField(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

/** 安全读取整表 JSON 数组：文件缺失 / 损坏时返回空数组。 */
function readModerationArray(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/** 安全读取单对象 JSON：文件缺失 / 损坏时返回 null。 */
function readModerationObject(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 统一以 0600 写 JSON 文件（目录不存在时自动创建）。 */
function writeModerationFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

/** 页码 / 每页条数归一化（pageSize 上限 100，与 listTopics 一致）。 */
function pageOf(page, pageSize) {
  return {
    page: Math.max(1, Number(page) || 1),
    pageSize: Math.min(100, Math.max(1, Number(pageSize) || 20)),
  };
}

/** 对已排序数组做内存分页。 */
function paginate(items, page, pageSize) {
  const p = pageOf(page, pageSize);
  const start = (p.page - 1) * p.pageSize;
  return {
    total: items.length,
    page: p.page,
    pageSize: p.pageSize,
    items: items.slice(start, start + p.pageSize),
  };
}

/** 按字符串字段降序排序（ISO 时间字符串可直接字典序比较）。 */
function sortDesc(items, key) {
  return items
    .slice()
    .sort((a, b) => String(b?.[key] || '').localeCompare(String(a?.[key] || '')));
}

/** 手机号脱敏：保留前 3 后 4，中间固定 ****；过短号码整体打码。 */
function maskPhone(phone) {
  const s = String(phone || '');
  if (!s) return null;
  if (s.length < 7) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

/** 枚举取值：合法则用，否则回落默认值（不抛错，避免后台脏数据写坏库）。 */
function pickEnum(value, allowed, fallback) {
  const v = String(value || '').trim();
  return allowed.includes(v) ? v : fallback;
}

/** 在 ISO 时间上加整数天（用 UTC 计算，避免夏令时漂移）。 */
function addDays(isoString, days) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + Number(days));
  return d.toISOString();
}

/**
 * 在 ISO 时间上加 N 个工作日：只跳过周六 / 周日。
 * 不识别法定节假日（各地区调休规则每年变化，需外部日历服务才能准确），
 * 因此这是「工作日」的业务近似口径，已与产品侧确认可用。
 */
function addBusinessDays(isoString, days) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return null;
  let remaining = Math.max(0, Number(days) || 0);
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const weekday = d.getUTCDay();
    if (weekday === 0 || weekday === 6) continue; // 周日 / 周六
    remaining -= 1;
  }
  return d.toISOString();
}

/**
 * 举报是否属于 24 小时加急：
 *   · type === 'minor'（涉未成年人）一律加急；
 *   · type === 'copyright' 仅在 category 标注违法时加急；
 *   · 其余类型按 category 命中「违法 / 涉未成年人」关键词加急。
 */
function isUrgentReport(type, category) {
  const t = String(type || '');
  const c = String(category || '').toLowerCase();
  const illegal = /(illegal|unlawful|violation|违法|非法|犯罪|色情|暴恐|恐怖|毒品|赌博|诈骗|违禁)/.test(c);
  const minor = /(minor|未成年|儿童|青少年|少年)/.test(c);
  if (t === 'minor') return true;
  if (t === 'copyright') return illegal;
  return illegal || minor;
}

/**
 * 审计留存期：网络日志类 at+180 天（《网络安全法》第 23 条 ≥6 个月）；
 * 交易 / 订单 / 支付 / 退款 / 权益类 at+1095 天（《电子商务法》第 31 条 ≥3 年）。
 * 仅用于标注到期日，绝不能用它做自动清理 —— 日志与工单全量永久保留。
 */
function auditRetainUntil(action, at) {
  const a = String(action || '').toLowerCase();
  const transactional = /(order|pay|payment|refund|entitlement|交易|订单|支付|退款)/.test(a);
  return addDays(at, transactional ? 1095 : 180);
}

/* ------------------------- 1) 举报 / 投诉工单 ------------------------- */

/** 时间线条目的字段规范化。 */
function normalizeTimelineEntry(entry = {}, fallbackAt = '') {
  const t = entry && typeof entry === 'object' ? entry : {};
  return {
    at: String(t.at || fallbackAt),
    actor: String(t.actor || ''),
    action: String(t.action || ''),
    note: String(t.note || ''),
  };
}

/**
 * 把任意输入补齐成完整工单对象（所有字段必有值）。
 * 读取历史数据时同样调用它，再覆盖原始数据以保留调用方 patch 追加的自定义字段。
 * @param {object} data
 * @param {string} now ISO 时间
 * @returns {object}
 */
function normalizeReport(data = {}, now = new Date().toISOString()) {
  const input = data && typeof data === 'object' ? data : {};
  const snapshot = input.targetSnapshot && typeof input.targetSnapshot === 'object'
    ? input.targetSnapshot
    : {};
  const resolution = input.resolution && typeof input.resolution === 'object'
    ? input.resolution
    : null;
  const appeal = input.appeal && typeof input.appeal === 'object' ? input.appeal : null;
  return {
    id: String(input.id || newId('rp')),
    type: pickEnum(input.type, REPORT_TYPES, 'other'),
    targetType: pickEnum(input.targetType, REPORT_TARGET_TYPES, 'topic'),
    targetId: String(input.targetId || ''),
    // 原文快照：内容被处置 / 作者自删后仍可举证，字段固定四个。
    targetSnapshot: {
      title: String(snapshot.title || ''),
      body: String(snapshot.body || ''),
      username: String(snapshot.username || ''),
      createdAt: String(snapshot.createdAt || ''),
    },
    reporterUid: input.reporterUid == null ? null : String(input.reporterUid),
    contact: String(input.contact || ''),
    // 工单来源：web / api / admin（后台手工录单）等，路由层可据此区分录入渠道。
    source: String(input.source || ''),
    category: String(input.category || ''),
    detail: String(input.detail || ''),
    evidence: Array.isArray(input.evidence)
      ? input.evidence.map((e) => String(e || ''))
      : [],
    status: pickEnum(input.status, REPORT_STATUSES, 'pending'),
    priority: input.priority === 'urgent' ? 'urgent' : 'normal',
    slaDueAt: input.slaDueAt || null,
    // 举报 / 处置 / 申诉记录按 1095 天留存（与处置记录口径一致）。仅标注，不自动清理。
    retainUntil: String(input.retainUntil || addDays(String(input.createdAt || now), 1095) || ''),
    createdAt: String(input.createdAt || now),
    acknowledgedAt: input.acknowledgedAt || null,
    resolvedAt: input.resolvedAt || null,
    assignee: input.assignee == null ? null : String(input.assignee),
    resolution: resolution
      ? {
          action: String(resolution.action || ''),
          note: String(resolution.note || ''),
          basis: String(resolution.basis || ''),
          reportedToAuthority: Boolean(resolution.reportedToAuthority),
          notifyUser: Boolean(resolution.notifyUser),
        }
      : null,
    appeal: appeal
      ? {
          submittedAt: String(appeal.submittedAt || ''),
          reason: String(appeal.reason || ''),
          reviewedAt: appeal.reviewedAt || null,
          result: String(appeal.result || ''),
          reviewNote: String(appeal.reviewNote || ''),
        }
      : null,
    timeline: Array.isArray(input.timeline)
      ? input.timeline.map((t) => normalizeTimelineEntry(t, now))
      : [],
  };
}

/** 从持久化数据还原工单：补默认值，同时保留 patch 追加的自定义字段。 */
function reportFromStorage(stored) {
  const clean = deepClone(stored);
  return { ...normalizeReport(clean), ...clean };
}

/** 浅合并 patch；timeline 特殊处理为「追加」而非覆盖；推进状态时自动补时间戳。 */
function applyReportPatch(current, patch, timeline) {
  const at = new Date().toISOString();
  const next = {
    ...current,
    ...patch,
    id: current.id,
    createdAt: current.createdAt,
  };
  // 进入处理中而尚未确认受理：自动记录受理时间。
  if (next.status === 'processing' && !next.acknowledgedAt) next.acknowledgedAt = at;
  // 办结 / 驳回而尚未记录办结时间：自动记录办结时间。
  if ((next.status === 'resolved' || next.status === 'rejected') && !next.resolvedAt) {
    next.resolvedAt = at;
  }
  if (timeline !== undefined) {
    const additions = Array.isArray(timeline) ? timeline : [timeline];
    next.timeline = [
      ...(Array.isArray(current.timeline) ? current.timeline : []),
      ...additions.map((t) => normalizeTimelineEntry(t, at)),
    ];
  }
  return next;
}

/**
 * 创建举报 / 投诉工单。
 * 自动补 id、createdAt、status='pending' 与 timeline 首条「举报已提交」。
 * @param {object} data
 * @returns {Promise<object>} report
 */
export async function createReport(data = {}) {
  const input = data && typeof data === 'object' ? data : {};
  const now = new Date().toISOString();
  const report = normalizeReport(input, now);
  /* 公开举报入口不传 priority/slaDueAt，这里按分类补上；
   * 后台手工录单若显式指定则以上送值为准。 */
  const derived = reportSla({ type: report.type, category: report.category }, new Date(now));
  if (input.priority !== 'urgent' && input.priority !== 'normal') {
    report.priority = derived.priority;
  }
  if (!input.slaDueAt) report.slaDueAt = derived.slaDueAt;
  report.id = input.id ? String(input.id) : newId('rp');
  report.createdAt = now;
  report.status = 'pending';
  // SLA 自动计算；调用方显式传入 priority / slaDueAt 时以调用方为准（后台手工建单）。
  const urgent = isUrgentReport(report.type, input.category);
  if (input.priority === undefined || input.priority === null || String(input.priority).trim() === '') {
    report.priority = urgent ? 'urgent' : 'normal';
  }
  if (input.slaDueAt === undefined) {
    report.slaDueAt = urgent
      ? addDays(now, 1) // 24 小时
      : addBusinessDays(now, 3); // 3 个工作日（仅跳过周末，不识别法定节假日）
  }
  report.retainUntil = addDays(now, 1095);
  const extraTimeline = Array.isArray(input.timeline) ? deepClone(input.timeline) : [];
  report.timeline = [
    {
      at: now,
      // 后台手工录单可显式传 createdBy 指定操作人；缺省仍为举报人，不污染 reporterUid。
      actor: String(input.createdBy || input.reporterUid || 'anonymous'),
      action: 'created',
      note: '举报已提交',
    },
    ...extraTimeline.map((t) => normalizeTimelineEntry(t, now)),
  ];
  if (dbMode === 'sql') {
    await pool.query(
      `INSERT INTO reports (id, type, status, target_type, created_at, data)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        report.id,
        report.type,
        report.status,
        report.targetType,
        report.createdAt,
        JSON.stringify(report),
      ]
    );
  } else {
    const list = readModerationArray(REPORTS_FILE);
    list.push(report);
    writeModerationFile(REPORTS_FILE, list);
  }
  return report;
}

/**
 * 按 id 取单个工单。
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function getReport(id) {
  const rid = String(id || '');
  if (!rid) return null;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT data FROM reports WHERE id=$1', [rid]);
    return r.rowCount ? reportFromStorage(jsonbObject(r.rows[0].data)) : null;
  }
  const found = readModerationArray(REPORTS_FILE).find((x) => String(x.id) === rid);
  return found ? reportFromStorage(found) : null;
}

/**
 * 工单列表：createdAt DESC，支持 status / type 精确筛选与分页。
 * @param {{status?:string, type?:string, page?:number, pageSize?:number}} opts
 * @returns {Promise<{total:number, page:number, pageSize:number, items:object[]}>}
 */
export async function listReports({ status, type, page = 1, pageSize = 20 } = {}) {
  const p = pageOf(page, pageSize);
  const statusFilter = status ? String(status) : '';
  const typeFilter = type ? String(type) : '';
  if (dbMode === 'sql') {
    const clauses = [];
    const params = [];
    if (statusFilter) {
      params.push(statusFilter);
      clauses.push(`status=$${params.length}`);
    }
    if (typeFilter) {
      params.push(typeFilter);
      clauses.push(`type=$${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const countR = await pool.query(
      `SELECT COUNT(*)::int AS c FROM reports ${where}`,
      params
    );
    const limitAt = params.length + 1;
    const offsetAt = params.length + 2;
    const r = await pool.query(
      `SELECT data FROM reports ${where}
       ORDER BY created_at DESC LIMIT $${limitAt} OFFSET $${offsetAt}`,
      [...params, p.pageSize, (p.page - 1) * p.pageSize]
    );
    return {
      total: countR.rows[0].c,
      page: p.page,
      pageSize: p.pageSize,
      items: r.rows.map((row) => reportFromStorage(jsonbObject(row.data))),
    };
  }
  let all = readModerationArray(REPORTS_FILE).map(reportFromStorage);
  if (statusFilter) all = all.filter((x) => x.status === statusFilter);
  if (typeFilter) all = all.filter((x) => x.type === typeFilter);
  return paginate(sortDesc(all, 'createdAt'), p.page, p.pageSize);
}

/**
 * 更新工单：浅合并 patch；若 patch.timeline 传入则追加到现有 timeline。
 * id / createdAt 不允许被 patch 改写，以免破坏排序与索引。
 * @param {string} id
 * @param {object} patch
 * @returns {Promise<object|null>}
 */
export async function updateReport(id, patch = {}) {
  const rid = String(id || '');
  if (!rid) return null;
  const incoming = patch && typeof patch === 'object' ? deepClone(patch) : {};
  delete incoming.id;
  delete incoming.createdAt;
  const timelineAdditions = incoming.timeline;
  delete incoming.timeline;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT data FROM reports WHERE id=$1', [rid]);
    if (r.rowCount === 0) return null;
    const current = reportFromStorage(jsonbObject(r.rows[0].data));
    const next = applyReportPatch(current, incoming, timelineAdditions);
    await pool.query(
      'UPDATE reports SET type=$2, status=$3, target_type=$4, data=$5 WHERE id=$1',
      [rid, next.type, next.status, next.targetType, JSON.stringify(next)]
    );
    return next;
  }
  const list = readModerationArray(REPORTS_FILE);
  const idx = list.findIndex((x) => String(x.id) === rid);
  if (idx < 0) return null;
  const current = reportFromStorage(list[idx]);
  const next = applyReportPatch(current, incoming, timelineAdditions);
  list[idx] = next;
  writeModerationFile(REPORTS_FILE, list);
  return next;
}

/* ------------------------- 2) 操作审计日志（append-only） ------------------------- */

/** 审计条目字段补齐（所有字段必有值）。 */
function normalizeAudit(entry = {}, now = new Date().toISOString()) {
  const e = entry && typeof entry === 'object' ? entry : {};
  return {
    id: String(e.id || newId('au')),
    at: String(e.at || now),
    actor: String(e.actor || ''),
    action: String(e.action || ''),
    targetType: String(e.targetType || ''),
    targetId: String(e.targetId || ''),
    reason: String(e.reason || ''),
    basis: String(e.basis || ''),
    before: e.before == null ? null : deepClone(e.before),
    after: e.after == null ? null : deepClone(e.after),
    ip: String(e.ip || ''),
    // 双期限留存标注：普通操作 180 天，交易类 1095 天。仅标注，绝不据此清理。
    retainUntil: String(e.retainUntil || auditRetainUntil(e.action, e.at || now) || ''),
  };
}

/**
 * 追加一条审计日志（永不裁剪、永不覆盖）。
 * 《网络安全法》第 23 条网络日志 ≥6 个月；《电子商务法》第 31 条订单/支付/退款 ≥3 年。
 * 因此这里没有任何按行数 / 时间的清理逻辑，retainUntil 只是标注字段。
 * @param {object} entry
 * @returns {Promise<object>} entry（含自动补齐的 id / at / retainUntil）
 */
export async function appendAudit(entry = {}) {
  const at = new Date().toISOString();
  const record = normalizeAudit(entry, at);
  record.id = newId('au');
  record.at = at;
  record.retainUntil = auditRetainUntil(record.action, at);
  if (dbMode === 'sql') {
    await pool.query(
      'INSERT INTO audit_log (id, "at", action, actor, data) VALUES ($1, $2, $3, $4, $5)',
      [record.id, record.at, record.action, record.actor, JSON.stringify(record)]
    );
  } else {
    fs.mkdirSync(MODERATION_DIR, { recursive: true });
    // appendFileSync 只追加，一行一个 JSON 对象；绝不做任何裁剪。
    fs.appendFileSync(AUDIT_FILE, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }
  return record;
}

/**
 * 审计日志列表：at DESC，支持 action 精确筛选与分页（只读，不裁剪）。
 * @param {{action?:string, page?:number, pageSize?:number}} opts
 * @returns {Promise<{total:number, page:number, pageSize:number, items:object[]}>}
 */
export async function listAudit({ action, page = 1, pageSize = 20 } = {}) {
  const p = pageOf(page, pageSize);
  const actionFilter = action ? String(action) : '';
  if (dbMode === 'sql') {
    const where = actionFilter ? 'WHERE action=$1' : '';
    const params = actionFilter ? [actionFilter] : [];
    const countR = await pool.query(
      `SELECT COUNT(*)::int AS c FROM audit_log ${where}`,
      params
    );
    const limitAt = params.length + 1;
    const offsetAt = params.length + 2;
    const r = await pool.query(
      `SELECT data FROM audit_log ${where}
       ORDER BY "at" DESC LIMIT $${limitAt} OFFSET $${offsetAt}`,
      [...params, p.pageSize, (p.page - 1) * p.pageSize]
    );
    return {
      total: countR.rows[0].c,
      page: p.page,
      pageSize: p.pageSize,
      items: r.rows.map((row) => normalizeAudit(jsonbObject(row.data))),
    };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(AUDIT_FILE, 'utf8');
  } catch {
    raw = '';
  }
  let all = raw
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return normalizeAudit(JSON.parse(line));
      } catch {
        return null; // 单行损坏不影响其余日志读取
      }
    })
    .filter((x) => x !== null);
  if (actionFilter) all = all.filter((x) => x.action === actionFilter);
  return paginate(sortDesc(all, 'at'), p.page, p.pageSize);
}

/* ------------------------- 3) 用户与权限 ------------------------- */

/** SQL 行 → 用户对象（不含 salt/pw，snake_case 转 camelCase）。 */
function sqlUserToObject(row) {
  return {
    id: row.id,
    username: row.username || '',
    email: row.email || null,
    phone: row.phone || null,
    createdAt: iso(row.created_at),
    status: row.status || 'active',
    statusUntil: iso(row.status_until) || null,
    statusReason: row.status_reason || null,
    statusUpdatedAt: iso(row.status_updated_at) || null,
    statusUpdatedBy: row.status_updated_by || null,
  };
}

/** 后台可见的用户对象：剔除 salt/pw，手机号脱敏，旧用户状态缺省 active。 */
function adminUserObject(user) {
  return {
    id: user.id,
    username: user.username || '',
    email: user.email || null,
    phone: maskPhone(user.phone),
    createdAt: user.createdAt || null,
    status: USER_STATUSES.includes(user.status) ? user.status : 'active',
    statusUntil: user.statusUntil || null,
    statusReason: user.statusReason || null,
    statusUpdatedAt: user.statusUpdatedAt || null,
    statusUpdatedBy: user.statusUpdatedBy || null,
  };
}

/**
 * 后台用户列表：q 模糊匹配 username / email / phone（按原始值匹配，输出才脱敏）。
 * @param {{q?:string, page?:number, pageSize?:number}} opts
 * @returns {Promise<{total:number, page:number, pageSize:number, items:object[]}>}
 */
export async function listUsersForAdmin({ q, page = 1, pageSize = 20 } = {}) {
  const p = pageOf(page, pageSize);
  const keyword = String(q || '').trim().toLowerCase();
  if (dbMode === 'sql') {
    const params = [];
    let where = '';
    if (keyword) {
      // 转义 LIKE 通配符，避免 q 里的 % / _ 变成全表扫描语义。
      const escaped = keyword.replace(/[\\%_]/g, (c) => `\\${c}`);
      params.push(`%${escaped}%`);
      where = `WHERE username ILIKE $1 ESCAPE '\\' OR email ILIKE $1 ESCAPE '\\' OR phone ILIKE $1 ESCAPE '\\'`;
    }
    const countR = await pool.query(
      `SELECT COUNT(*)::int AS c FROM users ${where}`,
      params
    );
    const limitAt = params.length + 1;
    const offsetAt = params.length + 2;
    const r = await pool.query(
      `SELECT id, username, email, phone, created_at, status, status_until,
              status_reason, status_updated_at, status_updated_by
       FROM users ${where}
       ORDER BY created_at DESC LIMIT $${limitAt} OFFSET $${offsetAt}`,
      [...params, p.pageSize, (p.page - 1) * p.pageSize]
    );
    return {
      total: countR.rows[0].c,
      page: p.page,
      pageSize: p.pageSize,
      items: r.rows.map((row) => adminUserObject(sqlUserToObject(row))),
    };
  }
  let all = readUsersJson();
  if (keyword) {
    all = all.filter((u) =>
      [u.username, u.email, u.phone].some((v) =>
        String(v || '').toLowerCase().includes(keyword)
      )
    );
  }
  const items = all.map(adminUserObject);
  return paginate(sortDesc(items, 'createdAt'), p.page, p.pageSize);
}

/**
 * 设置用户状态（封禁 / 限权 / 恢复）。
 * 旧用户没有状态字段时一律视为 'active'；写入后补齐 5 个状态字段。
 * 返回的用户对象已剔除 salt/pw 且手机号脱敏。
 * @param {string} uid
 * @param {{status:string, until?:string, reason?:string, actor?:string}} opts
 * @returns {Promise<object|null>}
 */
export async function setUserStatus(uid, { status, until, reason, actor } = {}) {
  const id = String(uid || '');
  if (!id) return null;
  const nextStatus = pickEnum(status, USER_STATUSES, '');
  if (!nextStatus) throw new Error('非法的用户状态');
  const statusUntil = until && !Number.isNaN(Date.parse(until))
    ? new Date(until).toISOString()
    : null;
  const statusReason = String(reason || '');
  const statusUpdatedAt = new Date().toISOString();
  const statusUpdatedBy = String(actor || '');
  if (dbMode === 'sql') {
    const r = await pool.query(
      `UPDATE users SET status=$2, status_until=$3, status_reason=$4,
                        status_updated_at=$5, status_updated_by=$6
       WHERE id=$1
       RETURNING id, username, email, phone, created_at, status, status_until,
                 status_reason, status_updated_at, status_updated_by`,
      [id, nextStatus, statusUntil, statusReason, statusUpdatedAt, statusUpdatedBy]
    );
    if (r.rowCount === 0) return null;
    return adminUserObject(sqlUserToObject(r.rows[0]));
  }
  const users = readUsersJson();
  const idx = users.findIndex((u) => String(u.id) === id);
  if (idx < 0) return null;
  users[idx] = {
    ...users[idx],
    status: nextStatus,
    statusUntil,
    statusReason,
    statusUpdatedAt,
    statusUpdatedBy,
  };
  writeUsersJson(users);
  return adminUserObject(users[idx]);
}

/**
 * 发帖门禁用的用户状态查询；用户不存在或没有状态字段时返回 active。
 * 注：statusUntil 的过期判定留给路由层（此处忠实返回存储值，便于审计回查）。
 * @param {string} uid
 * @returns {Promise<{status:string, statusUntil:string|null, statusReason:string|null}>}
 */
export async function adminUserStatus(uid) {
  const fallback = { status: 'active', statusUntil: null, statusReason: null };
  const id = String(uid || '');
  if (!id) return fallback;
  if (dbMode === 'sql') {
    const r = await pool.query(
      'SELECT status, status_until, status_reason FROM users WHERE id=$1',
      [id]
    );
    if (r.rowCount === 0) return fallback;
    const row = r.rows[0];
    return {
      status: USER_STATUSES.includes(row.status) ? row.status : 'active',
      statusUntil: iso(row.status_until) || null,
      statusReason: row.status_reason || null,
    };
  }
  const user = readUsersJson().find((u) => String(u.id) === id);
  if (!user) return fallback;
  return {
    status: USER_STATUSES.includes(user.status) ? user.status : 'active',
    statusUntil: user.statusUntil || null,
    statusReason: user.statusReason || null,
  };
}

/* ------------------------- 4) 内容软删除 / 恢复 ------------------------- */

/** 后台处置元信息规范化（ip 由调用方写入 appendAudit，不落在内容对象上）。 */
function normalizeMeta(meta = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  return {
    actor: String(m.actor || ''),
    reason: String(m.reason || ''),
    basis: String(m.basis || ''),
    ip: String(m.ip || ''),
  };
}

/** 读取一条帖子的完整 SQL 记录（含 moderation 原始 JSONB）。 */
async function fetchTopicRecordSql(id) {
  const r = await pool.query(
    `SELECT t.id, t.uid, t.title, t.body, t.category, t.media, t.location,
            t.reply_count, t.created_at, t.status, t.moderation, u.username
     FROM forum_topics t LEFT JOIN users u ON u.id = t.uid
     WHERE t.id = $1`,
    [id]
  );
  const row = r.rows[0];
  if (!row) return null;
  return { row, topic: topicRowToObject(row), moderation: jsonbObject(row.moderation) };
}

/** 读取一条回复的完整 SQL 记录（含 moderation 原始 JSONB）。 */
async function fetchReplyRecordSql(id) {
  const r = await pool.query(
    `SELECT r.id, r.topic_id, r.uid, r.body, r.location, r.created_at,
            r.status, r.moderation, u.username
     FROM forum_replies r LEFT JOIN users u ON u.id = r.uid
     WHERE r.id = $1`,
    [id]
  );
  const row = r.rows[0];
  if (!row) return null;
  return { row, reply: replyRowToObject(row), moderation: jsonbObject(row.moderation) };
}

/**
 * 隐藏帖子（软删除，保留原文与处置元数据，绝不物理删除）。
 * topic 为处置后的对象，previous 为操作前的完整快照（供 appendAudit 的 before 使用）。
 * @param {number|string} id
 * @param {{actor:string, reason:string, basis:string, ip:string}} meta
 * @returns {Promise<{ok:boolean, topic:object, previous:object}|null>}
 */
export async function adminHideTopic(id, meta = {}) {
  const tid = Number(id);
  if (!tid) return null;
  const m = normalizeMeta(meta);
  const at = new Date().toISOString();
  const hidden = {
    status: 'hidden',
    hiddenAt: at,
    hiddenBy: m.actor,
    hiddenReason: m.reason,
    hiddenBasis: m.basis,
  };
  if (dbMode === 'sql') {
    const rec = await fetchTopicRecordSql(tid);
    if (!rec) return null;
    const previous = deepClone(rec.topic);
    const nextModeration = { ...rec.moderation, ...hidden };
    await pool.query(
      'UPDATE forum_topics SET status=$2, moderation=$3::jsonb WHERE id=$1',
      [tid, 'hidden', JSON.stringify(nextModeration)]
    );
    return { ok: true, topic: { ...previous, ...nextModeration }, previous };
  }
  const topics = readForumTopicsJson();
  const idx = topics.findIndex((t) => Number(t.id) === tid);
  if (idx < 0) return null;
  const user = await findUserById(topics[idx].uid);
  const username = user?.username || '匿名';
  const previous = {
    ...deepClone(topics[idx]),
    status: topics[idx].status || 'visible',
    username,
  };
  topics[idx] = { ...topics[idx], ...hidden };
  writeForumTopicsJson(topics);
  return {
    ok: true,
    topic: { ...deepClone(topics[idx]), username },
    previous,
  };
}

/**
 * 恢复被隐藏的帖子。保留原有 hidden* 字段作为处置留痕，另写 restored* 字段。
 * @param {number|string} id
 * @param {{actor:string, reason:string, basis:string, ip:string}} meta
 * @returns {Promise<{ok:boolean, topic:object, previous:object}|null>}
 */
export async function adminRestoreTopic(id, meta = {}) {
  const tid = Number(id);
  if (!tid) return null;
  const m = normalizeMeta(meta);
  const at = new Date().toISOString();
  const restored = {
    status: 'visible',
    restoredAt: at,
    restoredBy: m.actor,
    restoredReason: m.reason,
    restoredBasis: m.basis,
  };
  if (dbMode === 'sql') {
    const rec = await fetchTopicRecordSql(tid);
    if (!rec) return null;
    const previous = deepClone(rec.topic);
    const nextModeration = { ...rec.moderation, ...restored };
    await pool.query(
      'UPDATE forum_topics SET status=$2, moderation=$3::jsonb WHERE id=$1',
      [tid, 'visible', JSON.stringify(nextModeration)]
    );
    return { ok: true, topic: { ...previous, ...nextModeration }, previous };
  }
  const topics = readForumTopicsJson();
  const idx = topics.findIndex((t) => Number(t.id) === tid);
  if (idx < 0) return null;
  const user = await findUserById(topics[idx].uid);
  const username = user?.username || '匿名';
  const previous = {
    ...deepClone(topics[idx]),
    status: topics[idx].status || 'visible',
    username,
  };
  topics[idx] = { ...topics[idx], ...restored };
  writeForumTopicsJson(topics);
  return {
    ok: true,
    topic: { ...deepClone(topics[idx]), username },
    previous,
  };
}

/**
 * 隐藏回复（软删除）。同步把所属主题的可见 reply_count -1（幂等，重复隐藏不重复减）。
 * 返回对象里 topic 与 reply 指向同一份处置后的回复对象，便于不同调用方取用。
 * @param {number|string} id
 * @param {{actor:string, reason:string, basis:string, ip:string}} meta
 * @returns {Promise<{ok:boolean, topic:object, reply:object, previous:object}|null>}
 */
export async function adminHideReply(id, meta = {}) {
  const rid = Number(id);
  if (!rid) return null;
  const m = normalizeMeta(meta);
  const at = new Date().toISOString();
  const hidden = {
    status: 'hidden',
    hiddenAt: at,
    hiddenBy: m.actor,
    hiddenReason: m.reason,
    hiddenBasis: m.basis,
  };
  if (dbMode === 'sql') {
    const rec = await fetchReplyRecordSql(rid);
    if (!rec) return null;
    const previous = deepClone(rec.reply);
    const nextModeration = { ...rec.moderation, ...hidden };
    await pool.query(
      'UPDATE forum_replies SET status=$2, moderation=$3::jsonb WHERE id=$1',
      [rid, 'hidden', JSON.stringify(nextModeration)]
    );
    if (previous.status !== 'hidden' && Number(rec.row.topic_id)) {
      await pool.query(
        'UPDATE forum_topics SET reply_count = GREATEST(0, reply_count - 1) WHERE id=$1',
        [Number(rec.row.topic_id)]
      );
    }
    const next = { ...previous, ...nextModeration };
    return { ok: true, topic: next, reply: next, previous };
  }
  const replies = readForumRepliesJson();
  const idx = replies.findIndex((r) => Number(r.id) === rid);
  if (idx < 0) return null;
  const user = await findUserById(replies[idx].uid);
  const username = user?.username || '匿名';
  const previous = {
    ...deepClone(replies[idx]),
    status: replies[idx].status || 'visible',
    username,
  };
  replies[idx] = { ...replies[idx], ...hidden };
  writeForumRepliesJson(replies);
  if (previous.status !== 'hidden') {
    const topics = readForumTopicsJson();
    const topic = topics.find((t) => Number(t.id) === Number(replies[idx].topicId));
    if (topic) {
      topic.replyCount = Math.max(0, (topic.replyCount || 0) - 1);
      writeForumTopicsJson(topics);
    }
  }
  const next = { ...deepClone(replies[idx]), username };
  return { ok: true, topic: next, reply: next, previous };
}

/**
 * 恢复被隐藏的回复（仅在之前确实处于 hidden 时把 reply_count +1）。
 * @param {number|string} id
 * @param {{actor:string, reason:string, basis:string, ip:string}} meta
 * @returns {Promise<{ok:boolean, topic:object, reply:object, previous:object}|null>}
 */
export async function adminRestoreReply(id, meta = {}) {
  const rid = Number(id);
  if (!rid) return null;
  const m = normalizeMeta(meta);
  const at = new Date().toISOString();
  const restored = {
    status: 'visible',
    restoredAt: at,
    restoredBy: m.actor,
    restoredReason: m.reason,
    restoredBasis: m.basis,
  };
  if (dbMode === 'sql') {
    const rec = await fetchReplyRecordSql(rid);
    if (!rec) return null;
    const previous = deepClone(rec.reply);
    const nextModeration = { ...rec.moderation, ...restored };
    await pool.query(
      'UPDATE forum_replies SET status=$2, moderation=$3::jsonb WHERE id=$1',
      [rid, 'visible', JSON.stringify(nextModeration)]
    );
    if (previous.status === 'hidden' && Number(rec.row.topic_id)) {
      await pool.query(
        'UPDATE forum_topics SET reply_count = reply_count + 1 WHERE id=$1',
        [Number(rec.row.topic_id)]
      );
    }
    const next = { ...previous, ...nextModeration };
    return { ok: true, topic: next, reply: next, previous };
  }
  const replies = readForumRepliesJson();
  const idx = replies.findIndex((r) => Number(r.id) === rid);
  if (idx < 0) return null;
  const user = await findUserById(replies[idx].uid);
  const username = user?.username || '匿名';
  const previous = {
    ...deepClone(replies[idx]),
    status: replies[idx].status || 'visible',
    username,
  };
  const wasHidden = previous.status === 'hidden';
  replies[idx] = { ...replies[idx], ...restored };
  writeForumRepliesJson(replies);
  if (wasHidden) {
    const topics = readForumTopicsJson();
    const topic = topics.find((t) => Number(t.id) === Number(replies[idx].topicId));
    if (topic) {
      topic.replyCount = (topic.replyCount || 0) + 1;
      writeForumTopicsJson(topics);
    }
  }
  const next = { ...deepClone(replies[idx]), username };
  return { ok: true, topic: next, reply: next, previous };
}

/* ------------------------- 5) 公告 -------------------------
 * 现有 news 记录只有 id/title/summary/body/category/cover/source/media/publishedAt，
 * 没有 type / author / createdAt，且 news.json 由 newsBot 自动写入（约 180KB），
 * 把公告混进去会污染公共资讯流。按契约允许的备选方案，使用独立的轻量
 * announcements.json（SQL 模式为 announcements 表），函数名与返回结构不变。
 */

/** 公告对象规范化，强制 type='announcement'。 */
function normalizeAnnouncement(a = {}) {
  const item = a && typeof a === 'object' ? a : {};
  return {
    id: String(item.id || newId('an')),
    title: String(item.title || ''),
    body: String(item.body || ''),
    author: String(item.author || ''),
    type: 'announcement',
    createdAt: String(item.createdAt || new Date().toISOString()),
  };
}

/**
 * 公告列表（createdAt DESC）。
 * @returns {Promise<object[]>}
 */
export async function listAnnouncements() {
  if (dbMode === 'sql') {
    const r = await pool.query(
      'SELECT id, title, body, author, created_at FROM announcements ORDER BY created_at DESC'
    );
    return r.rows.map((row) =>
      normalizeAnnouncement({
        id: row.id,
        title: row.title,
        body: row.body,
        author: row.author,
        createdAt: iso(row.created_at),
      })
    );
  }
  return sortDesc(
    readModerationArray(ANNOUNCEMENTS_FILE).map(normalizeAnnouncement),
    'createdAt'
  );
}

/**
 * 发布公告。
 * @param {{title:string, body?:string, author?:string}} record
 * @returns {Promise<object>} { id, title, body, author, type, createdAt }
 */
export async function createAnnouncement({ title, body, author } = {}) {
  const cleanTitle = String(title || '').trim();
  const cleanBody = String(body || '').trim();
  const cleanAuthor = String(author || '').trim();
  if (!cleanTitle) throw new Error('公告标题不能为空');
  const item = normalizeAnnouncement({
    title: cleanTitle,
    body: cleanBody,
    author: cleanAuthor,
  });
  if (dbMode === 'sql') {
    await pool.query(
      `INSERT INTO announcements (id, title, body, author, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [item.id, item.title, item.body, item.author, item.createdAt]
    );
  } else {
    const list = readModerationArray(ANNOUNCEMENTS_FILE);
    list.push(item);
    writeModerationFile(ANNOUNCEMENTS_FILE, list);
  }
  return item;
}

/* ------------------------- 6) 合规资料配置 ------------------------- */

/**
 * 内置默认配置（主体已核实的真实公示信息）。
 * ⚠️ 刻意不包含：ICP 经营许可证、文网文、视听许可证、算法备案号、
 *    生成式 AI 上线编号、400 电话、第三方认证徽章 —— 主体没有这些资质，
 *    虚假公示会带来法律风险，任何时候都不要往这里加。
 */
export const DEFAULT_COMPLIANCE_CONFIG = Object.freeze({
  operatorName: '衡水玉桐进出口贸易有限公司',
  creditCode: '91131125MACUQD660J',
  address: '河北省衡水市安平县',
  icp: '冀ICP备2026051099号-1',
  icpUrl: 'https://beian.miit.gov.cn',
  police: '冀公网安备13112502001111号',
  policeUrl: 'https://beian.mps.gov.cn/#/query/webSearch?code=13112502001111',
  emails: Object.freeze({
    support: 'support@inspire-car.com',
    legal: 'legal@inspire-car.com',
    privacy: 'privacy@inspire-car.com',
  }),
  reportHotline: '12377',
  reportHotlineUrl: 'https://www.12377.cn/',
  copyrightYear: '2026',
  lastReviewedAt: null,
});

/**
 * 读取合规配置：首次调用（无落库数据）返回内置默认配置。
 * 与已存配置做浅合并，emails 单独做二级合并，保证新增默认字段对旧配置可见。
 * @returns {Promise<object>}
 */
export async function getComplianceConfig() {
  let stored = null;
  if (dbMode === 'sql') {
    const r = await pool.query('SELECT data FROM compliance_config WHERE id=1');
    stored = r.rowCount ? jsonbObject(r.rows[0].data) : null;
  } else {
    stored = readModerationObject(COMPLIANCE_FILE);
  }
  const base = deepClone(DEFAULT_COMPLIANCE_CONFIG);
  if (!stored) return base;
  return {
    ...base,
    ...stored,
    emails: {
      ...base.emails,
      ...(stored.emails && typeof stored.emails === 'object' ? stored.emails : {}),
    },
  };
}

/**
 * 更新合规配置（浅合并 patch，emails 二级合并），返回合并后的完整对象。
 * @param {object} patch
 * @returns {Promise<object>}
 */
export async function setComplianceConfig(patch = {}) {
  const incoming = patch && typeof patch === 'object' ? deepClone(patch) : {};
  const current = await getComplianceConfig();
  const merged = {
    ...current,
    ...incoming,
    emails: {
      ...(current.emails || {}),
      ...(incoming.emails && typeof incoming.emails === 'object' ? incoming.emails : {}),
    },
  };
  if (dbMode === 'sql') {
    await pool.query(
      `INSERT INTO compliance_config (id, data, updated_at)
       VALUES (1, $1::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [JSON.stringify(merged)]
    );
  } else {
    writeModerationFile(COMPLIANCE_FILE, merged);
  }
  return merged;
}
