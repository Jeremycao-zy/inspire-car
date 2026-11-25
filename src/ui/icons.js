/**
 * icons.js — 凯迪拉克式线性图标集（车库导航 / 快捷动作 / 顶部入口）
 *
 * 设计约定：
 *  · 统一 24×24 视窗、1.5 线宽、圆角端点、无填充；尺寸交给 CSS（18/20px）控制。
 *  · 描边一律 currentColor，天然继承宿主文字色，深浅主题无需各写一套。
 *  · aria-hidden="true"：图标是文字的视觉补充，不额外进入无障碍树。
 *  · 纯字符串导出：注入 DOM 时必须走 el() 的 html: 属性（包一层 span），
 *    不能作为普通子节点传入，否则会被 createTextNode 转义成字面代码。
 */

/** 所有图标共用的 SVG 根属性。 */
const SVG_ATTRS =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

/**
 * 把 path 片段包成统一规格的 SVG 字符串。
 * @param {string} body 内部 path / circle 等图形片段
 * @returns {string} 可直接注入 innerHTML 的 SVG 字符串
 */
function lineIcon(body) {
  return `<svg ${SVG_ATTRS}>${body}</svg>`;
}

/** 车库（汽车轮廓：车身 + 车窗 + 双轮） */
export const ICON_GARAGE = lineIcon(
  '<path d="M4 16h16a1 1 0 0 0 1-1v-2a2 2 0 0 0-1.4-1.9L17 10H7l-2.6 1.1A2 2 0 0 0 3 13v2a1 1 0 0 0 1 1Z"/>' +
    '<path d="M7 10l1.5-3A1.5 1.5 0 0 1 9.9 6h4.2a1.5 1.5 0 0 1 1.4 1l1.5 3"/>' +
    '<path d="M3 14h18"/>' +
    '<circle cx="7.5" cy="16" r="1"/>' +
    '<circle cx="16.5" cy="16" r="1"/>'
);

/**
 * 车库（SL 跑车侧视线稿）：用户最早提供的 subscribe-car.png（180×53，透明底黑线稿）。
 * 非 SVG 图标——导出的是宿主 span 需要追加的修饰类名，由 garage.js 拼进 class，
 * 实体靠 CSS mask + currentColor 上色（见 garage.css 的 .garage-nav__icon--carline）。
 */
export const ICON_GARAGE_CARLINE = 'garage-nav__icon--carline';

/** 轮毂（外圈 + 轮毂盖 + 四根辐条） */
export const ICON_WHEELS = lineIcon(
  '<circle cx="12" cy="12" r="9"/>' +
    '<circle cx="12" cy="12" r="3"/>' +
    '<path d="M12 3v6M12 15v6M3 12h6M15 12h6"/>'
);

/** 论坛（对话气泡 + 两行文字线） */
export const ICON_FORUM = lineIcon(
  '<path d="M6 5h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 3v-3H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z"/>' +
    '<path d="M8 10h8M8 13h5"/>'
);

/** 资讯（文档折角 + 三行文字线） */
export const ICON_NEWS = lineIcon(
  '<path d="M5 4h11l3 3v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z"/>' +
    '<path d="M15 4v4h4"/>' +
    '<path d="M7 12h8M7 15h8M7 18h5"/>'
);

/** 新建方案（加号） */
export const ICON_PLUS = lineIcon('<path d="M12 5v14M5 12h14"/>');

/** 查看方案（三层叠放） */
export const ICON_LAYERS = lineIcon(
  '<path d="m12 3 9 5-9 5-9-5 9-5Z"/>' +
    '<path d="m3 13 9 5 9-5"/>' +
    '<path d="m3 17 9 5 9-5"/>'
);

/** 订阅方案（宝石 / 钻石切面，呼应品牌徽标语言） */
export const ICON_SUBSCRIBE = lineIcon(
  '<path d="M7 3h10l4 6-9 12L3 9l4-6Z"/>' +
    '<path d="M3 9h18"/>' +
    '<path d="m9 3-2 6 5 12 5-12-2-6"/>'
);

/** 登录（用户头像轮廓） */
export const ICON_LOGIN = lineIcon(
  '<circle cx="12" cy="8" r="4"/>' +
    '<path d="M4 21a8 8 0 0 1 16 0"/>'
);
