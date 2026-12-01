/**
 * server/pay.mjs — 微信支付 APIv3（普通商户直连）
 *
 * 只负责「微信支付平台侧」：请求签名、回调验签/解密、Native/JSAPI 下单、查单。
 * 商品/订单/权益的持久化在 server/db.mjs，路由编排在 server/index.mjs。
 *
 * 全部凭证从 process.env 读取，模块顶层不解析凭证 —— 凭证缺失时仍可 import，
 * 相关函数抛带 code='PAY_NOT_CONFIGURED' 的错误，由路由层转成明确响应，绝不崩进程。
 *
 * 环境变量：
 *   WXPAY_MCHID           商户号
 *   WXPAY_APPID           公众号/小程序 AppID（JSAPI 必需；Native 也参与签名）
 *   WXPAY_API_V3_KEY      APIv3 密钥（必须 32 字节，用于回调 AES-256-GCM 解密）
 *   WXPAY_CERT_SERIAL_NO  商户 API 证书序列号（请求签名用）
 *   WXPAY_PRIVATE_KEY     商户 API 证书私钥 PEM（apiclient_key.pem）
 *   WXPAY_PLATFORM_CERT   微信支付平台证书 PEM 公钥（回调验签用）
 *   WXPAY_NOTIFY_URL      回调地址（可选；未设置时路由层用当前请求 host 推导）
 *
 * PEM 环境变量里的换行若被写成字面量 \n，会自动还原成真实换行。
 */

import crypto from 'node:crypto';

const API_BASE = 'https://api.mch.weixin.qq.com';

const ENV = {
  mchId: 'WXPAY_MCHID',
  appId: 'WXPAY_APPID',
  apiV3Key: 'WXPAY_API_V3_KEY',
  certSerialNo: 'WXPAY_CERT_SERIAL_NO',
  privateKey: 'WXPAY_PRIVATE_KEY',
  platformCert: 'WXPAY_PLATFORM_CERT',
  notifyUrl: 'WXPAY_NOTIFY_URL',
};

function env(name) {
  return (process.env[name] || '').trim();
}

function normalizePem(value) {
  return String(value || '').replace(/\\n/g, '\n').trim();
}

/** 必备凭证是否齐全（notifyUrl 不算：可由请求 host 推导） */
export function isConfigured() {
  return Boolean(
    env(ENV.mchId) &&
      env(ENV.appId) &&
      env(ENV.apiV3Key) &&
      env(ENV.certSerialNo) &&
      normalizePem(env(ENV.privateKey)) &&
      normalizePem(env(ENV.platformCert))
  );
}

/** 未配置时返回明确的 code，供路由层直接回给前端 */
export function getConfigError() {
  return isConfigured() ? null : 'PAY_NOT_CONFIGURED';
}

function notConfiguredError() {
  const e = new Error(
    '微信支付尚未配置：需设置 WXPAY_MCHID / WXPAY_APPID / WXPAY_API_V3_KEY / WXPAY_CERT_SERIAL_NO / WXPAY_PRIVATE_KEY / WXPAY_PLATFORM_CERT'
  );
  e.code = 'PAY_NOT_CONFIGURED';
  return e;
}

/**
 * 读取回调原始字节。微信支付 v3 验签必须用**未经 JSON.parse 的原始 body**，
 * 现有 server/index.mjs 的 readJsonBody 会丢原始字节，故单独提供本函数。
 */
export function readRawBody(req, { limit = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error(`回调请求体过大（>${limit}字节）`), { code: 'PAY_BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ------------------------- 请求签名 ------------------------- */

function privateKey() {
  const pem = normalizePem(env(ENV.privateKey));
  if (!pem) throw notConfiguredError();
  return crypto.createPrivateKey(pem);
}

/** 对给定的签名串做 RSA-SHA256，返回 base64（APIv3 与小程序二次签名共用） */
export function signString(text) {
  return crypto.sign('RSA-SHA256', Buffer.from(text, 'utf8'), privateKey()).toString('base64');
}

function buildAuthorization(method, urlPath, body) {
  const mchId = env(ENV.mchId);
  const serial = env(ENV.certSerialNo);
  if (!mchId || !serial) throw notConfiguredError();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  // APIv3 签名串五段，末尾必须带换行
  const signStr = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = signString(signStr);
  return (
    `WECHATPAY2-SHA256-RSA2048 ` +
    `mchid="${mchId}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${serial}"`
  );
}

/* ------------------------- 回调验签 / 解密 ------------------------- */

/**
 * 校验微信支付回调签名。
 * @param {object} headers Node req.headers（小写键）
 * @param {Buffer|string} rawBody 原始请求体
 * @returns {{ok:true}|{ok:false,error:string}}
 */
export function verifyNotify(headers, rawBody) {
  const timestamp = String((headers && headers['wechatpay-timestamp']) || '');
  const nonce = String((headers && headers['wechatpay-nonce']) || '');
  const serial = String((headers && headers['wechatpay-serial']) || '');
  const signature = String((headers && headers['wechatpay-signature']) || '');
  if (!timestamp || !nonce || !serial || !signature) {
    return { ok: false, error: 'MISSING_SIGN_HEADERS' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 300) {
    return { ok: false, error: 'TIMESTAMP_OUT_OF_RANGE' };
  }
  const pem = normalizePem(env(ENV.platformCert));
  if (!pem) return { ok: false, error: 'PAY_NOT_CONFIGURED' };
  let key;
  try {
    key = crypto.createPublicKey(pem);
  } catch {
    return { ok: false, error: 'INVALID_PLATFORM_CERT' };
  }
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const signStr = `${timestamp}\n${nonce}\n${body}\n`;
  try {
    const ok = crypto.verify(
      'RSA-SHA256',
      Buffer.from(signStr, 'utf8'),
      key,
      Buffer.from(signature, 'base64')
    );
    return ok ? { ok: true } : { ok: false, error: 'SIGNATURE_MISMATCH' };
  } catch {
    return { ok: false, error: 'SIGNATURE_MISMATCH' };
  }
}

/**
 * 用 APIv3 密钥 AES-256-GCM 解密回调 resource。
 * 微信把 16 字节 authTag 附在 ciphertext 末尾，需拆出后 setAuthTag。
 * @returns {object} 解密后的 JSON 对象
 */
export function decryptResource(resource) {
  const keyRaw = env(ENV.apiV3Key);
  if (Buffer.byteLength(keyRaw, 'utf8') !== 32) {
    throw Object.assign(new Error('WXPAY_API_V3_KEY 必须为 32 字节'), { code: 'INVALID_API_V3_KEY' });
  }
  const nonce = Buffer.from(String(resource?.nonce || ''), 'utf8');
  const associatedData = Buffer.from(String(resource?.associated_data || ''), 'utf8');
  const sealed = Buffer.from(String(resource?.ciphertext || ''), 'base64');
  if (!nonce.length || sealed.length <= 16) {
    throw Object.assign(new Error('回调 resource 字段不完整'), { code: 'INVALID_RESOURCE' });
  }
  const authTag = sealed.subarray(sealed.length - 16);
  const ciphertext = sealed.subarray(0, sealed.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyRaw, 'utf8'), nonce);
  decipher.setAAD(associatedData);
  decipher.setAuthTag(authTag);
  let plain;
  try {
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw Object.assign(new Error('回调 resource 解密失败（认证标签不匹配）'), { code: 'DECRYPT_FAILED' });
  }
  try {
    return JSON.parse(plain.toString('utf8'));
  } catch {
    throw Object.assign(new Error('回调 resource 不是合法 JSON'), { code: 'INVALID_RESOURCE_JSON' });
  }
}

/* ------------------------- HTTP 调用 ------------------------- */

async function callV3(method, urlPath, payload) {
  if (!isConfigured()) throw notConfiguredError();
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const res = await fetch(`${API_BASE}${urlPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'inspire-car-server/1.0',
      Authorization: buildAuthorization(method, urlPath, body),
    },
    body: method === 'GET' ? undefined : body,
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  if (!res.ok || data.code) {
    const e = new Error(data.message || `微信支付接口返回 HTTP ${res.status}`);
    e.code = data.code || `WXPAY_HTTP_${res.status}`;
    e.status = res.status;
    throw e;
  }
  return data;
}

function orderPayload({ description, outTradeNo, amountFen, notifyUrl, attach }) {
  const url = notifyUrl || env(ENV.notifyUrl);
  if (!url) {
    throw Object.assign(new Error('缺少回调地址：设置 WXPAY_NOTIFY_URL'), {
      code: 'PAY_NOTIFY_URL_MISSING',
    });
  }
  if (!Number.isInteger(amountFen) || amountFen < 0) {
    throw Object.assign(new Error('订单金额必须是非负整数（分）'), { code: 'INVALID_AMOUNT' });
  }
  const payload = {
    appid: env(ENV.appId),
    mchid: env(ENV.mchId),
    description: String(description || 'INSPIRE CAR 虚拟商品').slice(0, 127),
    out_trade_no: String(outTradeNo),
    notify_url: url,
    amount: { total: amountFen, currency: 'CNY' },
  };
  if (attach) payload.attach = String(attach).slice(0, 127);
  return payload;
}

/** Native 下单：返回 code_url，前端渲染二维码 */
export async function nativeOrder(args) {
  const data = await callV3('POST', '/v3/pay/transactions/native', orderPayload(args));
  if (!data.code_url) {
    throw Object.assign(new Error('微信支付未返回 code_url'), { code: 'NO_CODE_URL' });
  }
  return { codeUrl: data.code_url };
}

/** 小程序调起参数二次签名 */
export function buildJsapiPayParams(prepayId) {
  const appId = env(ENV.appId);
  if (!appId) throw notConfiguredError();
  const timeStamp = String(Math.floor(Date.now() / 1000));
  const nonceStr = crypto.randomBytes(16).toString('hex');
  const pkg = `prepay_id=${prepayId}`;
  const paySign = signString(`${appId}\n${timeStamp}\n${nonceStr}\n${pkg}\n`);
  return { appId, timeStamp, nonceStr, package: pkg, signType: 'RSA', paySign };
}

/** JSAPI 下单：返回 prepay_id 与小程序 wx.requestPayment 所需参数 */
export async function jsapiOrder(args) {
  if (!args.payerOpenid) {
    throw Object.assign(new Error('JSAPI 支付缺少 openid'), { code: 'OPENID_REQUIRED' });
  }
  const payload = orderPayload(args);
  payload.payer = { openid: String(args.payerOpenid) };
  const data = await callV3('POST', '/v3/pay/transactions/jsapi', payload);
  if (!data.prepay_id) {
    throw Object.assign(new Error('微信支付未返回 prepay_id'), { code: 'NO_PREPAY_ID' });
  }
  return { prepayId: data.prepay_id, payParams: buildJsapiPayParams(data.prepay_id) };
}

/** 查单：transaction_id 或 out_trade_no 二选一 */
export async function queryOrder({ transactionId, outTradeNo } = {}) {
  if (!isConfigured()) throw notConfiguredError();
  const mchid = encodeURIComponent(env(ENV.mchId));
  let urlPath;
  if (transactionId) {
    urlPath = `/v3/pay/transactions/id/${encodeURIComponent(transactionId)}?mchid=${mchid}`;
  } else if (outTradeNo) {
    urlPath = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${mchid}`;
  } else {
    throw Object.assign(new Error('查单需要 transaction_id 或 out_trade_no'), {
      code: 'INVALID_ORDER_QUERY',
    });
  }
  return callV3('GET', urlPath);
}
