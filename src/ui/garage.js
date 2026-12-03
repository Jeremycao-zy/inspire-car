/**
 * garage.js — 「灵感车库」第一层入口页
 *
 * · 顶部：字标 + 主题切换 / 订阅 / 登录（导航已移到车模下方）
 * · 首页：超大居中 3D 车模 + 一排图标（车库 / 轮毂 / 论坛 / 资讯 + 新建方案）
 * · 方案网格与小灵入口已从首页移除，但数据与切页逻辑完整保留
 *
 * 存储：localStorage key = `inspire-car-plans`
 * 新建方案 → onEnter(plan) 进入第二层 TUNING STUDIO
 * 第二层返回时调用 upsertPlan(rec) 保存并刷新（隐藏的）网格
 */

import * as THREE from 'three';
import { loadGLB, boxOf } from '../core/glb.js';
import { PRESET_CAR_URL, HERO_CAR_URL } from '../core/presetCar.js';
import { previewEngine, previewParamsOf, clearCarSourceCache } from './planPreview.js';
import { currentUser, logout, authFetch } from '../auth.js';
import { openPricingModal } from './subscribe.js';
import { onQuotaChange, refreshQuota, showPlanLimitReached } from './quota.js';
import { openLegalModal } from './legalModal.js';
import { mountThemeToggle } from './theme.js';
import { mountWheelWarehouse } from './wheelWarehouse.js';
import { createForum, createNews } from './community.js';
import './garage.css';
import { complianceBadge } from './compliance.js';
import {
  ICON_GARAGE_CARLINE,
  ICON_WHEELS,
  ICON_FORUM,
  ICON_NEWS,
  ICON_PLUS,
  ICON_SUBSCRIBE,
  ICON_LOGIN,
} from './icons.js';
import logoWordmarkUrl from '../assets/logo-wordmark-white.png';

/**
 * 方案按登录用户隔离：每个用户一套命名空间，互不串台。
 * 未登录也能浏览主页（登录入口在右上角），此时回落到 anon，避免 KeyError。
 */
function storageKey() {
  const u = currentUser();
  return `inspire-car-plans:${u?.id || 'anon'}`;
}

/** 车库卡位下限：自建方案不足此数时，用空白占位卡补足（初始全空白，随用户创作逐个填入） */
const GARAGE_MIN_SLOTS = 3;

function $(sel) {
  return document.querySelector(sel);
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'value' && 'value' in node) node.value = v;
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

/** 卡片展示名：优先用户/系统设置过的方案名（「未命名方案」视为未定制），
 *  其次 AI 识别出的车辆名称，最后兜底「未命名方案」 */
function planDisplayName(plan) {
  const t = plan?.title;
  if (t && t !== '未命名方案') return t;
  return plan?.params?.realSpecs?.fullName || t || '未命名方案';
}

function formatDate(ts) {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function readPlans() {
  try {
    const raw = localStorage.getItem(storageKey());
    if (raw) return migrateLegacyRedPaint(JSON.parse(raw));
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * 一次性迁移：早期版本默认车漆是竞速红 #c8102e，改默认白色之前保存的
 * 存量方案里都带着这个红值，进改装间恢复参数时整车会变红。
 * 统一洗成 #ffffff（白色着色叠加 = 透出原车贴图，保持原有状态显示）。
 * 用 flag 保证只跑一次，用户之后主动选的红色不会被误清。
 */
function migrateLegacyRedPaint(plans) {
  if (!Array.isArray(plans)) return plans;
  const flagKey = storageKey() + ':red-paint-migrated';
  try {
    if (localStorage.getItem(flagKey)) return plans;
    localStorage.setItem(flagKey, '1');
  } catch {
    /* ignore */
  }
  let changed = false;
  for (const p of plans) {
    const c = p?.params?.bodyColor;
    if (typeof c === 'string' && c.toLowerCase() === '#c8102e') {
      p.params.bodyColor = '#ffffff';
      p.params.bodySolid = false;
      changed = true;
    }
  }
  if (changed) writePlans(plans);
  return plans;
}

function writePlans(plans) {
  try {
    localStorage.setItem(storageKey(), JSON.stringify(plans));
  } catch (e) {
    console.error('保存方案失败(不可序列化?):', e && e.message);
    /* ignore */
  }
}

function getPlans() {
  const stored = readPlans();
  // 只展示用户自建方案；历史灌入的演示方案(demo-*)一律过滤并清理，不再预置演示车
  const real = (stored || []).filter((p) => !String(p?.id || '').startsWith('demo-'));
  if (stored && stored.length !== real.length) writePlans(real);
  return real;
}

function upsertPlan(plan) {
  if (!plan || !plan.id) return readPlans() || [];
  if (!plan.updatedAt) plan.updatedAt = Date.now();
  const plans = readPlans() || [];
  const idx = plans.findIndex((p) => p.id === plan.id);
  if (idx >= 0) plans[idx] = plan;
  else plans.unshift(plan);
  writePlans(plans);
  pushPlanToServer(plan); // 登录态下同步到服务端，跨设备可见
  return plans;
}

/** 合并本地与服务端方案：按 id 去重，保留 updatedAt 较新的一份 */
function mergePlans(local, remote) {
  const map = new Map();
  for (const p of [...(remote || []), ...(local || [])]) {
    if (!p || !p.id) continue;
    const prev = map.get(p.id);
    if (!prev || (p.updatedAt || 0) >= (prev.updatedAt || 0)) map.set(p.id, p);
  }
  return [...map.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * 登录态下把单个方案推送到服务端（best-effort，失败不阻塞本地）。
 *
 * 新建方案超过套餐上限（PLAN_LIMIT_REACHED）时的反馈分两种：
 *   · 用户主动保存 / 新建（默认）→ 弹提示层。否则用户以为已同步云端，换设备后方案凭空消失。
 *   · 启动时回传历史方案（silent）→ 只记日志。刚进首页就被拦太唐突，用户还没做任何操作。
 * 其余错误（离线 / 网络抖动）一律静默，避免刷屏。
 *
 * @param {object} plan
 * @param {{silent?:boolean}=} o
 */
async function pushPlanToServer(plan, { silent = false } = {}) {
  const u = currentUser();
  if (!u?.id || !plan?.id) return;
  try {
    const res = await authFetch('/api/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(plan),
    });
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (data?.error === 'PLAN_LIMIT_REACHED') {
      if (silent) {
        console.warn(
          '[plans] 启动同步被方案上限拒绝（已静默）：',
          `limit=${data.limit}`,
          `used=${data.used}`,
          `plan=${data.plan}`
        );
        return;
      }
      showPlanLimitReached({
        limit: data.limit,
        used: data.used,
        plan: data.plan,
        message: data.message,
      });
    }
  } catch (e) {
    /* 离线/失败：本地已保存，下次进入会再次尝试同步 */
  }
}

/** 登录态下从服务端删除方案（best-effort） */
async function removePlanFromServer(id) {
  const u = currentUser();
  if (!u?.id || !id) return;
  try {
    await authFetch(`/api/plans/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (e) {
    /* ignore */
  }
}

/* ---------------------------- 3D 预览（Hero） ---------------------------- */

/**
 * 把焊接在单个 BufferGeometry 里的车身与四轮按三角形聚类拆成 5 份。
 *
 * 背景：首页这台 base-high-shaded.glb 只有 1 个 mesh / 1 个 material，轮子与车身
 * 焊在同一 geometry 里（连通分量多达 3 万+，无法按连通性拆）。按三角形重心到轮心的
 * 归一化椭球距离归类；每个部分只复制自己真正用到的顶点并做索引重映射，5 份顶点
 * 总数 ≈ 原顶点数，不会 5 倍爆内存。轮心优先用独立调研员对 698083 个顶点做
 * Hough 环拟合的实测常量（见 KNOWN_WHEEL_CENTERS），车型不匹配时回退质心法。
 *
 * @param {THREE.Mesh} mesh 源网格（要求 position/normal/uv 均为普通 BufferAttribute）
 * @returns {{body: THREE.BufferGeometry, wheels: THREE.BufferGeometry[], centers: THREE.Vector3[], size: THREE.Vector3}|null}
 *          识别失败返回 null，调用方保持原网格不变（优雅降级）
 */
/* base-high-shaded.glb 实测基准（Explore-wheel-geometry 用 Draco 解码 + Hough 环拟合，
 * 报告已发 team-lead）：W=0.9022 / H=0.3802 / L=1.9027；轮轴沿 X。
 * 顺序必须和下方 quadrants 一致：X-Z- / X+Z- / X-Z+ / X+Z+。 */
const KNOWN_CAR_SIZE = { width: 0.9022, height: 0.3802, length: 1.9027 };
const KNOWN_WHEEL_CENTERS = [
  [-0.375, 0.145, -0.657],
  [0.375, 0.145, -0.657],
  [-0.375, 0.145, 0.512],
  [0.375, 0.145, 0.512],
];
/* 轮心椭球半径。x = 轮轴方向的半厚，y/z = 轮胎在竖直/车长方向的半径。
 * 保持轮胎全半径（0.155/0.170）以完整切下轮胎圆盘；翼子板误分不靠缩小半径解决
 * （那会连胎面一起削掉，见 0700f39 回归），而在下方用一条精准规则排除。
 *
 * 翼子板判据的依据（离线逐三角形实测，非猜测）：把 dy>=0.12 的三角形按轮轴
 * 方向 dx 分开统计，100% 落在 dx<0（轮心内侧一片局部弧面），dx>0 一个都没有；
 * 真正的轮胎胎冠是绕 X 轴的圆柱面，必然在 dx 正负两侧对称分布。故 dy>=0.115
 * 的这一整片是车身翼子板，不是轮胎，分离时必须留在车身。 */
const FENDER_DY_MAX = 0.115; // 相对轮心：高于此高度的归车身（翼子板），低于此的才是轮胎
const KNOWN_WHEEL_RADII = { x: 0.095, y: 0.155, z: 0.170 };

function splitWeldedWheels(mesh) {
  const geo = mesh?.geometry;
  const pos = geo?.getAttribute?.('position');
  if (!pos || !geo.index) throw new Error('几何体缺少 position 或 index');
  for (const attr of Object.values(geo.attributes)) {
    if (!attr.isBufferAttribute) throw new Error('遇到 InterleavedBufferAttribute，跳过分割');
  }
  const vertexCount = pos.count;
  const triCount = Math.floor(geo.index.count / 3);
  if (vertexCount < 1000 || triCount < 1000) throw new Error('几何体规模异常');

  // 包围盒 → 自适应尺度与轮心象限（车长 Z / 车宽 X / 车高 Y）
  const box = new THREE.Box3().setFromBufferAttribute(pos);
  const size = box.getSize(new THREE.Vector3());
  const width = size.x;
  const height = size.y;
  const length = size.z;
  if (!(width > 0.01 && height > 0.01 && length > 0.01)) throw new Error('包围盒尺寸异常');

  const lowY = box.min.y + height * 0.35;
  const midX = (box.min.x + box.max.x) * 0.5;
  const midZ = (box.min.z + box.max.z) * 0.5;
  const quadrants = [[], [], [], []];
  for (let i = 0; i < vertexCount; i++) {
    if (pos.getY(i) > lowY) continue;
    // 索引 = X 符号 (0/1) + Z 符号 (0/2)
    const q = (pos.getX(i) >= midX ? 1 : 0) + (pos.getZ(i) >= midZ ? 2 : 0);
    quadrants[q].push(i);
  }
  // 包围盒与实测车型一致 → 直接用实测轮心/椭球半径；否则回退质心法并按比例缩放半径。
  const matchesKnown =
    Math.abs(width - KNOWN_CAR_SIZE.width) / KNOWN_CAR_SIZE.width < 0.1 &&
    Math.abs(height - KNOWN_CAR_SIZE.height) / KNOWN_CAR_SIZE.height < 0.1 &&
    Math.abs(length - KNOWN_CAR_SIZE.length) / KNOWN_CAR_SIZE.length < 0.1;

  let centers;
  let rx;
  let ry;
  let rz;
  if (matchesKnown) {
    centers = KNOWN_WHEEL_CENTERS.map((c) => new THREE.Vector3(c[0], c[1], c[2]));
    rx = KNOWN_WHEEL_RADII.x;
    ry = KNOWN_WHEEL_RADII.y;
    rz = KNOWN_WHEEL_RADII.z;
  } else {
    console.warn('[garage-preview] 车模尺寸与实测基准不符，车轮分割回退质心法', {
      width: +width.toFixed(4),
      height: +height.toFixed(4),
      length: +length.toFixed(4),
    });
    centers = quadrants.map((ids) => {
      if (ids.length < 200) throw new Error('低位四象限样本不足，无法定位四个轮子');
      let x = 0;
      let y = 0;
      let z = 0;
      for (const i of ids) {
        x += pos.getX(i);
        y += pos.getY(i);
        z += pos.getZ(i);
      }
      return new THREE.Vector3(x / ids.length, y / ids.length, z / ids.length);
    });
    rx = width * 0.105;
    ry = height * 0.408;
    rz = length * 0.089;
  }
  const invRx2 = 1 / (rx * rx);
  const invRy2 = 1 / (ry * ry);
  const invRz2 = 1 / (rz * rz);
  const srcIndex = geo.index.array;
  const partOfTri = new Uint8Array(triCount); // 0 = 车身，1..4 = 对应轮子
  for (let t = 0; t < triCount; t++) {
    const a = srcIndex[t * 3];
    const b = srcIndex[t * 3 + 1];
    const c = srcIndex[t * 3 + 2];
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
    const x = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3;
    const y = (pos.getY(a) + pos.getY(b) + pos.getY(c)) / 3;
    const z = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3;
    let best = 2;
    let bestDist = Infinity;
    for (let k = 0; k < 4; k++) {
      const dx = (x - centers[k].x) * invRx2 * (x - centers[k].x);
      const dy = (y - centers[k].y) * invRy2 * (y - centers[k].y);
      const dz = (z - centers[k].z) * invRz2 * (z - centers[k].z);
      const d = dx + dy + dz;
      if (d < bestDist) {
        bestDist = d;
        best = k;
      }
    }
    if (bestDist >= 1) continue;
    // 轮拱上方的白色翼子板弧面：几何上嵌在椭球内、且与胎冠同色域，只靠距离无法排除。
    // 实测 dy>=0.115 的三角形全部是 dx<0 的局部车身面板（真胎冠应对称分布正负 dx），
    // 强制留在车身（partOfTri=0），100% 时才不会随轮飞走在车身留黑缺口。
    const dyRel = y - centers[best].y;
    if (dyRel > FENDER_DY_MAX) continue;
    partOfTri[t] = best + 1;
  }

  const triCounts = [0, 0, 0, 0, 0];
  for (let t = 0; t < triCount; t++) triCounts[partOfTri[t]]++;
  for (let k = 1; k <= 4; k++) {
    if (triCounts[k] < 300) throw new Error(`第 ${k} 个轮子只分到 ${triCounts[k]} 个三角形`);
  }
  if (triCounts[0] < triCount * 0.4) throw new Error('车身三角形过少，分割结果不可信');

  // 每份只复制自己用到的顶点：一次索引重映射 + 逐 attribute 拷贝（含 uv/normal）
  const oldToNew = new Int32Array(vertexCount);
  const parts = [];
  for (let p = 0; p < 5; p++) {
    oldToNew.fill(-1);
    let used = 0;
    const newIndex = new Uint32Array(triCounts[p] * 3);
    let cursor = 0;
    for (let t = 0; t < triCount; t++) {
      if (partOfTri[t] !== p) continue;
      for (let j = 0; j < 3; j++) {
        const v = srcIndex[t * 3 + j];
        let nv = oldToNew[v];
        if (nv < 0) {
          nv = used;
          oldToNew[v] = nv;
          used++;
        }
        newIndex[cursor++] = nv;
      }
    }
    if (used === 0) throw new Error('分割结果出现空几何体');

    const partGeo = new THREE.BufferGeometry();
    for (const [name, attr] of Object.entries(geo.attributes)) {
      const itemSize = attr.itemSize;
      const src = attr.array;
      const dst = new src.constructor(used * itemSize);
      for (let v = 0; v < vertexCount; v++) {
        const nv = oldToNew[v];
        if (nv < 0) continue;
        for (let c = 0; c < itemSize; c++) dst[nv * itemSize + c] = src[v * itemSize + c];
      }
      partGeo.setAttribute(name, new THREE.BufferAttribute(dst, itemSize, attr.normalized));
    }
    partGeo.setIndex(new THREE.BufferAttribute(newIndex, 1));
    parts.push(partGeo);
  }
  return { body: parts[0], wheels: parts.slice(1), centers, size };
}

function startPreview(container, splitMount) {
  let disposed = false;
  let renderer, scene, camera, ro, model, pivot, raf;

  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch {
    return { resume() {}, pause() {} };
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  container.appendChild(renderer.domElement);
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.cursor = 'grab';
  renderer.domElement.style.touchAction = 'none';

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(40, 1, 0.05, 200);

  /* 车模归一后的车体半尺寸（载入后按实际模型算出，不写死）。
     h = 水平扫掠半径（Y 轴自转时取"长/宽"里更大的那个的一半）
     v = 竖直扫掠半径（俯仰/侧摆时取"高/宽"里更大的那个的一半）
     用这两个而不是"外接球"，是为了既保证完整可见、又不会把车缩得太小。 */
  let carExtent = { h: 1.6, v: 0.7 };

  /**
   * 按「外接球 + 当前容器宽高比」自适应求解相机距离。
   *
   * ⚠️ 原先相机位置是**写死**的 (2.2, 0.9, 2.7)，注释里按 572×260 的旧画布算过"占高 43% 有余量"，
   * 但容器比例一变化（窗口变宽变矮、单列布局），实际可视范围就装不下车，
   * 车会被 `.garage-hero__preview` 的 `overflow:hidden` 从下边缘硬切掉。
   * 外接球求解能保证**任意容器比例 + 任意自转角度**下整车都在画面内。
   */
  function fitCamera() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (!w || !h) return;
    const tanV = Math.tan((camera.fov * Math.PI) / 360);
    const tanH = tanV * (w / h);
    // 竖直/水平两个方向各算一个所需距离，取较大者。
    // carExtent.h/v 本身已是「约束运动」(360°偏航 + ±12°俯仰 + ±3°侧摆) 下的真实投影上界；
    // 1.22 ≈ 四周留 22% 余量：用户反馈车模过大、车尾被压边，改成产品展示式的留白构图，
    // 任何自转角度下整车（含车尾/后轮/车顶）都完整落在 overflow:hidden 容器内。
    const dist = Math.max(carExtent.v / tanV, carExtent.h / tanH) * 1.22;
    const dir = new THREE.Vector3(2.2, 0.9, 2.7).normalize();
    camera.position.copy(dir.multiplyScalar(dist));
    // 视点略低于车心 → 车在画面中略微上移，底部不贴边（原来 lookAt 在车心上方 0.1，反而把车压低）
    camera.lookAt(0, -carExtent.v * 0.1, 0);
    camera.updateProjectionMatrix();
  }
  fitCamera();

  scene.add(new THREE.HemisphereLight(0xffffff, 0xc2ccd6, 1.05));
  const key = new THREE.DirectionalLight(0xffffff, 2.3);
  key.position.set(5, 8, 6);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xcfe0ff, 0.9);
  fill.position.set(-6, 3, -4);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xffffff, 1.1);
  rim.position.set(0, 4, -7);
  scene.add(rim);

  // 软接触阴影
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20),
    new THREE.ShadowMaterial({ opacity: 0.16 })
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -1.2;
  scene.add(shadow);

  ro = new ResizeObserver(() => {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // 容器比例变化后重新取景，避免车被切（原实现只更新 aspect，视距不变）
    fitCamera();
  });
  ro.observe(container);

  /* ---- 车轮分离滑轨：车模下方、图标条上方 ---- */
  let wheelGroups = [];
  let modelSize = new THREE.Vector3(0.9, 0.38, 1.9);
  let splitT = 0;
  let splitReady = false;
  let splitDragging = false;
  let splitRange = null;
  let onSplitUp = null;

  if (splitMount) {
    splitRange = el('input', {
      class: 'garage-wheel-split__range',
      type: 'range',
      min: '0',
      max: '100',
      step: '1',
      value: '0',
      'aria-label': '车轮分离',
      title: '车轮分离',
    });
    // 用户要求：滑轨只留本体，不显示「车轮分离」label 与「0%」数值
    // （无障碍名由 input 的 aria-label / title 承担）。
    splitMount.appendChild(splitRange);

    const onSplitInput = () => {
      const pct = Math.max(0, Math.min(100, Number(splitRange.value) || 0));
      setWheelSplit(pct / 100);
      if (!splitDragging) auto = false; // 键盘调节时同样暂停自转，change 时恢复
    };
    const onSplitDown = () => {
      splitDragging = true;
      auto = false;
    };
    onSplitUp = () => {
      if (!splitDragging) return;
      splitDragging = false;
      auto = true;
    };
    const onSplitChange = () => {
      if (!splitDragging) auto = true;
    };
    splitRange.addEventListener('input', onSplitInput);
    splitRange.addEventListener('change', onSplitChange);
    splitRange.addEventListener('pointerdown', onSplitDown);
    splitRange.addEventListener('pointercancel', onSplitUp);
    window.addEventListener('pointerup', onSplitUp);
  }

  /**
   * t=0 复原，t=1 四轮沿 X 轴向外滑出 0.32W，并沿长轴 ±0.05L 轻微扩散。
   * 车身不动；分割失败时为空操作（滑轨会被禁用）。
   * @param {number} t 0..1
   */
  function setWheelSplit(t) {
    const k = Math.max(0, Math.min(1, Number(t) || 0));
    splitT = k;
    if (!wheelGroups.length) return;
    const maxX = modelSize.x * 0.32;
    const maxZ = modelSize.z * 0.05;
    for (const holder of wheelGroups) {
      const base = holder.userData.wheelBase;
      if (!base) continue;
      holder.position.set(
        base.x + Math.sign(base.x || 1) * k * maxX,
        base.y,
        base.z + Math.sign(base.z || 1) * k * maxZ
      );
    }
  }

  // 11.4MB 车模不挡首屏：等首帧画完、浏览器空闲再拉（进门立即可交互，车稍后登场）
  const loadHeroModel = () => {
    if (disposed) return;
    loadGLB(HERO_CAR_URL, { progress: false })
      .then(({ group }) => {
        if (disposed) return;
        pivot = new THREE.Group();
        const box = boxOf(group);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        group.position.sub(center); // 以轮心/几何中心为原点
        const maxDim = Math.max(size.x, size.y, size.z) || 1;
        const scale = 3.0 / maxDim;
        pivot.scale.setScalar(scale);

        /* 一次性三角形聚类分割：把焊在同一 geometry 里的四轮拆成可独立平移的 Group。
         * 任何异常都保留原 mesh，只禁用滑轨，绝不让车模破面或消失。 */
        try {
          let source = null;
          group.traverse((o) => {
            if (o.isMesh && !source) source = o;
          });
          if (!source) throw new Error('未找到可分割的网格');
          const split = splitWeldedWheels(source);
          if (!split) throw new Error('分割返回空结果');

          const body = new THREE.Mesh(split.body, source.material);
          body.castShadow = source.castShadow;
          body.receiveShadow = source.receiveShadow;
          group.remove(source);
          group.add(body);

          wheelGroups = split.wheels.map((geo, k) => {
            const c = split.centers[k];
            geo.translate(-c.x, -c.y, -c.z); // 轮子几何以自身轮心为本地原点
            const wheelMesh = new THREE.Mesh(geo, source.material);
            wheelMesh.castShadow = source.castShadow;
            wheelMesh.receiveShadow = source.receiveShadow;
            const holder = new THREE.Group();
            holder.position.copy(c);
            holder.userData.wheelBase = c.clone();
            holder.add(wheelMesh);
            group.add(holder);
            return holder;
          });
          modelSize.copy(split.size);
          splitReady = true;
          setWheelSplit(splitT); // 若用户提前拖过滑轨，立即套用当前值
        } catch (e) {
          wheelGroups = [];
          splitReady = false;
          console.warn('[garage-preview] 车轮分离分割失败，保留原车模：', e?.message || e);
          if (splitRange) splitRange.disabled = true;
          if (splitMount) splitMount.classList.add('garage-wheel-split--unavailable');
        }

        pivot.add(group);
        scene.add(pivot);
        // 用缩放后的真实车体范围重新取景（自转/俯仰到最大投影时也能完整装下）
        const sx = size.x * scale;
        const sy = size.y * scale;
        const sz = size.z * scale;
        const hh = 0.5 * Math.max(sx, sz); // 水平：自转时取长/宽里更大的
        const vv = 0.5 * Math.max(sy, sz); // 竖直：俯仰/侧摆时取高/宽里更大的
        if (Number.isFinite(hh) && Number.isFinite(vv) && hh > 0.2) {
          carExtent = { h: hh, v: vv };
          fitCamera();
        }
      })
      .catch((e) => {
        console.warn('[garage-preview] 车模载入失败', e);
      });
  };
  requestAnimationFrame(() => {
    if (window.requestIdleCallback) requestIdleCallback(loadHeroModel, { timeout: 2500 });
    else setTimeout(loadHeroModel, 500);
  });

  /* 复合转动：Y 轴匀速自转 + X 轴俯仰摆动 + Z 轴轻微侧摆。
     三轴用互不相同的频率，形成不重复的李萨如式姿态变化。

     为什么 X 轴是"摆动"而不是连续翻滚：
       车翻过来会露出底盘，展示效果很怪。小幅俯仰（±12°左右）既让动作
       明显变复杂，又始终保持车顶朝上、姿态可读。

     为什么用 dt 时间累积而不是每帧固定增量：
       固定增量会让转速随帧率漂移（120Hz 屏快一倍）。按秒累积才是真匀速。 */
  const SPIN = {
    yawSpeed: 0.24, // Y 轴自转角速度（弧度/秒，约 14°/s）
    pitchAmp: 0.21, // X 轴俯仰摆幅（弧度，约 ±12°）
    pitchHz: 0.09,  // X 轴摆动频率（Hz，周期约 11s）
    rollAmp: 0.05,  // Z 轴侧摆摆幅（弧度，约 ±3°）
    // 与 pitchHz 的比值取黄金比例（0.09 / 1.618）：无理数比 → 两轴永不同步，
    // 姿态不会周期性重复。若取 1.5、2 这类整数/有理比，每 20 来秒就会转回原样。
    rollHz: 0.0556, // Z 轴摆动频率（Hz，周期约 18s）
  };

  let auto = true;
  let dragging = false;
  let dragPointerId = -1;
  let startX = 0;
  let startYaw = 0;
  const YAW_DRAG_SENS = 0.008; // 水平拖动灵敏度：弧度/像素
  let yaw = 0;
  let phase = 0;
  let lastT = 0;
  let running = false;

  function loop(now) {
    // 每帧先续约：pause() 会把 running 置 false 并在下一帧退出循环，
    // 隐藏期间不再消耗任何 GPU / CPU（iOS 上持续空渲染会触发 jetsam 杀进程）。
    if (!running) return;
    const dt = lastT ? Math.min((now - lastT) / 1000, 0.1) : 0;
    lastT = now;

    if (pivot) {
      // 自动旋转：拖动时暂停 Yaw 自转，但 Pitch/Roll 摆动继续，保持姿态生动
      if (auto && !dragging) {
        yaw += SPIN.yawSpeed * dt;
      }
      phase += dt;
      pivot.rotation.y = yaw;
      pivot.rotation.x = Math.sin(phase * SPIN.pitchHz * Math.PI * 2) * SPIN.pitchAmp;
      pivot.rotation.z = Math.sin(phase * SPIN.rollHz * Math.PI * 2) * SPIN.rollAmp;
    }
    renderer.render(scene, camera);
    raf = requestAnimationFrame(loop);
  }

  function startLoop() {
    if (running || disposed) return;
    running = true;
    lastT = 0;
    raf = requestAnimationFrame(loop);
  }

  function stopLoop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  /* ---- 交互：拖拽旋转 + 松开恢复自动 ---- */
  const canvas = renderer.domElement;

  function onPointerDown(e) {
    // 只响应左键或触摸/笔；右键不触发
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    dragging = true;
    dragPointerId = e.pointerId;
    startX = e.clientX;
    startYaw = yaw;
    auto = false; // 拖动期间暂停 Yaw 自动增量
    canvas.style.cursor = 'grabbing';
  }

  function onPointerMove(e) {
    if (!dragging || e.pointerId !== dragPointerId) return;
    const dx = e.clientX - startX;
    yaw = startYaw + dx * YAW_DRAG_SENS;
  }

  function onPointerUp(e) {
    if (!dragging || e.pointerId !== dragPointerId) return;
    dragging = false;
    dragPointerId = -1;
    auto = true; // 松开后恢复自动旋转，从当前 yaw 继续
    canvas.style.cursor = 'grab';
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);

  startLoop();

  return {
    resume() {
      auto = true;
      startLoop();
    },
    pause() {
      auto = false;
      stopLoop();
    },
    /** 车轮分离进度 0..1，供外部入口 / 自动化验证调用 */
    setWheelSplit,
    getWheelSplit() {
      return splitT;
    },
    isSplitReady() {
      return splitReady;
    },
    dispose() {
      disposed = true;
      stopLoop();
      ro?.disconnect();
      // 释放车模 GPU 资源：renderer.dispose() 只释放渲染器内部对象，
      // 几何 / 材质 / 贴图的显存要靠逐个 dispose，否则 12MB Draco 车模
      // 解码后的显存会一直驻留（反复挂载几次就把 iOS 内存吃爆）。
      scene?.traverse((o) => {
        if (!o.isMesh) return;
        o.geometry?.dispose?.();
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) {
          for (const key of Object.keys(m || {})) {
            const v = m[key];
            if (v && v.isTexture) v.dispose();
          }
          m?.dispose?.();
        }
      });
      scene?.clear?.();
      canvas?.removeEventListener('pointerdown', onPointerDown);
      window?.removeEventListener('pointermove', onPointerMove);
      window?.removeEventListener('pointerup', onPointerUp);
      if (onSplitUp) window.removeEventListener('pointerup', onSplitUp);
      renderer?.dispose();
      renderer?.forceContextLoss?.();
      renderer?.domElement?.remove();
    },
  };
}

/* ---------------------------- 卡片 ---------------------------- */

/** 由方案 id 确定性生成条形码 SVG（真实条码：静区 + 宽窄相间条 + 首尾守卫条，纯装饰） */

function createCard(plan, onClick, onDelete, index = 0) {
  // 3D 预览画布挂载点（PreviewEngine 接管）
  const stage = el('div', { class: 'plan-card__stage' });
  if (!previewEngine.ok) {
    stage.appendChild(el('div', { class: 'plan-card__placeholder' }, '3D 预览不可用'));
  }

  const del = el(
    'button',
    {
      class: 'plan-card__del',
      title: '删除此方案',
      'aria-label': '删除此方案',
      onClick: (e) => {
        e.stopPropagation();
        onDelete?.(plan);
      },
    },
    '×'
  );

  // 信息层级：车型名（主）→ 描述（次）→ 元信息（弱）
  const info = el(
    'div',
    { class: 'plan-card__info' },
    el('h3', { class: 'plan-card__title' }, planDisplayName(plan)),
    plan.desc ? el('p', { class: 'plan-card__desc' }, plan.desc) : null,
    el(
      'div',
      { class: 'plan-card__meta' },
      el('span', { class: 'plan-card__meta-src' }, plan.carModelUrl ? 'AI 生成车模' : '预设车模'),
      complianceBadge(plan),
      plan.updatedAt || plan.createdAt
        ? el('span', { class: 'plan-card__meta-time' }, fmtTime(plan.updatedAt || plan.createdAt))
        : null
    )
  );

  const card = el(
    'article',
    { class: 'plan-card', onClick: () => onClick(plan) },
    del,
    stage,
    info,
    el('div', { class: 'plan-card__cta' }, '改装', el('span', { class: 'plan-card__cta-arrow' }, '→'))
  );

  // 卡片进入 DOM 后再挂载预览（需要 clientWidth/Height）
  if (previewEngine.ok) {
    requestAnimationFrame(() => previewEngine.mount(stage, previewParamsOf(plan), plan.carModelUrl));
  }
  return card;
}

/** 空白占位卡：车库卡位里还没有用户自建方案时展示，点击进入创作（拍照引导）。
 *  复用真实卡片的卡框/泡壳/品牌/条形码/底部结构，仅泡壳与文字为空槽提示，无 3D 预览。 */
function createBlankCard(index, onClick) {
  const stage = el(
    'div',
    { class: 'plan-card__stage plan-card__stage--blank' },
    el('div', { class: 'plan-card__blank' },
      el('div', {
        class: 'plan-card__blank-plus',
        html: '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
      }),
      el('div', { class: 'plan-card__blank-text' }, '上传照片，生成你的 3D 车模')
    )
  );
  const info = el(
    'div',
    { class: 'plan-card__info' },
    el('h3', { class: 'plan-card__title plan-card__title--blank' }, '空卡槽'),
    el('p', { class: 'plan-card__desc' }, 'AI 识别车型并生成可改装的 3D 模型')
  );
  return el(
    'article',
    { class: 'plan-card plan-card--blank', onClick },
    stage,
    info,
    el('div', { class: 'plan-card__cta' }, '新建', el('span', { class: 'plan-card__cta-arrow' }, '→'))
  );
}

/** 把时间戳格式化成「今天 / 昨天 / 3 天前 / 2026-09-01」 */
function fmtTime(v) {
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!t || Number.isNaN(t)) return '';
  const days = Math.floor((Date.now() - t) / 86400000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 30) return `${days} 天前`;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function createEmptyState(onNew) {
  return el(
    'div',
    { class: 'garage-empty' },
    el('div', {
      class: 'garage-empty__icon',
      html: '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13l1.6-4.2A2 2 0 0 1 6.5 7.5h11a2 2 0 0 1 1.9 1.3L21 13"/><path d="M3 13h18v4.5a1 1 0 0 1-1 1h-1.5a1 1 0 0 1-1-1V17H6.5v.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V13Z"/><circle cx="7" cy="15" r="1"/><circle cx="17" cy="15" r="1"/></svg>',
    }),
    el('h3', { class: 'garage-empty__title' }, '还没有改装方案'),
    el('p', { class: 'garage-empty__hint' }, '上传照片，开始改装'),
    el(
      'button',
      { class: 'gb-btn primary', onClick: onNew },
      el('span', { class: 'gb-btn__icon', html: ICON_PLUS }),
      '新建方案'
    )
  );
}

/* ---------------------------- 挂载 ---------------------------- */

/* 当前挂载实例的清理函数：重复 mountGarage 前先销毁旧实例，
 * 否则旧 hero 的 WebGLRenderer（含 12MB 车模显存）会永久泄漏——
 * iOS Safari 的 WebGL 上下文数量和内存都有硬上限，泄漏几次就是
 * "此网页重复出现问题" 崩溃。 */
let _activeCleanup = null;

/**
 * @param {object} o
 * @param {(plan:any)=>void} [o.onEnter] 进入 TUNING STUDIO
 * @param {()=>void} [o.onLogin] 右上角「登录」按钮回调（由 main.js 打开登录浮层）
 * @param {object|null} [o.user] 初始登录用户
 * @param {Element} [o.mount] 挂载根节点
 */
export function mountGarage({ onEnter, onLogin, onNewWheel, user: initialUser, mount } = {}) {
  const root = mount || $('#garage');
  if (!root) return null;
  if (_activeCleanup) {
    try {
      _activeCleanup();
    } catch (e) {
      console.warn('[garage] 旧实例清理失败', e);
    }
    _activeCleanup = null;
  }
  root.innerHTML = '';
  root.classList.remove('hidden');

  let preview = null;
  let aiOrb = null;
  // 轮毂仓库 / 论坛 / 资讯均为「首次切到该页才创建」的惰性实例（见 ensure* 函数）
  let warehouse = null;
  let forumApi = null;
  let newsApi = null;
  // 当前所在的顶层分页：garage | wheels | forum | news（null = 尚未 setPage）
  let currentPage = null;

  /* 顶部品牌栏 */
  const u = currentUser() || initialUser || null;

  /* 右上角登录位：未登录 = 「登录」按钮；已登录 = 用户名 + 注销 */
  const authSlot = el('div', { class: 'garage-authslot' });
  function renderAuth(user) {
    authSlot.innerHTML = '';
    if (user) {
      authSlot.appendChild(
        el(
          'div',
          { class: 'garage-userchip' },
          el('span', { class: 'garage-userchip__name' }, user.username || '用户'),
          el(
            'button',
            {
              class: 'garage-userchip__btn',
              type: 'button',
              title: '注销登录',
              onClick: () => logout(),
            },
            '注销'
          )
        )
      );
    } else {
      authSlot.appendChild(
        el(
          'button',
          {
            class: 'garage-login-btn',
            type: 'button',
            title: '登录 / 注册',
            onClick: () => onLogin?.(),
          },
          el('span', { class: 'garage-login-icon', html: ICON_LOGIN }),
          '登录'
        )
      );
    }
  }
  renderAuth(u);
  const subscribeLabel = el('span', { class: 'garage-subscribe-label' }, '订阅方案');
  const subscribeBtn = el(
    'button',
    {
      class: 'garage-subscribe-btn',
      type: 'button',
      title: '查看订阅方案',
      onClick: () => openPricingModal(),
    },
    el('span', { class: 'garage-subscribe-icon', html: ICON_SUBSCRIBE }),
    subscribeLabel
  );

  /* ---- 订阅按钮上的会员身份 ----
   * 已登录 + 订阅未过期 → 文案换成会员名（细边框区分，克制、不做发光）。
   * 数据来自 quota.js 的权益缓存：登录 / 支付到账 / 注销都会通过 onQuotaChange 推过来。 */
  const PLAN_MEMBER_LABEL = { hobby: '改装爱好者', pro: 'PRO 会员' };
  const PLAN_MEMBER_TITLE = { hobby: '改装爱好者', pro: '改装工作室' };

  function isMemberActive(ent) {
    // 只认 hobby / pro 两种订阅方案；free 与加油包 id（历史脏数据）一律不算会员
    if (!currentUser() || !ent || !PLAN_MEMBER_LABEL[ent.plan]) return false;
    if (!ent.periodEnd) return true;
    const end = new Date(ent.periodEnd).getTime();
    return Number.isFinite(end) ? end > Date.now() : true;
  }

  function renderSubscribeIdentity(ent) {
    const active = isMemberActive(ent);
    const plan = ent?.plan;
    subscribeLabel.textContent = active ? PLAN_MEMBER_LABEL[plan] || '会员' : '订阅方案';
    subscribeBtn.classList.toggle('garage-subscribe-btn--member', active);
    subscribeBtn.title = active
      ? `${PLAN_MEMBER_TITLE[plan] || '会员'} · 查看订阅方案`
      : '查看订阅方案';
  }

  // onQuotaChange 注册时会先用当前缓存回调一次，无需再手动渲染
  const offEntitlement = onQuotaChange(renderSubscribeIdentity);
  refreshQuota();

  // 头部：左侧只保留字标（中文名与标语已按用户要求移除），右侧 主题切换 + 订阅方案 + 登录位
  const themeSlot = el('span', { class: 'garage-theme-slot' });
  const header = el(
    'header',
    { class: 'garage-header' },
    el(
      'div',
      { class: 'garage-brand' },
      el('img', { class: 'garage-logo', src: logoWordmarkUrl, alt: 'INSPIRE CAR' })
    ),
    el('div', { class: 'garage-header__right' }, themeSlot, subscribeBtn, authSlot)
  );
  mountThemeToggle(themeSlot); // 浅色 / 深色 / 跟随系统

  /* Hero：极简——只有超大 3D 车模（下方图标条在 nav 建好后 append 进来）。
   * hero 是 root 的直接子节点而非 garage 分页内，这样切到论坛/资讯时图标条仍在，
   * 同时 .garage-nav 仍是 .garage-hero 的子元素。非车库页由 --compact 收起车模。 */
  /* 背景大字：画幅底部的超大 "INSPIRE CAR" 字标，作为 preview 的第一个子节点、
   * z-index 低于 canvas（0 < 1），所以它在 3D 车模背后而不是压在前面。
   * aria-hidden + pointer-events:none：纯装饰，且绝不能挡住车模的拖拽/滚轮交互。 */
  const heroBackmark = el(
    'span',
    { class: 'garage-hero__backmark', 'aria-hidden': 'true' },
    'INSPIRE CAR'
  );
  const heroCanvas = el('div', { class: 'garage-hero__canvas' });
  const splitMount = el('div', { class: 'garage-wheel-split' });
  const hero = el(
    'section',
    { class: 'garage-hero' },
    el('div', { class: 'garage-hero__preview' }, heroBackmark, heroCanvas),
    splitMount
  );

  /* 方案网格：首页不再展示，但变量与 renderGrid() 保留——同步 / upsert / 切页仍会调用 */
  const grid = el('div', { class: 'garage-grid hidden', id: 'garage-grid' });
  const body = el(
    'main',
    { class: 'garage-body hidden' },
    el('h2', { class: 'garage-section-title' }, '我的方案'),
    grid
  );

  /* ---- 车模下方图标条：车库 / 轮毂 / 论坛 / 资讯 四个平级分页 ----
   * 四项仍是互斥顶层页面；导航从顶栏移到车模下方，但四个按钮的
   * class / data-page / aria-selected / onClick 契约完全不变（E2E 依赖）。 */
  const PAGES = [
    // 车库用用户指定的 SL 跑车线稿：无 SVG 内容，靠 iconClass 让 CSS mask 上色
    { id: 'garage', label: '车库', icon: '', iconClass: ICON_GARAGE_CARLINE },
    { id: 'wheels', label: '轮毂', icon: ICON_WHEELS },
    { id: 'forum', label: '论坛', icon: ICON_FORUM },
    { id: 'news', label: '资讯', icon: ICON_NEWS },
  ];
  const navItems = new Map();
  const nav = el('nav', { class: 'garage-nav', 'aria-label': '车库分页导航' });
  for (const p of PAGES) {
    // el() 的字符串子节点会被 createTextNode 转义，SVG 必须走 html:；
    // 跑车线稿则反过来——span 内保持空，图形由 CSS mask 提供。
    const iconNode = p.iconClass
      ? el('span', { class: `garage-nav__icon ${p.iconClass}`, 'aria-hidden': 'true' })
      : el('span', { class: 'garage-nav__icon', html: p.icon });
    const btn = el(
      'button',
      {
        class: 'garage-nav__item',
        type: 'button',
        'data-page': p.id,
        'aria-selected': 'false',
        onClick: () => setPage(p.id),
      },
      iconNode,
      p.label
    );
    navItems.set(p.id, btn);
    nav.appendChild(btn);
  }

  /* 新建方案入口：独立成行、居中于图标条之下，不再与四个图标挤在同一行。
   * 保留 .garage-hero__actions 容器名，兼容 E2E 的 `.garage-hero__actions button` 选择器。 */
  const navCta = el(
    'div',
    { class: 'garage-hero__actions' },
    el(
      'button',
      {
        class: 'garage-nav__cta',
        type: 'button',
        title: '新建改装方案',
        onClick: () => onEnter?.(null),
      },
      el('span', { class: 'gb-btn__icon', html: ICON_PLUS }),
      '新建方案'
    )
  );
  hero.appendChild(nav);
  hero.appendChild(navCta);

  /* 4 个页面容器：车库壳只承载隐藏的方案网格（hero 是 root 直接子节点），
   * 其余三页的正文惰性挂载 */
  const pageGarage = el('section', { class: 'garage-page garage-page--garage', 'data-page': 'garage' });
  const pageWheels = el('section', { class: 'garage-page garage-page--wheels hidden', 'data-page': 'wheels' });
  const pageForum = el('section', { class: 'garage-page garage-page--forum hidden', 'data-page': 'forum' });
  const pageNews = el('section', { class: 'garage-page garage-page--news hidden', 'data-page': 'news' });
  const pages = { garage: pageGarage, wheels: pageWheels, forum: pageForum, news: pageNews };
  pageGarage.appendChild(body);

  // 轮毂 / 论坛 / 资讯三页不再重复放大标题：导航项的激活态已经表明所在分页，
  // 再放一排英文 wordmark 只是装饰性重复。模块自身即内容主体。
  const forumMount = el('div', { class: 'garage-page__mount' });
  const newsMount = el('div', { class: 'garage-page__mount' });
  pageForum.appendChild(forumMount);
  pageNews.appendChild(newsMount);

  /**
   * 切到指定分页：互斥显隐 + 驱动各页的 WebGL / 轮询生命周期。
   * @param {'garage'|'wheels'|'forum'|'news'} id
   */
  function setPage(id) {
    const target = pages[id] ? id : 'garage';
    if (currentPage === target) return;
    leavePage(currentPage);
    currentPage = target;
    for (const [pid, node] of Object.entries(pages)) {
      node.classList.toggle('hidden', pid !== target);
    }
    // 非车库页收起车模，但保留图标条（导航不能随页面一起消失）
    hero.classList.toggle('garage-hero--compact', target !== 'garage');
    for (const [pid, btn] of navItems) {
      const on = pid === target;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    enterPage(target);
  }

  /** 离开某页：停掉该页专属的渲染循环 / 轮询 */
  function leavePage(id) {
    if (id === 'garage') preview?.pause();
    else if (id === 'wheels') warehouse?.pause();
    else if (id === 'forum') forumApi?.deactivate();
    else if (id === 'news') newsApi?.deactivate(); // 必须停掉 30s 资讯轮询
  }

  /** 进入某页：惰性创建（首次）+ 恢复该页的渲染循环 / 数据加载 */
  function enterPage(id) {
    if (id === 'garage') {
      renderGrid();
      preview?.resume();
      return;
    }
    if (id === 'wheels') {
      ensureWarehouse();
      warehouse?.resume();
      warehouse?.refresh?.();
      return;
    }
    if (id === 'forum') {
      ensureForum().activate();
      return;
    }
    if (id === 'news') {
      ensureNews().activate();
    }
  }

  /* 顶部整体条：字标 + 主题 / 订阅 / 登录；四项导航已移到车模下方。 */
  const topbar = el('div', { class: 'garage-topbar' });
  topbar.appendChild(header);
  root.appendChild(topbar);
  root.appendChild(hero);
  root.appendChild(pageGarage);
  root.appendChild(pageWheels);
  root.appendChild(pageForum);
  root.appendChild(pageNews);

  /* 轮毂仓库：账户持久拥有的轮毂，以全息 3D 轮毂呈现，可悬空选装到任意车。
   * 首页点「装到当前车」时还没进工作台，先把目标轮毂暂存到 sessionStorage，
   * 进入工作台载车后由 main.js 的 loadPlanCar 落地到当前方案。
   *
   * ⚠️ 惰性挂载：mountWheelWarehouse 内部 requestAnimationFrame(startHolo)
   * 立刻建 WebGL 全息，若此时容器还是 display:none，canvas 的 clientWidth/Height
   * 为 0，WebGL 会以 0×0 初始化导致黑屏。所以必须等首次切到「轮毂」页（容器可见）
   * 再 mount，顺带也避免同时存在多个 WebGL 上下文（iOS Safari 有硬上限）。 */
  function ensureWarehouse() {
    if (warehouse) return warehouse;
    warehouse = mountWheelWarehouse({
      onEquip(url) {
        try {
          sessionStorage.setItem('pending-wheel-url', url);
        } catch (e) {
          /* ignore */
        }
        onEnter?.(null);
      },
      onNewWheel() {
        try {
          sessionStorage.removeItem('pending-wheel-url');
        } catch (e) {
          /* ignore */
        }
        // 「去生成轮毂」必须走轮毂工坊全屏页，绝不能再落到车模拍摄引导（用户明确要求）
        if (typeof onNewWheel === 'function') onNewWheel();
        else onEnter?.(null);
      },
    });
    pageWheels.appendChild(warehouse.el);
    return warehouse;
  }

  /* 论坛 / 资讯：同样惰性创建——首次切到该页时才建 DOM 与拉数据，
   * 避免进入车库就同时在后台跑两个模块（资讯轮询会一直打 /api/news）。 */
  function ensureForum() {
    if (forumApi) return forumApi;
    forumApi = createForum({ mount: forumMount });
    return forumApi;
  }
  function ensureNews() {
    if (newsApi) return newsApi;
    newsApi = createNews({ mount: newsMount });
    return newsApi;
  }

  /* 页脚：分组、有层级的合规公示（2026-12-02 重做）。
   * ① 站点：协议 / 说明类文档统一走 openLegalModal(key)，注册时勾选过的内容随时可回查；
   * ② 举报与反馈：站内举报弹窗 + 12377 官方入口；
   * ③ 主体与备案：运营主体、统一社会信用代码、两个备案号、举报邮箱与版权行。
   * 双备案号为法规要求的公示节点，文案与查询链接勿删。 */
  const legalFoot = el('div', { class: 'garage-legal' });

  /** 生成一组页脚项；label 为空时不渲染分组标题。 */
  function legalGroup(label, items) {
    const group = el('div', { class: 'garage-legal__group' });
    if (label) group.appendChild(el('span', { class: 'garage-legal__label' }, label));
    const row = el('div', { class: 'garage-legal__items' });
    for (const item of items) row.appendChild(item);
    group.appendChild(row);
    return group;
  }

  /** 文档型入口：打开 docs/legal 下对应的合规文档弹窗。 */
  function legalDocLink(key, label) {
    return el(
      'button',
      { class: 'garage-legal__link', type: 'button', onClick: () => openLegalModal(key) },
      label
    );
  }

  /* 举报弹窗由独立模块 src/ui/reportModal.js 提供，导出 openReportModal(options)。
   * 这里刻意用动态 import：顶部不做静态 import，避免与 community.js 对该模块的
   * 引用形成构建期依赖顺序耦合；点击时才加载。加载失败（例如模块缺失）时回落到
   * 社区守则弹窗——其中同样载明举报渠道与处理时限，保证入口始终可用。 */
  /** 打开站内举报弹窗；加载失败时回落到社区守则。 */
  function openReport() {
    import('./reportModal.js')
      .then((m) => m.openReportModal({}))
      .catch(() => {
        openLegalModal('guidelines');
      });
  }

  // 第一组 · 站点
  const siteLinks = [
    ['about', '关于我们'],
    ['contact', '联系方式'],
    ['agreement', '用户协议'],
    ['privacy', '隐私政策'],
    ['guidelines', '社区内容守则'],
    ['disclaimer', '免责声明'],
    ['copyright', '版权保护投诉指引'],
    ['moderation', '内容自审制度'],
    ['minor', '未成年人保护说明'],
  ];
  const siteGroup = legalGroup(
    '站点',
    siteLinks.map(([key, label]) => legalDocLink(key, label))
  );

  // 第二组 · 举报与反馈
  const reportGroup = legalGroup('举报与反馈', [
    el('button', { class: 'garage-legal__link', type: 'button', onClick: openReport }, '内容反馈与举报'),
    el(
      'a',
      {
        class: 'garage-legal__link',
        href: 'https://www.12377.cn/',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      '违法和不良信息举报'
    ),
  ]);
  reportGroup.appendChild(
    el(
      'p',
      { class: 'garage-legal__note' },
      '违法和不良信息举报：12377（中国互联网违法和不良信息举报中心，https://www.12377.cn/）'
    )
  );

  // 第三组 · 主体与备案
  const entityGroup = legalGroup('主体与备案', [
    el('span', { class: 'garage-legal__plain' }, '运营主体：衡水玉桐进出口贸易有限公司'),
    el('span', { class: 'garage-legal__plain' }, '统一社会信用代码：91131125MACUQD660J'),
    // ICP 备案号：链接工业和信息化部备案管理系统，公示文案勿删
    el(
      'a',
      {
        class: 'garage-legal__icp',
        href: 'https://beian.miit.gov.cn',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      '冀ICP备2026051099号-1'
    ),
    // 公安联网备案号：链接公安部互联网站安全管理服务平台查询入口，公示文案勿删
    el(
      'a',
      {
        class: 'garage-legal__icp',
        href: 'https://beian.mps.gov.cn/#/query/webSearch?code=13112502001111',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      '冀公网安备13112502001111号'
    ),
  ]);
  const legalMeta = el('p', { class: 'garage-legal__meta' });
  legalMeta.appendChild(document.createTextNode('举报邮箱：'));
  legalMeta.appendChild(el('a', { href: 'mailto:legal@inspire-car.com' }, 'legal@inspire-car.com'));
  legalMeta.appendChild(document.createTextNode('　·　© 2026 灵感改装 INSPIRE CAR 版权所有'));
  entityGroup.appendChild(legalMeta);

  legalFoot.append(siteGroup, reportGroup, entityGroup);
  root.appendChild(legalFoot);

  // 首页小灵已按用户要求移除；aiOrb 保持 null，后续可选链调用均为空操作。

  function renderGrid() {
    // 重绘前先卸载所有预览，释放本实例专属资源（几何 / 场景）
    previewEngine.clear();
    grid.innerHTML = '';
    const plans = getPlans();
    plans.forEach((p, i) => grid.appendChild(createCard(p, (pl) => onEnter?.(pl), deletePlan, i)));
    // 自建方案不足 GARAGE_MIN_SLOTS 个时，用空白占位卡补足卡位（初始全空白，随用户创作逐个填入）
    for (let i = plans.length; i < GARAGE_MIN_SLOTS; i++) {
      grid.appendChild(createBlankCard(i, () => onEnter?.(null)));
    }
  }

  /** 删除某个方案（带二次确认），并刷新卡片网格 */
  function deletePlan(plan) {
    if (!plan) return;
    const name = planDisplayName(plan);
    if (!window.confirm(`确定删除「${name}」？此操作不可撤销。`)) return;
    const plans = (readPlans() || []).filter((p) => p.id !== plan.id);
    writePlans(plans);
    removePlanFromServer(plan.id);
    renderGrid();
  }

  /** 进入车库时若已登录，从服务端拉取并合并方案（跨设备同步）。
   *  同时把「本地有、服务端没有」的方案回传服务端——覆盖「未登录时在本机建了方案、
   *  之后才登录」的情况，让换设备也能看到（服务端 upsert 按 id 幂等，不会重复）。 */
  async function syncPlansFromServer() {
    const u = currentUser();
    if (!u?.id) return;
    try {
      const r = await authFetch('/api/plans');
      if (!r.ok) return;
      const data = await r.json();
      const remote = data?.plans || [];
      const local = readPlans() || [];
      const remoteIds = new Set(remote.map((p) => p?.id));
      // 回传本地独有方案（best-effort，失败忽略）
      for (const p of local) {
        // 启动同步静默：方案超限只记日志，不打断用户刚进首页的浏览
        if (p?.id && !remoteIds.has(p.id)) pushPlanToServer(p, { silent: true });
      }
      const merged = mergePlans(local, remote).filter((p) => !String(p?.id || '').startsWith('demo-'));
      writePlans(merged);
      renderGrid();
    } catch (e) {
      /* 离线/失败：保留本地 */
    }
  }

  // 默认落在「车库」页：setPage 会走一遍 enterPage（首次渲染网格 + 同步导航态）
  setPage('garage');
  syncPlansFromServer();

  // DOM 就绪后启动预览（需要拿到 clientWidth/Height）
  let disposed = false;
  requestAnimationFrame(() => {
    if (disposed) return;
    preview = startPreview(heroCanvas, splitMount);
  });

  function dispose() {
    disposed = true;
    offEntitlement?.();
    preview?.dispose();
    preview = null;
    aiOrb?.dispose();
    aiOrb = null;
    warehouse?.dispose();
    warehouse = null;
    // 停掉论坛/资讯的生命周期（资讯的 30s 轮询必须清掉，否则离开页面仍在请求）
    forumApi?.deactivate();
    newsApi?.deactivate();
    forumApi = null;
    newsApi = null;
    previewEngine.clear();
    previewEngine.disposeRenderer();
    // 车模源解析缓存也要一起释放：单份 GLB 解析后 30~48MB，留着会让内存只增不减
    clearCarSourceCache();
    root.innerHTML = '';
    if (_activeCleanup === dispose) _activeCleanup = null;
  }
  _activeCleanup = dispose;

  /* 停掉所有分页相关的渲染循环与轮询（离开车库 / 页面进后台） */
  function stopPageLoops() {
    preview?.pause();
    aiOrb?.pause();
    warehouse?.pause();
    forumApi?.deactivate();
    newsApi?.deactivate();
  }

  /* 只恢复「当前所在页」——避免离开车库后资讯还在每 30s 打 /api/news */
  function startPageLoops() {
    aiOrb?.resume();
    if (currentPage === 'garage') {
      renderGrid();
      preview?.resume();
      return;
    }
    if (currentPage === 'wheels') {
      warehouse?.resume();
      warehouse?.refresh?.();
      return;
    }
    if (currentPage === 'forum') forumApi?.activate();
    else if (currentPage === 'news') newsApi?.activate();
  }

  return {
    root,
    /** 登录态变化时刷新右上角登录位（登录 → 用户信息；登出 → 登录按钮） */
    setUser(user) {
      renderAuth(user || null);
      // 登录态变化会连带会员权益变化：注销立即回到「订阅方案」，登录后拉一次权益
      refreshQuota();
    },
    hide() {
      root.classList.add('hidden');
      stopPageLoops();
    },
    show() {
      root.classList.remove('hidden');
      startPageLoops();
    },
    // 仅暂停/恢复渲染循环，不改变视图可见性——供「页面进后台」（拍照/切 App）兜底使用
    pause() {
      stopPageLoops();
    },
    resume() {
      startPageLoops();
    },
    refresh() {
      if (currentPage === 'garage') renderGrid();
    },
    upsertPlan(plan) {
      upsertPlan(plan);
      renderGrid();
    },
    /** 外部导航到顶层分页（garage | wheels | forum | news）；
     *  轮毂工坊建模完成后用 openPage('wheels') 直接落在轮毂仓库。 */
    openPage(id) {
      setPage(id);
    },
    getPlanById(id) {
      const plans = readPlans() || [];
      return plans.find((p) => p.id === id) || null;
    },
    dispose,
  };
}
