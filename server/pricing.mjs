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
 * 定价依据（真实成本核算，2026-12 核实）：
 *   · kind=car（整车）：车模生成 ¥2.00 + **自动 BANG 拆解 ¥3.00** = **¥5.00/次**。
 *     自动 BANG 是必需的：图生 3D 输出单一焊接 mesh（全部 GLB 均 meshes=1/nodes=1），
 *     本地拿不到轮心，轮位的绝对轴坐标只能由 BANG 实测；去掉会让轮位偏 11–98mm
 *     （见 src/tuning/chassis.js:157-162、src/ui/panel.js 的 BANG 注释）。
 *   · kind=wheel（轮毂）：只走车模生成，不跑自动 BANG，**¥2.00/次**。
 *   · 车型识别单次 < ¥0.01，做成计费项只会处处卡用户，故所有档位 recognize=-1（不限）。
 *   · bang 额度全档位 0：自动 BANG 已在生成时跑完，手动"重新拆解"没有使用场景，
 *     前端入口已隐藏（panel.js BANG_REMOTE_ENTRY_ENABLED = false）。
 *   · 本地调参（预设轮毂 / 车漆 / 姿态 / 视角）零成本，不计入任何额度。
 *
 * 定价铁律（改额度前必须按「car + wheel 总次数」重算单价，不要在分母里只算 car）：
 *   1. 订阅单价必须随档位递减：free > hobby > pro
 *   2. 加油包单价必须高于**所有**订阅档位
 *   3. 成本按 car=¥5 / wheel=¥2 加权算，不要一律按 ¥2（那样会把毛利算高一倍）
 *   当前梯度（成本 = car×5 + wheel×2）：
 *     hobby ¥29 / (3+1=4 次)  = ¥7.25/次，成本 ¥17，毛利 41%
 *     pro   ¥79 / (8+3=11 次) = ¥7.18/次，成本 ¥46，毛利 42%
 *     pack3  ¥29 / 3 次 = ¥9.67/次，pack10 ¥79 / 10 次 = ¥7.90/次
 *   踩过的坑（都会让中间档被套利，或卖一单亏一单）：
 *     · pro 曾给 8车+4轮=12 次（¥6.58/次）比 hobby 6 次（¥4.83/次）更贵 → 中间档没人买。
 *     · 曾按 ¥2/次成本给 4车+2轮 / 12车+6轮，实际成本 ¥24 / ¥72 → 毛利仅 17% / 9%。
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
    // 3车+1轮=4 次 → ¥7.25/次，成本 ¥17（3×5+1×2），毛利 41%
    quota: { car: 3, wheel: 1, recognize: -1, bang: 0, plans: 20 },
  },
  {
    id: 'pro',
    name: '改装工作室',
    cycle: 'month',
    priceFen: 7900,
    recommended: false,
    // 8车+3轮=11 次 → ¥7.18/次，成本 ¥46（8×5+3×2），毛利 42%
    // 必须低于 hobby 的 ¥7.25/次（见上方定价铁律）
    quota: { car: 8, wheel: 3, recognize: -1, bang: 0, plans: -1 },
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
