/**
 * verify-pay.mjs — 微信支付模块自测（不依赖真实商户凭证）
 *
 * 覆盖：
 *   1. 凭证缺失时仍可 import，isConfigured()/getConfigError() 返回明确信号
 *   2. 请求签名（RSA-SHA256）可被平台公钥验签
 *   3. 回调验签：正常通过 / body 被篡改失败 / 时间戳超窗失败
 *   4. AES-256-GCM 回调解密往返（密文末尾附 16 字节 authTag）
 *   5. JSAPI 二次签名 paySign 可被验签
 *
 * 运行：node scripts/verify-pay.mjs
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import * as pay from '../server/pay.mjs';

const saved = {};
for (const k of Object.keys(process.env)) {
  if (k.startsWith('WXPAY_')) saved[k] = process.env[k];
}
for (const k of Object.keys(saved)) delete process.env[k];

function restore() {
  for (const k of Object.keys(saved)) process.env[k] = saved[k];
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(['PASS', name]);
  } catch (e) {
    results.push(['FAIL', name, e?.message || String(e)]);
  }
}

try {
  check('凭证缺失时模块可用且返回 PAY_NOT_CONFIGURED', () => {
    assert.equal(pay.isConfigured(), false);
    assert.equal(pay.getConfigError(), 'PAY_NOT_CONFIGURED');
  });

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

  // 故意用字面量 \n 存进 env，验证 normalizePem 能还原
  process.env.WXPAY_MCHID = '1900000001';
  process.env.WXPAY_APPID = 'wx-test-appid';
  process.env.WXPAY_API_V3_KEY = '0123456789abcdef0123456789abcdef';
  process.env.WXPAY_CERT_SERIAL_NO = 'TESTSERIAL001';
  process.env.WXPAY_PRIVATE_KEY = privatePem.replace(/\n/g, '\\n');
  process.env.WXPAY_PLATFORM_CERT = publicPem.replace(/\n/g, '\\n');

  check('必备凭证齐全时 isConfigured() 为 true', () => {
    assert.equal(pay.isConfigured(), true);
    assert.equal(pay.getConfigError(), null);
  });

  check('RSA-SHA256 请求签名可被平台公钥验签', () => {
    const signStr = 'GET\n/v3/pay/transactions/id/1\n1700000000\nnonce123\n\n';
    const sig = pay.signString(signStr);
    assert.equal(
      crypto.verify(
        'RSA-SHA256',
        Buffer.from(signStr, 'utf8'),
        publicKey,
        Buffer.from(sig, 'base64')
      ),
      true
    );
  });

  check('回调验签：正常通过 / 篡改 body 失败 / 时间戳超窗失败', () => {
    const raw = JSON.stringify({ id: 'EV-TEST-1', resource: { ciphertext: 'x' } });
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = 'nonce-notify-1';
    const signStr = `${ts}\n${nonce}\n${raw}\n`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(signStr, 'utf8'), privateKey).toString('base64');
    const headers = {
      'wechatpay-timestamp': ts,
      'wechatpay-nonce': nonce,
      'wechatpay-serial': 'TESTSERIAL001',
      'wechatpay-signature': signature,
    };
    assert.equal(pay.verifyNotify(headers, Buffer.from(raw, 'utf8')).ok, true);
    assert.equal(pay.verifyNotify(headers, Buffer.from(raw + ' ', 'utf8')).error, 'SIGNATURE_MISMATCH');
    const stale = { ...headers, 'wechatpay-timestamp': String(Number(ts) - 400) };
    assert.equal(pay.verifyNotify(stale, Buffer.from(raw, 'utf8')).error, 'TIMESTAMP_OUT_OF_RANGE');
    assert.equal(pay.verifyNotify({}, Buffer.from(raw, 'utf8')).error, 'MISSING_SIGN_HEADERS');
  });

  check('AES-256-GCM 回调解密往返', () => {
    const key = '0123456789abcdef0123456789abcdef';
    const nonce = '123456789012';
    const associatedData = 'transaction';
    const plain = {
      event_type: 'TRANSACTION.SUCCESS',
      trade_state: 'SUCCESS',
      out_trade_no: 'ICTEST123',
      transaction_id: '4200000000000000000000001',
      amount: { total: 2900, currency: 'CNY' },
    };
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), Buffer.from(nonce, 'utf8'));
    cipher.setAAD(Buffer.from(associatedData, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(plain), 'utf8'), cipher.final()]);
    const sealed = Buffer.concat([encrypted, cipher.getAuthTag()]).toString('base64');

    const decoded = pay.decryptResource({
      algorithm: 'AEAD_AES_256_GCM',
      nonce,
      associated_data: associatedData,
      ciphertext: sealed,
    });
    assert.deepEqual(decoded, plain);
  });

  check('JSAPI 二次签名 paySign 可被验签', () => {
    const params = pay.buildJsapiPayParams('prepay_test_001');
    assert.equal(params.appId, 'wx-test-appid');
    assert.equal(params.signType, 'RSA');
    assert.equal(params.package, 'prepay_id=prepay_test_001');
    const signStr = `${params.appId}\n${params.timeStamp}\n${params.nonceStr}\n${params.package}\n`;
    assert.equal(
      crypto.verify(
        'RSA-SHA256',
        Buffer.from(signStr, 'utf8'),
        publicKey,
        Buffer.from(params.paySign, 'base64')
      ),
      true
    );
  });

} finally {
  restore();
}

// readRawBody 需要异步流，单独验证
{
  const payload = JSON.stringify({ id: 'RAW-1', nested: { a: 1 } });
  const req = Readable.from([Buffer.from(payload.slice(0, 5)), Buffer.from(payload.slice(5))]);
  const raw = await pay.readRawBody(req);
  assert.equal(raw.toString('utf8'), payload);
  results.push(['PASS', 'readRawBody 保留原始字节（不做 JSON.parse）']);
}

for (const [status, name, message] of results) {
  console.log(`[${status}] ${name}${message ? ' — ' + message : ''}`);
}
const failed = results.filter((r) => r[0] === 'FAIL').length;
if (failed) {
  console.error(`\n${failed} 项自测失败`);
  process.exitCode = 1;
} else {
  console.log(`\n${results.length + 1} 项自测全部通过`);
}
