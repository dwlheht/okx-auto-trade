// engine/_test_position_gate.mjs
// 2026-12-30 模拟盘 BTC-USDT-SWAP 重复开仓事故回归：开新仓前必须用交易所实盘持仓交叉校验。
import { strict as assert } from 'node:assert';
import { checkExchangeSameSidePosition, exchangePositionIsProgram } from './position-gate.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const INST = 'BTC-USDT-SWAP';
const now = 1_800_000_000_000;
const cTime = now - 300000;
const baseFill = (posSide, fillTime = cTime, clOrdId = 'okxaABC') => ({
  instId: INST, posSide, side: posSide === 'short' ? 'sell' : 'buy',
  fillSz: '0.31', fillTime: String(fillTime), clOrdId,
});
const baseRow = (posSide, pos = '0.31', ts = cTime) => ({
  instId: INST, posSide, pos, cTime: ts, margin: 10.6,
});

console.log('[1] 识别交易所持仓行是否属于程序仓');
ok('cTime 附近有 clOrdId=okxa 同向开仓成交 → 程序仓',
  exchangePositionIsProgram(baseRow('short'), [baseFill('short')]));
ok('无 clOrdId 的手工开仓成交 → 不算程序仓',
  !exchangePositionIsProgram(baseRow('short'), [baseFill('short', cTime, '')]));
ok('手工仓（cTime 附近仅手工成交）→ 不拦',
  !exchangePositionIsProgram(baseRow('long'), [baseFill('short')]));
ok('成交拿不到 → fail-closed 视为程序仓',
  exchangePositionIsProgram(baseRow('short'), null) === true);
ok('无 cTime 但有程序开仓成交 → 视为程序仓',
  exchangePositionIsProgram({ instId: INST, posSide: 'short', pos: '0.31' }, [baseFill('short')]));
ok('source=program 补记仓 → 程序仓',
  exchangePositionIsProgram({ instId: INST, posSide: 'short', pos: '0.31', source: 'program' }, []));

console.log('[2] 台账漏记同向程序仓 → 禁止重复开仓（事故复现）');
{
  const sig = { instId: INST, posSide: 'short', strategyId: 'macd-momentum' };
  const fills = [baseFill('short', cTime - 2000), baseFill('short', cTime, 'okxaXYZ')];
  const rows = [baseRow('short', '0.62', cTime - 2000)];
  const g = checkExchangeSameSidePosition({ signal: sig, positionRows: rows, fillsByInst: { [INST]: fills }, ledgerEntries: [], now });
  ok('同向程序实仓存在 → 拦截', g.blocked === true, JSON.stringify(g));
  ok('原因含张数与禁止重复', /0\.6200/.test(g.reason || '') && /重复/.test(g.reason || ''), g.reason);
  ok('成交净敞口 0.62', Math.abs((g.netSz || 0) - 0.62) < 1e-6, String(g.netSz));
  // 台账已记同向仓时 decide 会 skip，不重复发事件
  const g2 = checkExchangeSameSidePosition({ signal: sig, positionRows: rows, fillsByInst: { [INST]: fills }, ledgerEntries: [{ instId: INST, posSide: 'short', sz: 0.31 }], now });
  ok('台账已记同向仓 → 交给 decide 处理，不重复拦', g2.blocked === false);
}

console.log('[3] 用户手工仓不误伤 / 反向仓不误伤 / 机器人加仓放行');
{
  const sig = { instId: INST, posSide: 'short', strategyId: 'macd-momentum' };
  const manualRow = { ...baseRow('short', '0.5', cTime), cTime: cTime + 500000 };
  const g = checkExchangeSameSidePosition({ signal: sig, positionRows: [manualRow], fillsByInst: { [INST]: [baseFill('short')] }, ledgerEntries: [], now });
  ok('时间不匹配的手工仓 → 放行', g.blocked === false, JSON.stringify(g));
  const g2 = checkExchangeSameSidePosition({ signal: sig, positionRows: [baseRow('long')], fillsByInst: { [INST]: [baseFill('long')] }, ledgerEntries: [], now });
  ok('反向程序仓 → 放行（allowHedge 语义不变）', g2.blocked === false, JSON.stringify(g2));
  const g3 = checkExchangeSameSidePosition({ signal: { ...sig, allowAdd: true }, positionRows: [baseRow('short')], fillsByInst: { [INST]: [baseFill('short')] }, ledgerEntries: [], now });
  ok('机器人 allowAdd → 放行', g3.blocked === false, JSON.stringify(g3));
}

console.log('[4] 成交缺失时保守拦（fail-closed）');
{
  const sig = { instId: INST, posSide: 'short', strategyId: 'macd-momentum' };
  const g = checkExchangeSameSidePosition({ signal: sig, positionRows: [baseRow('short')], fillsByInst: {}, ledgerEntries: [], now });
  ok('成交缺失 + 同向实仓 → 拦', g.blocked === true, JSON.stringify(g));
}

console.log('[5] 2026-12-31 事故：一手查询失败/空持仓不得当作无仓放行');
{
  const sig = { instId: INST, posSide: 'short', strategyId: 'volume-energy' };
  const failedVariants = [
    ['equityQueryOk=false', { equityQueryOk: false, positionsQueryOk: true, fillsQueryOk: true }],
    ['positionsQueryOk=false', { equityQueryOk: true, positionsQueryOk: false, fillsQueryOk: true }],
    ['fillsQueryOk=false', { equityQueryOk: true, positionsQueryOk: true, fillsQueryOk: false }],
    ['positionRows 非数组', { positionRows: null }],
    ['fillsByInst 非对象', { fillsByInst: null }],
  ];
  for (const [label, extra] of failedVariants) {
    const g = checkExchangeSameSidePosition({
      signal: sig, positionRows: [], fillsByInst: {}, ledgerEntries: [], now, ...extra,
    });
    ok(`${label} + 空持仓 → fail-closed 拒单`, g.blocked === true && /fail-closed/.test(g.reason || ''), JSON.stringify(g));
  }
  const okGate = checkExchangeSameSidePosition({
    signal: sig, positionRows: [], fillsByInst: {}, ledgerEntries: [], now,
    equityQueryOk: true, positionsQueryOk: true, fillsQueryOk: true,
  });
  ok('三路查询均成功且确无同向仓 → 放行', okGate.blocked === false, JSON.stringify(okGate));
  const allowAddFailed = checkExchangeSameSidePosition({
    signal: { ...sig, allowAdd: true }, positionRows: [], fillsByInst: {},
    ledgerEntries: [], now, equityQueryOk: false,
  });
  ok('马丁格尔 allowAdd → 仍按原规则放行', allowAddFailed.blocked === false);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
