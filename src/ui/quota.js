/**
 * quota.js — 会员权益 / 剩余额度展示与超额引导
 *
 * 三件事：
 *   · 缓存 GET /api/me/entitlement 的结果，供订阅按钮与生成面板展示剩余次数
 *   · showQuotaExceeded：额度用尽时弹轻量提示层（不打开整个定价弹窗），主按钮跳订阅
 *   · guardQuotaError：识别后端 AUTH_REQUIRED / QUOTA_EXCEEDED，命中即提示并返回 true
 *
 * 降级原则：接口不可用（未登录 / 后端在改）时不显示次数、不报错、不打断主流程。
 */

import './quota.css';
import { getEntitlement } from '../api/pay.js';
import { isLoggedIn } from '../auth.js';
import { showAuthOverlay } from './auth.js';
import { openPricingModal } from './subscribe.js';

const KIND_LABEL = {
  car: '整车生成',
  wheel: '轮毂生成',
  recognize: '车型识别',
  bang: '车身拆解',
  plans: '方案保存',
};

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function')
      node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null && v !== false)
      node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

/* ------------------------- 权益缓存 ------------------------- */

let cache = null;
let inflight = null;
const listeners = new Set();

/** 最近一次成功拉到的 entitlement（未登录 / 拉取失败为 null） */
export function getCachedEntitlement() {
  return cache;
}

/**
 * 订阅权益变化。注册即回调一次当前缓存。
 * @param {(entitlement:object|null)=>void} fn
 * @returns {()=>void} 取消订阅
 */
export function onQuotaChange(fn) {
  listeners.add(fn);
  try {
    fn(cache);
  } catch (e) {
    console.warn('[quota] 监听器异常（已忽略）', e?.message || e);
  }
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of listeners) {
    try {
      fn(cache);
    } catch (e) {
      console.warn('[quota] 监听器异常（已忽略）', e?.message || e);
    }
  }
}

function setCache(entitlement) {
  cache = entitlement || null;
  emit();
}

/** 拉取当前权益：未登录直接清空缓存；失败保留旧值、不抛错 */
export async function refreshQuota() {
  if (!isLoggedIn()) {
    setCache(null);
    return null;
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const data = await getEntitlement();
      setCache(data?.entitlement || null);
      return cache;
    } catch {
      return cache;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * 剩余次数文案。
 * @param {'car'|'wheel'|'recognize'|'bang'|'plans'} kind
 * @returns {string} 空字符串表示无数据（未登录 / 接口不可用）→ UI 不显示
 */
export function remainingText(kind) {
  if (!cache) return '';
  const remaining = cache.remaining?.[kind];
  if (remaining == null) return '';
  const total = cache.quota?.[kind];
  if (remaining === -1 || total === -1) return '不限次';
  // total=0 = 这个套餐本身就不含该项（如免费版轮毂、所有档位 BANG）。
  // 不能显示「本月剩余 0 次」或「0/0」——用户会误以为是额度用完了/页面出 bug。
  if (total === 0) return cache.plan === 'free' ? '免费版不含此额度' : '当前方案不含此额度';
  // 有额度但已经用光：这里的「已用完」才是真的可以靠升级/加油包解决
  if (remaining === 0) return '本月已用完';
  if (total > 0) return `本月剩余 ${remaining}/${total} 次`;
  return `本月剩余 ${remaining} 次`;
}

/** 单类剩余次数原始值（-1 = 不限，null = 无数据） */
export function remainingOf(kind) {
  if (!cache) return null;
  const r = cache.remaining?.[kind];
  return r == null ? null : Number(r);
}

/** 加油包通用池剩余（可选键；null = 无数据或没有加油包额度） */
export function poolRemaining() {
  if (!cache) return null;
  const p = cache.remaining?.generation;
  return p == null ? null : Number(p);
}

/**
 * 加油包通用池文案（可选键 remaining.generation）。
 * 通用池在该功能桶用尽后自动抵扣，任意生成功能（含 BANG 拆解）都能用。
 * @returns {string} 没有加油包额度时返回空字符串 → UI 不显示
 */
export function poolText() {
  if (!cache) return '';
  const pool = cache.remaining?.generation;
  if (pool == null || pool === 0) return '';
  if (pool === -1) return '加油包不限次';
  return `加油包剩余 ${pool} 次（可抵扣任意功能）`;
}

/* ------------------------- 轻量 toast ------------------------- */

function toast(message) {
  let node = document.getElementById('quota-toast');
  if (!node) {
    node = el('div', { id: 'quota-toast' });
    document.body.appendChild(node);
  }
  node.textContent = message;
  node.classList.add('on');
  clearTimeout(node._timer);
  node._timer = setTimeout(() => node.classList.remove('on'), 3200);
}

/* ------------------------- 超额提示层 ------------------------- */

let activeOverlay = null;

/**
 * 通用轻量提示层（不是定价弹窗）。
 * 主按钮「升级方案」→ 打开订阅弹窗；次按钮「知道了」→ 关闭。
 */
function showLimitCard({ eyebrow = '额度提醒', title, desc }) {
  if (activeOverlay) return;

  const card = el(
    'div',
    { class: 'quota-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    el('div', { class: 'quota-card__eyebrow' }, eyebrow),
    el('h3', { class: 'quota-card__title' }, title),
    el('p', { class: 'quota-card__desc' }, desc),
    el(
      'div',
      { class: 'quota-card__actions' },
      el(
        'button',
        {
          class: 'quota-btn primary',
          type: 'button',
          onClick: () => {
            close();
            openPricingModal();
          },
        },
        '升级方案'
      ),
      el('button', { class: 'quota-btn ghost', type: 'button', onClick: () => close() }, '知道了')
    )
  );

  const overlay = el('div', { class: 'quota-overlay' }, card);
  activeOverlay = overlay;

  function onKey(e) {
    if (e.key === 'Escape') close();
  }

  function close() {
    if (!activeOverlay) return;
    document.removeEventListener('keydown', onKey);
    overlay.classList.remove('on');
    setTimeout(() => overlay.remove(), 200);
    activeOverlay = null;
  }

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('on'));
}

/**
 * 生成额度用尽。
 *
 * 正文固定用前端文案：后端 message 往往是「本月该功能次数已用完，升级方案可继续使用」，
 * 直接上屏会和标题（本月 X 次数已用完）重复。后端原文只记日志，不做展示。
 * @param {{kind?:string, message?:string}} o
 */
export function showQuotaExceeded({ kind = 'car', message } = {}) {
  const label = KIND_LABEL[kind] || '生成';
  if (message) console.info('[quota] 额度用尽：', label, message);
  showLimitCard({
    eyebrow: '额度提醒',
    title: `本月${label}次数已用完`,
    desc: '升级订阅可获得更多次数，也可以购买加油包单独补充。',
  });
}

/**
 * 保存方案数量超限（后端 PLAN_LIMIT_REACHED）。
 * 用户以为方案已同步云端、换设备却消失，所以这条必须让用户看见。
 * @param {{limit?:number, used?:number, plan?:string, message?:string}} o
 */
export function showPlanLimitReached({ limit, used, plan, message } = {}) {
  const PLAN_LABEL = { free: '免费版', hobby: '改装爱好者', pro: '改装工作室' };
  const planName = PLAN_LABEL[plan] || '当前方案';
  const quotaHint =
    Number(limit) > 0 ? `${planName}最多保存 ${limit} 个方案` : `${planName}的方案数量已达上限`;
  showLimitCard({
    eyebrow: '方案上限',
    title: '方案数量已达上限',
    desc:
      message ||
      `${quotaHint}（已保存 ${used ?? limit ?? 1} 个）。删除旧方案，或升级订阅后可保存更多。`,
  });
}

/* ------------------------- 错误识别 ------------------------- */

/**
 * 识别后端的额度 / 登录 / 额度服务故障，命中则就地提示。
 * 既能接 fetch Response，也能接已经解析好的 body 对象（此时用 options.status 传 HTTP 码）。
 * @param {Response|object} resp
 * @param {{status?:number}=} options
 * @returns {Promise<boolean>} true = 已处理，调用方应中止后续流程且不再弹自己的错误提示
 */
export async function guardQuotaError(resp, { status } = {}) {
  let body = resp;
  let httpStatus = Number(status) || 0;
  if (resp && typeof resp.status === 'number' && typeof resp.clone === 'function') {
    httpStatus = resp.status;
    body = await resp
      .clone()
      .json()
      .catch(() => null);
  }
  if (!body || typeof body !== 'object') return false;

  const code = body.error || body.code;
  if (code === 'AUTH_REQUIRED') {
    toast('请先登录后再使用生成功能');
    showAuthOverlay();
    return true;
  }
  if (code === 'QUOTA_EXCEEDED') {
    showQuotaExceeded({ kind: body.kind, message: body.message });
    // 后端说用尽，本地缓存可能还显示有余额（例如刚好用掉最后一次）：重拉一次对齐
    refreshQuota();
    return true;
  }
  // 额度校验自身故障（DB 抖动等）：暂时性问题，既不是额度不足也不是用户操作有误，
  // 所以不能引导去升级方案，也不要把 "服务返回 500" 这类技术文案丢给用户。
  if (code === 'QUOTA_CHECK_FAILED' || httpStatus >= 500) {
    toast('额度服务暂时不可用，请稍后重试');
    return true;
  }
  return false;
}

/* ------------------------- 全局联动 ------------------------- */

// 支付成功（subscribe.js 轮询到 PAID 后派发）→ 直接用新权益更新缓存
window.addEventListener('pay:entitlement', (e) => {
  if (e.detail) setCache(e.detail);
  else refreshQuota();
});

// 登录 / 注销 → 重新拉权益（未登录会自动清空）
window.addEventListener('auth:change', () => {
  refreshQuota();
});

export default {
  showQuotaExceeded,
  showPlanLimitReached,
  guardQuotaError,
  refreshQuota,
  remainingText,
  remainingOf,
  poolText,
  poolRemaining,
  onQuotaChange,
  getCachedEntitlement,
};
