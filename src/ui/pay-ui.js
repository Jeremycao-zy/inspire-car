/**
 * pay-ui.js — 订阅弹窗内的支付状态面板
 *
 * 只负责渲染五种支付状态（loading / qrcode / success / failed / unconfigured），
 * 网络请求、订单轮询与权益刷新都由 subscribe.js 驱动。
 */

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

const SPINNER_SVG =
  '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.4" ' +
  'stroke-linecap="round" stroke-dasharray="42 15" opacity="0.9"></circle></svg>';

const CHECK_SVG =
  '<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true" fill="none" ' +
  'stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">' +
  '<polyline points="20 6 9 17 4 12"></polyline></svg>';

const INFO_SVG =
  '<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true" fill="none" ' +
  'stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
  '<circle cx="12" cy="12" r="9"></circle><line x1="12" y1="8" x2="12" y2="12"></line>' +
  '<line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';

/**
 * 创建支付面板。
 * @param {{product:object, onBack:Function, onRetry:Function, onDone:Function}} handlers
 * @returns {{root:HTMLElement, update:(patch:object)=>void}}
 */
export function createPayPanel({ product, onBack, onRetry, onDone }) {
  const root = el('div', { class: 'pricing-pay' });
  const content = el('div', { class: 'pricing-pay__content' });

  root.appendChild(
    el(
      'button',
      { class: 'pricing-pay__back', type: 'button', onClick: onBack },
      '← 返回方案列表'
    )
  );
  root.appendChild(el('h3', { class: 'pricing-pay__title' }, product.name));
  root.appendChild(
    el(
      'p',
      { class: 'pricing-pay__sub' },
      `${yuan(product.amountFen)} · ${product.kind === 'extra' ? '额度加油包' : '月度订阅'}`
    )
  );
  root.appendChild(content);

  function button(label, variant, onClick) {
    return el(
      'button',
      { class: `pricing-pay__btn ${variant}`, type: 'button', onClick },
      label
    );
  }

  function icon(kind, svg) {
    return el('div', { class: `pricing-pay__icon pricing-pay__icon--${kind}`, html: svg });
  }

  function update(patch = {}) {
    const { state, message, qrSrc, orderId, amountFen } = patch;
    content.replaceChildren();

    if (state === 'loading') {
      content.appendChild(
        el(
          'div',
          { class: 'pricing-pay__state pricing-pay__state--loading' },
          el('div', { class: 'pricing-pay__spinner', html: SPINNER_SVG }),
          el('p', { class: 'pricing-pay__msg' }, message || '正在创建订单…')
        )
      );
      return;
    }

    if (state === 'qrcode') {
      const qrBox = el('div', { class: 'pricing-pay__qr-box' });
      if (qrSrc) {
        qrBox.appendChild(el('img', { class: 'pricing-pay__qr', src: qrSrc, alt: '微信支付二维码' }));
      } else {
        qrBox.appendChild(
          el('p', { class: 'pricing-pay__qr-fallback' }, '二维码生成失败，请使用微信扫码功能重试。')
        );
      }

      content.appendChild(
        el(
          'div',
          { class: 'pricing-pay__state pricing-pay__state--qrcode' },
          el('p', { class: 'pricing-pay__lead' }, '请用微信扫码支付'),
          qrBox,
          el(
            'div',
            { class: 'pricing-pay__meta' },
            el('span', {}, `订单号：${orderId || '—'}`),
            el('span', {}, `金额：${yuan(amountFen ?? product.amountFen)}`)
          ),
          el('p', { class: 'pricing-pay__hint' }, '支付完成后将自动解锁权益，请勿关闭页面。'),
          el(
            'div',
            { class: 'pricing-pay__actions' },
            button('返回方案列表', 'ghost', onBack)
          )
        )
      );
      return;
    }

    if (state === 'success') {
      content.appendChild(
        el(
          'div',
          { class: 'pricing-pay__state pricing-pay__state--success' },
          icon('success', CHECK_SVG),
          el('h4', { class: 'pricing-pay__result-title' }, '支付成功，权益已到账'),
          el('p', { class: 'pricing-pay__msg' }, message || '感谢支持，现在即可使用真实模型生成。'),
          el('div', { class: 'pricing-pay__actions' }, button('完成', 'primary', onDone))
        )
      );
      return;
    }

    if (state === 'unconfigured') {
      content.appendChild(
        el(
          'div',
          { class: 'pricing-pay__state pricing-pay__state--unconfigured' },
          icon('info', INFO_SVG),
          el('h4', { class: 'pricing-pay__result-title' }, '支付功能正在开通中，敬请期待'),
          el('p', { class: 'pricing-pay__msg' }, '当前可继续使用免费版体验完整流程。'),
          el(
            'div',
            { class: 'pricing-pay__actions' },
            button('返回方案列表', 'ghost', onBack)
          )
        )
      );
      return;
    }

    // failed（默认失败态）
    content.appendChild(
      el(
        'div',
        { class: 'pricing-pay__state pricing-pay__state--failed' },
        icon('error', INFO_SVG),
        el('h4', { class: 'pricing-pay__result-title' }, '支付未完成'),
        el('p', { class: 'pricing-pay__msg' }, message || '支付失败，请稍后重试。'),
        el(
          'div',
          { class: 'pricing-pay__actions' },
          button('重试', 'primary', onRetry),
          button('返回方案列表', 'ghost', onBack)
        )
      )
    );
  }

  return { root, update };
}

export default { createPayPanel };
