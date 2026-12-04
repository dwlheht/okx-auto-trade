// engine/_test_view.mjs — 回归：「我的仓位」显示口径开关 + 程序仓/手动仓彻底分开
// 背景（2026-12-04 用户要求）：删除「手动加仓并入程序仓」（manualCountsAsProgram）逻辑。
//   程序仓只显示程序自己的仓，手动仓（含同标的手动加仓）一律归到手动仓口径，两类仓彻底
//   分开、互不合并、互不放大。仅剩两个显示开关：showProgramPositions / showManualPositions。
// 纯显示层，不参与风控/预算计算（引擎算预算始终走 engine/budget.js 自己的台账口径）。
import { strict as assert } from 'node:assert/strict';
import { viewOptionsOf, applyViewOptions } from './budget.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}

// 事故数据：ETH 空单，台账程序仓 1.18，交易所实仓 2.77，差额 1.59 是手动加仓。
// 删除合并逻辑后：程序仓显示 1.18（自己的），手动仓显示 1.59，互不合并。
const prog = [{
  instId: 'ETH-USDT-SWAP', posSide: 'short', pos: '1.18', exchangePos: '2.77',
  notional: 187.11, margin: 9.82, upl: -2.46, source: 'program', recovered: false,
}];
const manual = [{
  instId: 'ETH-USDT-SWAP', posSide: 'short', pos: '1.59', exchangePos: '2.77',
  avgPx: 1588, upl: -2.46, margin: 21.99, source: 'manual',
}];

console.log('[1] 缺省口径');
t('缺省：显示程序仓', () => {
  assert.equal(viewOptionsOf({}).showProgram, true);
});
t('缺省：不显示手动仓', () => {
  assert.equal(viewOptionsOf({}).showManual, false);
});
t('config 为 undefined 也不炸', () => {
  const v = viewOptionsOf(undefined);
  assert.equal(v.showProgram, true);
  assert.equal(v.showManual, false);
});
t('旧字段 manualCountsAsProgram 被忽略（残留配置不影响）', () => {
  const v = viewOptionsOf({ view: { manualCountsAsProgram: true } });
  assert.equal(v.showProgram, true);
  assert.equal(v.showManual, false);
  assert.equal(v.manualAsProgram, undefined);
});

console.log('[2] 程序仓/手动仓彻底分开（不再合并、不再放大）');
t('默认：只返回程序仓，手动仓为空', () => {
  const r = applyViewOptions({}, prog, manual);
  assert.equal(r.positions.length, 1);
  assert.equal(r.positions[0].pos, '1.18');   // 程序仓只显示自己的张数
  assert.equal(r.positions[0].includesManual, undefined);
  assert.equal(r.manual.length, 0);
});
t('同标的手动加仓不再并进程序仓行', () => {
  const r = applyViewOptions({ view: { showManualPositions: true } }, prog, manual);
  assert.equal(r.positions.length, 1);
  assert.equal(r.positions[0].pos, '1.18');   // 程序仓不被放大
  assert.equal(r.positions[0].margin, 9.82);
  assert.equal(r.manual.length, 1);
  assert.equal(r.manual[0].pos, '1.59');      // 手动加仓单独列在手动仓
});
t('手动仓源保持 manual', () => {
  const r = applyViewOptions({ view: { showManualPositions: true } }, prog, manual);
  assert.equal(r.manual[0].source, 'manual');
});
t('不同标的的手动仓也照常单列', () => {
  const other = [{ instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '1.1', source: 'manual' }];
  const r = applyViewOptions({ view: { showManualPositions: true } }, prog, [...manual, ...other]);
  assert.equal(r.manual.length, 2);
});
t('无手动仓时程序仓原样返回', () => {
  const r = applyViewOptions({}, prog, []);
  assert.equal(r.positions.length, 1);
  assert.equal(r.positions[0].pos, '1.18');
});

console.log('[3] 显示开关收口');
t('showProgramPositions=false → 程序仓不显示', () => {
  const r = applyViewOptions({ view: { showProgramPositions: false } }, prog, manual);
  assert.equal(r.positions.length, 0);
});
t('showManualPositions=true 且 showProgramPositions=false → 只有手动仓', () => {
  const r = applyViewOptions({
    view: { showProgramPositions: false, showManualPositions: true },
  }, prog, manual);
  assert.equal(r.positions.length, 0);
  assert.equal(r.manual.length, 1);
});
t('两个开关都开 → 程序仓与手动仓各一份', () => {
  const r = applyViewOptions({
    view: { showProgramPositions: true, showManualPositions: true },
  }, prog, manual);
  assert.equal(r.positions.length, 1);
  assert.equal(r.manual.length, 1);
});
t('两个开关都关 → 什么都不显示', () => {
  const r = applyViewOptions({
    view: { showProgramPositions: false, showManualPositions: false },
  }, prog, manual);
  assert.equal(r.positions.length, 0);
  assert.equal(r.manual.length, 0);
});

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) process.exit(1);
