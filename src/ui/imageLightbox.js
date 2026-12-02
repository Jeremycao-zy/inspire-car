/**
 * imageLightbox.js — 论坛贴文图片的全屏灯箱查看器
 *
 * 设计要点：
 *   · 单例：同一时间只允许一个灯箱，重复打开会先销毁旧的，避免叠加。
 *   · 交互：点遮罩 / 点关闭按钮 / 按 Esc 关闭；多图时左右按钮 + ← → 键切换。
 *   · 无障碍：role="dialog" + aria-modal，打开时把焦点移到关闭按钮，
 *     关闭后焦点还给触发元素；打开期间锁定 body 滚动。
 *   · 动效克制：120–200ms 淡入 + 轻微缩放，尊重 prefers-reduced-motion。
 *
 * 用法：
 *   import { openImageLightbox } from './imageLightbox.js';
 *   openImageLightbox({ urls: ['/a.jpg', '/b.jpg'], index: 0, alt: '贴文图片' });
 */

import './imageLightbox.css';

let current = null; // { root, keydown, prevFocus, prevOverflow }

function closeLightbox() {
  if (!current) return;
  const { root, keydown, prevFocus, prevOverflow } = current;
  current = null;
  document.removeEventListener('keydown', keydown, true);
  document.body.style.overflow = prevOverflow;
  root.classList.remove('is-open');
  // 等淡出结束再移除，避免动画被截断
  const done = () => root.remove();
  root.addEventListener('transitionend', done, { once: true });
  setTimeout(done, 260); // 兜底：transitionend 未触发也能清理
  if (prevFocus && typeof prevFocus.focus === 'function') {
    try {
      prevFocus.focus({ preventScroll: true });
    } catch {
      /* 元素可能已卸载，忽略 */
    }
  }
}

/**
 * @param {{ urls: string[], index?: number, alt?: string }} opts
 */
export function openImageLightbox({ urls = [], index = 0, alt = '' } = {}) {
  const list = (Array.isArray(urls) ? urls : []).filter(Boolean);
  if (!list.length) return;

  // 已开着就关掉旧的，保证单例
  if (current) closeLightbox();

  const prevFocus = document.activeElement;
  const prevOverflow = document.body.style.overflow;
  let i = Math.min(Math.max(0, index | 0), list.length - 1);
  const multi = list.length > 1;

  const root = document.createElement('div');
  root.className = 'img-lightbox';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', '图片查看');

  const img = document.createElement('img');
  img.className = 'img-lightbox__img';
  img.alt = alt;
  img.draggable = false;

  const counter = document.createElement('div');
  counter.className = 'img-lightbox__counter';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'img-lightbox__close';
  closeBtn.setAttribute('aria-label', '关闭图片查看');
  closeBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'img-lightbox__nav img-lightbox__nav--prev';
  prevBtn.setAttribute('aria-label', '上一张');
  prevBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'img-lightbox__nav img-lightbox__nav--next';
  nextBtn.setAttribute('aria-label', '下一张');
  nextBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';

  function render() {
    img.src = list[i];
    counter.textContent = multi ? `${i + 1} / ${list.length}` : '';
    counter.hidden = !multi;
    prevBtn.hidden = !multi;
    nextBtn.hidden = !multi;
    // 切换时给新图一点淡入，避免生硬替换
    img.classList.remove('is-swap');
    void img.offsetWidth; // 强制重排以重启动画
    img.classList.add('is-swap');
  }

  function step(delta) {
    if (!multi) return;
    i = (i + delta + list.length) % list.length;
    render();
  }

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeLightbox();
  });
  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    step(-1);
  });
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    step(1);
  });
  // 点遮罩（非图片/非按钮）关闭
  root.addEventListener('click', (e) => {
    if (e.target === root) closeLightbox();
  });

  const keydown = (e) => {
    if (!current) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeLightbox();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      step(1);
    } else if (e.key === 'Tab') {
      // 简易焦点陷阱：只在灯箱内的可聚焦元素间循环
      const focusables = [closeBtn, prevBtn, nextBtn].filter((b) => !b.hidden);
      if (!focusables.length) return;
      const idx = focusables.indexOf(document.activeElement);
      const nextIdx = e.shiftKey
        ? (idx <= 0 ? focusables.length - 1 : idx - 1)
        : (idx === focusables.length - 1 ? 0 : idx + 1);
      e.preventDefault();
      focusables[nextIdx].focus();
    }
  };
  document.addEventListener('keydown', keydown, true);

  root.append(img, closeBtn, prevBtn, nextBtn, counter);
  document.body.appendChild(root);
  document.body.style.overflow = 'hidden';

  render();
  // 下一帧加 is-open，让首次打开有淡入
  requestAnimationFrame(() => root.classList.add('is-open'));
  closeBtn.focus({ preventScroll: true });

  current = { root, keydown, prevFocus, prevOverflow };
}

export default openImageLightbox;
