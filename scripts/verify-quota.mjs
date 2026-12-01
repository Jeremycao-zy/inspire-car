/**
 * verify-quota.mjs — 消费侧额度门禁自测（JSON 回退模式，不依赖数据库）
 *
 * 覆盖：
 *   1. 无权益记录时懒创建 free 并按 quota 扣减
 *   2. 额度用尽返回 QUOTA_EXCEEDED
 *   3. refundQuota 归还后可再次消费，且不会减到负数
 *   4. quota=-1 视为无限，不记 used
 *   5. periodEnd 过期 → 回落 free 且 used 归零
 *   6. 订阅（replace）重置 used；加油包（add）保留 used
 *   7. bang=0 的免费用户首次即超额
 *
 * 运行：node scripts/verify-quota.mjs
 * 脚本会临时改写 .cache/pay/entitlements.json，结束后原样恢复。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from '../server/db.mjs';
import * as pricing from '../server/pricing.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, '.cache', 'pay', 'entitlements.json');
const backup = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : null;

function restore() {
  try {
    if (backup !== null) {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE, backup);
    } else if (fs.existsSync(FILE)) {
      fs.unlinkSync(FILE);
    }
  } catch {
    /* ignore */
  }
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
  } catch (e) {
    results.push(['FAIL', name, e?.message || String(e)]);
  }
}

const PRO_QUOTA = { car: 12, wheel: 25, recognize: -1, bang: 4, plans: -1 };
const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

try {
  // 断言一律基于 db.FREE_PLAN_QUOTA 的相对值 —— 调价改额度时本脚本不需要跟着改
  const FREE_CAP = db.FREE_PLAN_QUOTA.car;

  await check('无记录时懒创建 free，首次放行且在额度内递减', async () => {
    const r = await db.consumeQuota('qtest-lazy', 'car');
    assert.equal(r.ok, true);
    assert.equal(r.plan, 'free');
    assert.equal(r.source, 'plan');
    assert.equal(r.remaining, FREE_CAP - 1);
    const e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.plan, 'free');
    assert.equal(e.used.car, 1);
  });

  await check('额度用尽返回 QUOTA_EXCEEDED 且不再累加 used', async () => {
    // 已用 1 次，先补满具体桶
    for (let i = 1; i < FREE_CAP; i++) {
      const filled = await db.consumeQuota('qtest-lazy', 'car');
      assert.equal(filled.ok, true);
    }
    const r = await db.consumeQuota('qtest-lazy', 'car');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'QUOTA_EXCEEDED');
    assert.equal(r.remaining, 0);
    const e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.car, FREE_CAP, '失败不应增加 used');
  });

  await check('refundQuota 归还后可再次消费，且不小于 0', async () => {
    await db.refundQuota('qtest-lazy', 'car');
    let e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.car, FREE_CAP - 1);
    const ok = await db.consumeQuota('qtest-lazy', 'car');
    assert.equal(ok.ok, true, '归还后应能再消费一次');
    // 多退几次也不应变成负数
    await db.refundQuota('qtest-lazy', 'car', 5);
    e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.car, 0);
  });

  await check('free 用户车型识别不限次（recognize=-1，连调 6 次全放行）', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await db.consumeQuota('qtest-lazy', 'recognize');
      assert.equal(r.ok, true);
      assert.equal(r.source, 'unlimited');
    }
    const e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.plan, 'free');
    assert.equal(e.used.recognize, undefined, '无限类型不写 used');
  });

  await check('free 用户轮毂生成零额度（wheel=0 首次即超额）', async () => {
    const r = await db.consumeQuota('qtest-lazy', 'wheel');
    assert.equal(r.ok, false, 'free 的 wheel 应为 0，首次就拦');
    assert.equal(r.reason, 'QUOTA_EXCEEDED');
    assert.equal(r.kind, 'wheel');
  });

  await check('quota=-1 视为无限：连续消费不记 used', async () => {
    await db.upsertEntitlement('qtest-pro', {
      plan: 'pro',
      periodStart: new Date().toISOString(),
      periodEnd: future,
      quota: PRO_QUOTA,
    });
    for (let i = 0; i < 5; i++) {
      const r = await db.consumeQuota('qtest-pro', 'recognize');
      assert.equal(r.ok, true);
      assert.equal(r.remaining, -1);
      assert.equal(r.unlimited, true);
    }
    const e = await db.getEntitlement('qtest-pro');
    assert.equal(e.plan, 'pro');
    assert.equal(e.used.recognize, undefined, '无限类型不写 used');
  });

  await check('periodEnd 过期 → 回落 free 且 used 归零', async () => {
    await db.upsertEntitlement('qtest-expired', {
      plan: 'hobby',
      periodStart: past,
      periodEnd: past,
      quota: { car: 4, wheel: 2, recognize: -1, bang: 0, plans: 20 },
    });
    const first = await db.consumeQuota('qtest-expired', 'car');
    assert.equal(first.ok, true);
    assert.equal(first.plan, 'free', '过期后应回落 free');
    const e = await db.getEntitlement('qtest-expired');
    assert.equal(e.plan, 'free');
    assert.deepEqual(e.quota, db.FREE_PLAN_QUOTA);
    assert.equal(e.used.car, 1, 'used 从 0 开始重新计');
    // 补满 free 的 car 额度后再要一次就会超额
    for (let i = 1; i < FREE_CAP; i++) await db.consumeQuota('qtest-expired', 'car');
    const second = await db.consumeQuota('qtest-expired', 'car');
    assert.equal(second.ok, false, 'free 的 car 额度用尽后应超额');
  });

  await check('订阅 replace 重置 used；加油包 add 保留 used', async () => {
    // qtest-lazy 当前 used.recognize=1（上一轮 restore 过）。先确认状态
    await db.upsertEntitlement('qtest-lazy', {
      plan: 'hobby',
      periodStart: new Date().toISOString(),
      periodEnd: future,
      quota: { car: 4, wheel: 2, recognize: -1, bang: 0, plans: 20 },
    });
    let e = await db.getEntitlement('qtest-lazy');
    assert.deepEqual(e.used, {}, '订阅（replace）应把 used 清零');

    await db.consumeQuota('qtest-lazy', 'car');
    e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.car, 1);

    await db.upsertEntitlement('qtest-lazy', {
      plan: 'pack3',
      quota: { generation: 3 },
      quotaMode: 'add',
    });
    e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.car, 1, '加油包（add）应保留 used');
    assert.equal(e.quota.generation, 3);
    assert.equal(e.quota.car, 4);
    assert.equal(e.periodEnd, future, '加油包不应改写订阅周期（否则会变成永不过期）');
    assert.equal(e.plan, 'hobby', '加油包不应把会员等级覆盖成 pack3');
  });

  await check('bang=0 的免费用户首次即超额', async () => {
    const r = await db.consumeQuota('qtest-bang', 'bang');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'QUOTA_EXCEEDED');
    assert.equal(r.kind, 'bang');
  });

  await check('并发连续消费不会超发（并发 N+3 次只成功 cap 次）', async () => {
    const attempts = await Promise.all(
      Array.from({ length: FREE_CAP + 3 }, () => db.consumeQuota('qtest-race', 'car'))
    );
    assert.equal(attempts.filter((x) => x.ok).length, FREE_CAP, `应只有 ${FREE_CAP} 次成功`);
    const e = await db.getEntitlement('qtest-race');
    assert.equal(e.used.car, FREE_CAP);
  });

  /* ---------- 加油包通用池（generation） ---------- */

  /** 造一个 free + 加油包的账号（quota 里多一个 generation 桶） */
  async function seedFreeWithPack(uid, gen) {
    await db.upsertEntitlement(uid, {
      plan: 'free',
      periodStart: new Date().toISOString(),
      periodEnd: future,
      quota: { ...db.FREE_PLAN_QUOTA },
    });
    await db.upsertEntitlement(uid, { plan: 'free', quota: { generation: gen }, quotaMode: 'add' });
  }

  await check('通用池：具体桶优先，用尽后回退 generation', async () => {
    await seedFreeWithPack('qtest-gen', 3);
    // 先把具体桶耗到 0
    for (let i = 0; i < FREE_CAP; i++) {
      const r = await db.consumeQuota('qtest-gen', 'car');
      assert.equal(r.ok, true);
      assert.equal(r.source, 'plan', `第 ${i + 1} 次应走具体桶`);
      assert.equal(r.remaining, FREE_CAP - 1 - i);
    }
    let e = await db.getEntitlement('qtest-gen');
    assert.equal(e.used.car, FREE_CAP);
    assert.equal(e.used.generation, undefined, '具体桶没用完时不应动通用池');

    const pooled = await db.consumeQuota('qtest-gen', 'car');
    assert.equal(pooled.ok, true, '具体桶用尽后应回退通用池');
    assert.equal(pooled.source, 'generation');
    assert.equal(pooled.remaining, 2);

    e = await db.getEntitlement('qtest-gen');
    assert.equal(e.used.car, FREE_CAP);
    assert.equal(e.used.generation, 1);
  });

  await check('通用池：refund 按 source 退回正确桶', async () => {
    await seedFreeWithPack('qtest-refund', 3);
    for (let i = 0; i < FREE_CAP; i++) await db.consumeQuota('qtest-refund', 'car'); // plan
    const gen = await db.consumeQuota('qtest-refund', 'car'); // generation
    assert.equal(gen.source, 'generation');

    await db.refundQuota('qtest-refund', 'car', 1, 'generation');
    let e = await db.getEntitlement('qtest-refund');
    assert.equal(e.used.generation, 0, 'generation 应退回');
    assert.equal(e.used.car, FREE_CAP, 'car 不应被误退');

    await db.refundQuota('qtest-refund', 'car', 1, 'plan');
    e = await db.getEntitlement('qtest-refund');
    assert.equal(e.used.car, FREE_CAP - 1, 'plan 桶应退回');
    assert.equal(e.used.generation, 0);
  });

  await check('通用池：free 用户 bang=0 可用 generation 抵扣', async () => {
    await seedFreeWithPack('qtest-banggen', 2);
    const r = await db.consumeQuota('qtest-banggen', 'bang');
    assert.equal(r.ok, true, 'bang 桶为 0 时应由通用池抵扣');
    assert.equal(r.source, 'generation');
    assert.equal(r.remaining, 1);
    const e = await db.getEntitlement('qtest-banggen');
    assert.equal(e.used.bang, undefined, 'bang 桶不应被记');
    assert.equal(e.used.generation, 1);
  });

  await check('通用池：两桶都空才 QUOTA_EXCEEDED', async () => {
    await seedFreeWithPack('qtest-exhaust', 1);
    const first = await db.consumeQuota('qtest-exhaust', 'bang');
    assert.equal(first.ok, true);
    assert.equal(first.source, 'generation');
    assert.equal(first.remaining, 0);
    const second = await db.consumeQuota('qtest-exhaust', 'bang');
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'QUOTA_EXCEEDED');
  });

  await check('通用池：无限额度不消耗 generation', async () => {
    await db.upsertEntitlement('qtest-unlimited', {
      plan: 'pro',
      periodStart: new Date().toISOString(),
      periodEnd: future,
      quota: { ...PRO_QUOTA, generation: 2 },
    });
    const r = await db.consumeQuota('qtest-unlimited', 'recognize');
    assert.equal(r.ok, true);
    assert.equal(r.source, 'unlimited');
    const e = await db.getEntitlement('qtest-unlimited');
    assert.equal(e.used.recognize, undefined);
    assert.equal(e.used.generation, undefined, '无限类型不应动通用池');
  });

  /* ---------- 定价梯度（防止改额度改出倒挂） ---------- */

  await check('定价梯度：付费订阅单价严格递减，加油包单价高于所有订阅', async () => {
    const paid = pricing.PAY_PLANS.filter((p) => p.priceFen > 0);
    assert.ok(paid.length >= 2, '至少要有两档付费订阅才能比梯度');

    const units = paid.map((p) => ({
      id: p.id,
      total: pricing.totalMonthlyGenerations(p),
      unit: pricing.unitPriceOf(p),
    }));
    for (const u of units) {
      assert.ok(u.total > 0, `${u.id} 的 car+wheel 总次数必须 > 0，否则单价无从计算`);
      assert.ok(u.unit > 0, `${u.id} 的单价必须 > 0`);
    }
    // 严格递减：hobby > pro（按 car+wheel 总次数算，不在分母里只算 car）
    for (let i = 1; i < units.length; i++) {
      assert.ok(
        units[i].unit < units[i - 1].unit,
        `${units[i].id} 单价 ¥${units[i].unit.toFixed(2)} 必须低于 ${units[i - 1].id} 的 ¥${units[i - 1].unit.toFixed(2)}（按 car+wheel 总次数算）`
      );
    }
    // 加油包单价必须高于所有订阅档位，否则没人订阅
    const maxSubUnit = Math.max(...units.map((u) => u.unit));
    for (const extra of pricing.PAY_EXTRAS) {
      const times = Number(extra.quota?.generation) || 0;
      assert.ok(times > 0, `${extra.id} 的 generation 次数必须 > 0`);
      const unit = extra.priceFen / 100 / times;
      assert.ok(
        unit > maxSubUnit,
        `${extra.id} 单价 ¥${unit.toFixed(2)} 必须高于所有订阅档位（最高 ¥${maxSubUnit.toFixed(2)}）`
      );
    }
  });

  await check('定价单一真值：free 档 quota 必须等于 db.FREE_PLAN_QUOTA', async () => {
    const free = pricing.PAY_PLANS.find((p) => p.id === 'free');
    assert.ok(free, '商品表必须包含 free 档');
    assert.deepEqual(free.quota, db.FREE_PLAN_QUOTA, 'free 额度只能来自 db.FREE_PLAN_QUOTA，不得另写一份');
  });

  await check('已下架商品：不出现在商品表，但发货查询仍可用', async () => {
    const listedIds = [...pricing.PAY_PLANS, ...pricing.PAY_EXTRAS].map((p) => p.id);
    const legacyIds = Object.keys(pricing.LEGACY_PRODUCTS);
    assert.ok(legacyIds.length > 0, '应当存在已下架商品（pack8/pack20）');
    for (const id of legacyIds) {
      assert.ok(!listedIds.includes(id), `${id} 已下架，不得出现在对外商品表`);
      assert.equal(pricing.findPayProduct(id), null, `${id} 不得再被下单（findPayProduct 应返回 null）`);
      assert.ok(
        pricing.findPayProductForFulfillment(id),
        `${id} 历史订单回调发货必须仍能查到规格，否则用户付了钱拿不到货`
      );
    }
  });
} finally {
  restore();
}

for (const [status, name, message] of results) {
  console.log(`[${status}] ${name}${message ? ' — ' + message : ''}`);
}
const failed = results.filter((r) => r[0] === 'FAIL').length;
if (failed) {
  console.error(`\n${failed} 项自测失败`);
  process.exitCode = 1;
} else {
  console.log(`\n${results.length} 项自测全部通过`);
}
