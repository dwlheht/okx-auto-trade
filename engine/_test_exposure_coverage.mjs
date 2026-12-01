// engine/_test_exposure_coverage.mjs — 回归：独立敞口部分覆盖不得触发误熔断
// 2026-12-01 事故：台账3笔仓(10.24)，fills 窗口挤出两笔老仓开仓成交，独立敞口
// 只看到新单(3.74) → 偏差63.5% 被判 critical → 实盘熔断。根因把"数据部分可见"
// 当成"两份完整数据矛盾"。修复：只有 full/ghost 覆盖才可信，partial 降级 warning。
import { strict as assert } from 'node:assert/strict';
import { classifyExposureCoverage } from './safety.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}
const K = (inst, side) => `${inst}|${side}`;

console.log('[1] partial：老仓成交被挤出导致只覆盖部分 → 不可信，不熔断');
t('3笔台账只看到1笔新单 → partial', () => {
  const r = classifyExposureCoverage({
    ledgerKeys: [K('ETH-USDT-SWAP','long'), K('BTC-USDT-SWAP','long'), K('ETH-USDT-SWAP','short')],
    exposureKeys: [K('ETH-USDT-SWAP','short')],
  });
  assert.equal(r.kind, 'partial');
  assert.equal(r.trustworthy, false);
  assert.equal(r.coverage, 1/3);
  assert.equal(r.missing.length, 2);
});

console.log('[2] full：全覆盖 → 可信');
t('台账与独立敞口key完全一致 → full', () => {
  const keys = [K('ETH-USDT-SWAP','long'), K('BTC-USDT-SWAP','long')];
  const r = classifyExposureCoverage({ ledgerKeys: keys, exposureKeys: [...keys] });
  assert.equal(r.kind, 'full');
  assert.equal(r.trustworthy, true);
  assert.equal(r.coverage, 1);
  assert.equal(r.missing.length, 0);
});

console.log('[3] ghost：独立敞口有台账没有的仓 → 可信（幽灵敞口）');
t('多出一笔short → ghost', () => {
  const r = classifyExposureCoverage({
    ledgerKeys: [K('ETH-USDT-SWAP','long')],
    exposureKeys: [K('ETH-USDT-SWAP','long'), K('BTC-USDT-SWAP','short')],
  });
  assert.equal(r.kind, 'ghost');
  assert.equal(r.trustworthy, true);
  assert.equal(r.ghost, true);
});

console.log('[4] 空台账/容错');
t('台账空 → coverage 0，不可信', () => {
  const r = classifyExposureCoverage({ ledgerKeys: [], exposureKeys: [] });
  assert.equal(r.kind, 'partial');
  assert.equal(r.trustworthy, false);
});
t('空输入不抛', () => {
  const r = classifyExposureCoverage({});
  assert.equal(r.kind, 'partial');
  assert.equal(r.trustworthy, false);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
