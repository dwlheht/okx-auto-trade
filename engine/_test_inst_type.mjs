// _test_inst_type.mjs
// instTypeOfId 纯逻辑单测：从 instId 反推类型。
// 2026-12-26：交割与期权已移除（FUTURES/OPTION 会被交易范围 fail-closed 拒绝），
// 但 instTypeOfId 仍能识别它们，用于拒绝而不是误判成 SPOT。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instTypeOfId } from './config.js';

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
