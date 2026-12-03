/**
 * server/adminAccounts.mjs — 管理员账号与 RBAC 数据层
 *
 * 背景：原后台只有一个共享 ADMIN_TOKEN，登录时 operator 可任意填写，
 *       审计日志无法定位真实操作人。本模块把「谁在操作」变成可验证的身份。
 *
 * 存储：.cache/moderation/admin-accounts.json（与 db.mjs 的 MODERATION_DIR 一致）。
 *       · 目录递归创建；写入统一 fs.writeFileSync(..., { mode: 0o600 })；
 *       · 文件损坏按空数组处理并 console.warn，绝不抛异常拖垮后台登录；
 *       · 所有函数同步执行，Node 单线程下 read→write 不会被打断，天然串行，
 *         因此不会出现并发写导致丢更新。
 *
 * 密码：与 server/auth.mjs 完全一致 —— scryptSync(password, salt, 64).toString('hex')，
 *       salt = randomBytes(16).toString('hex')；校验走 timingSafeEqual。
 *       对外返回的一切账号对象都必须经过 safeAccount（剔除 salt / pw）。
 *
 * 零新增 npm 依赖：只使用 Node 内置模块。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
export const MODERATION_DIR = path.join(ROOT, '.cache', 'moderation');
export const ADMIN_ACCOUNTS_FILE = path.join(MODERATION_DIR, 'admin-accounts.json');

/** 角色白名单。 */
export const ROLES = ['owner', 'admin', 'moderator'];

/** 权限点白名单。 */
export const CAPABILITIES = ['accounts', 'users', 'compliance', 'announcements', 'moderate', 'audit'];

/** 账号状态白名单。 */
const STATUSES = ['active', 'disabled'];

/**
 * 用户名不存在时的等价 scrypt 计算常量，用于抹平「用户不存在」与
 * 「密码错误」两条路径的耗时差，防止时序侧信道枚举管理员用户名。
 */
const DUMMY_SALT = crypto.randomBytes(16).toString('hex');
const DUMMY_PW = crypto.scryptSync('timing-equalizer-dummy-password', DUMMY_SALT, 64).toString('hex');

/** 确保存储目录存在。 */
function ensureDir() {
  fs.mkdirSync(MODERATION_DIR, { recursive: true });
}

/**
 * 读取全部账号。文件不存在属正常（首次部署）；文件损坏则告警并按空数组处理。
 * @returns {object[]}
 */
function readAccounts() {
  if (!fs.existsSync(ADMIN_ACCOUNTS_FILE)) return [];
  try {
    const value = JSON.parse(fs.readFileSync(ADMIN_ACCOUNTS_FILE, 'utf8'));
    return Array.isArray(value) ? value : [];
  } catch (e) {
    console.warn('[adminAccounts] 账号文件损坏，已按空数组处理（请尽快从备份恢复）：', e?.message || e);
    return [];
  }
}

/**
 * 整表写回，写后强制 0600（防止历史文件权限偏松）。
 * @param {object[]} list
 */
function writeAccounts(list) {
  ensureDir();
  fs.writeFileSync(ADMIN_ACCOUNTS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(ADMIN_ACCOUNTS_FILE, 0o600);
  } catch {
    /* chmod 失败不阻断写入，文件系统不支持时 mode 参数已生效 */
  }
}

/** 密码哈希，参数与 auth.mjs 完全一致。 */
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

/**
 * 恒定时间校验密码。
 * @returns {boolean}
 */
function verifyPassword(password, salt, expectedHex) {
  try {
    const actual = Buffer.from(hashPassword(password, salt), 'hex');
    const expected = Buffer.from(String(expectedHex || ''), 'hex');
    if (actual.length !== expected.length || actual.length === 0) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * 角色权限矩阵：
 *   owner      全部权限；
 *   admin      除 accounts（账号管理）外全部；
 *   moderator  仅 moderate（内容处置）与 audit（审计查看）。
 * @param {string} role
 * @param {string} capability
 * @returns {boolean}
 */
export function roleCan(role, capability) {
  if (!CAPABILITIES.includes(capability)) return false;
  if (role === 'owner') return true;
  if (role === 'admin') return capability !== 'accounts';
  if (role === 'moderator') return capability === 'moderate' || capability === 'audit';
  return false;
}

/**
 * 去掉 salt / pw 返回新对象（不修改原对象）。
 * @param {object|null} account
 * @returns {object|null}
 */
export function safeAccount(account) {
  if (!account || typeof account !== 'object') return null;
  const { salt, pw, ...rest } = account;
  return { ...rest };
}

/**
 * 账号列表，按 createdAt 升序（先创建的排前面）。
 * @returns {{total:number, items:object[]}}
 */
export function listAdminAccounts() {
  const items = readAccounts()
    .slice()
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .map(safeAccount);
  return { total: items.length, items };
}

/**
 * 按 id 取完整账号（含 salt / pw，仅供内部校验，禁止直接返回给前端）。
 * @param {string} id
 * @returns {object|null}
 */
export function getAdminAccountById(id) {
  const key = String(id || '');
  if (!key) return null;
  return readAccounts().find((a) => String(a.id) === key) || null;
}

/**
 * 按用户名取完整账号（大小写不敏感，仅供内部登录校验）。
 * @param {string} username
 * @returns {object|null}
 */
export function getAdminAccountByUsername(username) {
  const lower = String(username || '').trim().toLowerCase();
  if (!lower) return null;
  return readAccounts().find((a) => String(a.username || '').toLowerCase() === lower) || null;
}

/**
 * 登录校验。用户名不存在时仍做一次等价 scrypt，避免时序侧信道。
 * @param {string} username
 * @param {string} password
 * @returns {{ok:boolean, account:object|null, reason:string}}
 *          reason ∈ ok / not_found / bad_password / disabled / bad_input
 */
export function verifyAdminLogin(username, password) {
  const u = String(username || '').trim();
  const p = String(password || '');
  if (!u || !p) return { ok: false, account: null, reason: 'bad_input' };

  const account = getAdminAccountByUsername(u);
  if (!account) {
    verifyPassword(p, DUMMY_SALT, DUMMY_PW); // 等价计算，不关心结果
    return { ok: false, account: null, reason: 'not_found' };
  }
  if (!verifyPassword(p, account.salt, account.pw)) {
    return { ok: false, account: null, reason: 'bad_password' };
  }
  if (account.status !== 'active') {
    return { ok: false, account: null, reason: 'disabled' };
  }
  return { ok: true, account: safeAccount(account), reason: 'ok' };
}

/**
 * 新建管理员账号。
 * @param {{username:string, password:string, displayName?:string, role?:string, createdBy?:string}} input
 * @returns {object} safeAccount
 */
export function createAdminAccount({ username, password, displayName, role, createdBy } = {}) {
  const u = String(username || '').trim();
  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(u)) {
    throw new Error('管理员用户名需为 3-32 位字母、数字、下划线或连字符');
  }
  const p = String(password || '');
  if (p.length < 8) throw new Error('管理员密码至少 8 位');

  const r = String(role || 'admin').trim();
  if (!ROLES.includes(r)) throw new Error('非法的管理员角色');

  const list = readAccounts();
  if (list.some((a) => String(a.username || '').toLowerCase() === u.toLowerCase())) {
    throw new Error('管理员用户名已存在');
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const account = {
    id: `adm-${crypto.randomUUID()}`,
    username: u,
    displayName: String(displayName || '').trim() || u,
    role: r,
    status: 'active',
    salt,
    pw: hashPassword(p, salt),
    createdAt: new Date().toISOString(),
    lastLoginAt: null,
    createdBy: String(createdBy || '').trim(),
  };
  list.push(account);
  writeAccounts(list);
  return safeAccount(account);
}

/**
 * 修改管理员账号：只允许改 displayName / role / status，用户名不可改。
 * 保护规则：不能降级或禁用「最后一个启用中的 owner」，避免后台失去管理入口。
 * @param {string} id
 * @param {{displayName?:string, role?:string, status?:string}} patch
 * @param {string} actor 操作人 id（预留给路由层写审计，本模块不额外存字段）
 * @returns {object} safeAccount
 */
export function updateAdminAccount(id, patch = {}, actor = '') {
  const list = readAccounts();
  const idx = list.findIndex((a) => String(a.id) === String(id || ''));
  if (idx < 0) throw new Error('管理员账号不存在');
  const input = patch && typeof patch === 'object' ? patch : {};
  if (input.username !== undefined) throw new Error('管理员用户名不可修改');

  const current = list[idx];
  const next = { ...current };
  if (input.displayName !== undefined) {
    next.displayName = String(input.displayName || '').trim() || current.displayName;
  }
  if (input.role !== undefined) {
    const r = String(input.role || '').trim();
    if (!ROLES.includes(r)) throw new Error('非法的管理员角色');
    next.role = r;
  }
  if (input.status !== undefined) {
    const s = String(input.status || '').trim();
    if (!STATUSES.includes(s)) throw new Error('非法的管理员状态');
    next.status = s;
  }

  const activeOwners = list.filter((a) => a.role === 'owner' && a.status === 'active').length;
  const isLastActiveOwner =
    current.role === 'owner' && current.status === 'active' && activeOwners <= 1;
  if (isLastActiveOwner && (next.role !== 'owner' || next.status !== 'active')) {
    throw new Error('不能降级或禁用最后一个启用中的 owner 管理员');
  }

  list[idx] = next;
  writeAccounts(list);
  void actor;
  return safeAccount(next);
}

/**
 * 重置密码：换全新 salt 后重算哈希，旧密码立即失效。
 * @param {string} id
 * @param {string} password
 * @param {string} actor 操作人 id（预留给路由层写审计）
 * @returns {object} safeAccount
 */
export function resetAdminPassword(id, password, actor = '') {
  const p = String(password || '');
  if (p.length < 8) throw new Error('管理员密码至少 8 位');
  const list = readAccounts();
  const idx = list.findIndex((a) => String(a.id) === String(id || ''));
  if (idx < 0) throw new Error('管理员账号不存在');
  const salt = crypto.randomBytes(16).toString('hex');
  list[idx] = { ...list[idx], salt, pw: hashPassword(p, salt) };
  writeAccounts(list);
  void actor;
  return safeAccount(list[idx]);
}

/**
 * 删除管理员账号。保护规则：不能删除最后一个 owner（含 disabled 的），
 * 避免出现「所有 owner 都被删掉、无人可再创建 owner」的死局。
 * @param {string} id
 * @param {string} actor 操作人 id（预留给路由层写审计）
 * @returns {{ok:true}}
 */
export function deleteAdminAccount(id, actor = '') {
  const list = readAccounts();
  const idx = list.findIndex((a) => String(a.id) === String(id || ''));
  if (idx < 0) throw new Error('管理员账号不存在');
  const target = list[idx];
  if (target.role === 'owner' && list.filter((a) => a.role === 'owner').length <= 1) {
    throw new Error('不能删除最后一个 owner 管理员');
  }
  list.splice(idx, 1);
  writeAccounts(list);
  void actor;
  return { ok: true };
}

/**
 * 记录一次成功登录时间（账号不存在时静默忽略）。
 * @param {string} id
 * @returns {void}
 */
export function touchAdminLogin(id) {
  const list = readAccounts();
  const idx = list.findIndex((a) => String(a.id) === String(id || ''));
  if (idx < 0) return;
  list[idx] = { ...list[idx], lastLoginAt: new Date().toISOString() };
  writeAccounts(list);
}

export default {
  ROLES,
  CAPABILITIES,
  roleCan,
  safeAccount,
  listAdminAccounts,
  getAdminAccountById,
  getAdminAccountByUsername,
  verifyAdminLogin,
  createAdminAccount,
  updateAdminAccount,
  resetAdminPassword,
  deleteAdminAccount,
  touchAdminLogin,
};
