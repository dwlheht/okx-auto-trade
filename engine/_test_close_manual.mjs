// engine/_test_close_manual.mjs — 回归：代平手动仓的核心安全不变量（2026-12-04 用户授权）
// 平手动仓在 ui/server.js（启动脚本，不可 import），这里测它依赖的两个纯函数：
//   1) manualSizeOf：手动差额 = 真实持仓 − 程序仓，容差内视为纯程序仓（拒平）；
//   2) closePlan：用手动差额构造的平仓单必须是 reduceOnly、方向正确、不反手。
import { strict as assert } from 'node:assert/strict';
import { manualSizeOf } from './budget.js';
import { closePlan } from './position.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}
const cfg = { risk: { tdMode: 'isolated' } };

console.log('[1] 手动差额算法（只平手动部分，绝不动程序仓）');
t('纯手动仓：真实 2.67、程序 0 → 手动 2.67', () => {
  assert.equal(manualSizeOf(2.67, 0), 2.67);
});
t('混合仓：真实 2.77、程序 1.18 → 手动 1.59', () => {
  assert.equal(Number(manualSizeOf(2.77, 1.18).toFixed(2)), 1.59);
});
t('纯程序仓：真实 = 程序 → 手动 0（拒平）', () => {
  assert.equal(manualSizeOf(1.18, 1.18), 0);
});
t('容差内（差额 0.01）→ 手动 0（拒平，避免误平程序仓）', () => {
  assert.equal(manualSizeOf(1.19, 1.18), 0);
});
t('真实持仓小于程序仓（数据异常）→ 手动 0（fail-closed）', () => {
  assert.equal(manualSizeOf(1.0, 1.18), 0);
});
t('无真实持仓 → 手动 0', () => {
  assert.equal(manualSizeOf(0, 1.18), 0);
});

console.log('[2] closePlan：用手动差额构造的平仓单安全');
t('多头手动仓 → side=sell、posSide=long、reduceOnly', () => {
  const p = closePlan({ instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 1.59 }, 'SWAP', cfg);
  assert.equal(p.ok, true);
  assert.equal(p.order.side, 'sell');
  assert.equal(p.order.posSide, 'long');
  assert.equal(p.order.reduceOnly, true);
  assert.equal(p.order.ordType, 'market');
});
t('空头手动仓 → side=buy、posSide=short、reduceOnly', () => {
  const p = closePlan({ instId: 'ETH-USDT-SWAP', posSide: 'short', sz: 2.0 }, 'SWAP', cfg);
  assert.equal(p.ok, true);
  assert.equal(p.order.side, 'buy');
  assert.equal(p.order.posSide, 'short');
  assert.equal(p.order.reduceOnly, true);
});
t('张数 = 手动差额（不会按真实持仓全平）', () => {
  const p = closePlan({ instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 1.59 }, 'SWAP', cfg);
  assert.equal(p.order.sz, 1.59);
});
t('现货手动仓 → tdMode=cash、无 posSide、无 reduceOnly', () => {
  const p = closePlan({ instId: 'BTC-USDT-SPOT', posSide: 'long', sz: 0.5 }, 'SPOT', cfg);
  assert.equal(p.ok, true);
  assert.equal(p.order.tdMode, 'cash');
  assert.equal(p.order.posSide, undefined);
  assert.equal(p.order.reduceOnly, undefined);
});
t('期权平仓缺 px → 拒绝（不猜价）', () => {
  const p = closePlan({ instId: 'ETH-USD-261225-2000-C', posSide: 'long', sz: 2 }, 'OPTION', cfg);
  assert.equal(p.ok, false);
});
t('posSide 无法判定 → 拒绝（fail-closed）', () => {
  const p = closePlan({ instId: 'BTC-USDT-SWAP', posSide: 'both', sz: 1 }, 'SWAP', cfg);
  assert.equal(p.ok, false);
});
t('未授权类型 → 拒绝', () => {
  const p = closePlan({ instId: 'XXX', posSide: 'long', sz: 1 }, 'BOND', cfg);
  assert.equal(p.ok, false);
});

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) process.exit(1);
