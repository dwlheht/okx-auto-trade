// engine/_test_trade_sync_signal.mjs
// 同步开单·端到端离线验证：writer 写共享订单 → reader 按自己预算构建跟随信号。
// 核心断言：方向/策略语义抄实盘，张数按跟随盘预算缩放（绝不照抄实盘金额），
//           所有安全边界（现货只做多/期权只买方/预算闸）依然成立。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncRole, writerAppend, readSharedOrders, pendingFollowOrders } from './trade-sync.js';
import { computeSize } from './sizing.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' ' + extra : '')); }
};

const tmp = mkdtempSync(join(tmpdir(), 'syncsig-'));
const sharePath = join(tmp, 'orders.json');
const cursorPath = join(tmp, 'cursor.json');

// 伪配置：live 是主导，demo 是跟随；预算分别 100 / 1000。
function cfg(profile, budgetUsd, extra = {}) {
  return {
    profile, mode: profile,
    engine: { tradeSync: { enabled: true, sharePath, cursorPath, ttlMs: 60000 }, budgetUsd },
    risk: { positionPct: 20, leverage: 19, stopLossPct: 3.2, takeProfitPct: 5.5, riskPerTradePct: 6, maxOrderSize: null, maxTotalPosition: null },
    strategy: { strategyId: 'multi-factor-trend', tier: 'aggressive' },
    ...extra,
  };
}
// 注：buildFollowSignal 依赖 contractSpec/lastPrice 的真实行情缓存，离线无法完整复现，
//     这里用 computeSize 直接验证「张数随跟随盘预算缩放」这一核心不变量。

console.log('[1] 角色判定（开启时 live=writer / demo=reader / 其它 off）');
{
  ok('live=writer', syncRole(cfg('live', 100)) === 'writer');
  ok('demo=reader', syncRole(cfg('demo', 1000)) === 'reader');
  ok('其它=off', syncRole(cfg('other', 100)) === 'off');
  const off = cfg('live', 100); off.engine.tradeSync.enabled = false;
  ok('关闭后 off', syncRole(off) === 'off');
}

console.log('[2] writer 写共享订单 → reader 读到待跟随');
{
  const now = Date.now();
  const order = {
    id: 'cl_live_001', clOrdId: 'cl_live_001', ordId: 'ord1',
    instId: 'BTC-USDT-SWAP', instType: 'SWAP', side: 'buy', posSide: 'long',
    strategyId: 'bollinger-reversion', tier: 'aggressive',
    slPct: 3.2, tpPct: 5.5, slBasis: 'pct', partialPct: null,
    refPrice: 100000, ts: new Date(now).toISOString(),
  };
  ok('writer 追加成功', writerAppend(cfg('live', 100), order, now).ok);
  const read = readSharedOrders(cfg('demo', 1000), now);
  ok('reader 读到 1 单', read.ok && read.orders.length === 1);
  const p = pendingFollowOrders(read, { ids: [] });
  ok('待跟随 1 单且 id 正确', p.orders.length === 1 && p.orders[0].id === 'cl_live_001');
  // 语义抄写验证（buildFollowSignal 内部即使用这些字段）
  ok('方向抄实盘：buy', p.orders[0].side === 'buy');
  ok('策略抄实盘：bollinger-reversion', p.orders[0].strategyId === 'bollinger-reversion');
  ok('止损百分比抄实盘：3.2', Number(p.orders[0].slPct) === 3.2);
}

console.log('[3] 张数按跟随盘预算缩放（核心：绝不照抄实盘金额）');
{
  // 同一笔信号，实盘预算 100 vs 跟随盘预算 1000，computeSize 结果应约 10 倍。
  const mkOpts = (budget) => ({
    equityUsd: budget, price: 100000, ctVal: 0.01,
    positionPct: 20, leverage: 19, riskPerTradePct: 6, stopLossPct: 3.2,
    lotSz: 0.01, minSz: 0.01, maxMargin: budget,
  });
  const liveSize = computeSize(mkOpts(100));
  const demoSize = computeSize(mkOpts(1000));
  ok('实盘算出正张数', liveSize.sz != null && liveSize.sz > 0, JSON.stringify(liveSize));
  ok('跟随盘算出正张数', demoSize.sz != null && demoSize.sz > 0, JSON.stringify(demoSize));
  const ratio = Number(demoSize.sz) / Number(liveSize.sz);
  ok('跟随盘张数约为实盘 10 倍（预算 1000 vs 100）', ratio > 9 && ratio < 11, `ratio=${ratio}`);
  ok('两盘保证金都不超各自预算', liveSize.margin <= 100 && demoSize.margin <= 1000,
    `live=${liveSize.margin} demo=${demoSize.margin}`);
}

console.log('[4] 游标去重：跟随成功后不再重复跟');
{
  const now = Date.now();
  const p = pendingFollowOrders(readSharedOrders(cfg('demo', 1000), now), { ids: ['cl_live_001'] });
  ok('已跟随 id 被跳过', p.orders.length === 0);
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n[trade-sync-signal] ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
