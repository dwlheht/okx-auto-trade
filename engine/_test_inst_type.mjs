// _test_inst_type.mjs
// 四类型行情分页的纯逻辑单测：
//   1) instTypeOfId —— 从 instId 反推类型（期权 -C/-P 必须排在交割 -YYMMDD 之前）
//   2) futuresMainIds —— 交割「主流」清单只收 BTC/ETH 币本位交割，排除期权/永续/现货
// 背景：2026-12-02 浮层/盯盘不显示期权，根因是 ws_price 把 -C 结尾判成了 SPOT。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instTypeOfId, futuresMainIds } from './config.js';

test('instTypeOfId：永续', () => {
  assert.equal(instTypeOfId('BTC-USDT-SWAP'), 'SWAP');
  assert.equal(instTypeOfId('eth-usdt-swap'), 'SWAP');
});

test('instTypeOfId：交割（币本位 -YYMMDD）', () => {
  assert.equal(instTypeOfId('BTC-USD-261225'), 'FUTURES');
  assert.equal(instTypeOfId('ETH-USD-270129'), 'FUTURES');
});

test('instTypeOfId：期权 -C/-P 不被判成现货或交割', () => {
  assert.equal(instTypeOfId('ETH-USD-261225-2000-C'), 'OPTION');
  assert.equal(instTypeOfId('ETH-USD-261225-2000-P'), 'OPTION');
  assert.equal(instTypeOfId('btc-usd-261225-120000-c'), 'OPTION');
});

test('instTypeOfId：现货无后缀', () => {
  assert.equal(instTypeOfId('BTC-USDT'), 'SPOT');
  assert.equal(instTypeOfId('ETH-USDT'), 'SPOT');
});

test('instTypeOfId：空/非法值返回空串', () => {
  assert.equal(instTypeOfId(''), '');
  assert.equal(instTypeOfId(null), '');
  assert.equal(instTypeOfId(undefined), '');
});

test('futuresMainIds：只留 BTC/ETH 币本位交割并按 instId 排序', () => {
  const ids = [
    'BTC-USD-270625',
    'ETH-USD-261225',
    'BTC-USD-261225',
    'SOL-USDT-SWAP',
    'ETH-USDT',
    'ETH-USD-261225-2000-C',
    'DOGE-USD-261225',
  ];
  assert.deepEqual(futuresMainIds(ids), ['BTC-USD-261225', 'ETH-USD-261225', 'BTC-USD-270625'].sort());
});

test('futuresMainIds：排除期权与永续、去重、限流', () => {
  const ids = [
    'ETH-USD-261225-2000-C',
    'BTC-USDT-SWAP',
    'BTC-USD-261225',
    'BTC-USD-261225',
    'ETH-USD-270129',
    'ETH-USD-270326',
  ];
  const out = futuresMainIds(ids, 2);
  assert.equal(out.length, 2);
  assert.ok(out.every((k) => /^(BTC|ETH)-USD-\d{6}$/.test(k)));
  assert.ok(!out.some((k) => /-[CP]$/.test(k)));
});

test('futuresMainIds：空输入与非数组安全', () => {
  assert.deepEqual(futuresMainIds([]), []);
  assert.deepEqual(futuresMainIds(null), []);
  assert.deepEqual(futuresMainIds(undefined, 6), []);
});
