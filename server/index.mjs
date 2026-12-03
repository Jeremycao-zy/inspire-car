/**
 * server/index.mjs — 本地 API 服务（无第三方依赖，纯 Node 内置模块）
 *
 * 提供路由：
 *   GET  /api/health              健康状态 + 当前运行模式（live=真实调用 / demo=离线演示）
 *   POST /api/generate            SSE：上传照片 → 调 3D 引擎(Rodin/Hunyuan/HiGen) → 下载 GLB → 回传可访问 URL
 *   POST /api/bang                SSE：BANG 拆解（Hyper3D），把整车模型拆成多个部件
 *   GET  /api/asset/:name         取回生成好的 GLB
 *   POST /api/recognize           车型识别（视觉模型）
 *   POST /api/forum/reports       公开举报工单（无需登录、可匿名，带 IP 限流与内容快照）
 *
 * 管理员后台（/admin、/api/admin/*）在 handleRequest 最前面交给 admin.handleAdmin 拦截，
 * 本文件不再新增任何 /admin 前缀路由。
 * 多引擎共存：
 *   - 配了 HUNYUAN3D_TOKEN（或 ~/.workbuddy/tokens/hunyuan3d）→ hunyuan 走 live
 *   - 配了 HYPER3D_API_KEY（或 ~/.workbuddy/tokens/hyper3d）→ hyper3d(Rodin/BANG) 走 live
 *   - 都没有 → demo，直接返回 public/models 下的预置模型，全链路 UI 照样跑通
 *
 * 红线：
 *   - auth/quota 失败绝不自动降级到 demo 模型，必须回传对应终止态让用户换票/等明天。
 *   - /download / BANG 返回的 URL 会过期，必须立即下载落本地，绝不只存 URL。
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as hy3d from './hunyuan3d.mjs';
import * as hyper3d from './hyper3d.mjs';
import * as fal from './fal3d.mjs';
import * as vision from './vision.mjs';
import { clientIpOf, regionFromIp } from './ipRegion.mjs';
import { moderate } from './moderation.mjs';
import * as copilot from './copilot.mjs';
import { buildRodinPrompt, describeTask } from './rodinPrompt.mjs';
import * as specs from './specs.js';
import * as higen from './higen3d.mjs';
import * as auth from './auth.mjs';
import * as oauth from './oauth.mjs';
import * as wechatMini from './wechatMini.mjs';
import * as pay from './pay.mjs';
import * as db from './db.mjs';
import * as wheels from './wheels.mjs';
import * as newsBot from './newsBot.mjs';
import { handleChat } from './chat.mjs';
import { handleTts } from './voice.mjs';
import { handleClientError } from './clientErrors.mjs';
import { probeEnginesCached } from './engineProbe.mjs';
import { createStaticServer, sendFileCachable } from './static.mjs';
import * as admin from './admin.mjs';
// AI 生成合成内容元数据隐式标识（GB 45438-2025 附录 E）：仅用于服务端生成的文件
import { embedGlbLabel } from './aiContentLabel.mjs';
import {
  PAY_PLANS,
  PAY_EXTRAS,
  LEGACY_PRODUCTS,
  PAY_PLAN_TTL_MS,
  findPayProduct,
  findPayProductForFulfillment,
} from './pricing.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, '.cache', 'models');
const UPLOADS_DIR = path.join(ROOT, '.cache', 'uploads', 'forum');
const DIST_DIR = path.join(ROOT, 'dist');

/** 监听地址：默认只监听回环，保持本地开发行为不变；容器/云平台需要 HOST=0.0.0.0 */
const HOST = process.env.HOST || '127.0.0.1';
/** 端口优先级：PORT（云平台通用约定）> API_PORT（本项目原有配置）> 8787
 *  Railway/Render/Fly 都会注入 PORT，必须优先使用，不能硬绑 API_PORT。 */
const PORT = Number(process.env.PORT || process.env.API_PORT || 8787);
const MAX_BODY = Number(process.env.MAX_BODY_MB || 80) * 1024 * 1024;

/**
 * 把生成/拆解失败的真实报错落盘，便于排查线上"各种报错"而不必进容器看 stdout。
 * 每行一条 JSON：{ t, engine, stage, message, code, status, detail, meta }。
 * 写失败静默忽略，绝不干扰主流程。
 */
function logGenError(engine, stage, e, meta = {}) {
  const entry = {
    t: new Date().toISOString(),
    engine,
    stage,
    message: e?.message || String(e),
    code: e?.code || '',
    status: e?.statusCode ?? '',
    detail: String(e?.stack || e?.detail || '').slice(0, 800),
    ...meta,
  };
  const line = JSON.stringify(entry) + '\n';
  console.error('[generate-error]', line.trim());
  fsp.appendFile(path.join(CACHE_DIR, 'errors.log'), line).catch(() => {});
}

/* 预置演示模型的候选目录（按顺序取第一个存在的）。
 * 本地开发读 public/models；Docker 运行时只拷了 dist/，所以 dist/models 必须能兜住。 */
const DEMO_MODEL_DIRS = [path.join(ROOT, 'public', 'models'), path.join(DIST_DIR, 'models')];

/**
 * 定位一个预置演示模型（base-high-shaded.glb / wheel.glb）。
 * @param {string} name 文件名，不含目录
 * @returns {string|null} 存在的绝对路径，找不到返回 null
 */
function demoModelPath(name) {
  const safe = path.basename(name);
  for (const dir of DEMO_MODEL_DIRS) {
    const p = path.join(dir, safe);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* 换下一个候选目录 */
    }
  }
  return null;
}

/* 默认面数：标准档；请求体可带 faceCount 覆盖，用于实测上限或后续「高精档」UI */
const DEFAULT_FACE_COUNT = {
  car: 220000,
  wheel: 150000,
};

/* 精度档位 → 面数 / 模型（与前端 src/api/generate.js 的 PRECISION_TIERS 概念一致，
 * 后端仅消费 faceCount/model；输入分辨率/质量由前端本地 shrinkImage 处理）。
 * 标准/高精/极限三档，extreme 为待实测占位（探顶通过前上线默认走 high）。 */
const PRECISION_TIERS = {
  standard: { faceCount: 150000, model: '3.1' },
  high: { faceCount: 225000, model: '3.1' },
  extreme: { faceCount: 250000, model: '3.1' },
};

/* ------------------------- Token 解析（混元） ------------------------- */

/**
 * 优先级：环境变量 > ~/.workbuddy/tokens/hunyuan3d
 * 平台下发的 tempToken（tk_ 开头）与 JWT 都可以用。
 *
 * 返回 { token, expiresAt, tokenId }：
 *   - token：凭证字符串（无则空串）
 *   - expiresAt：ISO8601 精确过期时间；若文件未携带第二行，降级为文件 mtime + 16h 估算
 *   - tokenId：token 的 sha256 前 8 位。用来让前端识别"是不是换了新票"，
 *              而不用把 token 本身发给浏览器。
 */
function resolveToken() {
  let raw = '';
  let fromEnv = false;
  if (process.env.HUNYUAN3D_TOKEN) {
    raw = process.env.HUNYUAN3D_TOKEN;
    fromEnv = true;
  } else {
    const p = path.join(process.env.HOME || '', '.workbuddy', 'tokens', 'hunyuan3d');
    try {
      raw = fs.readFileSync(p, 'utf8').trim();
    } catch {
      /* 文件不存在就当没配 */
    }
  }

  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const token = lines[0] || '';
  let expiresAt = null;

  // 第二行：可选 ISO8601 精确过期时间
  if (lines[1]) {
    const d = new Date(lines[1]);
    if (!Number.isNaN(d.getTime())) expiresAt = d.toISOString();
  }
  // 文件未携带时：mtime + 16h 估算（仅文件来源，环境变量无法携带）
  if (!expiresAt && !fromEnv && token) {
    const p = path.join(process.env.HOME || '', '.workbuddy', 'tokens', 'hunyuan3d');
    try {
      const m = fs.statSync(p).mtimeMs;
      expiresAt = new Date(m + 16 * 3600 * 1000).toISOString();
    } catch {
      /* 忽略 */
    }
  }

  const tokenId = token
    ? crypto.createHash('sha256').update(token).digest('hex').slice(0, 8)
    : '';

  return { token, expiresAt, tokenId };
}

/* ------------------------- 工具 ------------------------- */

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error(`请求体过大（>${MAX_BODY / 1024 / 1024}MB）`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(buf);
}

/** 从 Bearer 解析已登录用户 id；未登录返回 null（整车方案仅对登录用户持久化） */
async function authUid(req) {
  const token = bearerToken(req);
  const payload = auth.verifyToken(token);
  return payload && payload.uid ? payload.uid : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------- 账号处置门禁 / 公开举报 ------------------------- */

/** 举报类型与对象类型白名单（合规工单分类） */
const REPORT_TYPES = ['content', 'copyright', 'minor', 'other'];
const REPORT_TARGET_TYPES = ['topic', 'reply', 'user', 'plan'];
const REPORT_RATE_WINDOW_MS = 60 * 1000;
const REPORT_RATE_MAX = 5;
/** 同 IP 举报限流：ip -> { count, resetAt } */
const reportRateMap = new Map();

/**
 * 同一 IP 60 秒内最多 5 条举报。计数在校验前完成，避免用大量非法请求绕过限流。
 * @returns {boolean} true 表示放行
 */
function allowReport(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown');
  const entry = reportRateMap.get(key);
  if (!entry || now >= entry.resetAt) {
    if (reportRateMap.size > 5000) {
      for (const [k, v] of reportRateMap) {
        if (now >= v.resetAt) reportRateMap.delete(k);
      }
    }
    reportRateMap.set(key, { count: 1, resetAt: now + REPORT_RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= REPORT_RATE_MAX) return false;
  entry.count += 1;
  return true;
}

/**
 * 账号状态门禁：封禁 / 受限用户不得发帖、回复、上传媒体。
 * 仅对已登录 uid 生效；未登录仍由各接口原有的 401 分支处理。
 * db.adminUserStatus 尚未就绪时降级放行，保证不影响原有发帖链路。
 * @returns {Promise<boolean>} false 表示已写出 403 响应，调用方须立即 return
 */
async function enforceAccountStatus(req, res, uid) {
  if (!uid) return true;
  let st = null;
  try {
    st = await db.adminUserStatus(uid);
  } catch {
    return true;
  }
  let status = String((st && st.status) || 'active');
  // 数据层忠实返回存储值，不判过期；到期的限制 / 封禁在此自动视为恢复 active。
  // 未填 statusUntil 表示永久处置，不做过期放行。
  if (status !== 'active' && st && st.statusUntil) {
    const untilMs = Date.parse(String(st.statusUntil));
    if (Number.isFinite(untilMs) && untilMs <= Date.now()) status = 'active';
  }
  if (status === 'banned') {
    sendJson(res, 403, { error: '账号已被封禁，如有异议可通过 legal@inspire-car.com 申诉' });
    return false;
  }
  if (status === 'restricted') {
    const until = st && st.statusUntil
      ? `（限制至 ${String(st.statusUntil).slice(0, 19).replace('T', ' ')}）`
      : '';
    sendJson(res, 403, {
      error: `账号功能受限中${until}，暂不能发布内容，如有异议可通过 legal@inspire-car.com 申诉`,
    });
    return false;
  }
  return true;
}

/**
 * 公开举报入口（合规要求举报渠道畅通，允许匿名，无需登录）。
 * 成功后写 db.createReport（priority / slaDueAt 由 db 按 category 计算），
 * 并落一条 report_created 审计；响应不回显 contact / evidence。
 */
async function handleForumReport(req, res) {
  const ip = clientIpOf(req);
  if (!allowReport(ip)) {
    sendJson(res, 429, { error: '举报提交过于频繁，请稍后再试' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const data = body && typeof body === 'object' ? body : {};
  const type = String(data.type || '').trim();
  const targetType = String(data.targetType || '').trim();
  const targetId = String(data.targetId == null ? '' : data.targetId).trim().slice(0, 128);
  const category = String(data.category || '').trim().slice(0, 100);
  const detail = String(data.detail || '').trim();
  const contact = String(data.contact || '').trim();
  const evidence = String(data.evidence || '').trim().slice(0, 2000);

  if (!REPORT_TYPES.includes(type)) {
    sendJson(res, 400, { error: 'type 必须为 content / copyright / minor / other' });
    return;
  }
  if (!REPORT_TARGET_TYPES.includes(targetType)) {
    sendJson(res, 400, { error: 'targetType 必须为 topic / reply / user / plan' });
    return;
  }
  if (!targetId) {
    sendJson(res, 400, { error: '缺少 targetId' });
    return;
  }
  if (!detail || detail.length > 2000) {
    sendJson(res, 400, { error: '举报详情必填且不得超过 2000 字' });
    return;
  }
  if (contact.length > 200) {
    sendJson(res, 400, { error: '联系方式不得超过 200 字' });
    return;
  }

  /* 内容快照：被举报内容后续被删除 / 隐藏后仍可追溯。
   * topic 走 db.getTopic；reply 在 db 提供 getReply 时一并校验，否则跳过（不阻断举报）。 */
  let targetSnapshot = null;
  try {
    if (targetType === 'topic') {
      const topic = await db.getTopic(targetId);
      if (!topic) {
        sendJson(res, 404, { error: '举报对象不存在' });
        return;
      }
      targetSnapshot = {
        title: String(topic.title || ''),
        body: String(topic.body || ''),
        username: String(topic.username || ''),
        createdAt: String(topic.createdAt || ''),
      };
    } else if (targetType === 'reply' && typeof db.getReply === 'function') {
      const reply = await db.getReply(targetId);
      if (!reply) {
        sendJson(res, 404, { error: '举报对象不存在' });
        return;
      }
      targetSnapshot = {
        title: '',
        body: String(reply.body || ''),
        username: String(reply.username || ''),
        createdAt: String(reply.createdAt || ''),
      };
    }
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }

  let reporterUid = null;
  try {
    reporterUid = await authUid(req);
  } catch {
    reporterUid = null;
  }

  let report;
  try {
    report = await db.createReport({
      type,
      targetType,
      targetId,
      targetSnapshot,
      reporterUid,
      contact,
      category,
      detail,
      evidence,
      // 站内公开举报，来源写死；绝不信任客户端传值（电话/邮件/12377 转办只能由后台手工录单）
      source: 'onsite',
      status: 'pending',
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }

  const info = report && typeof report === 'object' ? report : {};
  try {
    await db.appendAudit({
      actor: 'anonymous',
      action: 'report_created',
      targetType: 'report',
      targetId: String(info.id || ''),
      reason: category || type,
      basis: `type=${type};targetType=${targetType};targetId=${targetId}`,
      before: null,
      after: {
        id: info.id || '',
        reporterUid,
        status: 'pending',
        priority: info.priority || null,
        slaDueAt: info.slaDueAt || null,
      },
      ip,
    });
  } catch {
    /* 审计写失败不回滚已受理的举报，避免用户举报被吞 */
  }

  sendJson(res, 201, {
    ok: true,
    id: info.id || null,
    slaDueAt: info.slaDueAt || null,
    priority: info.priority || null,
  });
}

/* ------------------------- SSE 生成流 ------------------------- */

/**
 * 处理一次生成请求，以 SSE 持续推送进度。
 * body: { kind: 'car'|'wheel', images: [{name, dataUrl}], prompt?, engine?, precision?, resumeJobId? }
 *
 * engine 路由：
 *   'higen3d' → HiGen3D 引擎（独立 key）
 *   'hyper3d' → Hyper3D Rodin Gen-2.5 生成
 *   未指定    → 混元 3D（默认保留，向后兼容旧调用）
 */
async function handleGenerate(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }

  const kind = body.kind === 'wheel' ? 'wheel' : 'car';
  const images = Array.isArray(body.images) ? body.images : [];
  // 任务名称：来自前端识别/用户手填；缺省给一个中性默认，保证索引可读
  const taskTitle =
    (body.title && String(body.title).trim()) ||
    (kind === 'wheel' ? '轮毂改装件' : '整车改装');
  // resumeJobId 是"续等已提交任务"，此时不需要重传图片
  if (!images.length && !body.prompt && !body.resumeJobId) {
    sendJson(res, 400, { error: '缺少图片或文本描述' });
    return;
  }

  /* ---------- 消费侧额度门禁 ----------
   * 续等已有任务（resumeJobId）不重复扣额度，但仍需登录；
   * 首次提交按 kind 预扣一次：成功（emit done）结算，失败/中断/演示模式回滚。 */
  let quota;
  if (body.resumeJobId) {
    const uid = await authUid(req);
    if (!uid) {
      sendJson(res, 401, { ok: false, error: 'AUTH_REQUIRED', message: '请先登录后再使用生成功能' });
      return;
    }
    quota = { uid, plan: null, remaining: -1, refund: () => {} };
  } else {
    quota = await requireQuota(req, res, kind);
  }
  if (!quota) return;

  let quotaSettled = false;
  const keepQuota = () => {
    quotaSettled = true;
  };
  const refundQuotaOnce = () => {
    if (quotaSettled) return;
    quotaSettled = true;
    quota.refund();
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  // 客户端中断 = 本次没拿到结果，回滚预扣额度
  req.on('close', () => {
    closed = true;
    refundQuotaOnce();
  });
  // 流关闭兜底（含未显式 end 的失败分支；结算过则为幂等空操作）
  res.on('close', () => refundQuotaOnce());

  // 演示模式（无凭证）不消耗真实额度：demoRun 阻止 done 事件结算额度
  let demoRun = false;
  const emit = (obj) => {
    if (closed) return;
    const stage = obj && obj.stage;
    if (stage === 'done') {
      if (!demoRun) keepQuota();
    } else if (QUOTA_FAIL_STAGES.has(stage)) {
      refundQuotaOnce();
    }
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const fail = (msg, detail) => {
    emit({ stage: 'error', progress: 1, message: msg, detail: String(detail || '').slice(0, 500) });
    if (!closed) res.end();
  };

  const engine = body.engine || 'hyper3d';

  // 兜底：任意引擎路径如果意外抛出未捕获异常，绝不能让 API 子进程退出
  // （dev.mjs 会在子进程退出时连前端一起杀掉，表现为整页「闪退」）。
  // 这里捕获后回一个错误阶段并正常结束 SSE。
  const safeRun = async (fn) => {
    try {
      await fn();
    } catch (e) {
      console.error('[generate] 未捕获异常，已兜底为错误阶段：', e);
      fail(`生成服务异常：${e?.message || e}`, String(e?.stack || '').slice(0, 500));
    }
  };

  /* ---------- 多引擎路由：HiGen3D（独立 key，与混元通道无关） ---------- */
  if (engine === 'higen3d') {
    await safeRun(() => runHigen3D({ kind, images, body, taskTitle, emit, fail, closed }));
    if (!closed && !res.writableEnded) res.end();
    return;
  }

  /* ---------- 多引擎路由：Hyper3D Rodin Gen-2.5 ---------- */
  if (engine === 'hyper3d') {
    // 注意：closed 是按值布尔，传进子生成器后会变成永久 false 的快照，
    // 断连检测必须传 isClosed() 取值器，否则客户端断开后轮询循环停不下来。
    await safeRun(() =>
      runHyper3D({ kind, images, body, taskTitle, emit, fail, isClosed: () => closed })
    );
    if (!closed && !res.writableEnded) res.end();
    return;
  }

  /* ---------- 多引擎路由：fal.ai 上的 Rodin（按次计费，精度更高，无每日上限） ---------- */
  if (engine === 'fal') {
    await safeRun(() => runFal3D({ kind, images, body, taskTitle, emit, fail, isClosed: () => closed }));
    if (!closed && !res.writableEnded) res.end();
    return;
  }

  /* ---------- 默认：混元 3D（保留向后兼容） ---------- */

  /**
   * 凭证失效的统一出口（红线：这里绝不返回演示模型冒充结果）。
   * 带上 tokenId，前端才能把"这张票被拒过"记下来，并在换票后自动解除。
   */
  const authError = (e) => {
    emit({
      stage: 'auth_error',
      progress: 1,
      message: '凭证已失效或无效，请在换票后点「我已更新」',
      detail: `${e?.code || ''} ${e?.message || ''}`.trim(),
      tokenId: t.tokenId,
    });
    if (!closed) res.end();
  };

  const t = resolveToken();
  const token = t.token;

  /* ---------- DEMO 模式：不消耗额度，走预置模型 ---------- */
  if (!token) {
    demoRun = true; // 演示模型不占真实额度
    const demoFile = kind === 'wheel' ? 'wheel.glb' : 'base-high-shaded.glb';
    const demoUrl = `/models/${demoFile}`;
    const steps =
      kind === 'wheel'
        ? ['读取轮毂照片', '识别轮辋直径与螺栓孔位', '重建辐条几何', '生成 PBR 材质', '导出 GLB']
        : ['读取整车照片', '长轴与姿态估计', '重建车身曲面', '生成 PBR 材质', '导出 GLB'];
    for (let i = 0; i < steps.length; i++) {
      if (closed) return;
      emit({ stage: 'demo', progress: (i + 1) / steps.length, message: `[离线演示] ${steps[i]}` });
      await sleep(700);
    }
    const exists = Boolean(demoModelPath(demoFile));
    if (!exists) {
      fail('演示模型缺失，请确认 public/models 或 dist/models 下有 ' + demoFile);
      return;
    }
    emit({
      stage: 'done',
      progress: 1,
      message: '完成（离线演示模型）',
      result: { url: demoUrl, kind, mode: 'demo' },
    });
    if (!closed) res.end();
    return;
  }

  /* ---------- LIVE 模式：真实调用混元 3D ---------- */
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });

    const b64List = images
      .map((im) => String(im.dataUrl || ''))
      .map((s) => (s.includes(',') ? s.slice(s.indexOf(',') + 1) : s))
      .filter(Boolean);

    // 续等模式：前端超时后携带原 JobId 二次请求，跳过重新提交
    let jobId = body.resumeJobId || null;
    // 精度档位 → 面数 / 模型（前端 PRECISION_TIERS 为单一真值；body.faceCount 仍可显式覆盖）
    const tier = (body.precision && PRECISION_TIERS[body.precision]) || null;
    const effectiveFaceCount =
      Number(body.faceCount) || (tier && tier.faceCount) || DEFAULT_FACE_COUNT[kind] || 220000;
    const effectiveModel = body.model || (tier && tier.model) || '3.1';

    if (!jobId) {
      emit({
        stage: 'submit',
        progress: 0.05,
        message: `提交任务（${b64List.length} 张图，主视角 ${Math.round((b64List[0]?.length || 0) / 1024)}KB，面数 ${effectiveFaceCount.toLocaleString()}）`,
      });
      try {
        const sub = await hy3d.submitJob({
          imagesBase64: b64List,
          prompt: body.prompt || '', // 有图时后端会自动丢弃 Prompt，避免与 ImageBase64 冲突
          multiViewJson: body.multiView || null,
          token,
          model: effectiveModel,
          faceCount: effectiveFaceCount,
          enablePbr: true,
        });
        jobId = sub.jobId;
      } catch (e) {
        // 红线：凭证失效 → 走换票引导；额度用完 → 走配额引导；其余才是普通失败
        const cls = hy3d.classifyError(e);
        if (cls === 'auth') {
          authError(e);
          return;
        }
        if (cls === 'quota') {
          emit({
            stage: 'quota_exceeded',
            progress: 1,
            message: '今日 hy-3d 额度已用完，请明天再试或改用演示模型',
            detail: `${e?.code || ''} ${e.message}`.trim(),
          });
          if (!closed) res.end();
          return;
        }
        fail(`提交失败：${e.message}`, e.stack);
        return;
      }
      emit({ stage: 'accepted', progress: 0.12, message: `任务已受理 JobId=${jobId.slice(0, 12)}…`, jobId });
    } else {
      emit({ stage: 'accepted', progress: 0.12, message: `继续等待任务 ${jobId.slice(0, 12)}…`, jobId });
    }

    // 轮询（混元 3D 单张通常 2~5 分钟）
    const deadline = Date.now() + Number(process.env.MAX_POLL_MS || 15 * 60 * 1000);
    const interval = Number(process.env.POLL_INTERVAL_MS || 5000);
    let tick = 0;
    let result = null;

    while (Date.now() < deadline) {
      if (closed) return;
      await sleep(interval);
      let q;
      try {
        q = await hy3d.queryJob(jobId, token);
      } catch (e) {
        if (hy3d.classifyError(e) === 'auth') {
          authError(e);
          return;
        }
        fail(`查询失败：${e.message}`, e.stack);
        return;
      }
      tick += 1;

      if (hy3d.STATUS.DONE.includes(q.status)) {
        result = q;
        break;
      }
      if (hy3d.STATUS.FAIL.includes(q.status)) {
        fail('云端生成失败，可用同样参数重试', q.raw?.Message || q.status);
        return;
      }
      // 进度条用渐近曲线，避免给用户"卡住"的错觉
      const p = Math.min(0.9, 0.12 + tick * 0.028);
      emit({ stage: 'polling', progress: p, message: `生成中…（已等待 ${tick * (interval / 1000)}s，状态 ${q.status}）` });
    }

    if (!result) {
      // 超时：保留 JobId，前端可点「继续等待 8 分钟」续等（不判死）
      emit({ stage: 'timeout', progress: 1, message: '生成超时（云端任务仍在继续）', detail: jobId, jobId });
      if (!closed) res.end();
      return;
    }

    const glb = result.files.find((f) => f.type === 'glb') || result.files[0];
    if (!glb) {
      fail('云端未返回 GLB', JSON.stringify(result.files).slice(0, 300));
      return;
    }

    emit({ stage: 'downloading', progress: 0.93, message: '下载模型…' });
    // 下载失败自动重试 2 次（模型已在云端，重试不重复扣额度）
    let buf = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        buf = await hy3d.download(glb.url);
        break;
      } catch (e) {
        lastErr = e;
        if (attempt < 2) {
          emit({ stage: 'retry', progress: 0.94, message: `下载失败，第 ${attempt + 1} 次重试…` });
          await sleep(attempt === 0 ? 2000 : 6000);
        }
      }
    }
    if (!buf) {
      if (hy3d.classifyError(lastErr) === 'auth') {
        authError(lastErr);
      } else {
        fail(`下载失败：${lastErr?.message || '未知错误'}`, lastErr?.stack);
      }
      return;
    }

    // 可读命名：{kind}-{YYYYMMDD-HHmm}-{hash6}.glb
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const name = `${kind}-${ts}-${crypto.randomBytes(3).toString('hex')}.glb`;
    // AI 生成合成内容隐式标识：写入 asset.extras.AIGC。此函数永不抛异常，
    // 非法 GLB 会原样返回，绝不影响已经生成成功的模型。
    buf = (await embedGlbLabel(buf)).buffer;
    await fsp.writeFile(path.join(CACHE_DIR, name), buf);

    // 写历史索引 + 额度计数（仅成功生成计入消耗）
    const usage = bumpUsage();
    appendIndex({
      name,
      kind,
      size: buf.length,
      createdAt: d.toISOString(),
      imageCount: b64List.length,
      faceCount: effectiveFaceCount,
      model: effectiveModel,
      precision: body.precision || null,
      jobId,
      engine: 'hunyuan',
      title: taskTitle,
    });

    emit({
      stage: 'done',
      progress: 1,
      message: `完成（${(buf.length / 1024 / 1024).toFixed(1)}MB）`,
      result: {
        url: `/api/asset/${name}`,
        kind,
        mode: 'live',
        bytes: buf.length,
        preview: glb.preview,
        name,
        title: taskTitle,
        usage,
        engine: 'hunyuan',
      },
    });
    if (!closed) res.end();
  } catch (e) {
    // 兜底：LIVE 失败一律 error，绝不降级到 DEMO 演示模型（红线）
    fail(e.message || '生成失败', e.stack);
  }
}

/**
 * Hyper3D Rodin Gen-2.5 生成流。
 * 无 HYPER3D_API_KEY 时走 DEMO（返回预置模型，绝不冒充真实结果）；
 * auth/quota 失败绝不降级 demo，必须回传 auth_error / quota_exceeded。
 */
async function runHyper3D({ kind, images, body, taskTitle, emit, fail, isClosed }) {
  const h = hyper3d.resolveToken();
  const token = h.token;

  const authError = (e) => {
    emit({
      stage: 'auth_error',
      progress: 1,
      message: 'Hyper3D 凭证已失效或无效，请在换票后点「我已更新」',
      detail: `${e?.code || ''} ${e?.message || ''}`.trim(),
      tokenId: h.tokenId,
    });
  };

  /* ---------- 提示词规则（Hyper3D 调用契约：① 英文 prompt ② 业务说明） ----------
   * kind 由上传入口决定（整车面板/轮毂面板）——这就是轮毂图/整车图的自动分类真值。
   * 每次调用都自动拼接：通用基础模板 + 分支追加词（轮毂=独立可拆装 / 整车=预留安装位），
   * 通过 SSE stage:'prompt' 回传给前端展示，DEMO 与 LIVE 一致。 */
  const rodinPrompt = buildRodinPrompt(kind, body.prompt || '');
  const taskNote = describeTask(kind);
  emit({
    stage: 'prompt',
    progress: 0.03,
    message: `已识别为${kind === 'wheel' ? '轮毂' : '整车'}任务，生成提示词已就绪`,
    prompt: rodinPrompt,
    taskNote,
  });

  /* ---------- DEMO 模式 ---------- */
  if (!token) {
    const demoFile = kind === 'wheel' ? 'wheel.glb' : 'base-high-shaded.glb';
    const demoUrl = `/models/${demoFile}`;
    const steps =
      kind === 'wheel'
        ? ['读取轮毂照片', '识别轮辋参数', '重建辐条几何', '生成 PBR 材质', '导出 GLB']
        : ['读取整车照片', '姿态估计', '重建车身曲面', '生成 PBR 材质', '导出 GLB'];
    for (let i = 0; i < steps.length; i++) {
      if (isClosed?.()) return;
      emit({ stage: 'demo', progress: (i + 1) / steps.length, message: `[离线演示] ${steps[i]}` });
      await sleep(700);
    }
    const exists = Boolean(demoModelPath(demoFile));
    if (!exists) {
      fail('演示模型缺失，请确认 public/models 或 dist/models 下有 ' + demoFile);
      return;
    }
    emit({
      stage: 'done',
      progress: 1,
      message: '完成（离线演示模型）',
      result: { url: demoUrl, kind, mode: 'demo', engine: 'hyper3d' },
    });
    return;
  }

  /* ---------- LIVE 模式 ---------- */
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });

    const b64List = images
      .map((im) => String(im.dataUrl || ''))
      .map((s) => (s.includes(',') ? s.slice(s.indexOf(',') + 1) : s))
      .filter(Boolean);

    // precision → Rodin tier
    const TIER = {
      standard: 'Gen-2.5-Medium',
      high: 'Gen-2.5-High',
      extreme: 'Gen-2.5-Extreme-High',
    };
    const tier = TIER[body.precision] || 'Gen-2.5-High';

    const resumeJobId = body.resumeJobId || null;
    let taskUuid;
    let subscriptionKey;

    if (resumeJobId) {
      // 续等：跳过重新提交，直接挂回云端已有任务（不重复消耗额度）。
      // 客户端因页面重载/断网丢失了 SSE，但云端任务仍在跑，用 resumeJobId 重新轮询即可。
      taskUuid = resumeJobId;
      subscriptionKey = body.resumeKey || '';
      emit({
        stage: 'accepted',
        progress: 0.12,
        message: `继续等待任务 ${String(taskUuid).slice(0, 12)}…`,
        jobId: taskUuid,
        resumeKey: subscriptionKey,
      });
    } else {
    emit({
      stage: 'submit',
      progress: 0.05,
      message: `提交 Hyper3D Rodin 任务（${b64List.length} 张图，档位 ${tier}）`,
    });

    let sub;
    try {
      sub = await hyper3d.submitRodin({
        imagesBase64: b64List,
        prompt: rodinPrompt, // 自动拼接的专业提示词（基础模板 + kind 分支词 + 用户附加）
        tier,
        meshMode: 'Raw',
        material: 'PBR',
        geometryFileFormat: 'glb',
      });
    } catch (e) {
      const cls = hyper3d.classifyError(e);
      if (cls === 'auth') {
        authError(e);
        return;
      }
      if (cls === 'quota') {
        emit({
          stage: 'quota_exceeded',
          progress: 1,
          message: '今日 Hyper3D 额度已用完，请明天再试或改用演示模型',
          detail: `${e?.code || ''} ${e.message}`.trim(),
        });
        return;
      }
      logGenError('hyper3d', 'submit', e, { tier });
      fail(`提交失败：${e.message}`, e.stack);
      return;
    }
      taskUuid = sub.taskUuid;
      subscriptionKey = sub.subscriptionKey;
      emit({
        stage: 'accepted',
        progress: 0.12,
        message: `任务已受理 ${String(taskUuid).slice(0, 12)}…`,
        jobId: taskUuid,
        resumeKey: subscriptionKey,
      });
    }

    // 轮询（Gen-2.5 通常 1~4 分钟，大车/高精档可能更久，上限默认 15 分钟）
    const deadline = Date.now() + Number(process.env.MAX_POLL_MS || 15 * 60 * 1000);
    const interval = Number(process.env.POLL_INTERVAL_MS || 5000);
    let tick = 0;
    let done = false;
    while (Date.now() < deadline) {
      // 关键：客户端断开**不退出轮询**，让任务在服务端继续跑完（后台生成）。
      // 之前一断开就 return，云端任务仍在跑却没人接管，用户回来只能干等或重做，
      // 等于"离开页面 = 这次生成作废"。emit() 对已关闭连接本身就会跳过写事件，
      // 所以继续轮询是安全的；结果照样落盘，客户端之后带 resumeJobId 重连即可领取。
      await sleep(interval);
      let jobs;
      try {
        jobs = await hyper3d.queryStatus(subscriptionKey);
      } catch (e) {
        if (hyper3d.classifyError(e) === 'auth') {
          authError(e);
          return;
        }
        fail(`查询失败：${e.message}`, e.stack);
        logGenError('hyper3d', 'query', e);
        return;
      }
      tick += 1;
      if (!jobs || !Array.isArray(jobs)) {
        fail('查询任务状态失败，请重试', JSON.stringify(jobs).slice(0, 200));
        logGenError('hyper3d', 'query-empty', new Error('jobs not array'), { subscriptionKey });
        return;
      }
      const anyFail = jobs.some((j) => hyper3d.STATUS.FAIL.includes(j.status));
      const allDone = jobs.length > 0 && jobs.every((j) => hyper3d.STATUS.DONE.includes(j.status));
      if (anyFail) {
        fail('云端生成失败，可用同样参数重试', JSON.stringify(jobs).slice(0, 300));
        return;
      }
      if (allDone) {
        done = true;
        break;
      }
      const p = Math.min(0.9, 0.12 + tick * 0.028);
      emit({
        stage: 'polling',
        progress: p,
        message: `生成中…（已等待 ${tick * (interval / 1000)}s）`,
      });
    }

    if (!done) {
      logGenError('hyper3d', 'timeout', new Error('生成轮询超时'), { taskUuid });
      emit({ stage: 'timeout', progress: 1, message: '生成超时（云端任务仍在继续）', detail: taskUuid, jobId: taskUuid, resumeKey: subscriptionKey });
      // SSE 生命周期由调用方 handleGenerate 统一收尾（那里才有 res）
      return;
    }

    emit({ stage: 'downloading', progress: 0.93, message: '下载模型…' });
    let dl;
    try {
      dl = await hyper3d.downloadTask(taskUuid);
    } catch (e) {
      if (hyper3d.classifyError(e) === 'auth') {
        authError(e);
      } else {
        fail(`下载失败：${e.message}`, e.stack);
        logGenError('hyper3d', 'download', e, { taskUuid });
      }
      return;
    }
    const glb = dl.files.find((f) => /\.glb$/i.test(f.name)) || dl.files[0];
    if (!glb || !glb.buffer) {
      fail('云端未返回 GLB', JSON.stringify(dl.files.map((f) => f.name)).slice(0, 300));
      return;
    }

    // 可读命名：{kind}-{YYYYMMDD-HHmm}-{hash6}.glb
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const name = `${kind}-${ts}-${crypto.randomBytes(3).toString('hex')}.glb`;
    // AI 生成合成内容隐式标识：重写 glb.buffer，使紧随其后的落盘、落库、
    // 历史索引字节数全部基于同一份已打标 Buffer。
    glb.buffer = (await embedGlbLabel(glb.buffer)).buffer;
    await fsp.writeFile(path.join(CACHE_DIR, name), glb.buffer);
    // SQL 模式落库（回源缓存）。失败只告警——生成已成功，绝不能因落库问题判失败
    await db.saveModel(name, glb.buffer).catch((e) => console.warn('[model] 整车落库失败（已跳过）：', e.message));

    // 写历史索引 + 额度计数（仅成功生成计入消耗）
    const usage = bumpUsage();
    appendIndex({
      name,
      kind,
      size: glb.buffer.length,
      createdAt: d.toISOString(),
      imageCount: b64List.length,
      precision: body.precision || null,
      taskUuid,
      engine: 'hyper3d',
      title: taskTitle,
    });

    /* ---------- 自动 BANG 拆解：用户不用动手，生成完直接拆好交付 ----------
     * 用 Rodin 任务的 uuid 当 asset_id，云端直接引用刚生成的资产，
     * 不必把几十 MB 的 GLB 再上传一遍（省带宽也更快）。
     * 拆解失败不推翻已生成的整车：仍交付整车，只是没有部件。 */
    let parts = null;
    /* 只给整车做拆解：轮毂拆成"轮辋/轮辐/中心盖"对项目没有价值（四轮 rig 用的是整只轮毂），
     * 拆解还要再吃一次额度。所以 wheel 一律跳过自动 BANG。 */
    if (body.autoBang !== false && kind === 'car') {
      try {
        parts = await runBangPhase({
          assetId: taskUuid,
          strength: Math.min(12, Math.max(2, Number(body.bangStrength) || 5)),
          resolution: body.bangResolution === 'High' ? 'High' : 'Basic',
          material: ['PBR', 'Shaded', 'All', 'None'].includes(body.bangMaterial)
            ? body.bangMaterial
            : 'PBR',
          parent: kind,
          parentAsset: name, // 这台车自身的资产名，写进 BANG 索引
          emit,
          isClosed,
          range: [0.93, 0.99], // 接在生成进度之后，进度条不跳变
        });
        if (parts) bumpUsage();
    } catch (e) {
      console.warn('[bang] 自动拆解失败，仅交付整车：', e.message);
      logGenError('hyper3d', 'bang', e, { taskUuid });
        emit({
          stage: 'polling',
          progress: 0.97,
          message: `自动拆解未成功（${e.message}），仍交付整车模型`,
        });
        parts = null;
      }
    }

    emit({
      stage: 'done',
      progress: 1,
      message: parts
        ? `完成，已拆解为 ${parts.length} 个部件（${(glb.buffer.length / 1024 / 1024).toFixed(1)}MB）`
        : `完成（${(glb.buffer.length / 1024 / 1024).toFixed(1)}MB）`,
      result: {
        url: `/api/asset/${name}`,
        kind,
        mode: 'live',
        bytes: glb.buffer.length,
        name,
        title: taskTitle,
        usage,
        engine: 'hyper3d',
        // 前端据此自动挂载部件，用户无需任何额外操作
        parts: parts || null,
      },
    });
  } catch (e) {
    // 兜底：LIVE 失败一律 error，绝不降级到 DEMO 演示模型（红线）
    logGenError('hyper3d', 'unexpected', e, { taskTitle });
    fail(e.message || '生成失败', e.stack);
  }
}

/**
 * HiGen3D 引擎生成流（骨架）。
 * 当前 higen3d.submitJob 在缺少官方 API 文档时抛 EngineNotConfigured，
 * 故本函数会就地给出「待配置」友好错误，绝不降级到 DEMO 演示模型（红线）。
 */
async function runHigen3D({ kind, images, body, taskTitle, emit, fail, closed }) {
  if (!higen.available()) {
    fail('HiGen3D 引擎未配置：请订阅 Studio 套餐，把 API Key 写入 ~/.workbuddy/tokens/higen3d', 'no-engine-key');
    return;
  }
  try {
    const b64List = images
      .map((im) => String(im.dataUrl || ''))
      .map((s) => (s.includes(',') ? s.slice(s.indexOf(',') + 1) : s))
      .filter(Boolean);

    emit({ stage: 'submit', progress: 0.05, message: `提交 HiGen3D 任务（${b64List.length} 张图）` });
    const sub = await higen.submitJob({
      images: b64List,
      mode: body.higenMode || 'best', // Fast / Quality / Best
      kind,
    });
    void sub;
    fail('HiGen3D 引擎待配置：submitJob 尚未实现，需官方 API 文档', 'engine-not-impl');
  } catch (e) {
    if (e?.code === 'ENGINE_NOT_CONFIGURED' || e?.code === 'engine-not-impl') {
      fail('HiGen3D 引擎待配置：请订阅 Studio 并把官方 API 文档发给开发者', e.message);
      return;
    }
    fail(`HiGen3D 生成失败：${e.message}`, e.stack);
  }
}

/**
 * fal.ai Rodin 生成流。
 *
 * 与混元相比：按次计费（$0.4/次）、无每日 5 次上限、档位更高（Gen-2.5 High/Extreme-High、
 * 可加 HighPack 拿 4K 贴图），用于解决"混元精度不够高"的问题。
 * 无 FAL_KEY 时直接给出配置指引，绝不降级到演示模型冒充结果（红线）。
 */
async function runFal3D({ kind, images, body, taskTitle, emit, fail, isClosed }) {
  const f = fal.resolveToken();
  if (!f.token) {
    fail('fal.ai 未配置：请把 API Key 写入 ~/.workbuddy/tokens/fal，或设置环境变量 FAL_KEY', 'no-fal-key');
    return;
  }

  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });

    const b64List = images
      .map((im) => String(im.dataUrl || ''))
      .map((s) => (s.includes(',') ? s.slice(s.indexOf(',') + 1) : s))
      .filter(Boolean);

    const TIER = {
      standard: 'Gen-2.5-Medium',
      high: 'Gen-2.5-High',
      extreme: 'Gen-2.5-Extreme-High',
    };
    const tier = TIER[body.precision] || 'Gen-2.5-High';
    // HighPack：4K 贴图 + 高模，画质更好但按 3 倍计费，默认不开
    const addons = body.falHighPack ? ['HighPack'] : [];

    const resumeJobId = body.resumeJobId || null;
    let statusUrl;
    let responseUrl;

    if (resumeJobId) {
      // 续等：跳过重新提交，直接挂回云端已有任务（不重复计费）
      statusUrl = body.resumeKey || '';
      responseUrl = body.resumeUrl || '';
      emit({
        stage: 'accepted',
        progress: 0.12,
        message: `继续等待任务 ${String(resumeJobId).slice(0, 12)}…`,
        jobId: resumeJobId,
        resumeKey: statusUrl,
        resumeUrl: responseUrl,
      });
    } else {
    emit({
      stage: 'submit',
      progress: 0.05,
      message: `提交 fal.ai Rodin（${b64List.length} 张图，档位 ${tier}${addons.length ? ' + HighPack' : ''}）`,
    });

    let sub;
    try {
      sub = await fal.submitRodin({
        imagesBase64: b64List,
        prompt: body.prompt || '',
        tier,
        quality: 'high',
        geometryFileFormat: body.geometryFileFormat || 'glb',
        material: 'PBR',
        addons,
        token: f.token,
      });
    } catch (e) {
      const cls = fal.classifyError(e);
      if (cls === 'auth') {
        emit({ stage: 'auth_error', progress: 1, message: 'fal.ai Key 无效或已失效，请换一个 Key' });
        return;
      }
      if (cls === 'quota') {
        emit({
          stage: 'quota_exceeded',
          progress: 1,
          message: 'fal.ai 余额已用尽（账户被锁定），请到 fal.ai/dashboard/billing 充值后重试',
          detail: e.message,
        });
        return;
      }
      fail(`提交失败：${e.message}`, e.stack);
      return;
    }
      statusUrl = sub.statusUrl;
      responseUrl = sub.responseUrl;
      emit({ stage: 'accepted', progress: 0.12, message: `任务已受理 ${String(sub.requestId).slice(0, 12)}…`, jobId: sub.requestId, resumeKey: statusUrl, resumeUrl: responseUrl });
    }

    // 轮询
    const deadline = Date.now() + Number(process.env.MAX_POLL_MS || 15 * 60 * 1000);
    const interval = Number(process.env.POLL_INTERVAL_MS || 5000);
    let tick = 0;
    let done = false;
    while (Date.now() < deadline) {
      if (isClosed?.()) return;
      await sleep(interval);
      let st;
      try {
        st = await fal.queryStatus(statusUrl, f.token);
      } catch (e) {
        if (fal.classifyError(e) === 'auth') {
          emit({ stage: 'auth_error', progress: 1, message: 'fal.ai Key 无效或已失效，请换一个 Key' });
          return;
        }
        fail(`查询失败：${e.message}`, e.stack);
        return;
      }
      tick += 1;
      if (fal.STATUS.FAIL.includes(st.status)) {
        fail('云端生成失败，可用同样参数重试', st.status);
        return;
      }
      if (fal.STATUS.DONE.includes(st.status)) {
        done = true;
        break;
      }
      emit({
        stage: 'polling',
        progress: Math.min(0.9, 0.12 + tick * 0.028),
        message: `生成中…（已等待 ${tick * (interval / 1000)}s，${st.status}）`,
      });
    }

    if (!done) {
      emit({ stage: 'timeout', progress: 1, message: '生成超时（云端任务仍在继续）', detail: sub?.requestId || resumeJobId, jobId: resumeJobId, resumeKey: statusUrl, resumeUrl: responseUrl });
      return;
    }

    emit({ stage: 'downloading', progress: 0.93, message: '下载模型…' });
    let buf = null;
    try {
      const result = await fal.getResult(responseUrl, f.token);
      buf = await fal.downloadBuffer(result.meshUrl);
    } catch (e) {
      if (fal.classifyError(e) === 'auth') {
        emit({ stage: 'auth_error', progress: 1, message: 'fal.ai Key 无效或已失效，请换一个 Key' });
      } else {
        fail(`下载失败：${e.message}`, e.stack);
      }
      return;
    }

    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const ext = (body.geometryFileFormat || 'glb') === 'obj' ? '.obj' : '.glb';
    const name = `${kind}-${ts}-${crypto.randomBytes(3).toString('hex')}${ext}`;
    // 只有 GLB 才能写入 glTF 的 asset.extras.AIGC；.obj 不属于本模块支持格式。
    if (ext === '.glb') buf = (await embedGlbLabel(buf)).buffer;
    await fsp.writeFile(path.join(CACHE_DIR, name), buf);

    const usage = bumpUsage();
    appendIndex({
      name,
      kind,
      size: buf.length,
      createdAt: d.toISOString(),
      imageCount: b64List.length,
      precision: body.precision || null,
      jobId: sub.requestId,
      title: taskTitle,
      engine: 'fal',
    });

    emit({
      stage: 'done',
      progress: 1,
      message: `完成（${(buf.length / 1024 / 1024).toFixed(1)}MB）`,
      result: {
        url: `/api/asset/${name}`,
        kind,
        mode: 'live',
        bytes: buf.length,
        name,
        title: taskTitle,
        usage,
        engine: 'fal',
      },
    });
  } catch (e) {
    fail(e.message || '生成失败', e.stack);
  }
}

/* ------------------------- BANG 拆解流 ------------------------- */

/**
 * 解析前端传来的 modelUrl，落到本地 Buffer 或 Hyper3D asset_id。
 *   - UUID                       → { assetId }
 *   - /api/asset/:name           → 读 .cache/models/:name
 *   - /models/xxx.glb             → 读 public/models/ 或 dist/models/ 下的 xxx.glb
 *   - 其它本地路径 / 文件名        → 在 cache / public / dist 目录里找
 */
async function resolveBangModel(modelUrl) {
  if (!modelUrl) return null;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRe.test(modelUrl.trim())) return { assetId: modelUrl.trim() };

  const isFile = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };

  let filePath = null;
  if (modelUrl.startsWith('/api/asset/')) {
    const nm = path.basename(modelUrl.slice('/api/asset/'.length));
    filePath = path.join(CACHE_DIR, nm);
  } else if (modelUrl.startsWith('/models/')) {
    const nm = path.basename(modelUrl.slice('/models/'.length));
    filePath = demoModelPath(nm);
  } else if (modelUrl.startsWith('/')) {
    const nm = path.basename(modelUrl);
    const cands = [
      path.join(CACHE_DIR, nm),
      ...DEMO_MODEL_DIRS.map((d) => path.join(d, nm)),
    ];
    filePath = cands.find(isFile) || null;
  } else {
    const nm = path.basename(modelUrl);
    const cands = [
      path.join(CACHE_DIR, nm),
      ...DEMO_MODEL_DIRS.map((d) => path.join(d, nm)),
      modelUrl,
    ];
    filePath = cands.find(isFile) || null;
  }
  if (!filePath || !fs.existsSync(filePath)) return null;
  const buf = await fsp.readFile(filePath);
  return { modelBuffer: buf, modelName: path.basename(filePath), name: path.basename(filePath) };
}

/** 把一个部件 Buffer 落本地，返回可访问 URL */
async function writeBangPart(buffer, parent, index, hash, ext = '.glb') {
  const name = `bang-${parent}-${index}-${hash}${ext}`;
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  // BANG 拆解部件同样是 AI 生成内容：落盘与下方 db.saveModel 共用已打标 Buffer。
  // 非 GLB 部件（ext !== '.glb'）跳过，避免破坏其它二进制格式。
  if (ext === '.glb') buffer = (await embedGlbLabel(buffer)).buffer;
  await fsp.writeFile(path.join(CACHE_DIR, name), buffer);
  /* 落库（与整车模型同一条路，见上方 db.saveModel）：
   * Railway 容器文件系统是临时的，重新部署会清空 .cache/models。
   * 部件过去只写本地 → 部署一次就永久丢失，前端装配失败只能退回「未拆解整车」
   * （症状：原车轮没分离 + 轮毂错位）。入库后 handleAsset 能自动回源，不再丢。 */
  await db
    .saveModel(name, buffer)
    .catch((e) => console.warn('[bang] 部件落库失败：', e.message));
  return `/api/asset/${name}`;
}

/* ---------------- BANG 索引：整车资产 → 它的拆解部件 ----------------
 * 为什么需要：拆解产物过去只存在前端内存里，用户刷新页面 / 换设备后就没了，
 * 再进来只剩"未拆解的整车"（空壳、轮拱是贴图）。有了这张索引，
 * 只要这台车以前拆过，就能**零额度**直接把拆好的实体车身取回来。 */
const BANG_INDEX = path.join(CACHE_DIR, 'bang-index.json');
/* DB 里的保留键：本地索引同样是临时盘产物，部署即丢。
 * 用 models 表存一份；名字不是 .glb，所以不会被 handleAsset 当模型下发。 */
const BANG_INDEX_DB_KEY = '__bang-index.json';

async function readBangIndex() {
  try {
    return JSON.parse(await fsp.readFile(BANG_INDEX, 'utf8'));
  } catch {
    /* 本地缺失（Railway 重新部署清空了 .cache）→ 从 DB 回源并回填本地，
     * 让「这台车以前拆过就零额度取回拆解件」在重新部署后依然成立。 */
    try {
      const m = await db.getModel(BANG_INDEX_DB_KEY);
      if (m?.data?.length) {
        const idx = JSON.parse(Buffer.from(m.data).toString('utf8'));
        await fsp.mkdir(CACHE_DIR, { recursive: true }).catch(() => {});
        await fsp.writeFile(BANG_INDEX, JSON.stringify(idx, null, 2)).catch(() => {});
        return idx;
      }
    } catch {
      /* ignore */
    }
    return {};
  }
}

async function writeBangIndex(modelName, parts) {
  if (!modelName || !Array.isArray(parts) || !parts.length) return;
  const idx = await readBangIndex();
  idx[modelName] = { parts, updatedAt: new Date().toISOString() };
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(BANG_INDEX, JSON.stringify(idx, null, 2));
  await db
    .saveModel(BANG_INDEX_DB_KEY, Buffer.from(JSON.stringify(idx), 'utf8'))
    .catch((e) => console.warn('[bang] 索引落库失败：', e.message));
}

/**
 * BANG 拆解流水线阶段：提交 → 轮询 → 下载 → 落盘。
 *
 * 被两处共用：
 *   1) 生成完成后「自动拆解」（用 Rodin 任务的 asset_id，不必回传模型文件）
 *   2) /api/bang 程序化拆解（传本地模型 Buffer 或 asset_id）
 *
 * 本函数只抛错、不写 SSE 终止态：调用方按 classifyError 决定
 * 是「整条生成失败」还是「只丢部件、仍交付整车」。
 *
 * @param {Object} o
 * @param {string=} o.assetId      Rodin 任务 uuid（与 modelBuffer 二选一）
 * @param {Buffer=} o.modelBuffer  本地模型文件（与 assetId 二选一）
 * @param {(obj)=>void} o.emit     SSE 推送
 * @param {()=>boolean} o.isClosed 连接是否断开（生成器，避免闭包拿到过期布尔值）
 * @param {number[]} o.range       进度区间 [from, to]，便于嵌进生成流而不跳变
 * @returns {Promise<Array<{name:string,url:string,index:number}>>}
 */
async function runBangPhase(o) {
  const {
    assetId = null,
    modelBuffer = null,
    modelName = null,
    strength = 5,
    resolution = 'Basic',
    material = 'PBR',
    geometryFileFormat = 'glb',
    parent = 'model',
    parentAsset = null, // 源整车资产名（写 BANG 索引用；仅用于文件名时为 parent）
    emit = () => {},
    isClosed = () => false,
    range = [0.05, 1],
  } = o || {};

  const [p0, p1] = range;
  const at = (t) => p0 + (p1 - p0) * t;

  await fsp.mkdir(CACHE_DIR, { recursive: true });

  emit({
    stage: 'submit',
    progress: at(0.02),
    message: `提交 BANG 拆解（strength=${strength}, resolution=${resolution}）`,
  });

  const sub = await hyper3d.submitBang({
    modelBuffer: modelBuffer || null,
    modelName: modelName || null,
    assetId: assetId || null,
    imageBase64: null,
    prompt: '',
    strength,
    geometryFileFormat,
    material,
    resolution,
  });

  emit({
    stage: 'accepted',
    progress: at(0.1),
    message: `拆解任务已受理 ${String(sub.taskUuid).slice(0, 12)}…`,
  });

  const deadline = Date.now() + Number(process.env.MAX_POLL_MS || 12 * 60 * 1000);
  const interval = Number(process.env.POLL_INTERVAL_MS || 5000);
  let tick = 0;
  let done = false;

  while (Date.now() < deadline) {
    if (isClosed()) return null;
    await sleep(interval);
    const jobs = await hyper3d.queryStatus(sub.subscriptionKey);
    tick += 1;

    if (jobs.some((j) => hyper3d.STATUS.FAIL.includes(j.status))) {
      const e = new Error('BANG 拆解失败，可用同样参数重试');
      e.bangFailed = true;
      throw e;
    }
    if (jobs.length > 0 && jobs.every((j) => hyper3d.STATUS.DONE.includes(j.status))) {
      done = true;
      break;
    }
    emit({
      stage: 'polling',
      progress: at(Math.min(0.85, 0.1 + tick * 0.028)),
      message: `拆解中…（已等待 ${tick * (interval / 1000)}s）`,
    });
  }

  if (!done) {
    const e = new Error('拆解超时（云端任务仍在继续）');
    e.bangTimeout = true;
    throw e;
  }

  emit({ stage: 'downloading', progress: at(0.9), message: '下载部件…' });
  const dl = await hyper3d.downloadTask(sub.taskUuid);

  const parts = [];
  for (let i = 0; i < dl.files.length; i++) {
    const f = dl.files[i];
    const ext = f.name && f.name.includes('.') ? path.extname(f.name) : '.glb';
    const url = await writeBangPart(f.buffer, parent, i, crypto.randomBytes(3).toString('hex'), ext);
    parts.push({ name: path.basename(url), url, index: i });
  }

  if (!parts.length) {
    const e = new Error('BANG 未返回任何部件文件');
    e.bangEmpty = true;
    throw e;
  }

  // 记进索引：下次再进这台车，直接取回拆好的实体车身，不用再花一次额度
  await writeBangIndex(parentAsset || null, parts);
  return parts;
}

/**
 * BANG 拆解流（POST /api/bang，SSE）。
 * body: { modelUrl, strength?, resolution?, material?, geometryFileFormat? }
 *
 * 红线：
 *   - auth/quota 失败绝不降级 demo；
 *   - 下载的部件 URL 立即落本地（downloadTask 内部已完成），本函数只负责写盘命名。
 * DEMO 无 token：把源 GLB 当作单部件返回，UI 照样跑通。
 */
async function handleBang(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }

  const modelUrl = typeof body.modelUrl === 'string' ? body.modelUrl.trim() : '';
  if (!modelUrl) {
    sendJson(res, 400, { error: '缺少 modelUrl' });
    return;
  }
  const strength = Math.min(12, Math.max(2, Number(body.strength) || 5));
  const resolution = body.resolution === 'High' ? 'High' : 'Basic';
  // BANG 拆解只关心几何拆分；开启材质生成时官方要求上传参考图，
  // 这里默认走 None，避免无参考图时直接 INVALID_REQUEST。
  const material = ['PBR', 'Shaded', 'All', 'None'].includes(body.material)
    ? body.material
    : 'None';
  const geometryFileFormat = body.geometryFileFormat || 'glb';

  // 主动拆解按 bang 扣额度（整车生成内部自动触发的拆解不扣，见 handleGenerate 注释）
  const quota = await requireQuota(req, res, 'bang');
  if (!quota) return;

  let quotaSettled = false;
  const keepQuota = () => {
    quotaSettled = true;
  };
  const refundQuotaOnce = () => {
    if (quotaSettled) return;
    quotaSettled = true;
    quota.refund();
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  req.on('close', () => {
    closed = true;
    refundQuotaOnce();
  });
  res.on('close', () => refundQuotaOnce());

  let demoRun = false;
  const emit = (obj) => {
    if (closed) return;
    const stage = obj && obj.stage;
    if (stage === 'done') {
      if (!demoRun) keepQuota();
    } else if (QUOTA_FAIL_STAGES.has(stage)) {
      refundQuotaOnce();
    }
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const fail = (msg, detail) => {
    emit({ stage: 'error', progress: 1, message: msg, detail: String(detail || '').slice(0, 500) });
    if (!closed) res.end();
  };

  const h = hyper3d.resolveToken();
  const token = h.token;

  const authError = (e) => {
    emit({
      stage: 'auth_error',
      progress: 1,
      message: 'Hyper3D 凭证已失效或无效，请在换票后点「我已更新」',
      detail: `${e?.code || ''} ${e?.message || ''}`.trim(),
      tokenId: h.tokenId,
    });
  };

  /* ---------- DEMO 降级：把源 GLB 当作单部件返回 ---------- */
  if (!token) {
    demoRun = true; // 演示拆解不占真实额度
    try {
      const resolved = await resolveBangModel(modelUrl);
      if (!resolved || !resolved.modelBuffer) {
        fail('演示模式需要本地模型文件（找不到要拆解的模型）');
        return;
      }
      const url = await writeBangPart(
        resolved.modelBuffer,
        'demo',
        0,
        crypto.randomBytes(3).toString('hex')
      );
      emit({
        stage: 'done',
        progress: 1,
        message: '完成（离线演示：源模型作为单部件返回）',
        result: {
          url,
          kind: 'bang',
          mode: 'demo',
          engine: 'hyper3d',
          parts: [{ name: resolved.name || 'part0', url, index: 0 }],
        },
      });
    } catch (e) {
      fail(`演示拆解失败：${e.message}`, e.stack);
    }
    return;
  }

  /* ---------- LIVE 模式 ---------- */
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    const resolved = await resolveBangModel(modelUrl);
    if (!resolved) {
      fail('找不到要拆解的模型（请确认 modelUrl 指向本地 GLB 或 Hyper3D asset_id）');
      return;
    }

    const parent = resolved.assetId
      ? 'asset'
      : resolved.modelName
        ? path.basename(resolved.modelName, path.extname(resolved.modelName))
        : 'model';

    let parts;
    try {
      parts = await runBangPhase({
        assetId: resolved.assetId || null,
        modelBuffer: resolved.modelBuffer || null,
        modelName: resolved.modelName || null,
        strength,
        resolution,
        material,
        geometryFileFormat,
        parent,
        // 手动拆解时源模型就是本地资产，按它的文件名写索引
        parentAsset: resolved.assetId ? null : resolved.modelName ? path.basename(resolved.modelName) : null,
        emit,
        isClosed: () => closed,
        range: [0.05, 1],
      });
    } catch (e) {
      const cls = hyper3d.classifyError(e);
      if (cls === 'auth') {
        authError(e);
        return;
      }
      if (cls === 'quota') {
        emit({
          stage: 'quota_exceeded',
          progress: 1,
          message: '今日 Hyper3D / BANG 额度已用完，请明天再试',
          detail: `${e?.code || ''} ${e.message}`.trim(),
        });
        return;
      }
      if (e?.bangTimeout) {
        emit({ stage: 'timeout', progress: 1, message: e.message });
        return;
      }
      fail(e.message || '拆解失败', e.stack);
      return;
    }
    if (!parts) return; // 连接已断开

    const usage = bumpUsage();
    emit({
      stage: 'done',
      progress: 1,
      message: `拆解完成，共 ${parts.length} 个部件`,
      result: {
        url: parts[0].url,
        kind: 'bang',
        mode: 'live',
        parts,
        usage,
        engine: 'hyper3d',
      },
    });
  } catch (e) {
    fail(e.message || '拆解失败', e.stack);
  }
}

/* ------------------------- 历史索引 / 额度计数（仅成功生成计入消耗） ------------------------- */

function bumpUsage() {
  try {
    const p = path.join(CACHE_DIR, 'usage.json');
    let data = { success: 0, failed: 0 };
    try {
      data = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      /* 不存在则用默认 */
    }
    data.success = (data.success || 0) + 1;
    data.lastAt = new Date().toISOString();
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
    return data;
  } catch {
    return { success: 1, failed: 0 };
  }
}

function appendIndex(record) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const p = path.join(CACHE_DIR, 'index.json');
    let list = [];
    try {
      list = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      /* 不存在则用空 */
    }
    if (!Array.isArray(list)) list = [];
    list.push(record);
    fs.writeFileSync(p, JSON.stringify(list, null, 2));
  } catch {
    /* 记录失败不影响主流程 */
  }
}

/* ------------------------- 静态资源 ------------------------- */

/* ---- 论坛媒体上传（图片/视频，base64 dataURL -> 落盘）---- */
const MEDIA_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
};
const MEDIA_IMG_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
const MEDIA_VID_EXT = ['mp4', 'webm', 'mov', 'm4v'];

async function handleForumMediaUpload(req, res) {
  const uid = await authUid(req);
  if (!uid) {
    sendJson(res, 401, { error: '请先登录' });
    return;
  }
  // 处置生效门禁：封禁 / 受限账号不得上传论坛媒体（在写盘之前）
  if (!(await enforceAccountStatus(req, res, uid))) return;
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const dataUrl = String(body?.dataUrl || '');
  const ext = (String(body?.ext || '').toLowerCase().match(/^[a-z0-9]+$/) || [''])[0];
  const kind = MEDIA_IMG_EXT.includes(ext) ? 'image' : MEDIA_VID_EXT.includes(ext) ? 'video' : '';
  if (!dataUrl || !kind) {
    sendJson(res, 400, { error: '仅支持图片(jpg/png/webp/gif)或视频(mp4/webm/mov)' });
    return;
  }
  const b64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    sendJson(res, 400, { error: 'base64 解析失败' });
    return;
  }
  const MAX = kind === 'image' ? 8 * 1024 * 1024 : 30 * 1024 * 1024;
  if (!buf.length || buf.length > MAX) {
    sendJson(res, 400, { error: `文件过大（${kind === 'image' ? '图片' : '视频'}上限 ${Math.round(MAX / 1048576)}MB）` });
    return;
  }
  await fsp.mkdir(UPLOADS_DIR, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = crypto.randomBytes(4).toString('hex');
  const name = `fm-${ts}-${rand}.${ext === 'jpeg' ? 'jpg' : ext}`;
  await fsp.writeFile(path.join(UPLOADS_DIR, name), buf);
  sendJson(res, 201, { ok: true, url: `/api/media/${name}`, kind });
}

/* ---- 论坛媒体服务（.cache/uploads/forum，支持 Range/缓存/CORS，视频可拖拽）---- */
async function handleMedia(req, res, name) {
  const safe = path.basename(name);
  const ext = safe.toLowerCase().split('.').pop() || '';
  const ct = MEDIA_TYPES[ext];
  if (!ct) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  const file = path.join(UPLOADS_DIR, safe);
  try {
    const st = await fsp.stat(file);
    await sendFileCachable(req, res, file, st, {
      cacheControl: 'public, max-age=31536000, immutable',
      contentType: ct,
      cors: '*',
    });
  } catch {
    sendJson(res, 404, { error: 'not found' });
  }
}

async function handleAsset(req, res, name) {
  const safe = path.basename(name);
  // 只允许取 GLB，避免把 usage.json / index.json 当模型下发
  if (!safe.toLowerCase().endsWith('.glb')) {
    sendJson(res, 404, { error: 'asset not found' });
    return;
  }
  const file = path.join(CACHE_DIR, safe);
  try {
    const st = await fsp.stat(file);
    // 生成的 GLB 单文件 25~45MB，移动网络下每重传一次都是"下载半天"。
    // 文件名里带 random/hash、写一次永不覆盖 → 可以长缓存 immutable；
    // 再补上 ETag / Last-Modified，让不支持 immutable 的客户端也能走 304 只回几百字节。
    // Range 也一并支持，弱网断流时浏览器能续传而不是从头再来。
    await sendFileCachable(req, res, file, st, {
      cacheControl: 'public, max-age=31536000, immutable',
      contentType: 'model/gltf-binary',
      cors: '*',
    });
  } catch {
    /* 本地文件缺失：可能是 Railway 重新部署把 .cache 清空了。
     * SQL 模式下尝试从数据库取回持久化的 GLB 字节，让老模型仍可被前端加载。 */
    const m = await db.getModel(safe);
    if (m && Buffer.isBuffer(m.data) && m.data.length >= 12) {
      const total = m.data.length;
      const range = req.headers.range;
      const baseHeaders = {
        'Content-Type': 'model/gltf-binary',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Accept-Ranges': 'bytes',
      };
      if (range) {
        const rm = /^bytes=(\d*)-(\d*)$/.exec(range);
        let start = 0;
        let end = total - 1;
        if (rm) {
          if (rm[1]) start = parseInt(rm[1], 10);
          if (rm[2]) end = parseInt(rm[2], 10);
        }
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        end = Math.min(end, total - 1);
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': end - start + 1,
        });
        res.end(m.data.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
      res.end(m.data);
      return;
    }
    sendJson(res, 404, { error: 'asset not found' });
  }
}

/* ------------------------- 部件导入（BANG 手动拆解产物） ------------------------- */

/**
 * POST /api/upload-part
 * 入参：{ name, dataUrl }   单个 GLB 文件（base64 dataURL）
 * 出参：{ url, name, bytes }
 *
 * 用途：用户在 Hyper3D 网页版 / Scenario 用 BANG 拆完部件后，把多个 GLB 拖回本项目。
 * 这样 BANG 成本压到按次付费（约 $0.75/台），不必买 $120/月的 API 订阅；
 * 后续的识别与装车自动化留在本项目侧完成。
 */
async function handleUploadPart(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const dataUrl = String(body?.dataUrl || '');
  if (!dataUrl) {
    sendJson(res, 400, { error: '缺少 dataUrl' });
    return;
  }
  const raw = String(body?.name || 'part.glb');
  if (!raw.toLowerCase().endsWith('.glb')) {
    sendJson(res, 400, { error: '只接受 .glb 文件' });
    return;
  }
  const b64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    sendJson(res, 400, { error: 'base64 解析失败' });
    return;
  }
  if (buf.length < 12 || buf.readUInt32LE(0) !== 0x46546c67) {
    sendJson(res, 400, { error: '不是合法的 GLB（缺少 glTF magic）' });
    return;
  }
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const out = `part-${ts}-${crypto.randomBytes(3).toString('hex')}.glb`;
  await fsp.writeFile(path.join(CACHE_DIR, out), buf);
  sendJson(res, 200, { url: `/api/asset/${out}`, name: path.basename(raw), bytes: buf.length });
}

/* ------------------------- 车型识别（视觉模型） ------------------------- */

/**
 * POST /api/recognize
 * 入参：{ images: [{ dataUrl }] }   前端已压缩好的 JPEG dataURL
 */
async function handleRecognize(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const images = Array.isArray(body.images) ? body.images : [];
  const first = images.find((im) => im && im.dataUrl) || null;
  if (!first) {
    sendJson(res, 400, { error: '缺少图片' });
    return;
  }

  const quota = await requireQuota(req, res, 'recognize');
  if (!quota) return;

  let r;
  try {
    r = await vision.recognize({ dataUrl: first.dataUrl });
  } catch (e) {
    quota.refund();
    console.error('[recognize] 识别异常，已回滚额度：', e?.message || e);
    sendJson(res, 500, { ok: false, error: 'RECOGNIZE_FAILED', message: '车型识别失败，请重试' });
    return;
  }
  // available:false = 用户没拿到识别结果（无 key / 欠费 / 上游报错）。
  // 这属于「服务不可用」而不是「用户使用了服务」，不扣额度 ——
  // 免费版只有 1 次，白扣一次就是全部额度。
  if (r && r.available === false) quota.refund();
  sendJson(res, 200, r);
}

/**
 * POST /api/copilot —— 「改装工程师」对话一轮
 * 入参：{ messages: [{role, content}], specs?: object }
 * 出参：{ available:true, content, toolCalls:[{id,name,arguments}], usage }
 *       { available:false, reason:'no-key'|'auth'|'error', detail? }
 *
 * 注意：这里只返回工具调用"提议"，真正的数值钳制与写入在前端
 * src/copilot/tools.js 完成——模型可能给出越界值，绝不能直接采信。
 */
async function handleCopilot(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) {
    sendJson(res, 400, { error: '缺少对话内容' });
    return;
  }
  // 只放行 user/assistant 两种角色，避免客户端注入 system 覆盖人设
  const safe = messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }))
    .slice(-20);
  if (!safe.length) {
    sendJson(res, 400, { error: '对话内容格式不正确' });
    return;
  }
  const r = await copilot.chat({ messages: safe, specs: body.specs || null });
  sendJson(res, 200, r);
}

/**
 * POST /api/specs
 * 入参：{ fullName, year? }   识别出的车型名
 * 出参：{ available:true, length, width, height, wheelbase, trackFront, trackRear, ... }
 *       { available:false, reason:'no-key'|'auth'|'error', detail? }
 *
 * 拿到真车尺寸后，前端用它做归一建模与四轮定位，
 * 让所有后续调节都建立在真实比例上。
 */
async function handleSpecs(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const fullName = String(body?.fullName || '').trim();
  if (!fullName) {
    sendJson(res, 400, { error: '缺少 fullName' });
    return;
  }
  const r = await specs.carSpecs(fullName, { year: body?.year });
  sendJson(res, 200, r);
}

/* ------------------------- 认证（注册 / 登录 / 身份校验） ------------------------- */

/**
 * 从 Authorization: Bearer <token> 取 token；没有则返回 null。
 */
function bearerToken(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

/**
 * POST /api/auth/register
 * 入参：{ username, email?, password }
 * 出参：{ token, user }  或 { error, code }
 */
async function handleAuthRegister(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const r = await auth.registerUser(body);
  if (!r.ok) {
    sendJson(res, 400, { error: r.error, code: r.code });
    return;
  }
  sendJson(res, 201, { token: r.token, user: r.user });
}

/**
 * POST /api/auth/login
 * 入参：{ login, password }    login 可为用户名或邮箱
 * 出参：{ token, user }  或 { error, code }
 */
async function handleAuthLogin(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const r = await auth.verifyCredentials(body);
  if (!r.ok) {
    sendJson(res, 401, { error: r.error, code: r.code });
    return;
  }
  sendJson(res, 200, { token: r.token, user: r.user });
}

/**
 * POST /api/auth/logout
 * 无状态令牌：服务端不保留会话，客户端丢弃 token 即可。这里仅返回 204。
 */
function handleAuthLogout(req, res) {
  res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
  res.end();
}

/**
 * GET /api/auth/me
 * 校验 Bearer token，返回当前用户；失败返回 401。
 */
async function handleAuthMe(req, res) {
  const token = bearerToken(req);
  const payload = auth.verifyToken(token);
  if (!payload) {
    sendJson(res, 401, { error: '未登录或登录已过期', code: 'unauthorized' });
    return;
  }
  const user = await auth.getUserById(payload.uid);
  if (!user) {
    sendJson(res, 401, { error: '用户不存在', code: 'unauthorized' });
    return;
  }
  sendJson(res, 200, { user });
}

/**
 * POST /api/auth/phone-code
 * 入参：{ phone }
 * 出参：{ ok }  或 { ok, dev, code }（开发模式透传验证码）  或 { error, code }
 */
async function handleAuthPhoneCode(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const r = await auth.sendPhoneCode(body);
  if (!r.ok) {
    sendJson(res, 400, { error: r.error, code: r.code });
    return;
  }
  sendJson(res, 200, { ok: true, dev: r.dev || false, code: r.code || undefined });
}

/**
 * POST /api/auth/phone-login
 * 入参：{ phone, code }
 * 出参：{ token, user }（手机号不存在则自动注册）  或 { error, code }
 */
async function handleAuthPhoneLogin(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const r = await auth.loginOrRegisterByPhone(body);
  if (!r.ok) {
    sendJson(res, 401, { error: r.error, code: r.code });
    return;
  }
  sendJson(res, 200, { token: r.token, user: r.user });
}

/**
 * POST /api/auth/wechat/mini
 * 入参：{ code }  —— code 来自小程序 wx.login()
 * 出参：{ token, user }  或 { ok:false, error, code }
 *
 * 流程：code → 微信 jscode2session 换 openid/unionid → 复用 auth.loginOrRegisterByOAuth
 * 找/建账号并签发本站 JWT（与网站/苹果登录共用账号体系）。
 * 配置缺失 / 微信返回错误 / 网络异常 一律被捕获，返回带明确信息的 { ok:false }，
 * 绝不 500、绝不让接口失败导致进程崩溃。
 */
async function handleAuthWechatMini(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { ok: false, error: e.message, code: 'bad_body' });
    return;
  }
  const code = body && body.code ? String(body.code).trim() : '';
  if (!code) {
    sendJson(res, 400, { ok: false, error: '缺少 code 参数（需来自 wx.login）', code: 'bad_code' });
    return;
  }
  try {
    const info = await wechatMini.exchangeMiniCode(code);
    // 优先用 unionid 关联「网站/小程序」同一用户；无 unionid（未绑定开放平台）时回退 openid。
    const providerUserId = info.unionid || info.openid;
    const r = await auth.loginOrRegisterByOAuth({ provider: 'wechat', providerUserId });
    if (!r.ok) {
      sendJson(res, 200, { ok: false, error: r.error, code: r.code });
      return;
    }
    sendJson(res, 200, { token: r.token, user: r.user });
  } catch (e) {
    // 任意外部依赖失败都 fail-soft：明确信息 + 固定 code，HTTP 仍为 200（非 5xx）。
    console.error('[wechat-mini] 登录失败：', e?.message || e);
    sendJson(res, 200, { ok: false, error: e?.message || '小程序登录失败', code: e?.code || 'wechat_mini_error' });
  }
}

/* ------------------------- 微信支付：商品 / 订单 / 回调 ------------------------- */
/*
 * 商品与价格只认 server/pricing.mjs（单一真值源），前端传来的任何金额一律忽略。
 * 定价依据与「单价梯度铁律」也写在那里，改额度请看那份注释。
 */

/** 凭证未配置时统一返回明确错误（HTTP 200，沿用项目 fail-soft 约定） */
function payNotConfigured(res) {
  sendJson(res, 200, {
    ok: false,
    error: 'PAY_NOT_CONFIGURED',
    message: '微信支付尚未配置，请联系管理员',
  });
}

/** 生成类 SSE 的失败终态：出现即回滚本次预扣额度（done 才是唯一算成功的出口） */
const QUOTA_FAIL_STAGES = new Set(['error', 'auth_error', 'quota_exceeded', 'timeout']);

/**
 * 生成类接口的统一额度门禁（消费侧）。
 *
 * 通过时先预扣一次额度，返回 { uid, plan, remaining, refund }；
 * 失败时已经写好响应并返回 null，调用方直接 return 即可。
 *
 * 约定：
 *   · 未登录      → HTTP 401 { ok:false, error:'AUTH_REQUIRED' }
 *   · 额度用尽    → HTTP 200 { ok:false, error:'QUOTA_EXCEEDED', kind, remaining:0, plan }
 *     （沿用项目 fail-soft 200 约定，不用 402）
 *
 * 失败回滚：调用方在生成失败分支调用 refund()，把本次预扣还回去。
 */
async function requireQuota(req, res, kind) {
  const uid = await authUid(req);
  if (!uid) {
    sendJson(res, 401, {
      ok: false,
      error: 'AUTH_REQUIRED',
      message: '请先登录后再使用生成功能',
    });
    return null;
  }
  let r;
  try {
    r = await db.consumeQuota(uid, kind);
  } catch (e) {
    // 额度校验自身出错不能放行，也不该 500 崩掉前端：给明确 code 让用户重试
    console.error('[quota] 额度扣减失败：', e?.message || e);
    sendJson(res, 500, {
      ok: false,
      error: 'QUOTA_CHECK_FAILED',
      message: '额度校验失败，请稍后重试',
    });
    return null;
  }
  if (!r.ok) {
    sendJson(res, 200, {
      ok: false,
      error: 'QUOTA_EXCEEDED',
      kind,
      remaining: 0,
      plan: r.plan || 'free',
      message: '本月该功能次数已用完，升级方案可继续使用',
    });
    return null;
  }
  return {
    uid,
    plan: r.plan,
    remaining: r.remaining,
    // 记住本次扣的是哪个桶：具体桶 or 通用池（加油包），回滚必须退对地方
    source: r.source,
    refund: () =>
      db
        .refundQuota(uid, kind, 1, r.source)
        .catch((e) => console.warn('[quota] 额度回滚失败：', e?.message || e)),
  };
}

/** GET /api/pay/plans —— 服务端权威商品表 */
async function handlePayPlans(req, res) {
  sendJson(res, 200, { ok: true, plans: PAY_PLANS, extras: PAY_EXTRAS });
}

/** POST /api/pay/orders —— 登录校验 + 服务端定价 + 下单 */
async function handlePayCreateOrder(req, res) {
  const uid = await authUid(req);
  if (!uid) {
    sendJson(res, 401, { error: 'auth required', code: 'unauthorized' });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
    return;
  }
  const planId = String(body?.planId || '');
  const scene = String(body?.scene || 'native');
  if (scene !== 'native' && scene !== 'jsapi') {
    sendJson(res, 400, { ok: false, error: 'INVALID_SCENE', message: 'scene 仅支持 native 或 jsapi' });
    return;
  }
  const product = findPayProduct(planId);
  if (!product) {
    sendJson(res, 400, { ok: false, error: 'INVALID_PRODUCT', message: '未知的订阅方案' });
    return;
  }
  if (product.priceFen <= 0) {
    sendJson(res, 400, { ok: false, error: 'FREE_PLAN_NO_PAYMENT', message: '免费方案无需下单' });
    return;
  }
  if (!pay.isConfigured()) {
    payNotConfigured(res);
    return;
  }

  const outTradeNo =
    'IC' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(4).toString('hex').toUpperCase();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const description = `INSPIRE CAR - ${product.name}`;
  const notifyUrl = (process.env.WXPAY_NOTIFY_URL || '').trim() || `${apiBase(req)}/api/pay/notify`;
  const attach = JSON.stringify({ uid, planId }).slice(0, 127);

  try {
    await db.createPayOrder({
      outTradeNo,
      uid,
      productId: planId,
      scene,
      amountFen: product.priceFen,
      status: 'CREATED',
      expiresAt,
    });
  } catch (e) {
    console.error('[pay] 建单落库失败：', e?.message || e);
    sendJson(res, 500, { ok: false, error: 'ORDER_CREATE_FAILED', message: '订单创建失败' });
    return;
  }

  try {
    if (scene === 'native') {
      const { codeUrl } = await pay.nativeOrder({
        description,
        outTradeNo,
        amountFen: product.priceFen,
        notifyUrl,
        attach,
      });
      await db.attachPayCredentials(outTradeNo, { codeUrl });
      sendJson(res, 200, { ok: true, orderId: outTradeNo, status: 'PAYING', codeUrl });
      return;
    }
    const openid = String(body?.openid || '').trim();
    const { payParams } = await pay.jsapiOrder({
      description,
      outTradeNo,
      amountFen: product.priceFen,
      payerOpenid: openid,
      notifyUrl,
      attach,
    });
    const prepayId = String(payParams.package || '').replace(/^prepay_id=/, '');
    await db.attachPayCredentials(outTradeNo, { prepayId });
    sendJson(res, 200, { ok: true, orderId: outTradeNo, status: 'PAYING', ...payParams });
  } catch (e) {
    await db.closePayOrder(outTradeNo).catch(() => {});
    const code = e?.code || 'PAY_ORDER_FAILED';
    console.error('[pay] 下单失败：', code, e?.message || e);
    sendJson(res, code === 'OPENID_REQUIRED' ? 400 : 502, {
      ok: false,
      error: code,
      message: e?.message || '微信支付下单失败',
    });
  }
}

/** GET /api/pay/orders/:id —— 轮询状态，只返回状态字段 */
async function handlePayGetOrder(req, res, u) {
  const uid = await authUid(req);
  if (!uid) {
    sendJson(res, 401, { error: 'auth required', code: 'unauthorized' });
    return;
  }
  const orderId = decodeURIComponent(u.pathname.slice('/api/pay/orders/'.length));
  const order = await db.getPayOrder(orderId);
  if (!order || order.uid !== uid) {
    sendJson(res, 404, { ok: false, error: 'ORDER_NOT_FOUND' });
    return;
  }
  sendJson(res, 200, {
    ok: true,
    orderId: order.outTradeNo,
    status: order.status,
    paidAt: order.paidAt,
  });
}

/** POST /api/pay/notify —— 微信支付回调：验签 → 解密 → 幂等 → 发货 */
async function handlePayNotify(req, res) {
  try {
    const raw = await pay.readRawBody(req);
    const verified = pay.verifyNotify(req.headers, raw);
    if (!verified.ok) {
      sendJson(res, 401, { code: 'FAIL', message: verified.error });
      return;
    }
    let notification;
    try {
      notification = JSON.parse(raw.toString('utf8'));
    } catch {
      sendJson(res, 400, { code: 'FAIL', message: 'INVALID_JSON' });
      return;
    }
    let resource;
    try {
      resource = pay.decryptResource(notification.resource);
    } catch (e) {
      sendJson(res, 400, { code: 'FAIL', message: e?.code || 'DECRYPT_FAILED' });
      return;
    }
    const notificationId = String(notification.id || '');
    const outTradeNo = String(resource.out_trade_no || '');
    const transactionId = String(resource.transaction_id || '');

    // 非支付成功事件直接 ACK，避免微信无限重试
    if (resource.event_type !== 'TRANSACTION.SUCCESS' || resource.trade_state !== 'SUCCESS') {
      sendJson(res, 200, { code: 'SUCCESS', message: '成功' });
      return;
    }

    const order = await db.getPayOrder(outTradeNo);
    if (!order) {
      sendJson(res, 404, { code: 'FAIL', message: 'ORDER_NOT_FOUND' });
      return;
    }
    // 金额必须与服务端订单一致，防止篡改
    if (Number(resource.amount?.total || 0) !== order.amountFen) {
      sendJson(res, 400, { code: 'FAIL', message: 'AMOUNT_MISMATCH' });
      return;
    }

    // 通知去重：重复回调直接 ACK，不再发货
    const isNew = await db.insertPayNotification({
      notificationId,
      eventType: resource.event_type,
      outTradeNo,
      transactionId,
    });
    if (!isNew) {
      sendJson(res, 200, { code: 'SUCCESS', message: '成功' });
      return;
    }

    // 状态机：只有真正从 CREATED/PAYING 跃迁到 PAID 才发放权益
    const changed = await db.markPayOrderPaid(outTradeNo, { transactionId });
    if (changed) {
      // 发货要兼容已下架商品（历史未支付订单），否则会出现「钱付了、权益没到账」
      const product = findPayProductForFulfillment(order.productId);
      const isPack = Boolean(
        PAY_EXTRAS.some((p) => p.id === order.productId) || LEGACY_PRODUCTS[order.productId]
      );
      const current = await db.getEntitlement(order.uid);
      const now = new Date();
      if (product) {
        if (isPack) {
          // 加油包只加额度：不传 plan / periodStart / periodEnd，db 的 add 模式会保留会员等级与订阅周期
          await db.upsertEntitlement(order.uid, {
            quota: product.quota,
            quotaMode: 'add',
          });
        } else {
          // 订阅：从当前有效期的较晚者起续 30 天
          const base =
            current?.periodEnd && new Date(current.periodEnd) > now
              ? new Date(current.periodEnd)
              : now;
          await db.upsertEntitlement(order.uid, {
            plan: product.id,
            periodStart: now.toISOString(),
            periodEnd: new Date(base.getTime() + PAY_PLAN_TTL_MS).toISOString(),
            quota: product.quota,
            quotaMode: 'replace',
          });
        }
      }
      await db.markPayOrderFulfilled(outTradeNo);
    }
    sendJson(res, 200, { code: 'SUCCESS', message: '成功' });
  } catch (e) {
    console.error('[pay-notify] 回调处理失败：', e?.message || e);
    sendJson(res, 500, { code: 'FAIL', message: 'SERVER_ERROR' });
  }
}

/**
 * 取「生效中」的权益视图：已过期订阅对外按 free 展示，不存在的用户按免费兜底。
 * 只读，不写回（真正的回落写回由消费侧 consumeQuota 完成）。
 */
async function effectiveEntitlement(uid) {
  const ent = await db.getEntitlement(uid);
  const expired = ent?.periodEnd && new Date(ent.periodEnd).getTime() < Date.now();
  if (expired) {
    return {
      ...ent,
      plan: 'free',
      quota: { ...db.FREE_PLAN_QUOTA },
      used: {},
      periodEnd: null,
    };
  }
  return (
    ent || {
      uid,
      plan: 'free',
      periodStart: null,
      periodEnd: null,
      quota: { ...db.FREE_PLAN_QUOTA },
      used: {},
      updatedAt: null,
    }
  );
}

/** 逐类型算剩余：-1（无限）原样保留，其余取 max(0, quota-used) */
function remainingOf(quota, used) {
  const out = {};
  const keys = new Set([...Object.keys(quota || {}), ...Object.keys(used || {})]);
  for (const k of keys) {
    const limit = Number(quota?.[k]);
    if (!Number.isFinite(limit)) continue;
    out[k] = limit === -1 ? -1 : Math.max(0, limit - Number(used?.[k] || 0));
  }
  return out;
}

/** GET /api/me/entitlement —— 当前用户会员等级 / 有效期 / 额度 / 已用 / 剩余 */
async function handleGetEntitlement(req, res) {
  const uid = await authUid(req);
  if (!uid) {
    sendJson(res, 401, { error: 'auth required', code: 'unauthorized' });
    return;
  }
  const view = await effectiveEntitlement(uid);
  const used = view.used && typeof view.used === 'object' ? view.used : {};
  sendJson(res, 200, {
    ok: true,
    entitlement: {
      plan: view.plan,
      periodStart: view.periodStart,
      periodEnd: view.periodEnd,
      quota: view.quota,
      used,
      remaining: remainingOf(view.quota, used),
    },
  });
}

/* ------------------------- 第三方 OAuth 登录（微信 / 苹果） ------------------------- */

/** API 源（微信/苹果回跳的 redirect_uri 必须指向本 API 的可达地址） */
function apiBase(req) {
  const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  return `${proto}://${host}`;
}

/** 前端 SPA 源（登录成功后回跳到这里；单端口部署与 API 同源，可用 PUBLIC_BASE_URL 覆盖） */
function appBase(req) {
  return (process.env.PUBLIC_BASE_URL || '').trim() || apiBase(req);
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      const o = {};
      for (const [k, v] of new URLSearchParams(data)) o[k] = v;
      resolve(o);
    });
    req.on('error', reject);
  });
}

/**
 * GET /api/auth/oauth/:provider/start
 * 出参：{ ok:true, url }（前端拿到后 window.location 跳转）或 { error }（未配置）。
 */
async function handleOauthStart(req, res, provider) {
  if (!oauth.providerConfigured(provider)) {
    sendJson(res, 400, {
      error:
        provider === 'wechat'
          ? '微信登录尚未配置：需在微信开放平台注册「网站应用」并设置 WECHAT_APPID/WECHAT_SECRET'
          : 'Apple 登录尚未配置：需在 Apple Developer 配置 Sign in with Apple 并设置 APPLE_CLIENT_ID',
      code: 'not_configured',
    });
    return;
  }
  const redirectUri = `${apiBase(req)}/api/auth/oauth/${provider}/callback`;
  const state = oauth.createState(provider);
  const url = oauth.buildAuthorizeUrl(provider, { redirectUri, state });
  sendJson(res, 200, { ok: true, url });
}

function oauthErrorPage(res, msg) {
  const safe = String(msg || '第三方登录失败').replace(/[<>&]/g, '');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>登录未完成</title>` +
      `<body style="margin:0;font-family:system-ui,-apple-system;background:#0b0e13;color:#e8edf3;display:flex;align-items:center;justify-content:center;min-height:100vh">` +
      `<div style="max-width:420px;text-align:center;padding:24px">` +
      `<h2 style="margin:0 0 12px">第三方登录未完成</h2>` +
      `<p style="color:#9aa7b4;line-height:1.6">${safe}</p>` +
      `<p><a href="/" style="color:#22d3ee;text-decoration:none">← 返回灵感改装</a></p>` +
      `</div></body>`
  );
}

/**
 * GET|POST /api/auth/oauth/:provider/callback
 * 微信 GET（query code/state）；苹果 POST form_post（body code/id_token/state）。
 * 成功后 302 回前端并带 oauth_token，前端启动时读取并写入登录态。
 */
async function handleOauthCallback(req, res, provider) {
  try {
    const u = new URL(req.url, 'http://x');
    let code = '';
    let state = '';
    let idToken = '';
    if (req.method === 'POST') {
      const form = await readFormBody(req);
      code = form.code || '';
      state = form.state || '';
      idToken = form.id_token || '';
      if (form.error) return oauthErrorPage(res, `第三方返回错误：${form.error}`);
    } else {
      code = u.searchParams.get('code') || '';
      state = u.searchParams.get('state') || '';
      if (u.searchParams.get('error')) return oauthErrorPage(res, `第三方返回错误：${u.searchParams.get('error')}`);
    }
    if (!state) return oauthErrorPage(res, '缺少 state 参数');
    if (!oauth.consumeState(state, provider)) return oauthErrorPage(res, '登录状态已过期或不匹配，请重新发起登录');

    let identity;
    if (provider === 'wechat') {
      if (!code) return oauthErrorPage(res, '微信回调缺少 code');
      identity = await oauth.exchangeWechat(code);
    } else if (provider === 'apple') {
      if (!idToken) return oauthErrorPage(res, 'Apple 回调缺少 id_token');
      identity = await oauth.verifyAppleIdToken(idToken);
    } else {
      return oauthErrorPage(res, '未知的登录渠道');
    }

    const r = await auth.loginOrRegisterByOAuth({
      provider,
      providerUserId: identity.id,
      email: identity.email,
    });
    if (!r.ok) return oauthErrorPage(res, r.error);

    res.writeHead(302, {
      Location: `${appBase(req)}/?oauth_token=${encodeURIComponent(r.token)}`,
    });
    res.end();
  } catch (e) {
    console.error('[oauth] callback error:', e);
    oauthErrorPage(res, e?.message || '第三方登录失败');
  }
}

/* ------------------------- 启动 ------------------------- */

/* 生产单端口模式：API server 顺带服务 dist/ 构建产物。
 * 默认关闭（见 server/static.mjs 的 resolveStaticMode），本地 `npm run dev` 行为完全不变。 */
const staticServer = createStaticServer({
  root: DIST_DIR,
  flag: process.env.SERVE_STATIC,
  spaFallback: process.env.SPA_FALLBACK,
});

/** 判断是否 API 请求（/api 与 /api/*）。API 请求永远不进静态逻辑，SSE 才不会被误伤。 */
const isApiPath = (p) => p === '/api' || p.startsWith('/api/');

/**
 * 单个 HTTP 请求的完整处理流程（原 createServer 回调体，独立成函数以便统一兜底）。
 *
 * 为什么拆出来：下面所有路由都是 async，任何一处抛出未被捕获的异常都会变成
 * unhandled rejection —— Node 默认直接终止进程。进程一死，平台网关（Fly）就拿不到
 * 上游响应，对外只会回 **502 Bad Gateway**，日志里还看不到我们自己的状态码，
 * 排查极其困难。拆出来后由外层 catch 统一收敛成 500，单个坏请求不再拖垮整机。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {Promise<void>}
 */
async function handleRequest(req, res) {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  /* ---------- 运营看板（访问统计 + /admin 路由）----------
   * 在静态/API 路由之前拦截 /admin 与 /api/admin，并全程记录页面访问。 */
  if (u.pathname.startsWith('/admin') || u.pathname.startsWith('/api/admin')) {
    await admin.handleAdmin(req, res, u);
    return;
  }
  admin.trackVisit(req, u);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  /* ---------- 静态资源（生产单端口）----------
   * 放在所有 /api 路由之前，但用 isApiPath 挡住 API，
   * 保证 /api/generate 的 SSE 流不会被静态逻辑接管。 */
  if (staticServer.enabled && !isApiPath(u.pathname)) {
    await staticServer.handle(req, res, u.pathname);
    return;
  }

  /* ---------- 客户端错误收集（自建监控）----------
   * 放在最前面：它必须永远成功返回，不该被任何鉴权/限流逻辑挡住。 */
  if (u.pathname === '/api/client-error' && req.method === 'POST') {
    await handleClientError(req, res);
    return;
  }

  if (u.pathname === '/api/health') {
    const tk = resolveToken();
    const hk = hyper3d.resolveToken();
    const fk = fal.resolveToken();

    /* ---- 凭证真实性探测 ----
     * 原来的 mode 只看"令牌字符串非空"，导致过期/被吊销的凭证也显示 live
     * （真实案例：一个 8-30 过期的平台令牌连续 7 周显示 live，云端实际 401）。
     * 这里用各引擎客户端发无害请求真验一次，结果放在 verified 字段：
     *   true  云端接受凭证（含额度用完——那反而证明凭证有效）
     *   false 云端明确拒绝（401/invalid key）
     *   null  探不出来（网络/超时/该引擎无可靠探测端点）
     * mode 字段语义不变（是否配置了凭证），避免破坏既有前端逻辑。
     * 探测带 30s TTL 缓存；?noprobe=1 可跳过（排查性能问题时用）。 */
    let probe = {};
    if (u.searchParams.get('noprobe') !== '1') {
      try {
        probe = await probeEnginesCached({
          hunyuan: tk.token,
          hyper3d: hk.token,
          fal: fk.token,
        });
      } catch (e) {
        // 探测整体失败不能拖垮健康检查本身
        probe = { _error: String(e?.message || e).slice(0, 120) };
      }
    }

    const health = {
      ok: true,
      dbMode: db.dbMode,
      // 顶层字段保留混元状态，保证旧客户端兼容；新客户端应优先读 engines[engine]
      mode: tk.token ? 'live' : 'demo',
      expiresAt: tk.expiresAt || null,
      tokenId: tk.tokenId || null,
      endpoint: hy3d.ENDPOINT,
      engines: {
        hunyuan: {
          mode: tk.token ? 'live' : 'demo',
          expiresAt: tk.expiresAt || null,
          tokenId: tk.tokenId || null,
          verified: probe.hunyuan?.verified ?? null,
          verifiedReason: probe.hunyuan?.reason || null,
        },
        hyper3d: {
          mode: hk.token ? 'live' : 'demo',
          endpoint: hyper3d.ENDPOINT,
          tokenId: hk.tokenId || null,
          // API Key 通常无固定过期时间；null 表示按 Key 本身状态判断
          expiresAt: null,
          verified: probe.hyper3d?.verified ?? null,
          verifiedReason: probe.hyper3d?.reason || null,
        },
        fal: {
          mode: fk.token ? 'live' : 'demo',
          endpoint: fal.ENDPOINT,
          model: fal.MODEL,
          tokenId: fk.tokenId || null,
          expiresAt: null,
          verified: probe.fal?.verified ?? null,
          verifiedReason: probe.fal?.reason || null,
        },
        higen3d: { available: higen.available(), endpoint: higen.ENDPOINT_INFO.ENDPOINT },
        vision: vision.getVisionStatus(),
      },
      // 探测缓存命中时前端可知道这个结果可能不是最新的
      probeCached: probe._cached === true,
      probeAt: probe._probedAt ? new Date(probe._probedAt).toISOString() : null,
      hint: tk.token
        ? '已配置凭证，将真实调用混元 3D'
        : '未配置凭证，当前为离线演示模式',
    };
    // 只读诊断（排查"模型丢失"）：?diag=1 时附上 models/plans 表概况。
    // 仅当明确带 diag 参数才跑，且不影响正常健康检查。
    if (u.searchParams.get('diag') === '1') {
      try {
        health.diag = await db.diagAsset(
          u.searchParams.get('model') || undefined,
          u.searchParams.get('plan') || undefined
        );
      } catch (e) {
        health.diagError = e?.message || String(e);
      }
    }
    sendJson(res, 200, health);
    return;
  }

  if (u.pathname === '/api/generate' && req.method === 'POST') {
    await handleGenerate(req, res);
    return;
  }

  if (u.pathname === '/api/bang' && req.method === 'POST') {
    await handleBang(req, res);
    return;
  }

  /* GET /api/bang-index?model=<源整车资产名>
   * 这台车以前拆过的话，直接返回拆好的部件（零额度），
   * 前端据此把"拆开的实体车身"装回方案，而不是只剩未拆解的空壳整车。 */
  if (u.pathname === '/api/bang-index' && req.method === 'GET') {
    const model = new URL(req.url, 'http://x').searchParams.get('model') || '';
    const idx = await readBangIndex();
    const hit = model ? idx[model] : null;
    sendJson(res, 200, { parts: hit?.parts || null, updatedAt: hit?.updatedAt || '' });
    return;
  }

  if (u.pathname.startsWith('/api/asset/')) {
    await handleAsset(req, res, u.pathname.slice('/api/asset/'.length));
    return;
  }

  if (u.pathname === '/api/upload-part' && req.method === 'POST') {
    await handleUploadPart(req, res);
    return;
  }

  if (u.pathname === '/api/forum/media' && req.method === 'POST') {
    await handleForumMediaUpload(req, res);
    return;
  }

  if (u.pathname.startsWith('/api/media/')) {
    await handleMedia(req, res, u.pathname.slice('/api/media/'.length));
    return;
  }

  /* ---- 轮毂仓库：账户持久化的轮毂索引 ---- */
  if (u.pathname === '/api/wheels' && req.method === 'GET') {
    const owner = wheels.resolveWheelOwner(req);
    sendJson(res, 200, { wheels: await wheels.getWheels(owner) });
    return;
  }
  if (u.pathname === '/api/wheels' && req.method === 'POST') {
    const owner = wheels.resolveWheelOwner(req);
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      sendJson(res, 400, { error: e.message });
      return;
    }
    const w = await wheels.addWheel(owner, {
      url: String(body?.url || ''),
      name: String(body?.name || ''),
      thumb: String(body?.thumb || ''),
    });
    if (!w) {
      sendJson(res, 400, { error: '缺少 url 或 owner' });
      return;
    }
    sendJson(res, 200, { ok: true, wheel: w });
    return;
  }
  if (u.pathname.startsWith('/api/wheels/') && req.method === 'DELETE') {
    const owner = wheels.resolveWheelOwner(req);
    const id = decodeURIComponent(u.pathname.slice('/api/wheels/'.length));
    const list = await wheels.removeWheel(owner, id);
    sendJson(res, 200, { ok: true, wheels: list });
    return;
  }

  /* ---- 整车方案：按账号持久化（跨设备） ---- */
  if (u.pathname === '/api/plans' && req.method === 'GET') {
    const uid = await authUid(req);
    if (!uid) { sendJson(res, 401, { error: 'auth required' }); return; }
    sendJson(res, 200, { plans: await db.getPlans(uid) });
    return;
  }
  if (u.pathname === '/api/plans' && req.method === 'POST') {
    const uid = await authUid(req);
    if (!uid) { sendJson(res, 401, { error: 'auth required' }); return; }
    let body;
    try { body = await readJsonBody(req); }
    catch (e) { sendJson(res, 400, { error: e.message }); return; }
    if (!body || !body.id) { sendJson(res, 400, { error: 'invalid plan' }); return; }

    /* plans 桶是「同时保存的方案数」——存量上限，不是次数消耗，所以不走 consumeQuota。
     * 只在新建时校验；同一 id 反复保存（upsert）不受影响。 */
    const existing = await db.getPlans(uid);
    const isNew = !existing.some((p) => p && String(p.id) === String(body.id));
    if (isNew) {
      const ent = await effectiveEntitlement(uid);
      const limit = Number(ent?.quota?.plans ?? db.FREE_PLAN_QUOTA.plans);
      if (Number.isFinite(limit) && limit !== -1 && existing.length >= limit) {
        sendJson(res, 200, {
          ok: false,
          error: 'PLAN_LIMIT_REACHED',
          limit,
          used: existing.length,
          plan: ent?.plan || 'free',
          message: `当前方案最多保存 ${limit} 个，删除旧方案或升级后可继续保存`,
        });
        return;
      }
    }

    const saved = await db.upsertPlan(uid, body);
    sendJson(res, 200, { ok: true, plan: saved });
    return;
  }
  if (u.pathname.startsWith('/api/plans/') && req.method === 'DELETE') {
    const uid = await authUid(req);
    if (!uid) { sendJson(res, 401, { error: 'auth required' }); return; }
    const id = decodeURIComponent(u.pathname.slice('/api/plans/'.length));
    const plans = await db.deletePlan(uid, id);
    sendJson(res, 200, { ok: true, plans });
    return;
  }

  if (u.pathname === '/api/specs' && req.method === 'POST') {
    await handleSpecs(req, res);
    return;
  }

  if (u.pathname === '/api/recognize' && req.method === 'POST') {
    await handleRecognize(req, res);
    return;
  }

  if (u.pathname === '/api/copilot' && req.method === 'POST') {
    await handleCopilot(req, res);
    return;
  }
  if (u.pathname === '/api/copilot/status' && req.method === 'GET') {
    sendJson(res, 200, copilot.getCopilotStatus());
    return;
  }

  /* ---------- 认证路由 ---------- */
  if (u.pathname === '/api/auth/register' && req.method === 'POST') {
    await handleAuthRegister(req, res);
    return;
  }
  if (u.pathname === '/api/auth/login' && req.method === 'POST') {
    await handleAuthLogin(req, res);
    return;
  }
  if (u.pathname === '/api/auth/logout' && req.method === 'POST') {
    handleAuthLogout(req, res);
    return;
  }
  if (u.pathname === '/api/auth/me' && req.method === 'GET') {
    await handleAuthMe(req, res);
    return;
  }
  if (u.pathname === '/api/auth/phone-code' && req.method === 'POST') {
    await handleAuthPhoneCode(req, res);
    return;
  }
  if (u.pathname === '/api/auth/phone-login' && req.method === 'POST') {
    await handleAuthPhoneLogin(req, res);
    return;
  }
  if (u.pathname === '/api/auth/wechat/mini' && req.method === 'POST') {
    await handleAuthWechatMini(req, res);
    return;
  }

  /* ---- 微信支付（商品 / 下单 / 轮询 / 回调 / 权益） ---- */
  if (u.pathname === '/api/pay/plans' && req.method === 'GET') {
    await handlePayPlans(req, res);
    return;
  }
  if (u.pathname === '/api/pay/orders' && req.method === 'POST') {
    await handlePayCreateOrder(req, res);
    return;
  }
  if (u.pathname === '/api/pay/notify' && req.method === 'POST') {
    await handlePayNotify(req, res);
    return;
  }
  if (u.pathname.startsWith('/api/pay/orders/') && req.method === 'GET') {
    await handlePayGetOrder(req, res, u);
    return;
  }
  if (u.pathname === '/api/me/entitlement' && req.method === 'GET') {
    await handleGetEntitlement(req, res);
    return;
  }

  /* ---------- 第三方 OAuth 登录（微信 / 苹果） ---------- */
  if (u.pathname.startsWith('/api/auth/oauth/')) {
    const seg = u.pathname.split('/').filter(Boolean); // ['api','auth','oauth',provider,action]
    const provider = seg[3];
    const action = seg[4];
    if ((provider === 'wechat' || provider === 'apple') && action === 'start' && req.method === 'GET') {
      await handleOauthStart(req, res, provider);
      return;
    }
    if (
      (provider === 'wechat' || provider === 'apple') &&
      action === 'callback' &&
      (req.method === 'GET' || req.method === 'POST')
    ) {
      await handleOauthCallback(req, res, provider);
      return;
    }
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  /* ---------- AI 对话 ---------- */
  if (u.pathname === '/api/chat' && req.method === 'POST') {
    await handleChat(req, res);
    return;
  }
  /* ---------- 语音合成（百炼 qwen-tts，复用既有 key） ---------- */
  if (u.pathname === '/api/tts' && req.method === 'POST') {
    await handleTts(req, res);
    return;
  }

  /* ---------- 社区：论坛 + 资讯 ---------- */
  if (u.pathname === '/api/forum/topics' && req.method === 'GET') {
    try {
      const category = u.searchParams.get('category') || undefined;
      const page = Number(u.searchParams.get('page') || 1);
      sendJson(res, 200, await db.listTopics({ category, page }));
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
    return;
  }
  if (u.pathname === '/api/forum/topics' && req.method === 'POST') {
    try {
      const uid = await authUid(req);
      if (!uid) {
        sendJson(res, 401, { error: '请先登录' });
        return;
      }
      // 处置生效门禁：封禁 / 受限账号不得发帖（在写库之前）
      if (!(await enforceAccountStatus(req, res, uid))) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
        return;
      }
      // 违禁词审核（2026-10-23）：依《网络信息内容生态治理规定》第九/十条，
      // 跟帖评论须前置审核，命中即拒绝发布。标题 + 正文一并校验。
      const mod = moderate(`${body?.title || ''}\n${body?.body || ''}`);
      if (!mod.ok) {
        sendJson(res, 400, { error: '内容包含违禁词，请修改后再发布' });
        return;
      }
      const topic = await db.createTopic({
        uid,
        title: body?.title,
        body: body?.body,
        category: body?.category,
        media: body?.media,
        // IP 属地（2026-10-23）：位置一律由服务端按请求 IP 自动归属，
        // 不信任客户端上传的 location（用户不可自选、不可关闭）
        location: regionFromIp(clientIpOf(req)),
      });
      sendJson(res, 201, { ok: true, topic });
    } catch (e) {
      sendJson(res, 400, { error: e.message });
    }
    return;
  }
  if (u.pathname.startsWith('/api/forum/topics/') && req.method === 'GET') {
    try {
      const id = decodeURIComponent(u.pathname.slice('/api/forum/topics/'.length));
      const topic = await db.getTopic(id);
      if (!topic) {
        sendJson(res, 404, { error: '主题不存在' });
        return;
      }
      sendJson(res, 200, { ok: true, topic });
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
    return;
  }
  if (u.pathname === '/api/forum/replies' && req.method === 'POST') {
    try {
      const uid = await authUid(req);
      if (!uid) {
        sendJson(res, 401, { error: '请先登录' });
        return;
      }
      // 处置生效门禁：封禁 / 受限账号不得回复（在写库之前）
      if (!(await enforceAccountStatus(req, res, uid))) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
        return;
      }
      // 违禁词审核（2026-10-23）：与发帖同规则，评论区回复一并拦截。
      const mod = moderate(body?.body);
      if (!mod.ok) {
        sendJson(res, 400, { error: '内容包含违禁词，请修改后再发布' });
        return;
      }
      const reply = await db.createReply({
        uid,
        topicId: body?.topicId,
        body: body?.body,
        // IP 属地：与发帖一致，由服务端按请求 IP 自动归属
        location: regionFromIp(clientIpOf(req)),
      });
      sendJson(res, 201, { ok: true, reply });
    } catch (e) {
      const code = /不存在/.test(e.message) ? 404 : 400;
      sendJson(res, code, { error: e.message });
    }
    return;
  }

  /* ---- 论坛：公开举报（无需登录，允许匿名，合规要求举报渠道畅通） ---- */
  if (u.pathname === '/api/forum/reports' && req.method === 'POST') {
    try {
      await handleForumReport(req, res);
    } catch (e) {
      sendJson(res, 400, { error: e.message });
    }
    return;
  }

  /* ---- 论坛：删除主题 / 回复（仅作者本人或管理员） ---- */
  if (u.pathname.startsWith('/api/forum/topics/') && req.method === 'DELETE') {
    try {
      const uid = await authUid(req);
      if (!uid) { sendJson(res, 401, { error: '请先登录' }); return; }
      const id = decodeURIComponent(u.pathname.slice('/api/forum/topics/'.length));
      const adminUids = (process.env.ADMIN_UIDS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const r = await db.deleteTopic(id, uid, adminUids);
      sendJson(res, 200, { ok: true, id: r.id });
    } catch (e) {
      sendJson(res, /不存在/.test(e.message) ? 404 : 403, { error: e.message });
    }
    return;
  }
  if (u.pathname.startsWith('/api/forum/replies/') && req.method === 'DELETE') {
    try {
      const uid = await authUid(req);
      if (!uid) { sendJson(res, 401, { error: '请先登录' }); return; }
      const id = decodeURIComponent(u.pathname.slice('/api/forum/replies/'.length));
      const adminUids = (process.env.ADMIN_UIDS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const r = await db.deleteReply(id, uid, adminUids);
      sendJson(res, 200, { ok: true, id: r.id });
    } catch (e) {
      sendJson(res, /不存在/.test(e.message) ? 404 : 403, { error: e.message });
    }
    return;
  }
  if (u.pathname === '/api/news' && req.method === 'GET') {
    try {
      const category = u.searchParams.get('category') || undefined;
      sendJson(res, 200, { news: await db.listNews({ category }) });
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
    return;
  }
  if (u.pathname === '/api/news' && req.method === 'POST') {
    try {
      const uid = await authUid(req);
      if (!uid) {
        sendJson(res, 401, { error: '请先登录' });
        return;
      }
      const adminUids = (process.env.ADMIN_UIDS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!adminUids.includes(uid)) {
        sendJson(res, 403, { error: '无权限发布资讯（需管理员）' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
        return;
      }
      const news = await db.createNews(body || {});
      sendJson(res, 201, { ok: true, news });
    } catch (e) {
      sendJson(res, 400, { error: e.message });
    }
    return;
  }

  if (u.pathname === '/api/news/collect' && req.method === 'POST') {
    // 手动触发一轮资讯抓取（管理员）。后台执行、立即返回，稍后刷新 /api/news 查看。
    try {
      const uid = await authUid(req);
      if (!uid) {
        sendJson(res, 401, { error: '请先登录' });
        return;
      }
      const adminUids = (process.env.ADMIN_UIDS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!adminUids.includes(uid)) {
        sendJson(res, 403, { error: '无权限（需管理员）' });
        return;
      }
      newsBot
        .runOnce()
        .then((r) => console.log('[news-bot] 手动触发:', JSON.stringify(r)))
        .catch((e) => console.error('[news-bot] 手动触发失败:', e.message));
      sendJson(res, 202, { ok: true, started: true, hint: '已在后台抓取，稍后刷新资讯查看' });
    } catch (e) {
      sendJson(res, 400, { error: e.message });
    }
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

/* 兜底网：handleRequest 里任何漏网的异常都在这里变成 500，
 * 绝不放任它变成 unhandled rejection 把进程打死（否则平台网关只回 502）。 */
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error(`[http] ${req.method} ${req.url} 处理失败:`, err);
    try {
      if (res.headersSent) {
        res.end();
      } else {
        res.writeHead(500, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end('Internal Server Error\n');
      }
    } catch {
      /* 连接已断，忽略 */
    }
  });
});

async function start() {
  // 先连库（有 DATABASE_URL 则建表并切到 PostgreSQL，否则回退本地 JSON）
  const dbInfo = await db.initDb();
  auth.initAuth(); // 预热用户数据目录与令牌密钥

  // 持久化登录关键：生产连库后必须把 AUTH_SECRET 设为固定值，
  // 否则每次部署重新生成密钥会让所有已登录用户被踢下线。
  if (dbInfo.mode === 'sql' && !process.env.AUTH_SECRET) {
    console.warn(
      '\n  ⚠️  已连接数据库，但未设置固定 AUTH_SECRET（环境变量）。\n' +
      '      每次重新部署会重新生成 JWT 密钥，导致所有已登录用户被踢下线。\n' +
      '      请在 Railway 控制台 Variables 里设置一个固定随机值（如 openssl rand -hex 48）。\n'
    );
  }
  if (dbInfo.mode === 'json') {
    console.warn(
      '\n  ⚠️  未检测到 DATABASE_URL，用户数据走本地 .cache JSON 文件。\n' +
      '      该模式仅适合本地开发；Railway 容器文件系统是临时的，重新部署后账号会丢失。\n' +
      '      上线请添加 PostgreSQL 插件（自动注入 DATABASE_URL）。\n'
    );
  }

  server.listen(PORT, HOST, () => {
    const tk = resolveToken();
    const hk = hyper3d.resolveToken();
    const shownHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log(`\n  ▸ API 服务已启动  http://${shownHost}:${PORT}`);
  if (staticServer.enabled) {
    console.log(`  ▸ 静态资源：已开启（${path.relative(ROOT, staticServer.root) || '.'}）— ${staticServer.reason}`);
    console.log(`  ▸ SPA 回落：${staticServer.spaFallback ? '开启' : '关闭（本项目无前端路由）'}`);
  } else {
    console.log(`  ▸ 静态资源：关闭 — ${staticServer.reason}`);
  }
  console.log(
    `  ▸ 运行模式：混元 ${tk.token ? 'LIVE' : 'DEMO'}  |  Hyper3D ${hk.token ? 'LIVE' : 'DEMO'}`
  );
  console.log(`  ▸ 混元网关：${hy3d.ENDPOINT}`);
  console.log(`  ▸ Hyper3D ：${hyper3d.ENDPOINT}`);
  if (!tk.token && !hk.token) {
    console.log(
      `  ▸ 想切到真实生成：export HYPER3D_API_KEY=<你的 key>  或写入 ~/.workbuddy/tokens/hyper3d\n`
    );
  }
  console.log(`  ▸ 数据存储：${dbInfo.mode === 'sql' ? 'PostgreSQL（持久化）' : '本地 JSON 文件（仅开发）'}`);
  newsBot.startScheduler(); // 每日前沿汽车资讯自动搜集 + 生成（见 server/newsBot.mjs）
  });
}

start().catch((e) => {
  console.error('启动失败：', e);
  process.exit(1);
});
