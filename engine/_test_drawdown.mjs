// engine/_test_drawdown.mjs — 运行期回撤上限闸（maxDrawdownPct）回归
import { strict as assert } from 'node:assert';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const root = pathToFileURL(join(process.cwd(), 'engine') + '/').href;
const dir = join(tmpdir(), `drawdown-test-${process.pid}-${Date.now()}`);
const eventsPath = join(dir, 'events.jsonl');
const ledgerPath = join(dir, 'program_positions-test.json');

mkdirSync(dir, { recursive: true });
const {
  evaluateDrawdown, unrealizedPnlOf, realizedPnlFromEvents, readDrawdownState,
  writeDrawdownState, drawdownStatePath,
} = await import(`${root}drawdown.js`);
const { LOGGABLE_EVENTS } = await import(`${root}events.js`);

// [1] 纯判定：峰值推进、回撤计算、达上限熔断
{
  const r1 = evaluateDrawdown({ budgetUsd: 1000, maxDrawdownPct: 12, realizedPnlUsd: 200, unrealizedPnlUsd: 0 });
  ok('盈利后峰值抬升', r1.ok && r1.peakEquity === 1200 && r1.drawdownPct === 0, JSON.stringify(r1));
  const r2 = evaluateDrawdown({ budgetUsd: 1000, maxDrawdownPct: 12, realizedPnlUsd: -50, unrealizedPnlUsd: 0, state: r1.state });
  ok('回撤按峰值 1200 算 = 20.83%', r2.ok && Math.abs(r2.drawdownPct - 20.8333) < 0.01 && r2.tripped, JSON.stringify(r2));
  const r3 = evaluateDrawdown({ budgetUsd: 1000, maxDrawdownPct: 12, realizedPnlUsd: -130, unrealizedPnlUsd: 0, state: r1.state });
  ok('回撤达到 12% 触发熔断', r3.ok && r3.tripped && /回撤熔断|fail-closed/.test(r3.reason), JSON.stringify(r3));
  const r4 = evaluateDrawdown({ budgetUsd: 1000, maxDrawdownPct: 12, realizedPnlUsd: 90, unrealizedPnlUsd: 0, state: r1.state });
  ok('未达上限不熔断（1200→1090，回撤 9.17%）', r4.ok && !r4.tripped && Math.abs(r4.drawdownPct - 9.1667) < 0.01, JSON.stringify(r4));
}

// [2] fail-closed：budget / limit / realized 非法都不放行
{
  ok('budgetUsd 缺失 fail-closed', evaluateDrawdown({ budgetUsd: null, maxDrawdownPct: 12, realizedPnlUsd: 0 }).ok === false);
  ok('maxDrawdownPct 非法 fail-closed', evaluateDrawdown({ budgetUsd: 1000, maxDrawdownPct: '待补充', realizedPnlUsd: 0 }).ok === false);
  ok('已落袋盈亏非数 fail-closed', evaluateDrawdown({ budgetUsd: 1000, maxDrawdownPct: 12, realizedPnlUsd: null }).ok === false);
  ok('事件白名单含 drawdown_tripped / drawdown_unavailable', LOGGABLE_EVENTS.has('drawdown_tripped') && LOGGABLE_EVENTS.has('drawdown_unavailable'));
}

// [3] 已落袋盈亏增量累计（不重复计）
{
  const rows = [
    { ts: '2027-01-01T10:00:00+08:00', type: 'partial_taken', posSide: 'long', profitPct: 5, markPx: 100, closedSz: 10 },
    { ts: '2027-01-01T11:00:00+08:00', type: 'position_closed', posSide: 'short', pnlPct: -3, closePx: 90, sz: 5 },
  ];
  const a = realizedPnlFromEvents(rows.map((r) => ({ ...r, ctVal: 1 })), {});
  // partial: 100*10/1.05 * 0.05 ≈ 47.619；short close: 90/(1+(-1)*(-0.03))=90/1.03≈87.378, notional≈436.89, pnl≈-13.107
  ok('部分止盈+平仓盈亏估算正确', a.count === 2 && Math.abs(a.pnlUsd - (47.619 - 13.107)) < 0.05, JSON.stringify(a));
  const b = realizedPnlFromEvents([...rows.map((r) => ({ ...r, ctVal: 1 })), { ...rows[0], ctVal: 1 }], { realizedPnlUsd: a.pnlUsd, realizedEventTs: a.lastTs });
  ok('游标之后重复事件不重复计', b.count === 0 && Math.abs(b.pnlUsd - a.pnlUsd) < 1e-9, JSON.stringify(b));
}

// [4] 浮盈估算（按方向，缺数据标 partial）
{
  const entries = [{ instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 2, notional: 100000 }];
  const rows = [{ instId: 'BTC-USDT-SWAP', avgPx: 50000, markPx: 51000, pos: 2 }];
  const u = unrealizedPnlOf(entries, rows);
  ok('多头浮盈 = 2% × 100000 = 2000', Math.abs(u.pnlUsd - 2000) < 1e-6 && !u.partial, JSON.stringify(u));
  const u2 = unrealizedPnlOf([{ instId: 'BTC-USDT-SWAP', posSide: 'short', sz: 2, notional: 100000 }], rows);
  ok('空头同价浮亏 = -2000', Math.abs(u2.pnlUsd + 2000) < 1e-6, JSON.stringify(u2));
  const u3 = unrealizedPnlOf(entries, []);
  ok('缺持仓行标记 partial 且不编造盈亏', u3.pnlUsd === 0 && u3.partial, JSON.stringify(u3));
}

// [4.5] 缺 ctVal 时绝不默认按 1 放大（真实 BTC/ETH 合约 0.01 / 0.1）
{
  const row = { ts: '2027-01-02T12:00:00+08:00', type: 'partial_taken', instId: 'BTC-USDT-SWAP', posSide: 'long', profitPct: 5, markPx: 50000, closedSz: 1 };
  const r = realizedPnlFromEvents([row], {});
  ok('缺 ctVal 且无 config 时跳过并标 partial（不按 1 放大）', r.count === 0 && r.partial && r.pnlUsd === 0, JSON.stringify(r));
  const r2 = realizedPnlFromEvents([{ ...row, ctVal: 0.01 }], {});
  ok('显式 ctVal=0.01 按真实合约倍率计算 ≈ 23.81', Math.abs(r2.pnlUsd - 23.8095) < 0.05, JSON.stringify(r2));
  const u = unrealizedPnlOf([{ instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 1, notional: 500 }], [{ instId: 'BTC-USDT-SWAP', avgPx: 50000, markPx: 51000, pos: 1, ctVal: 0.01 }]);
  ok('浮盈按 ctVal=0.01 计算 = 10 USDT', Math.abs(u.pnlUsd - 10) < 1e-6 && !u.partial, JSON.stringify(u));
}

// [5] 状态路径隔离 + 损坏 fail-closed
{
  const cfg = { engine: { programLedger: ledgerPath } };
  const p = drawdownStatePath(cfg);
  ok('状态文件按盘隔离', p === join(dir, 'drawdown-state-test.json'), p);
  writeDrawdownState(cfg, { peakEquity: 1500, realizedPnlUsd: 200 });
  ok('状态落盘可读', readDrawdownState(cfg).peakEquity === 1500);
  writeFileSync(p, '{bad json', 'utf8');
  ok('状态损坏标 readFailed（不清零峰值）', !!readDrawdownState(cfg).readFailed);
  rmSync(p, { force: true });
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
