/**
 * pay.js — 前端微信支付 API 封装
 *
 * 只负责发请求 / 解析响应，不含任何 UI（弹窗与二维码由调用方自行渲染）。
 * 价格一律以服务端返回为准；下单金额不经过前端。
 *
 * 对应后端路由：
 *   GET  /api/pay/plans
 *   POST /api/pay/orders
 *   GET  /api/pay/orders/:id
 *   GET  /api/me/entitlement
 */

import { authFetch } from '../auth.js';

/** 统一解析：HTTP 非 2xx 或 {ok:false} / {error} 都抛带 code 的 Error */
async function parse(res) {
  let data;
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok || data.ok === false || data.error) {
    const e = new Error(data.message || data.error || `请求失败（${res.status}）`);
    e.code = data.code || data.error || `http_${res.status}`;
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}

/** 服务端权威商品表（含套餐与加油包） */
export async function getPlans() {
  const res = await fetch('/api/pay/plans', { method: 'GET' });
  return parse(res);
}

/**
 * 创建订单。
 * @param {{planId:string, scene?:'native'|'jsapi', openid?:string}} args
 *  - native：返回 { orderId, codeUrl }，前端渲染二维码
 *  - jsapi ：返回 { orderId, ...payParams }，小程序端调 wx.requestPayment
 */
export async function createOrder({ planId, scene = 'native', openid } = {}) {
  const body = { planId, scene };
  if (openid) body.openid = openid;
  const res = await authFetch('/api/pay/orders', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return parse(res);
}

/** 查询订单状态（支付成功页轮询用；权益以服务端回调结果为准） */
export async function getOrder(orderId) {
  const res = await authFetch(`/api/pay/orders/${encodeURIComponent(orderId)}`, { method: 'GET' });
  return parse(res);
}

/**
 * 当前用户会员等级 / 有效期 / 剩余额度。
 * 返回体：{ ok, entitlement: { plan, periodStart, periodEnd, quota, used, remaining } }
 * quota / used / remaining 的键为 car | wheel | recognize | bang | plans，-1 = 无限。
 */
export async function getEntitlement() {
  const res = await authFetch('/api/me/entitlement', { method: 'GET' });
  return parse(res);
}

/**
 * 单类额度余额便捷读取。
 * @param {'car'|'wheel'|'recognize'|'bang'|'plans'} kind
 * @returns {Promise<number|null>} 剩余次数（-1 = 不限）；无该字段或未登录返回 null
 */
export async function getRemaining(kind) {
  const data = await getEntitlement();
  const remaining = data?.entitlement?.remaining?.[kind];
  return remaining == null ? null : Number(remaining);
}

export default { getPlans, createOrder, getOrder, getEntitlement, getRemaining };
