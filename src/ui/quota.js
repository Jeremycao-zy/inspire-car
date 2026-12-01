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
  if (total > 0) return `本月剩余 ${remaining}/${total} 次`;
  return `本月剩余 ${remaining} 次`;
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
 * 额度用尽的轻量提示层（不是定价弹窗）。
 * 主按钮「升级方案」→ 打开订阅弹窗；次按钮「知道了」→ 关闭。
 * @param {{kind?:string, message?:string}} o
 */
export function showQuotaExceeded({ kind = 'car', message } = {}) {
  if (activeOverlay) return;
  const label = KIND_LABEL[kind] || '生成';

  const card = el(
    'div',
    { class: 'quota-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '额度已用完' },
    el('div', { class: 'quota-card__eyebrow' }, '额度提醒'),
    el('h3', { class: 'quota-card__title' }, `本月${label}次数已用完`),
    el(
      'p',
      { class: 'quota-card__desc' },
      message || '订阅专业方案可获得更多生成次数，也可以购买加油包单独补充。'
    ),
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

/* ------------------------- 错误识别 ------------------------- */

/**
 * 识别后端的额度 / 登录类拒绝，命中则就地提示。
 * 既能接 fetch Response，也能接已经解析好的 body 对象。
 * @param {Response|object} resp
 * @returns {Promise<boolean>} true = 已处理，调用方应中止后续流程且不再弹自己的错误提示
 */
export async function guardQuotaError(resp) {
  let body = resp;
  if (resp && typeof resp.status === 'number' && typeof resp.clone === 'function') {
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

export default { showQuotaExceeded, guardQuotaError, refreshQuota, remainingText, onQuotaChange, getCachedEntitlement };
