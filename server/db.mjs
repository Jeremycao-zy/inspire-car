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
 * 论坛主题列表（按 created_at DESC），附带作者用户名。
 * @param {{category?:string, page?:number, pageSize?:number}} opts
 * @returns {Promise<{total:number, page:number, pageSize:number, topics:object[]}>}
 */
export async function listTopics({ category, page = 1, pageSize = 20 } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  if (dbMode === 'sql') {
    const where = category ? 'WHERE t.category=$1' : '';
    const params = category ? [String(category)] : [];
    const countR = await pool.query(
      `SELECT COUNT(*)::int AS c FROM forum_topics t ${where}`,
      params
    );
    const total = countR.rows[0].c;
    const offset = (safePage - 1) * safeSize;
    const rows = await pool.query(
      `SELECT t.id, t.uid, t.title, t.body, t.category, t.media, t.location, t.reply_count, t.created_at, u.username
       FROM forum_topics t LEFT JOIN users u ON u.id = t.uid
       ${where}
       ORDER BY t.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, safeSize, offset]
    );
    const topics = rows.rows.map((r) => ({
      id: Number(r.id),
      uid: r.uid,
      username: r.username || '匿名',
      title: r.title,
      body: r.body,
      category: r.category,
      media: parseJsonField(r.media),
      location: parseJsonField(r.location),
      replyCount: Number(r.reply_count || 0),
      createdAt: iso(r.created_at),
    }));
    return { total, page: safePage, pageSize: safeSize, topics };
  }
  // JSON 模式
  const all = readForumTopicsJson();
  const filtered = category ? all.filter((t) => t.category === category) : all;
  const sorted = filtered
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const total = sorted.length;
  const start = (safePage - 1) * safeSize;
  const topics = await Promise.all(
    sorted.slice(start, start + safeSize).map(async (t) => {
      const user = await findUserById(t.uid);
      return { ...t, username: user?.username || '匿名' };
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
  return { ...topic, username: user?.username || '匿名' };
}

/**
 * 取单个主题详情 + 其下所有回复（按 created_at ASC）。
 * @param {number|string} id
 * @returns {Promise<object|null>}
 */
export async function getTopic(id) {
  id = Number(id);
  if (!id) return null;
  if (dbMode === 'sql') {
    const tr = await pool.query(
      `SELECT t.id, t.uid, t.title, t.body, t.category, t.media, t.location, t.reply_count, t.created_at, u.username
       FROM forum_topics t LEFT JOIN users u ON u.id = t.uid
       WHERE t.id=$1`,
      [id]
    );
    const trow = tr.rows[0];
    if (!trow) return null;
    const rr = await pool.query(
      `SELECT r.id, r.topic_id, r.uid, r.body, r.location, r.created_at, u.username
       FROM forum_replies r LEFT JOIN users u ON u.id = r.uid
       WHERE r.topic_id=$1 ORDER BY r.created_at ASC`,
      [id]
    );
    const replies = rr.rows.map((r) => ({
      id: Number(r.id),
      topicId: Number(r.topic_id),
      uid: r.uid,
      username: r.username || '匿名',
      body: r.body,
      location: parseJsonField(r.location),
      createdAt: iso(r.created_at),
    }));
    return {
      id: Number(trow.id),
      uid: trow.uid,
      username: trow.username || '匿名',
      title: trow.title,
      body: trow.body,
      category: trow.category,
      media: parseJsonField(trow.media),
      location: parseJsonField(trow.location),
      replyCount: Number(trow.reply_count || 0),
      createdAt: iso(trow.created_at),
      replies,
    };
  }
  const topics = readForumTopicsJson();
  const raw = topics.find((t) => Number(t.id) === id);
  if (!raw) return null;
  const user = await findUserById(raw.uid);
  const repliesRaw = readForumRepliesJson()
    .filter((r) => Number(r.topicId) === id)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const replies = await Promise.all(
    repliesRaw.map(async (r) => {
      const ru = await findUserById(r.uid);
      return {
        id: r.id,
        topicId: r.topicId,
        uid: r.uid,
        username: ru?.username || '匿名',
        body: r.body,
        location: r.location || null,
        createdAt: r.createdAt,
      };
    })
  );
  return {
    id: raw.id,
    uid: raw.uid,
    username: user?.username || '匿名',
    title: raw.title,
    body: raw.body,
    category: raw.category,
    media: raw.media,
    location: raw.location,
    replyCount: raw.replyCount || 0,
    createdAt: raw.createdAt,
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
  return { ...reply, username: user?.username || '匿名' };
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
