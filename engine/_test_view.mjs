// engine/_test_view.mjs — 回归：「我的仓位」显示口径开关 + 手动加仓并入程序仓
// 背景（2026-12-03 用户反馈「盯盘我的仓位识别错误」）：
//   实盘 ETH-USDT-SWAP short 交易所实仓 2.77 张 = 程序开 1.18 + 用户手动加 1.59。
//   旧口径把差额拆成「手动仓」单列，程序仓张数与交易所实仓对不上 → 用户认为识别错误。
//   修法：config.view.manualCountsAsProgram=true 时把手动加仓并入程序仓行（pos 取实仓全额）。
// 另外两个开关：showProgramPositions / showManualPositions 控制显示哪些仓（纯显示，不参与风控）。
import { strict as assert } from 'node:assert/strict';
import { viewOptionsOf, mergeManualIntoProgram, applyViewOptions } from './budget.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}

// 真实事故数据：ETH 空单，台账程序仓 1.18，交易所实仓 2.77，差额 1.59 是手动加仓。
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
  const v = viewOptionsOf({});
  assert.equal(v.showProgram, true);
});
t('缺省：不显示手动仓', () => {
  const v = viewOptionsOf({});
  assert.equal(v.showManual, false);
});
t('缺省：手动加仓并入程序仓', () => {
  const v = viewOptionsOf({});
  assert.equal(v.manualAsProgram, true);
});
t('config 为 undefined 也不炸', () => {
  const v = viewOptionsOf(undefined);
  assert.equal(v.showProgram, true);
  assert.equal(v.showManual, false);
  assert.equal(v.manualAsProgram, true);
});

console.log('[2] 手动加仓并入程序仓（修识别错误）');
t('程序仓 1.18 + 手动 1.59 → 2.77，与交易所实仓一致', () => {
  const out = mergeManualIntoProgram(prog, manual);
  assert.equal(out.length, 1);
  assert.equal(out[0].pos, '2.77');
  assert.equal(out[0].includesManual, true);
  assert.equal(out[0].manualSz, 1.59);
});
t('无实仓快照时保证金按比例放大（9.82 → 约 23.01）', () => {
  const noEx = [{
    instId: 'ETH-USDT-SWAP', posSide: 'short', pos: '1.18', exchangePos: null,
    notional: 187.11, margin: 9.82, upl: -2.46, source: 'program',
  }];
  const out = mergeManualIntoProgram(noEx, manual);
  assert.ok(out[0].margin > 22 && out[0].margin < 24, `margin=${out[0].margin}`);
});
t('有交易所实仓快照时保证金不重复放大（实仓 21.99 保持 21.99）', () => {
  // 事故复现：margin 取的是交易所实仓全额（21.99），再乘 scale 会翻倍成 51.63。
  const withEx = [{
    instId: 'ETH-USDT-SWAP', posSide: 'short', pos: '1.18', exchangePos: '2.77',
    notional: 440.77, margin: 21.99, upl: -1.57, source: 'program',
  }];
  const out = mergeManualIntoProgram(withEx, manual);
  assert.equal(out[0].margin, 21.99);
  assert.equal(out[0].notional, 440.77);
  assert.equal(out[0].upl, -1.57);
  assert.equal(out[0].pos, '2.77');
});
t('无实仓快照时按台账口径按比例放大', () => {
  const noEx = [{
    instId: 'ETH-USDT-SWAP', posSide: 'short', pos: '1.18', exchangePos: null,
    notional: 187.11, margin: 9.82, upl: -2.46, source: 'program',
  }];
  const out = mergeManualIntoProgram(noEx, manual);
  const scale = 2.77 / 1.18;
  assert.ok(Math.abs(out[0].margin - 9.82 * scale) < 0.01, `margin=${out[0].margin}`);
  assert.ok(Math.abs(out[0].upl - (-2.46) * scale) < 0.01, `upl=${out[0].upl}`);
});
t('并入后 source 仍是 program（不再拆出手动仓）', () => {
  const out = mergeManualIntoProgram(prog, manual);
  assert.equal(out[0].source, 'program');
});
t('无手动仓时原样返回', () => {
  const out = mergeManualIntoProgram(prog, []);
  assert.equal(out.length, 1);
  assert.equal(out[0].pos, '1.18');
  assert.equal(out[0].includesManual, undefined);
});
t('整个仓位都是手动开的（台账没有该 key）→ 不并入程序仓', () => {
  const out = mergeManualIntoProgram([], manual);
  assert.equal(out.length, 0);
});
t('纯手动仓在 applyView 里按 showManual 开关单列', () => {
  const pure = [{ instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '1.1', source: 'manual' }];
  const r = applyViewOptions({ view: { showManualPositions: true } }, prog, [...manual, ...pure]);
  assert.equal(r.manual.length, 1);
  assert.equal(r.manual[0].instId, 'BTC-USDT-SWAP');
});
t('不同标的/方向的手动仓不会误并入', () => {
  const other = [{ instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '1.1', source: 'manual' }];
  const out = mergeManualIntoProgram(prog, other);
  assert.equal(out.length, 1);
  assert.equal(out[0].pos, '1.18');   // ETH 那行不受影响
  assert.equal(out[0].includesManual, undefined);
});

console.log('[3] 显示开关收口');
t('默认：只返回程序仓，手动仓为空', () => {
  const r = applyViewOptions({}, prog, manual);
  assert.equal(r.positions.length, 1);
  assert.equal(r.manual.length, 0);
});
t('showProgramPositions=false → 程序仓不显示', () => {
  const r = applyViewOptions({ view: { showProgramPositions: false } }, prog, manual);
  assert.equal(r.positions.length, 0);
});
t('showManualPositions=true 且 manualCountsAsProgram=false → 手动仓单独列出', () => {
  const r = applyViewOptions({
    view: { showManualPositions: true, manualCountsAsProgram: false },
  }, prog, manual);
  assert.equal(r.positions.length, 1);
  assert.equal(r.positions[0].pos, '1.18');   // 程序仓不被放大
  assert.equal(r.manual.length, 1);
  assert.equal(r.manual[0].pos, '1.59');
});
t('manualCountsAsProgram=true 时手动仓不单独列', () => {
  const r = applyViewOptions({
    view: { showManualPositions: true, manualCountsAsProgram: true },
  }, prog, manual);
  assert.equal(r.manual.length, 0);
  assert.equal(r.positions[0].pos, '2.77');
});
t('manualCountsAsProgram=true 且 showManual=false → 全部收进程序仓行', () => {
  const r = applyViewOptions({
    view: { showManualPositions: false, manualCountsAsProgram: true },
  }, prog, manual);
  assert.equal(r.manual.length, 0);
  assert.equal(r.positions.length, 1);
  assert.equal(r.positions[0].pos, '2.77');
});
t('两个开关都关 → 什么都不显示', () => {
  const r = applyViewOptions({
    view: { showProgramPositions: false, showManualPositions: false, manualCountsAsProgram: false },
  }, prog, manual);
  assert.equal(r.positions.length, 0);
  assert.equal(r.manual.length, 0);
});

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) process.exit(1);
