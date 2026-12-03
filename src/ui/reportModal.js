/**
 * reportModal.js — 内容举报 / 反馈弹窗（匿名可用）
 *
 * 设计要点：
 *   · 合规要求「举报渠道畅通」，因此提交走原生 fetch + credentials:'same-origin'，
 *     不经过 authFetch / requireLogin，未登录用户同样可以举报。
 *   · 单例：同一时间只允许一个举报弹窗，重复打开会先销毁旧的，避免叠加。
 *   · 交互：点遮罩 / 点关闭按钮 / 按 Esc 关闭；Tab 焦点陷阱；打开时锁定 body 滚动，
 *     关闭后恢复滚动与触发元素焦点；淡入淡出尊重 prefers-reduced-motion。
 *   · 安全：全部 DOM 用 document.createElement 构建，所有字符串用 textContent 赋值，
 *     不使用 innerHTML，杜绝用户数据 XSS。
 *   · 后端契约：POST /api/forum/reports
 *     body   { type, targetType, targetId, category, detail, contact, evidence }
 *     成功   201 { ok:true, id, slaDueAt, priority }
 *     失败   { error:'...' }，429 为限流。
 *
 * 用法：
 *   import { openReportModal } from './reportModal.js';
 *   openReportModal({ targetType:'topic', targetId:'123', targetTitle:'帖子标题' });
 *   openReportModal(); // 页脚「内容反馈与举报」：通用自选对象表单
 */

import './reportModal.css';

/* ----------------------------- 常量表 ----------------------------- */

/** 举报类型：值与后端 type 字段一一对应 */
const REPORT_TYPES = [
  { value: 'content', label: '内容举报' },
  { value: 'copyright', label: '版权投诉' },
  { value: 'minor', label: '涉未成年人有害信息举报' },
  { value: 'other', label: '其他' },
];

/** 问题分类：中文标签直接作为 category 上送，随举报类型联动 */
const CATEGORY_MAP = {
  content: ['涉违法信息', '淫秽色情', '暴力恐怖', '赌博诈骗', '人身攻击与辱骂', '虚假信息', '垃圾广告', '其他违规'],
  copyright: ['侵犯著作权', '侵犯商标权', '未授权商用', '其他权属争议'],
  minor: ['涉未成年人有害信息', '诱导未成年人', '泄露未成年人个人信息', '其他'],
  other: ['产品问题', '账号问题', '其他'],
};

/** 紧急分类：对外承诺 24 小时内核实处理，其余 3 个工作日完成初核 */
const URGENT_CATEGORIES = new Set(['涉违法信息', '淫秽色情', '暴力恐怖', '涉未成年人有害信息']);

/** 举报对象类型：值与后端 targetType 字段一一对应 */
const TARGET_TYPES = [
  { value: 'topic', label: '帖子' },
  { value: 'reply', label: '回复' },
  { value: 'user', label: '用户' },
  { value: 'plan', label: '方案' },
];
const TARGET_TYPE_LABELS = { topic: '帖子', reply: '回复', user: '用户', plan: '方案' };

const SLA_URGENT = '此类举报将在 24 小时内核实处理';
const SLA_NORMAL = '3 个工作日内完成初核';
const DETAIL_MAX = 2000;
const CONTACT_MAX = 200;

/* ----------------------------- DOM 小工具 ----------------------------- */

/**
 * 创建元素。所有文本一律走 textContent / createTextNode，不解析 HTML。
 * @param {string} tag
 * @param {Object<string, any>} props class/text/value 与任意属性、on* 事件
 * @param {...(Node|string|Array<Node|string>|null|false)} children
 * @returns {HTMLElement}
 */
function mk(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = String(value);
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'value') node.value = String(value);
    else if (key.startsWith('on') && typeof value === 'function')
      node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** 清空子节点（仅用 DOM API） */
function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** 把 ISO / 时间戳格式化为本地时间；无效值原样返回 */
function formatDateTime(value) {
  if (value === undefined || value === null || value === '') return '以平台通知为准';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 服务端 priority → 用户可读说明 */
function priorityLabel(priority) {
  if (priority === 'urgent') return '紧急 · 涉违法 / 涉未成年人，24 小时内核实处理';
  if (priority === 'normal') return '常规 · 3 个工作日内完成初核';
  return priority ? String(priority) : '按平台规则处理';
}

/* ----------------------------- 单例状态 ----------------------------- */

let current = null; // { overlay, keydown, prevFocus, prevOverflow }

/** 关闭当前弹窗：移除监听、恢复滚动与焦点、淡出后移除 DOM */
function closeReportModal() {
  if (!current) return;
  const { overlay, keydown, prevFocus, prevOverflow } = current;
  current = null;
  document.removeEventListener('keydown', keydown, true);
  document.body.style.overflow = prevOverflow;
  overlay.classList.remove('is-open');
  overlay.style.pointerEvents = 'none'; // 淡出期间不再拦截点击
  let removed = false;
  const done = () => {
    if (removed) return;
    removed = true;
    overlay.remove();
  };
  window.setTimeout(done, 220); // 与 CSS 淡出时长一致；无 transitionend 也能清理
  if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
    try {
      prevFocus.focus({ preventScroll: true });
    } catch {
      /* 触发元素可能已卸载，忽略 */
    }
  }
}

/* ----------------------------- 主入口 ----------------------------- */

/**
 * 打开举报弹窗。
 * @param {{targetType?:'topic'|'reply'|'user'|'plan', targetId?:string|number,
 *          targetTitle?:string, prefillType?:'content'|'copyright'|'minor'|'other'}} options
 * @returns {void}
 */
export function openReportModal(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawId = opts.targetId;
  const hasTarget = rawId !== undefined && rawId !== null && String(rawId) !== '';
  const targetType = Object.prototype.hasOwnProperty.call(TARGET_TYPE_LABELS, opts.targetType)
    ? opts.targetType
    : 'topic';
  const targetTitle = typeof opts.targetTitle === 'string' ? opts.targetTitle : '';
  const prefillType = REPORT_TYPES.some((t) => t.value === opts.prefillType) ? opts.prefillType : 'content';

  // 若已有弹窗，沿用它的触发元素作为焦点归还目标，再关掉旧的
  const restoreFocus = current ? current.prevFocus : document.activeElement;
  if (current) closeReportModal();
  const prevFocus = restoreFocus;
  const prevOverflow = document.body.style.overflow;

  /* ---- 1. 举报类型 ---- */
  const typeSelect = mk('select', { id: 'rp-type', class: 'rp-select' });
  for (const t of REPORT_TYPES) typeSelect.appendChild(mk('option', { value: t.value, text: t.label }));
  typeSelect.value = prefillType;

  /* ---- 2. 举报对象 ---- */
  let targetTypeSelect = null;
  let targetDesc = null;
  let targetControl = null;
  if (hasTarget) {
    const label = TARGET_TYPE_LABELS[targetType] || '内容';
    targetControl = mk(
      'div',
      { class: 'rp-target', 'aria-label': `举报对象：${label}${targetTitle ? '：' + targetTitle : ''}` },
      mk('span', { class: 'rp-target__kind', text: label }),
      mk('span', { class: 'rp-target__sep', text: '：' }),
      mk('span', { class: 'rp-target__title', text: targetTitle || `#${String(rawId)}` }),
      mk('span', { class: 'rp-target__id', text: `编号 #${String(rawId)}` })
    );
  } else {
    targetTypeSelect = mk('select', { id: 'rp-target-type', class: 'rp-select rp-select--inline' });
    for (const t of TARGET_TYPES) targetTypeSelect.appendChild(mk('option', { value: t.value, text: t.label }));
    targetTypeSelect.value = targetType;
    targetDesc = mk('input', {
      id: 'rp-target-desc',
      class: 'rp-input',
      type: 'text',
      maxlength: String(CONTACT_MAX),
      placeholder: '如帖子标题、内容链接、用户名等，便于我们定位（选填）',
    });
    targetControl = mk(
      'div',
      { class: 'rp-target-picker' },
      mk('div', { class: 'rp-target-picker__row' }, targetTypeSelect, targetDesc),
      mk('p', { class: 'rp-hint', text: '若未指定具体内容，请尽量描述清楚对象，便于我们核实。' })
    );
  }

  /* ---- 3. 问题分类 + SLA 提示 ---- */
  const categorySelect = mk('select', { id: 'rp-category', class: 'rp-select' });
  const slaHint = mk('div', { class: 'rp-sla', role: 'status', 'aria-live': 'polite' });
  const copyrightHint = mk('p', {
    class: 'rp-hint rp-hint--copyright',
    text: '版权投诉请按《版权保护投诉指引》提供权属证明与初步证据，可写在下方具体说明中。',
    hidden: true,
  });

  /** 按当前举报类型重建分类下拉 */
  function renderCategories() {
    const list = CATEGORY_MAP[typeSelect.value] || CATEGORY_MAP.other;
    clear(categorySelect);
    for (const label of list) categorySelect.appendChild(mk('option', { value: label, text: label }));
    categorySelect.value = list[0] || '';
    updateSla();
  }

  /** 按分类刷新时效提示与版权提示 */
  function updateSla() {
    const urgent = URGENT_CATEGORIES.has(categorySelect.value);
    slaHint.textContent = urgent ? SLA_URGENT : SLA_NORMAL;
    slaHint.classList.toggle('is-urgent', urgent);
    copyrightHint.hidden = typeSelect.value !== 'copyright';
  }

  typeSelect.addEventListener('change', renderCategories);
  categorySelect.addEventListener('change', updateSla);
  renderCategories();

  /* ---- 4. 具体说明 ---- */
  const detail = mk('textarea', {
    id: 'rp-detail',
    class: 'rp-textarea',
    rows: '5',
    maxlength: String(DETAIL_MAX),
    placeholder: '请描述具体问题、出现位置或相关内容（必填）',
    required: true,
  });
  const counter = mk('span', { class: 'rp-counter', text: `0 / ${DETAIL_MAX}` });
  detail.addEventListener('input', () => {
    const len = detail.value.length;
    counter.textContent = `${len} / ${DETAIL_MAX}`;
    counter.classList.toggle('is-over', len >= DETAIL_MAX);
  });

  /* ---- 5. 联系方式 ---- */
  const contact = mk('input', {
    id: 'rp-contact',
    class: 'rp-input',
    type: 'email',
    maxlength: String(CONTACT_MAX),
    autocomplete: 'email',
    placeholder: '邮箱（选填）',
  });

  /* ---- 错误提示 ---- */
  const errorBox = mk('div', { class: 'rp-error', role: 'alert', 'aria-live': 'assertive' });
  function showError(message) {
    errorBox.textContent = message ? String(message) : '';
    errorBox.classList.toggle('is-visible', Boolean(message));
  }

  /* ---- 成功面板（先建好，提交成功后切换显隐） ---- */
  const successId = mk('span', { class: 'rp-success__v', text: '—' });
  const successDue = mk('span', { class: 'rp-success__v', text: '—' });
  const successPriority = mk('span', { class: 'rp-success__v', text: '—' });
  const successBox = mk(
    'div',
    { class: 'rp-success', hidden: true },
    mk('div', { class: 'rp-success__icon', 'aria-hidden': 'true', text: '✓' }),
    mk('h3', { class: 'rp-success__title', text: '举报已提交' }),
    mk('p', { class: 'rp-success__desc', text: '感谢你的反馈，我们会按对应时限核实处理。请保存工单号以便查询或申诉。' }),
    mk('div', { class: 'rp-success__rows' },
      mk('div', { class: 'rp-success__row' }, mk('span', { class: 'rp-success__k', text: '工单号' }), successId),
      mk('div', { class: 'rp-success__row' }, mk('span', { class: 'rp-success__k', text: '处理时限' }), successDue),
      mk('div', { class: 'rp-success__row' }, mk('span', { class: 'rp-success__k', text: '优先级' }), successPriority)
    ),
    mk('p', { class: 'rp-success__note', text: '如需补充材料或申诉，请凭工单号联系平台；申诉一般在 15 日内提出，我们将在 7 个工作日内复核。' })
  );

  /* ---- 表单 ---- */
  const form = mk('form', { class: 'rp-form', novalidate: true },
    mk('div', { class: 'rp-field' },
      mk('label', { class: 'rp-label', for: 'rp-type', text: '举报类型' }),
      typeSelect
    ),
    mk('div', { class: 'rp-field' },
      mk('label', { class: 'rp-label', for: hasTarget ? undefined : 'rp-target-type', text: '举报对象' }),
      targetControl
    ),
    mk('div', { class: 'rp-field' },
      mk('label', { class: 'rp-label', for: 'rp-category', text: '问题分类' }),
      categorySelect,
      slaHint,
      copyrightHint
    ),
    mk('div', { class: 'rp-field' },
      mk('label', { class: 'rp-label', for: 'rp-detail', text: '具体说明' }),
      detail,
      mk('div', { class: 'rp-field__foot' }, counter, mk('span', { class: 'rp-hint', text: '请勿在此填写密码等敏感信息' }))
    ),
    mk('div', { class: 'rp-field' },
      mk('label', { class: 'rp-label', for: 'rp-contact', text: '联系方式' }),
      contact,
      mk('p', { class: 'rp-hint', text: '便于我们回访处理结果；匿名举报可不填' })
    ),
    errorBox
  );

  /* ---- 底部固定说明 ---- */
  const disclaimer = mk('p', { class: 'rp-disclaimer' });
  disclaimer.appendChild(document.createTextNode('依据《网络信息内容生态治理规定》与《社区内容守则》第七章，违法和不良信息亦可向 '));
  disclaimer.appendChild(mk('strong', { text: '12377' }));
  disclaimer.appendChild(document.createTextNode('（中国互联网违法和不良信息举报中心）举报；版权投诉请按《版权保护投诉指引》提供权属证明与初步证据。'));

  /* ---- 底部操作 ---- */
  const cancelBtn = mk('button', { class: 'rp-btn rp-btn--ghost', type: 'button', text: '取消' });
  const submitBtn = mk('button', { class: 'rp-btn rp-btn--primary', type: 'submit', text: '提交举报' });
  const doneBtn = mk('button', { class: 'rp-btn rp-btn--primary', type: 'button', text: '关闭', hidden: true });
  const actions = mk('div', { class: 'rp-actions' }, cancelBtn, submitBtn, doneBtn);

  const headTitle = mk('h2', { id: 'rp-title', class: 'rp-head__title', text: hasTarget ? '举报此内容' : '内容反馈与举报' });
  const closeBtn = mk('button', { class: 'rp-head__close', type: 'button', 'aria-label': '关闭举报弹窗', title: '关闭', text: '×' });
  const head = mk('div', { class: 'rp-head' }, headTitle, closeBtn);
  const body = mk('div', { class: 'rp-body' }, form, successBox);
  const foot = mk('div', { class: 'rp-foot' }, disclaimer, actions);
  const modal = mk('div', { class: 'rp-modal' }, head, body, foot);

  const overlay = mk('div', { class: 'rp-overlay' }, modal);
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'rp-title');

  /* ---- 提交状态 ---- */
  let submitting = false;
  let succeeded = false;

  /** 切换到成功视图 */
  function renderSuccess(data) {
    succeeded = true;
    successId.textContent = data && data.id !== undefined && data.id !== null && data.id !== ''
      ? String(data.id)
      : '—';
    successDue.textContent = data && data.slaDueAt ? formatDateTime(data.slaDueAt) : '以平台通知为准';
    successPriority.textContent = priorityLabel(data && data.priority);
    form.hidden = true;
    successBox.hidden = false;
    cancelBtn.hidden = true;
    submitBtn.hidden = true;
    doneBtn.hidden = false;
    disclaimer.hidden = true;
    headTitle.textContent = '举报已提交';
    showError('');
    try {
      doneBtn.focus({ preventScroll: true });
    } catch {
      /* 忽略焦点异常 */
    }
  }

  /** 提交：只调用 /api/forum/reports，不使用 authFetch（匿名可用） */
  async function handleSubmit(event) {
    if (event) event.preventDefault();
    if (submitting || succeeded) return;
    const text = detail.value.trim();
    const contactText = contact.value.trim();
    if (!text) {
      showError('请填写具体说明');
      detail.focus();
      return;
    }
    if (text.length > DETAIL_MAX) {
      showError(`具体说明不能超过 ${DETAIL_MAX} 字`);
      detail.focus();
      return;
    }
    if (contactText.length > CONTACT_MAX) {
      showError(`联系方式不能超过 ${CONTACT_MAX} 字`);
      contact.focus();
      return;
    }

    const payload = {
      type: typeSelect.value,
      targetType: hasTarget ? targetType : targetTypeSelect.value,
      targetId: hasTarget ? String(rawId) : targetDesc.value.trim(),
      category: categorySelect.value,
      detail: text,
      contact: contactText,
      evidence: [],
    };

    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '提交中…';
    showError('');
    try {
      const res = await fetch('/api/forum/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'same-origin',
      });
      let data = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }
      if (res.ok && data && data.ok !== false) {
        renderSuccess(data);
        return;
      }
      if (res.status === 429) {
        showError('提交过于频繁，请稍后再试');
      } else {
        showError((data && data.error) || `提交失败（${res.status}），请稍后重试`);
      }
    } catch {
      showError('网络异常，提交失败，请稍后重试');
    } finally {
      submitting = false;
      if (!succeeded) {
        submitBtn.disabled = false;
        submitBtn.textContent = '提交举报';
      }
    }
  }

  form.addEventListener('submit', handleSubmit);
  cancelBtn.addEventListener('click', closeReportModal);
  doneBtn.addEventListener('click', closeReportModal);
  closeBtn.addEventListener('click', closeReportModal);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeReportModal();
  });

  /** Tab 焦点陷阱：只在弹窗内可见的可聚焦元素间循环 */
  function focusables() {
    return Array.from(overlay.querySelectorAll('button, select, input, textarea, a[href]'))
      .filter((node) => !node.disabled && !node.hidden && node.getClientRects().length > 0);
  }
  const keydown = (event) => {
    if (!current) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeReportModal();
      return;
    }
    if (event.key !== 'Tab') return;
    const list = focusables();
    if (!list.length) return;
    const idx = list.indexOf(document.activeElement);
    const next = event.shiftKey
      ? (idx <= 0 ? list.length - 1 : idx - 1)
      : (idx === list.length - 1 ? 0 : idx + 1);
    event.preventDefault();
    list[next].focus();
  };
  document.addEventListener('keydown', keydown, true);

  document.body.appendChild(overlay);
  document.body.style.overflow = 'hidden';
  window.requestAnimationFrame(() => overlay.classList.add('is-open'));
  try {
    typeSelect.focus({ preventScroll: true });
  } catch {
    /* 忽略焦点异常 */
  }

  current = { overlay, keydown, prevFocus, prevOverflow };
}

export default openReportModal;
