/**
 * subscribe.js — 「订阅方案」弹窗
 *
 * 价格以服务端商品表（GET /api/pay/plans）为准；拉取失败时用前端 PLANS 降级展示。
 * 付费档 / 加油包走微信支付 Native 扫码：下单 → 二维码 → 轮询订单 → 权益刷新。
 */

import QRCode from 'qrcode';
import './subscribe.css';
import { getPlans, createOrder, getOrder, getEntitlement } from '../api/pay.js';
import { isLoggedIn } from '../auth.js';
import { showAuthOverlay } from './auth.js';
import { createPayPanel } from './pay-ui.js';

/**
 * 权益列表由额度动态生成 —— 套餐改额度时前端零改动，也不会出现「文案写 8 次、实际只给 4 次」。
 *
 * 只列真实生效的额度项。水印（src/ui/brand.js 的全局品牌水印，不区分套餐）、
 * 4K 导出（目前只是生成参数 Basic 2K / High 4K，不是套餐权益）、商用授权（尚未实现）
 * 都不能写成已有功能，否则属于虚假宣传。要做成卖点必须先有实现。
 */
function featuresFor(quota) {
  const q = quota && typeof quota === 'object' ? quota : {};
  const monthly = (v) => {
    if (v === -1) return '不限次';
    if (!v) return '—';
    return `${v} 次/月`;
  };
  return [
    `整车 AI 3D 生成：${monthly(q.car)}`,
    `轮毂 AI 3D 生成：${monthly(q.wheel)}`,
    `车型识别：${monthly(q.recognize)}`,
    '本地调参（轮毂 / 车漆 / 姿态）：不限次',
    `保存方案：${q.plans === -1 ? '无限' : q.plans ? `最多 ${q.plans} 个` : '—'}`,
    // 拆解由生成流水线自动完成（autoBang），不需要用户手动操作，也不计额外额度。
    // 注意：不要写成"本地几何拆分"——首页那套只服务预览动画，不提供装配轮位。
    q.bang > 0 ? `AI 部件拆解：${monthly(q.bang)}` : '部件拆解：生成时自动完成（不占额度）',
  ];
}

/**
 * 前端降级额度：仅在 GET /api/pay/plans 失败时用于渲染。
 * 真实值以服务端为准 —— 改额度请改 server/db.mjs 的 FREE_PLAN_QUOTA 与
 * server/index.mjs 的 PAY_PLANS / PAY_EXTRAS。
 */
const FALLBACK_QUOTA = {
  free: { car: 2, wheel: 0, recognize: -1, bang: 0, plans: 1 },
  hobby: { car: 4, wheel: 2, recognize: -1, bang: 0, plans: 20 },
  pro: { car: 12, wheel: 6, recognize: -1, bang: 0, plans: -1 },
};

const PLANS = [
  {
    id: 'free',
    name: '免费体验',
    desc: '先跑通完整链路，确认效果再决定是否订阅。',
    price: 0,
    unit: '¥',
    cycle: '/ 月',
    recommended: false,
    btn: '当前可用',
    variant: 'ghost',
    quota: FALLBACK_QUOTA.free,
    features: featuresFor(FALLBACK_QUOTA.free),
  },
  {
    id: 'hobby',
    name: '改装爱好者',
    desc: '适合个人玩家，每月完成 1–2 套完整改装方案。',
    price: 29,
    unit: '¥',
    cycle: '/ 月',
    recommended: true,
    btn: '选择此方案',
    variant: 'primary',
    quota: FALLBACK_QUOTA.hobby,
    features: featuresFor(FALLBACK_QUOTA.hobby),
  },
  {
    id: 'pro',
    name: '改装工作室',
    desc: '适合改装店与内容创作者，多车并行、方案不限量。',
    price: 79,
    unit: '¥',
    cycle: '/ 月',
    recommended: false,
    btn: '选择此方案',
    variant: 'primary',
    quota: FALLBACK_QUOTA.pro,
    features: featuresFor(FALLBACK_QUOTA.pro),
  },
];

const FALLBACK_EXTRAS = [
  { id: 'pack3', name: '加油包 3次', priceFen: 2900 },
  { id: 'pack10', name: '加油包 10次', priceFen: 7900 },
];

const EXTRAS = [
  '整车 / 轮毂 AI 生成每次都有真实成本，额度用完后可购买加油包；加油包次数只用于这两类生成，不用于部件拆解。',
  '车型识别、本地调参（轮毂 / 车漆 / 姿态 / 视角）不限次数，不消耗额度。',
  '部件拆解由生成流水线自动完成，无需手动操作，也不消耗生成额度；价格按生成成本与服务器开销测算，可能随成本调整。',
];

const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 5 * 60 * 1000;
const PAID_STATUSES = ['PAID', 'FULFILLED'];
const DEAD_STATUSES = ['CLOSED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'FAILED', 'REFUNDED'];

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

function yuan(fen) {
  const value = Number(fen || 0) / 100;
  return `¥${Number.isInteger(value) ? value : value.toFixed(2)}`;
}

function normalizePlans(serverPlans) {
  if (!Array.isArray(serverPlans)) return null;
  return serverPlans.map((p) => {
    const local = PLANS.find((x) => x.id === p.id) || {};
    const amountFen = Number(p.priceFen ?? 0);
    // 额度以服务端为准；服务端没带 quota 时才回落到本地降级值
    const quota = p.quota && typeof p.quota === 'object' ? p.quota : local.quota || null;
    return {
      id: p.id,
      name: p.name || local.name || p.id,
      desc: local.desc || '',
      price: amountFen / 100,
      unit: '¥',
      cycle: p.cycle === 'month' ? '/ 月' : local.cycle || '',
      recommended: !!p.recommended,
      amountFen,
      kind: 'plan',
      btn: amountFen > 0 ? '选择此方案' : '当前可用',
      variant: amountFen > 0 ? 'primary' : 'ghost',
      features: quota ? featuresFor(quota) : local.features || [],
    };
  });
}

function normalizeExtras(serverExtras) {
  if (!Array.isArray(serverExtras)) return null;
  return serverExtras.map((e) => ({
    id: e.id,
    name: e.name || e.id,
    price: Number(e.priceFen || 0) / 100,
    amountFen: Number(e.priceFen || 0),
    kind: 'extra',
  }));
}

function fallbackPlans() {
  return PLANS.map((p) => ({ ...p, amountFen: Math.round(p.price * 100), kind: 'plan' }));
}

function fallbackExtras() {
  return FALLBACK_EXTRAS.map((e) => ({ ...e, price: e.priceFen / 100, kind: 'extra' }));
}

let activeModal = null;
let activeSession = null;

export function openPricingModal() {
  if (activeModal) {
    activeModal.classList.add('active');
    document.body.style.overflow = 'hidden';
    return;
  }

  const state = {
    closed: false,
    plans: fallbackPlans(),
    extras: fallbackExtras(),
    flow: null,
    body: null,
    notice: null,
    overlay: null,
    onKey: null,
  };
  activeSession = state;

  const closeBtn = el(
    'button',
    {
      class: 'pricing-head__close',
      type: 'button',
      title: '关闭',
      onClick: () => closeModal(state),
    },
    '×'
  );

  const head = el(
    'div',
    { class: 'pricing-head' },
    el(
      'div',
      { class: 'pricing-head__text' },
      el('h2', { class: 'pricing-head__title' }, '选择你的订阅方案'),
      el(
        'p',
        { class: 'pricing-head__sub' },
        '整车与轮毂 AI 生成按次计费；车型识别、本地调参与部件拆解不占用额度。'
      )
    ),
    closeBtn
  );

  const notice = el('div', { class: 'pricing-notice', hidden: true }, '价格暂不可用，请稍后重试。');
  state.notice = notice;

  const body = el('div', { class: 'pricing-body' });
  state.body = body;

  const foot = el(
    'div',
    { class: 'pricing-foot' },
    ...EXTRAS.map((text) => el('p', {}, `· ${text}`))
  );

  const modal = el('div', { class: 'pricing-modal' }, head, notice, body, foot);
  const overlay = el('div', { class: 'pricing-overlay' }, modal);
  state.overlay = overlay;

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal(state);
  });

  state.onKey = (e) => {
    if (e.key === 'Escape') closeModal(state);
  };

  renderProducts(state);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', state.onKey);
  requestAnimationFrame(() => overlay.classList.add('active'));
  document.body.style.overflow = 'hidden';
  activeModal = overlay;

  loadServerPlans(state);
}

function renderProducts(state) {
  if (state.closed || state.flow || !state.body) return;

  const cards = state.plans.map((plan) => {
    const priceDisplay =
      plan.price === 0
        ? [el('span', { class: 'num' }, '0'), el('span', { class: 'cycle' }, '免费')]
        : [
            el('span', { class: 'unit' }, plan.unit),
            el('span', { class: 'num' }, String(plan.price)),
            el('span', { class: 'cycle' }, plan.cycle),
          ];

    const featureItems = plan.features.map((text) =>
      el('li', { class: text.includes('—') ? 'disabled' : '' }, text)
    );

    return el(
      'div',
      { class: `pricing-card ${plan.recommended ? 'recommended' : ''}` },
      plan.recommended ? el('div', { class: 'pricing-card__badge' }, '推荐') : null,
      el('h3', { class: 'pricing-card__name' }, plan.name),
      el('p', { class: 'pricing-card__desc' }, plan.desc),
      el('div', { class: 'pricing-card__price' }, ...priceDisplay),
      featureItems.length ? el('ul', { class: 'pricing-card__features' }, ...featureItems) : null,
      el(
        'button',
        {
          class: `pricing-card__btn ${plan.variant}`,
          type: 'button',
          onClick: () => handleSelect(plan, state),
        },
        plan.btn
      )
    );
  });

  const extraButtons = state.extras.map((extra) =>
    el(
      'button',
      {
        class: 'pricing-extra-btn',
        type: 'button',
        onClick: () => startPayment(extra, state),
      },
      `${extra.name} · ${yuan(extra.amountFen)}`
    )
  );

  state.body.replaceChildren(
    el('div', { class: 'pricing-grid' }, ...cards),
    el(
      'div',
      { class: 'pricing-extras' },
      el('div', { class: 'pricing-extras__title' }, '额度加油包（整车 / 轮毂生成）'),
      el('div', { class: 'pricing-extras__list' }, ...extraButtons)
    )
  );
}

function handleSelect(plan, state) {
  if (plan.id === 'free' || plan.amountFen <= 0) {
    showToast('免费版已可用，上传照片即可开始体验。');
    return;
  }
  startPayment(plan, state);
}

async function loadServerPlans(state) {
  try {
    const data = await getPlans();
    if (state.closed) return;
    const plans = normalizePlans(data?.plans);
    const extras = normalizeExtras(data?.extras);
    if (plans) state.plans = plans;
    if (extras) state.extras = extras;
    if (state.notice) state.notice.hidden = true;
    renderProducts(state);
  } catch {
    if (state.closed) return;
    if (state.notice) state.notice.hidden = false;
    showToast('价格暂不可用，请稍后重试');
  }
}

async function startPayment(product, state, { skipLoginCheck = false } = {}) {
  if (state.closed) return;
  if (!skipLoginCheck && !isLoggedIn()) {
    showToast('请先登录，再购买订阅或加油包。');
    showAuthOverlay(() => startPayment(product, state, { skipLoginCheck: true }));
    return;
  }

  stopPolling(state);
  state.flow = { product, orderId: null, timer: null, panel: null };
  const panel = createPayPanel({
    product,
    onBack: () => backToList(state),
    onRetry: () => startPayment(product, state),
    onDone: () => closeModal(state),
  });
  state.flow.panel = panel;
  state.body.replaceChildren(panel.root);
  panel.update({ state: 'loading', message: '正在创建订单…' });

  let order;
  try {
    order = await createOrder({ planId: product.id, scene: 'native' });
  } catch (e) {
    if (state.closed) return;
    const code = e?.code || e?.data?.error;
    if (code === 'PAY_NOT_CONFIGURED') {
      panel.update({ state: 'unconfigured' });
    } else {
      const message = e?.message || '下单失败，请稍后重试。';
      panel.update({ state: 'failed', message });
      showToast(message);
    }
    return;
  }

  if (state.closed || state.flow?.product !== product) return;
  const { orderId, codeUrl } = order || {};
  if (!orderId || !codeUrl) {
    panel.update({ state: 'failed', message: '支付信息不完整，请重试。' });
    return;
  }
  state.flow.orderId = orderId;

  let qrSrc = '';
  try {
    qrSrc = await QRCode.toDataURL(codeUrl, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 224,
      color: { dark: '#000000', light: '#FFFFFF' },
    });
  } catch (e) {
    console.warn('[pay] 二维码生成失败：', e?.message || e);
  }

  if (state.closed || state.flow?.orderId !== orderId) return;
  panel.update({ state: 'qrcode', qrSrc, orderId, amountFen: product.amountFen });
  startPolling(state, orderId, panel);
}

function startPolling(state, orderId, panel) {
  stopPolling(state);
  const startedAt = Date.now();
  let consecutiveErrors = 0;

  const tick = async () => {
    if (state.closed || state.flow?.orderId !== orderId) return;
    if (Date.now() - startedAt >= POLL_TIMEOUT_MS) {
      panel.update({ state: 'failed', message: '支付状态未确认，请稍后在订单中查询。' });
      return;
    }

    try {
      const data = await getOrder(orderId);
      consecutiveErrors = 0;
      const status = String(data?.status || '').toUpperCase();
      if (PAID_STATUSES.includes(status)) {
        stopPolling(state);
        panel.update({ state: 'success' });
        refreshEntitlement();
        return;
      }
      if (DEAD_STATUSES.includes(status)) {
        stopPolling(state);
        panel.update({ state: 'failed', message: '订单已关闭或支付未成功，请重新下单。' });
        return;
      }
    } catch {
      consecutiveErrors += 1;
      if (consecutiveErrors >= 8) {
        stopPolling(state);
        panel.update({ state: 'failed', message: '订单状态查询失败，请稍后在订单中查询。' });
        return;
      }
    }

    if (state.closed || state.flow?.orderId !== orderId) return;
    state.flow.timer = setTimeout(tick, POLL_INTERVAL_MS);
  };

  state.flow.timer = setTimeout(tick, POLL_INTERVAL_MS);
}

function stopPolling(state) {
  if (state?.flow?.timer) {
    clearTimeout(state.flow.timer);
    state.flow.timer = null;
  }
}

function backToList(state) {
  if (state.closed) return;
  stopPolling(state);
  state.flow = null;
  renderProducts(state);
}

async function refreshEntitlement() {
  try {
    const data = await getEntitlement();
    window.dispatchEvent(new CustomEvent('pay:entitlement', { detail: data?.entitlement || null }));
  } catch {
    // 权益最终以服务端回调为准；刷新失败不影响支付成功提示
  }
}

function closeModal(state) {
  if (state.closed) return;
  state.closed = true;
  stopPolling(state);
  if (state.onKey) document.removeEventListener('keydown', state.onKey);
  document.body.style.overflow = '';
  state.overlay.classList.remove('active');
  setTimeout(() => {
    state.overlay.remove();
    if (activeSession === state) activeSession = null;
    if (activeModal === state.overlay) activeModal = null;
  }, 260);
}

function showToast(message) {
  let toast = document.getElementById('gb-toast');
  if (!toast) {
    toast = el('div', {
      id: 'gb-toast',
      style:
        'position:fixed;bottom:24px;left:50%;transform:translateX(-50%) translateY(20px);' +
        'z-index:300;padding:12px 20px;border-radius:12px;background:#14233c;color:#fff;' +
        'font-size:13px;font-weight:600;box-shadow:0 12px 32px rgba(16,34,70,0.28);' +
        'opacity:0;visibility:hidden;transition:opacity .2s ease,transform .2s ease,visibility .2s ease;' +
        'max-width:min(520px,calc(100vw - 40px));text-align:center;line-height:1.5;',
    });
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  requestAnimationFrame(() => {
    toast.style.opacity = '1';
    toast.style.visibility = 'visible';
    toast.style.transform = 'translateX(-50%) translateY(0)';
  });
  clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.visibility = 'hidden';
    toast.style.transform = 'translateX(-50%) translateY(20px)';
  }, 3600);
}
