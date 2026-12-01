/**
 * server/pricing.mjs — 商品与定价的单一真值源
 *
 * 为什么独立成模块：定价是业务规则，需要被 scripts/verify-quota.mjs 直接 import
 * 做「单价梯度」断言。如果留在 index.mjs 里，测试就只能连服务，容易漏测，
 * 而且改额度时没人拦得住倒挂（历史上真出过，见下方"踩过的坑"）。
 *
 * quota 约定：
 *   · -1 = 无限；
 *   · 次数型额度按自然月发放，加油包累加到 generation 通用池（任意功能可抵扣）；
 *   · 前端权益文案由 GET /api/pay/plans 返回的 quota 动态生成，改这里的数值前端零改动。
 */

import { FREE_PLAN_QUOTA } from './db.mjs';

/*
 * 定价依据（真实成本核算）：
 *   · 整车 / 轮毂 AI 生成（kind=car|wheel）走混元 3D 专业版，单次约 ¥2.00 —— 唯一有量级成本的项目。
 *   · 车型识别单次 < ¥0.01，做成计费项只会处处卡用户，故所有档位 recognize=-1（不限）。
 *   · AI 部件拆解（BANG）单次 ¥1.94–3.00；我们已有本地几何拆分（首页车轮分离同源），
 *     不需要走 AI，故所有档位 bang=0。用户主动调 /api/bang 会得到 QUOTA_EXCEEDED，属预期。
 *   · 本地调参（预设轮毂 / 车漆 / 姿态 / 视角）零成本，不计入任何额度。
 *
 * 定价铁律（改额度前必须按「car + wheel 总次数」重算单价，不要在分母里只算 car）：
 *   1. 订阅单价必须随档位递减：free > hobby > pro
 *   2. 加油包单价必须高于**所有**订阅档位
 *   当前梯度：
 *     hobby ¥29 / (4+2=6 次)   = ¥4.83/次，成本 ¥12，毛利 59%
 *     pro   ¥79 / (12+6=18 次) = ¥4.39/次，成本 ¥36，毛利 54%
 *     pack3  ¥29 / 3 次 = ¥9.67/次，pack10 ¥79 / 10 次 = ¥7.90/次
 *   踩过的坑：pro 曾给 8车+4轮=12 次（¥6.58/次），比 hobby 的 6 次（¥4.83/次）更贵，
 *   用户买两个 hobby（¥58 得 12 次）比买一个 pro（¥79 得 12 次）还便宜 → 中间档被套利。
 *   scripts/verify-quota.mjs 有单价严格递减断言，改坏了会直接测试失败。
 */
export const PAY_PLANS = [
  {
    id: 'free',
    name: '免费体验',
    cycle: 'month',
    priceFen: 0,
    recommended: false,
    // 单一真值在 db.FREE_PLAN_QUOTA（消费侧懒创建 free 权益时用同一份）
    quota: { ...FREE_PLAN_QUOTA },
  },
  {
    id: 'hobby',
    name: '改装爱好者',
    cycle: 'month',
    priceFen: 2900,
    recommended: true,
    quota: { car: 4, wheel: 2, recognize: -1, bang: 0, plans: 20 },
  },
  {
    id: 'pro',
    name: '改装工作室',
    cycle: 'month',
    priceFen: 7900,
    recommended: false,
    // 12+6=18 次 → ¥4.39/次，必须低于 hobby 的 ¥4.83/次（见上方定价铁律）
    quota: { car: 12, wheel: 6, recognize: -1, bang: 0, plans: -1 },
  },
];

export const PAY_EXTRAS = [
  { id: 'pack3', name: '加油包 3次', priceFen: 2900, quota: { generation: 3 } },
  { id: 'pack10', name: '加油包 10次', priceFen: 7900, quota: { generation: 10 } },
];

/*
 * 已下架商品：不再对外展示、也不允许新下单，但历史上已创建且未支付的订单在回调时
 * 仍要能查到规格并正常发货，否则会出现「钱付了、权益没到账」。
 * 注意：绝不能出现在 /api/pay/plans 的返回里（handlePayPlans 只返回 PAY_PLANS/PAY_EXTRAS）。
 */
export const LEGACY_PRODUCTS = {
  pack8: { id: 'pack8', name: '加油包 8次', priceFen: 1900, quota: { generation: 8 }, retired: true },
  pack20: { id: 'pack20', name: '加油包 20次', priceFen: 3900, quota: { generation: 20 }, retired: true },
};

/** 订阅有效期 30 天 */
export const PAY_PLAN_TTL_MS = 30 * 24 * 3600 * 1000;

/** 当前可售商品（下单校验只能命中这里，已下架商品不可再买） */
export function findPayProduct(planId) {
  return PAY_PLANS.find((p) => p.id === planId) || PAY_EXTRAS.find((p) => p.id === planId) || null;
}

/** 发货用：额外兼容已下架商品，保证历史订单支付后仍能到账 */
export function findPayProductForFulfillment(planId) {
  return findPayProduct(planId) || LEGACY_PRODUCTS[planId] || null;
}

/** 某档位的「总生成次数」= car + wheel（两者成本相同），用于单价计算 */
export function totalMonthlyGenerations(plan) {
  const q = plan?.quota || {};
  return (Number(q.car) || 0) + (Number(q.wheel) || 0);
}

/** 单价（元/次）；无生成额度时返回 null */
export function unitPriceOf(plan) {
  const total = totalMonthlyGenerations(plan);
  if (!total) return null;
  return plan.priceFen / 100 / total;
}
