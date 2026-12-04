// engine/_test_position_visible.mjs — 回归：「我的仓位」不显示实仓（2026-12-01 事故后认领仓）
// 根因：显示层用 entry.ts（认领时间）算成交净额，原始开仓成交被时间过滤 → net=0
//       → 误判「已平仓」隐藏，但交易所实仓仍持有。必须 fail-closed：有实仓就显示。
import { strict as assert } from 'node:assert/strict';
import { programPositionVisible } from './budget.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}

// 真实事故数据：成交里有原始开仓，但被认领时间过滤后 net=0
const claimedFill = [
  { fillTime: 1796079604391, side: 'buy', fillSz: 0.3, clOrdId: 'okxamx3vf81x00', posSide: 'long' },
  { fillTime: 1796096415775, side: 'sell', fillSz: 0.32, clOrdId: '41471269977630', posSide: 'long' },
];
const claimedEntry = {
  instId: 'ETH-USDT-SWAP', posSide: 'long', sz: 0.3,
  clOrdId: 'okxamx3vf81x00',
  ts: '2026-12-01T03:59:02.458Z',        // 认领时间（非开仓时间）
  originalTs: '2026-11-30T23:00:04.465Z', // 真实开仓时间
  claimed: true,
};

console.log('[1] 认领仓：交易所仍有实仓 → 必须显示');
t('claimed + exchangeHasPos → 显示（即使成交净额算不出）', () => {
  assert.equal(programPositionVisible(claimedEntry, claimedFill, true), true);
});
t('认领仓无成交数据但交易所仍有仓 → 显示', () => {
  assert.equal(programPositionVisible(claimedEntry, undefined, true), true);
});

console.log('[2] 真正平掉的仓 → 不显示');
const closedEntry = { ...claimedEntry, claimed: false };
t('看到程序开仓+等量平仓 + 交易所无仓 → 隐藏', () => {
  const fills = [
    { fillTime: 1000, side: 'buy', fillSz: 0.3, clOrdId: 'okxamx3vf81x00', posSide: 'long' },
    { fillTime: 2000, side: 'sell', fillSz: 0.3, clOrdId: 'manual-close', posSide: 'long' },
  ];
  assert.equal(programPositionVisible(closedEntry, fills, false), false);
});

console.log('[2b] 程序仓已平 + 用户手动新开同标的仓 → 隐藏旧台账条目（2026-12-04 修复）');
t('程序开仓+等量平仓 + 交易所仍有手动新仓 → 隐藏（不把手动仓当程序仓）', () => {
  const entry = {
    instId: 'ETH-USDT-SWAP', posSide: 'short', sz: 1.18,
    clOrdId: 'okxamx75bidb000', ts: '2026-12-03T06:00:26.961Z', claimed: false,
  };
  const fills = [
    // 程序开仓 short 1.18（clOrdId 带 okxa）
    { fillTime: Date.parse('2026-12-03T06:00:26.961Z'), side: 'sell', fillSz: 1.18, clOrdId: 'okxamx75bidb000', posSide: 'short' },
    // 程序仓被平掉 buy short 1.18（clOrdId 数字，手动/系统平仓都算）
    { fillTime: Date.parse('2026-12-03T06:03:51.574Z'), side: 'buy', fillSz: 1.18, clOrdId: '4153214301921411072', posSide: 'short' },
  ];
  // hasExchange=true：交易所后来有手动新开的 2.77 空单，但程序那笔已平 → 必须隐藏
  assert.equal(programPositionVisible(entry, fills, true), false);
});

console.log('[3] 数据不足但交易所仍有仓 → fail-closed 显示（防误隐藏真实仓位）');
t('opened=0（成交被挤出）+ 交易所仍有仓 → 显示', () => {
  const staleFills = [{ fillTime: 5000, side: 'sell', fillSz: 0.3, clOrdId: 'x', posSide: 'long' }];
  assert.equal(programPositionVisible({ ...claimedEntry, claimed: false }, staleFills, true), true);
});
t('净额明确>0 → 显示', () => {
  // 开仓成交时间必须 >= openTs - 5s，否则会被时间过滤（这里用 originalTs 当天）
  const fills = [{ fillTime: Date.parse('2026-11-30T23:00:04.465Z'), side: 'buy', fillSz: 0.3, clOrdId: 'okxamx3vf81x00', posSide: 'long' }];
  assert.equal(programPositionVisible(closedEntry, fills, false), true);
});
t('无成交数据 + 交易所无仓 + 非认领 → 隐藏', () => {
  assert.equal(programPositionVisible(closedEntry, undefined, false), false);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
