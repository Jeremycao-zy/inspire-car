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
  await check('无记录时懒创建 free，recognize 首次放行且剩余 0', async () => {
    const r = await db.consumeQuota('qtest-lazy', 'recognize');
    assert.equal(r.ok, true);
    assert.equal(r.plan, 'free');
    assert.equal(r.remaining, 0); // free recognize=1，用掉 1 次
    const e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.plan, 'free');
    assert.deepEqual(e.used, { recognize: 1 });
  });

  await check('额度用尽返回 QUOTA_EXCEEDED 且不再累加 used', async () => {
    const r = await db.consumeQuota('qtest-lazy', 'recognize');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'QUOTA_EXCEEDED');
    assert.equal(r.remaining, 0);
    const e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.recognize, 1, '失败不应增加 used');
  });

  await check('refundQuota 归还后可再次消费，且不小于 0', async () => {
    await db.refundQuota('qtest-lazy', 'recognize');
    let e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.recognize, 0);
    const ok = await db.consumeQuota('qtest-lazy', 'recognize');
    assert.equal(ok.ok, true);
    // 多退几次也不应变成负数
    await db.refundQuota('qtest-lazy', 'recognize', 5);
    e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.recognize, 0);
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
      quota: { car: 4, wheel: 8, recognize: -1, bang: 1, plans: 10 },
    });
    // 先假装用过一次（直接写文件不方便，改用：过期后首次消费应拿到 free 的 1 次）
    const first = await db.consumeQuota('qtest-expired', 'car');
    assert.equal(first.ok, true);
    assert.equal(first.plan, 'free', '过期后应回落 free');
    const e = await db.getEntitlement('qtest-expired');
    assert.equal(e.plan, 'free');
    assert.deepEqual(e.quota, db.FREE_PLAN_QUOTA);
    assert.equal(e.used.car, 1, 'used 从 0 开始重新计');
    const second = await db.consumeQuota('qtest-expired', 'car');
    assert.equal(second.ok, false, 'free car=1，第二次应超额');
  });

  await check('订阅 replace 重置 used；加油包 add 保留 used', async () => {
    // qtest-lazy 当前 used.recognize=1（上一轮 restore 过）。先确认状态
    await db.upsertEntitlement('qtest-lazy', {
      plan: 'hobby',
      periodStart: new Date().toISOString(),
      periodEnd: future,
      quota: { car: 4, wheel: 8, recognize: -1, bang: 1, plans: 10 },
    });
    let e = await db.getEntitlement('qtest-lazy');
    assert.deepEqual(e.used, {}, '订阅（replace）应把 used 清零');

    await db.consumeQuota('qtest-lazy', 'car');
    e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.car, 1);

    await db.upsertEntitlement('qtest-lazy', {
      plan: 'hobby',
      quota: { generation: 3 },
      quotaMode: 'add',
    });
    e = await db.getEntitlement('qtest-lazy');
    assert.equal(e.used.car, 1, '加油包（add）应保留 used');
    assert.equal(e.quota.generation, 3);
    assert.equal(e.quota.car, 4);
  });

  await check('bang=0 的免费用户首次即超额', async () => {
    const r = await db.consumeQuota('qtest-bang', 'bang');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'QUOTA_EXCEEDED');
    assert.equal(r.kind, 'bang');
  });

  await check('并发连续消费不会超发（free car=1 只成功一次）', async () => {
    const results2 = await Promise.all([
      db.consumeQuota('qtest-race', 'car'),
      db.consumeQuota('qtest-race', 'car'),
      db.consumeQuota('qtest-race', 'car'),
    ]);
    assert.equal(results2.filter((x) => x.ok).length, 1, '只应有 1 次成功');
    const e = await db.getEntitlement('qtest-race');
    assert.equal(e.used.car, 1);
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
