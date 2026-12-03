/**
 * aiLabel.js — AI 生成合成内容「显式标识」统一模块（零依赖）
 *
 * 法规依据：《人工智能生成合成内容标识办法》（2025-09-01 施行）与 GB 45438-2025。
 * 本项目的「用户车照 → AI 生成 3D 改装模型」与「AI 问答」属于生成合成内容，
 * 服务提供者需在内容的适当位置添加显著显式标识，并在交互界面提示用户；
 * 用户发布时需主动声明，且任何一方不得删除、篡改、隐匿标识。
 *
 * 设计原则：
 *   · 零 npm 依赖、零外部 CDN、不接触 3D 渲染 / WebGL 上下文；
 *   · 只用 document.createElement + textContent，绝不拼 innerHTML（防注入）；
 *   · 所有挂载幂等：容器已有标识不重复添加；被删掉后观察器会自动补回；
 *   · 文案只陈述「AI 生成 / 仅供设计参考」，不写任何尚未取得的备案号、上线编号、
 *     网信算备等资质信息 —— 虚假公示本身即是合规风险。
 *
 * 用法：
 *   ① 给承载生成内容的容器加 data-ai-generated="true"，
 *      startAiLabelObserver() 会自动补齐标识；
 *   ② 或者直接在生成成功回调里调 mountAiLabel(container, { compact: true })。
 *
 * 注意：本模块只实现「显式标识」（用户可见）。文件元数据里的「隐式标识」
 * （GLB asset.extras）不在本轮范围内，见交付报告的残留缺口说明。
 */

import './aiLabel.css';

/** 显式标识默认短文案（不写备案号 / 资质号） */
export const AI_LABEL_TEXT = 'AI 生成 · 仅供设计参考';

/** 显式标识 hover 说明（法规要求的「内容性质 + 使用边界」） */
export const AI_LABEL_TITLE = '本内容由人工智能生成，仅供设计参考，不构成改装施工依据';

/**
 * 用户发布侧的声明文案，供发帖弹窗 / 帖子提示条直接引用。
 * 由 community.js 的发帖合规提示层调用；本轮不改 community.js。
 */
export const AI_CONTENT_NOTICE =
  '本作品含人工智能生成合成内容（AI 生成的 3D 改装模型 / AI 问答内容），仅供设计参考，' +
  '不构成改装施工依据。发布时请主动声明内容由 AI 生成；平台添加的 AI 生成内容标识' +
  '不得删除、篡改或隐匿。';

/** 改装合规提示卡里追加的一条说明（单一事实来源，避免两处文案飘移） */
export const AI_COMPLIANCE_NOTE =
  '本方案由 AI 生成，仅供设计参考，不构成改装施工依据；内容已添加 AI 生成显式标识，' +
  '该标识不得删除、篡改或隐匿。';

const LABEL_ATTR = 'data-ai-label';
const HOST_ATTR = 'data-ai-generated';
const HOST_SELECTOR = `[${HOST_ATTR}="true"]`;

/**
 * 判断一则说明 / 帖子是否被标记为「AI 生成内容」。
 *
 * 兼容三种调用形态（供发帖弹窗、帖子卡片、服务端回包共用）：
 *   · 原始布尔 / 数字 / 字符串标记：true、1、'true'、'yes'、'ai' …
 *   · 帖子对象：读 aiGenerated / isAiGenerated / ai / aiGeneratedContent 等常见字段
 *   · 空值：一律 false（不擅自替用户声明）
 *
 * @param {boolean|number|string|object|null|undefined} flag
 * @returns {boolean}
 */
export function isAiGeneratedPost(flag) {
  if (flag == null) return false;
  if (typeof flag === 'boolean') return flag;
  if (typeof flag === 'number') return flag === 1;
  if (typeof flag === 'string') {
    const v = flag.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'y' || v === 'ai' ||
      v === 'ai-generated' || v === 'ai_generated' || v === 'ai生成';
  }
  if (typeof flag === 'object') {
    const keys = [
      'aiGenerated', 'isAiGenerated', 'ai', 'aiGeneratedContent',
      'contentIsAiGenerated', 'isAi', 'aiLabel',
    ];
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(flag, k)) {
        if (isAiGeneratedPost(flag[k])) return true;
      }
    }
  }
  return false;
}

/**
 * 创建一个显式标识元素。
 *
 * @param {Object=} options
 * @param {boolean=} options.compact  紧凑变体（更小字号 / 内边距）
 * @param {string=}  options.text     自定义短文案（缺省 AI_LABEL_TEXT）
 * @param {string=}  options.title    自定义 hover 说明（缺省 AI_LABEL_TITLE）
 * @param {boolean=} options.inline   行内变体：不做绝对定位，作为普通流内元素使用
 * @returns {HTMLSpanElement}
 */
export function createAiLabel(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const compact = Boolean(opts.compact);
  const inline = Boolean(opts.inline);
  const text = typeof opts.text === 'string' && opts.text.trim()
    ? opts.text
    : AI_LABEL_TEXT;
  const title = typeof opts.title === 'string' && opts.title.trim()
    ? opts.title
    : AI_LABEL_TITLE;

  const node = document.createElement('span');
  node.className = 'ai-label'
    + (compact ? ' ai-label--compact' : '')
    + (inline ? ' ai-label--inline' : '');
  node.setAttribute(LABEL_ATTR, 'explicit');
  node.setAttribute('role', 'note');
  node.setAttribute('aria-label', `${text}。${title}`);
  node.setAttribute('title', title);
  node.textContent = text;
  return node;
}

/**
 * 找出「属于当前宿主」的已有标识。
 *
 * 只认不属于内层 AI 宿主的标识：若容器里嵌了另一个 data-ai-generated 容器，
 * 内层那枚标识属于内层内容，不能拿来冒充外层的，否则外层会漏标。
 *
 * @param {Element} container
 * @returns {Element|null}
 */
function hostLabel(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return null;
  const found = container.querySelectorAll(`[${LABEL_ATTR}]`);
  for (const el of found) {
    let parent = el.parentElement;
    let nested = false;
    while (parent && parent !== container) {
      if (parent.getAttribute?.(HOST_ATTR) === 'true') {
        nested = true;
        break;
      }
      parent = parent.parentElement;
    }
    if (!nested) return el;
  }
  return null;
}

/** 绝对定位的标识需要宿主形成定位上下文；已有非 static 定位时不动宿主样式。 */
function ensurePositioned(container) {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return;
  try {
    const position = window.getComputedStyle(container).position;
    if (!position || position === 'static') container.style.position = 'relative';
  } catch (e) {
    // 取不到计算样式（ detached / 跨文档）时保守不改，避免写坏宿主布局
  }
}

/**
 * 把显式标识挂到容器上（幂等）。
 *
 * @param {Element|null} container 承载 AI 生成内容的 DOM 容器
 * @param {Object=} options       透传给 createAiLabel
 * @returns {Element|null} 已存在或新建的标识元素；容器无效时返回 null
 */
export function mountAiLabel(container, options = {}) {
  if (!container || typeof container.appendChild !== 'function') return null;
  const existing = hostLabel(container);
  if (existing) return existing;

  const opts = options && typeof options === 'object' ? options : {};
  if (!opts.inline) ensurePositioned(container);
  const label = createAiLabel(opts);
  container.appendChild(label);
  return label;
}

/**
 * 扫描并补齐所有 [data-ai-generated="true"] 容器的显式标识。
 * 已有标识的容器跳过；标识被人为删掉时会在下一轮扫描自动补回。
 *
 * @param {Document|Element=} root 扫描范围，缺省整个 document
 * @returns {number} 本轮新挂上的标识数量
 */
export function ensureAiLabels(root = document) {
  const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
  const hosts = [];
  if (scope.nodeType === 1 && typeof scope.matches === 'function' && scope.matches(HOST_SELECTOR)) {
    hosts.push(scope);
  }
  for (const el of scope.querySelectorAll(HOST_SELECTOR)) hosts.push(el);

  let added = 0;
  for (const host of hosts) {
    if (hostLabel(host)) continue;
    if (mountAiLabel(host)) added += 1;
  }
  return added;
}

let activeObserver = null;
let scheduled = false;
let applying = false;

/** 帧级节流：一帧内的连续 DOM 变动只扫一次，避免高频重排。 */
function scheduleScan() {
  if (scheduled || applying) return;
  scheduled = true;
  const run = () => {
    scheduled = false;
    applyScan();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else setTimeout(run, 32);
}

/**
 * 执行一轮扫描，并丢弃「挂标识」自身产生的 DOM 变动记录。
 * 这是防无限循环的关键：appendChild 会派发 childList 记录，
 * 若不 takeRecords()，观察器会因自己的写入再次触发下一轮扫描。
 */
function applyScan() {
  applying = true;
  try {
    ensureAiLabels(document);
  } finally {
    applying = false;
    try {
      activeObserver?.takeRecords();
    } catch (e) {
      // 观察器已被停止：忽略
    }
  }
}

/**
 * 启动全局观察器：监听 body 子树新增节点与 data-ai-generated 属性变化，
 * 对动态出现的生成内容自动补标识。可重复调用（内部幂等，只保留一个观察器）。
 *
 * @returns {Function} 停止观察器的函数
 */
export function startAiLabelObserver() {
  if (typeof MutationObserver === 'undefined' || !document.body) {
    ensureAiLabels(document);
    return stopAiLabelObserver;
  }
  if (activeObserver) {
    ensureAiLabels(document);
    return stopAiLabelObserver;
  }

  activeObserver = new MutationObserver(() => scheduleScan());
  activeObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [HOST_ATTR],
  });
  // 首轮立即补齐静态容器，不等下一帧
  ensureAiLabels(document);
  return stopAiLabelObserver;
}

/** 停止观察器（单页应用卸载 / 测试清理用）。 */
export function stopAiLabelObserver() {
  if (!activeObserver) return;
  activeObserver.disconnect();
  activeObserver = null;
  scheduled = false;
  applying = false;
}
