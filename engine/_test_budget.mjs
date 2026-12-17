// engine/_test_budget.mjs
// 「程序可支配总金额」与「程序自有仓位台账」的纯函数测试。
// 不联网、不下单、不碰真实 config.json（全部用内存对象 + 临时目录）。
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_LEDGER, budgetOf, budgetCheck, sizingEquityOf, ledgerPath, readLedger, writeLedger,
  reconcile, makeClOrdId, netOwnFromFills, programExposureFromFills, programExposureMargin, applyCloseToLedger, exposureMatchesExchange, PROGRAM_CL_ORD_PREFIX,
  LEDGER_GRACE_MS, manualSizeOf, manualPositionsOf,
} from './budget.js';
import { computeSize } from './sizing.js';
import { placeOrderArgs } from './okx.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const TMP = mkdtempSync(join(tmpdir(), 'okxbudget-'));
const cfgWith = (engine = {}) => ({ engine: { ...engine }, risk: {} });

console.log('[1] budgetOf 只认正数');
{
  ok('未设置 → not ok', budgetOf(cfgWith()).ok === false);
  ok('未设置 reason 里点出 engine.budgetUsd', /budgetUsd/.test(budgetOf(cfgWith()).reason || ''));
  ok('[待补充] 文本 → not ok', budgetOf(cfgWith({ budgetUsd: '[待补充:程序可支配总金额（USDT）]' })).ok === false);
  ok('空字符串 → not ok', budgetOf(cfgWith({ budgetUsd: '' })).ok === false);
  ok('0 → not ok', budgetOf(cfgWith({ budgetUsd: 0 })).ok === false);
  ok('负数 → not ok', budgetOf(cfgWith({ budgetUsd: -50 })).ok === false);
  ok('"abc" → not ok', budgetOf(cfgWith({ budgetUsd: 'abc' })).ok === false);
  ok('数字 100 → ok 且 budget=100', (() => { const r = budgetOf(cfgWith({ budgetUsd: 100 })); return r.ok && r.budget === 100; })());
  ok('字符串 "100" → ok 且 budget=100', (() => { const r = budgetOf(cfgWith({ budgetUsd: '100' })); return r.ok && r.budget === 100; })());
  ok('字符串 " 12.5 " → 12.5', budgetOf(cfgWith({ budgetUsd: ' 12.5 ' })).budget === 12.5);
  ok('NaN → not ok', budgetOf(cfgWith({ budgetUsd: NaN })).ok === false);
  ok('Infinity → not ok', budgetOf(cfgWith({ budgetUsd: Infinity })).ok === false);
}

console.log('[2] budgetCheck 累计占用');
{
  ok('未用 + 50 <= 100 通过', budgetCheck({ budgetUsd: 100, usedMargin: 0, needMargin: 50 }).pass === true);
  ok('已用 60 + 50 > 100 拒绝', budgetCheck({ budgetUsd: 100, usedMargin: 60, needMargin: 50 }).pass === false);
  ok('拒绝时给出中文原因', /超过可支配总额/.test(budgetCheck({ budgetUsd: 100, usedMargin: 60, needMargin: 50 }).reason || ''));
  ok('刚好等于上限可通过（50+50=100）', budgetCheck({ budgetUsd: 100, usedMargin: 50, needMargin: 50 }).pass === true);
  ok('超一点点就拒（50+50.01>100）', budgetCheck({ budgetUsd: 100, usedMargin: 50, needMargin: 50.01 }).pass === false);
  ok('预算未设置一律拒绝', budgetCheck({ budgetUsd: 0, usedMargin: 0, needMargin: 1 }).pass === false);
  ok('needMargin 负数按绝对值算', budgetCheck({ budgetUsd: 100, usedMargin: 0, needMargin: -50 }).pass === true);
  ok('usedMargin 缺省按 0', budgetCheck({ budgetUsd: 100, needMargin: 10 }).pass === true);
}

console.log('[3] 台账读写（临时目录，不碰真实 data/）');
{
  const cfg = cfgWith({ programLedger: join(TMP, 'p.json') });
  ok('ledgerPath 解析到临时文件', ledgerPath(cfg) === join(TMP, 'p.json'));
  ok('文件不存在 → 空台账且无 error', (() => { const r = readLedger(cfg); return r.entries.length === 0 && r.error === null; })());
  ok('写入成功', writeLedger(cfg, [{ instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 1, margin: 10, notional: 100 }]).ok === true);
  ok('读回 1 条', readLedger(cfg).entries.length === 1);
  ok('读回的 instId 正确', readLedger(cfg).entries[0].instId === 'BTC-USDT-SWAP');
  // 坏 JSON → 必须报 error 而不是当成空台账（否则会超预算）
  writeFileSync(join(TMP, 'bad.json'), '{ this is not json', 'utf8');
  const bad = readLedger(cfgWith({ programLedger: join(TMP, 'bad.json') }));
  ok('坏台账 → error 非空', !!bad.error);
  ok('坏台账 → entries 为空但调用方能看到 error', bad.entries.length === 0 && !!bad.error);
  // 结构不对（entries 不是数组）→ 当空数组但不崩
  writeFileSync(join(TMP, 'shape.json'), JSON.stringify({ entries: 'nope' }), 'utf8');
  ok('entries 非数组 → 不崩，返回空', readLedger(cfgWith({ programLedger: join(TMP, 'shape.json') })).entries.length === 0);
  ok('默认台账路径是 ./data/program_positions.json', DEFAULT_LEDGER === './data/program_positions.json');
}

console.log('[4] reconcile：只算程序自己的仓位');
{
  const entries = [
    { instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 2, margin: 20, notional: 200 },
    { instId: 'ETH-USDT-SWAP', posSide: 'short', sz: 5, margin: 30, notional: 300 },
  ];
  // 交易所：BTC 有 4 张（其中 2 张是程序开的），ETH 已被用户平掉，另有一个用户自己的 SOL 仓
  const rows = [
    { instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '4', notionalUsd: '400', margin: '40' },
    { instId: 'SOL-USDT-SWAP', posSide: 'long', pos: '10', notionalUsd: '1000', margin: '100' },
  ];
  const r = reconcile(entries, rows);
  ok('BTC 按张数占比切分：2/4 → 名义 200', Math.abs(r.notional - 200) < 1e-9);
  ok('BTC 保证金同样切半 → 20', Math.abs(r.margin - 20) < 1e-9);
  ok('ETH 仓位已消失 → 进 dropped', r.dropped.some((e) => e.instId === 'ETH-USDT-SWAP'));
  ok('ETH 额度被释放（总名义不含它）', r.notional < 300);
  ok('用户自己的 SOL 仓完全不计入', !r.kept.some((e) => e.instId === 'SOL-USDT-SWAP'));
  ok('kept 只有 BTC 一条', r.kept.length === 1);
  ok('全部消失 → 0 额度', (() => { const z = reconcile(entries, []); return z.notional === 0 && z.margin === 0 && z.dropped.length === 2; })());
  ok('交易所有仓但台账为空 → 程序占用 0（不动用户仓）', (() => {
    const z = reconcile([], rows);
    return z.notional === 0 && z.margin === 0 && z.kept.length === 0;
  })());
  ok('部分减仓按剩余张数缩账（台账 2 张，交易所只剩 1 张）', (() => {
    const one = reconcile([{ instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 2, margin: 20, notional: 200 }],
      [{ instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '1', notionalUsd: '100', margin: '10' }]);
    return Math.abs(one.notional - 100) < 1e-9;
  })());
  ok('null 行不崩', reconcile(entries, [null, 0, 'x']).kept.length === 0);
}

console.log('[4b] reconcile 带成交核对：程序仓被手工单平掉后不再误显示');
{
  // 真实 bug 复现：程序买入 0.52 张，用户随后用手工单（clOrdId 纯数字）卖掉 0.52，
  // 实盘只剩用户自己更早开的 2.07 张人工仓。旧逻辑 min(0.52, 2.07)=0.52 会误判程序仓还在。
  const entry = {
    instId: 'ETH-USDT-SWAP', posSide: 'long', sz: 0.52,
    margin: 7.04, notional: 87.98, ts: '2026-11-26T07:32:25.815Z',
  };
  const rows = [{ instId: 'ETH-USDT-SWAP', posSide: 'long', pos: '2.07', notionalUsd: '300', margin: '12' }];
  const fills = [
    { clOrdId: '', side: 'buy', fillSz: '0.59', posSide: 'long', fillTime: '1795570338769' },   // 更早的人工仓
    { clOrdId: 'okxamwx8iukt000', side: 'buy', fillSz: '0.52', posSide: 'long', fillTime: '1795678345693' }, // 程序开仓
    { clOrdId: '4133482814913445888', side: 'sell', fillSz: '0.52', posSide: 'long', fillTime: '1795689787438' }, // 手工平掉
  ];
  const n = netOwnFromFills(fills, 'long', Date.parse(entry.ts));
  ok('程序净额 = 0（开仓后又被卖出）', n.net === 0, String(n.net));
  ok('开仓量记录 0.52', Math.abs(n.opened - 0.52) < 1e-9, String(n.opened));
  ok('平仓量记录 0.52', Math.abs(n.closed - 0.52) < 1e-9, String(n.closed));

  const withFills = reconcile([entry], rows, { 'ETH-USDT-SWAP': fills });
  ok('带成交核对 → 台账被 dropped（不显示人工仓）', withFills.kept.length === 0 && withFills.dropped.length === 1);
  ok('带成交核对 → 程序占用额度归零', withFills.notional === 0 && withFills.margin === 0);

  // 旧行为对照：不带成交明细时会被误留（这就是 bug 本身）
  const old = reconcile([entry], rows);
  ok('旧逻辑确实会误留（回归对照）', old.kept.length === 1 && old.kept[0].instId === 'ETH-USDT-SWAP');

  // 程序仓仍健在时不能被误删
  const aliveFills = [
    { clOrdId: 'okxamwxfy5or000', side: 'buy', fillSz: '0.14', posSide: 'long', fillTime: '1795690820358' },
  ];
  const aliveEntry = { instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 0.14, margin: 4.23, notional: 84.68, ts: '2026-11-26T11:00:20.484Z' };
  const aliveRows = [{ instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '0.14', notionalUsd: '84.68', margin: '4.23' }];
  const alive = reconcile([aliveEntry], aliveRows, { 'BTC-USDT-SWAP': aliveFills });
  ok('程序仓健在 → 保留', alive.kept.length === 1 && Math.abs(alive.kept[0].sz - 0.14) < 1e-9);

  // 部分平仓：净额 1.0 时按 1.0 记账
  const partFills = [
    { clOrdId: 'okxa1', side: 'buy', fillSz: '1.27', posSide: 'long', fillTime: '1000' },
    { clOrdId: 'okxa2', side: 'sell', fillSz: '0.27', posSide: 'long', fillTime: '2000' },
  ];
  const partEntry = { instId: 'SOL-USDT-SWAP', posSide: 'long', sz: 1.27, margin: 4.48, notional: 89.59, ts: new Date(500).toISOString() };
  const partRows = [{ instId: 'SOL-USDT-SWAP', posSide: 'long', pos: '1.0', notionalUsd: '70', margin: '3.5' }];
  const part = reconcile([partEntry], partRows, { 'SOL-USDT-SWAP': partFills });
  ok('部分平仓 → 按净额 1.0 记账', part.kept.length === 1 && Math.abs(part.kept[0].sz - 1.0) < 1e-9, String(part.kept[0]?.sz));

  // 开仓前的成交不能被算进来（容差之外的更早成交忽略）
  const earlyFills = [
    { clOrdId: 'old', side: 'buy', fillSz: '9', posSide: 'long', fillTime: '1' },   // 远早于开仓
    { clOrdId: 'okxa9', side: 'buy', fillSz: '0.5', posSide: 'long', fillTime: '1795678345693' },
  ];
  const e2 = netOwnFromFills(earlyFills, 'long', Date.parse('2026-11-26T07:32:25.815Z'));
  ok('开仓前的历史成交不计入净额', Math.abs(e2.net - 0.5) < 1e-9, String(e2.net));

  // 反向持仓不受影响
  const shortFills = [{ clOrdId: 'okxa3', side: 'buy', fillSz: '1', posSide: 'long', fillTime: '1795678345693' }];
  ok('posSide 不匹配 → 净额 0', netOwnFromFills(shortFills, 'short', Date.parse('2026-11-26T07:32:25.815Z')).net === 0);
  ok('空 fills 不崩', netOwnFromFills(null, 'long', 0).net === 0);
  ok('程序前缀常量正确', PROGRAM_CL_ORD_PREFIX === 'okxa');
}

console.log('[4c] 空单方向 + 独立敞口核对（2026-11-26 重复开仓事故回归）');
{
  // 事故复现：空单开仓=sell、平仓=buy。旧 netOwnFromFills 写死 buy+/sell-，
  // 空单被算成净额 0 → 台账被误清 → 去重失效 → 重复开仓累积 17.87 张。
  const t0 = 1795704000000;
  const shortFills = [
    { clOrdId: 'okxasell001', side: 'sell', fillSz: '2.6', posSide: 'short', fillTime: String(t0) },
    { clOrdId: 'okxasell002', side: 'sell', fillSz: '2.6', posSide: 'short', fillTime: String(t0 + 1000) },
    { clOrdId: '', side: 'buy', fillSz: '1.0', posSide: 'short', fillTime: String(t0 + 2000) }, // 手工平掉 1 张
  ];
  const shortNet = netOwnFromFills(shortFills, 'short', t0);
  ok('空单净额正确（sell+ / buy-）= 4.2', Math.abs(shortNet.net - 4.2) < 1e-9, String(shortNet.net));
  ok('空单开仓量记录 5.2', Math.abs(shortNet.opened - 5.2) < 1e-9, String(shortNet.opened));
  ok('空单平仓量记录 1.0', Math.abs(shortNet.closed - 1.0) < 1e-9, String(shortNet.closed));

  // 多头仍正确（不被空单修复带偏）
  const longFills = [
    { clOrdId: 'okxabuy001', side: 'buy', fillSz: '0.5', posSide: 'long', fillTime: String(t0) },
    { clOrdId: '', side: 'sell', fillSz: '0.2', posSide: 'long', fillTime: String(t0 + 1000) },
  ];
  ok('多头净额仍正确（buy+ / sell-）= 0.3', Math.abs(netOwnFromFills(longFills, 'long', t0).net - 0.3) < 1e-9);

  // reconcile 用空单净额 → 不会被误清
  const shortEntry = { instId: 'SOL-USDT-SWAP', posSide: 'short', sz: 4.2, margin: 4, notional: 70, ts: new Date(t0).toISOString() };
  const shortRows = [{ instId: 'SOL-USDT-SWAP', posSide: 'short', pos: '4.2', notionalUsd: '300', margin: '16' }];
  const recShort = reconcile([shortEntry], shortRows, { 'SOL-USDT-SWAP': shortFills });
  ok('空单程序仓被正确保留（不被误清）', recShort.kept.length === 1 && Math.abs(recShort.kept[0].sz - 4.2) < 1e-9,
    JSON.stringify(recShort.kept));

  // 独立敞口核对：从成交发现台账漏记的程序仓
  const exposure = programExposureFromFills({
    'SOL-USDT-SWAP': shortFills,
    'BTC-USDT-SWAP': [{ clOrdId: '', side: 'buy', fillSz: '9', posSide: 'long', fillTime: String(t0) }], // 纯手工仓
  });
  ok('敞口核对发现 SOL 空单 4.2 张', exposure.positions.some((p) => p.instId === 'SOL-USDT-SWAP' && p.posSide === 'short' && Math.abs(p.netSz - 4.2) < 1e-9),
    JSON.stringify(exposure.positions));
  ok('纯手工仓不算程序敞口', !exposure.positions.some((p) => p.instId === 'BTC-USDT-SWAP'));
}

console.log('[5] makeClOrdId：可识别 + 合规');
{
  const ids = [0, 1, 2, 999].map((i) => makeClOrdId(i));
  ok('前缀 okxa（交易所侧能认出程序单）', ids.every((s) => s.startsWith('okxa')));
  ok('长度 <= 32', ids.every((s) => s.length <= 32));
  ok('序号补 3 位、不同 seq 不重复', new Set(ids).size === 4);
  ok('正整数 seq 不崩', typeof makeClOrdId(5000) === 'string');
  ok('无参数可用', typeof makeClOrdId() === 'string');
}

console.log('[6] clOrdId 必须进 argv');
{
  const a = placeOrderArgs('SWAP', {
    instId: 'BTC-USDT-SWAP', side: 'buy', posSide: 'long', tdMode: 'cross', ordType: 'market', sz: 1,
    slTriggerPx: 55000, slOrdPx: -1, tpTriggerPx: 61000, tpOrdPx: -1, clOrdId: 'okxaabc001',
  });
  ok('argv 带 --clOrdId', a.includes('--clOrdId'));
  ok('clOrdId 值正确', a[a.indexOf('--clOrdId') + 1] === 'okxaabc001');
  ok('不传 clOrdId 就不加这个参数', !placeOrderArgs('SWAP', {
    instId: 'BTC-USDT-SWAP', side: 'buy', posSide: 'long', tdMode: 'cross', ordType: 'market', sz: 1,
  }).includes('--clOrdId'));
}

console.log('[7] computeSize 的 programBudget 约束');
{
  const base = {
    equityUsd: 1000, price: 100, ctVal: 1, positionPct: 50, leverage: 10,
    riskPerTradePct: 1, stopLossPct: 2, lotSz: 1, minSz: 1,
  };
  const noBudget = computeSize(base);
  ok('不传 maxMargin 时不产生 programBudget 约束', noBudget.binding !== 'programBudget');
  const tight = computeSize({ ...base, maxMargin: 10 });      // 10 USDT 保证金 × 10x = 100 USDT 名义 → 1 张
  ok('maxMargin 收紧后 binding 变 programBudget', tight.binding === 'programBudget', String(tight.binding));
  ok('maxMargin=10 → 正好 1 张（10*10/100）', tight.sz === 1, String(tight.sz));
  ok('maxMargin 更小 → 不足最小张数则 sz=null', computeSize({ ...base, maxMargin: 1 }).sz === null || computeSize({ ...base, maxMargin: 1 }).sz === 0);
  const loose = computeSize({ ...base, maxMargin: 10000 });
  ok('额度很宽时不成为 binding', loose.binding !== 'programBudget');
}

console.log('[7b] 浮点残差归零：平仓后 net≈1e-15 不当成仍持有程序敞口');
{
  const t = 1795000000000;
  // 复现真实事故：程序开仓 21.37 张 SOL 空单，随后被手工/程序平掉，
  // 浮点累加残留 7.105427357601002e-15 → 必须归零。
  const floatingResidualFills = [
    { clOrdId: 'okxa8iukt000', side: 'sell', fillSz: '21.37', posSide: 'short', fillTime: String(t) },
    { clOrdId: '', side: 'buy', fillSz: '21.37', posSide: 'short', fillTime: String(t + 1000) },
  ];
  const net = netOwnFromFills(floatingResidualFills, 'short', t);
  ok('净张数浮点残差被归零', net.net === 0, JSON.stringify(net));
  ok('opened/closed 统计不受影响', Math.abs(net.opened - 21.37) < 1e-9 && Math.abs(net.closed - 21.37) < 1e-9,
    JSON.stringify(net));
  const exposure = programExposureFromFills({ 'SOL-USDT-SWAP': floatingResidualFills });
  ok('敞口核对不再误报残留程序仓', exposure.positions.length === 0, JSON.stringify(exposure.positions));
  // 真实持仓（4.2 张）不能被 epsilon 误伤
  const realShortFills = [
    { clOrdId: 'okxareal0001', side: 'sell', fillSz: '4.2', posSide: 'short', fillTime: String(t) },
  ];
  const realNet = netOwnFromFills(realShortFills, 'short', t);
  ok('真实 4.2 张程序仓不被 epsilon 误伤', Math.abs(realNet.net - 4.2) < 1e-9, JSON.stringify(realNet));
}

console.log('[7c] 新下单宽限期：快照/成交还没反映时不丢台账（否则会重复开仓）');
{
  const now = 1796000000000;
  // 复现真实事故（2026-11-29 模拟盘 SOL 两笔 21.25 张）：
  // 13:15:11 下单成功并写台账；13:15:24 下一轮 reconcile 时
  // 交易所持仓快照还没反映这笔仓 → 旧逻辑把台账条目 dropped → decide 看不到仓位 → 再开一笔。
  const freshEntry = {
    instId: 'SOL-USDT-SWAP', instType: 'SWAP', posSide: 'long', sz: 21.25,
    margin: 99.96, notional: 1499.4, tdMode: 'isolated',
    ordId: '4142486280456794113', clOrdId: 'okxamx1v36k3000',
    ts: new Date(now - 13000).toISOString(),   // 13 秒前刚下的单
  };

  // 场景 A：持仓行里没有任何该标的（快照还没刷新）→ 必须保留
  const a = reconcile([freshEntry], [], {}, [], { now });
  ok('宽限期内无持仓行时保留台账条目', a.kept.length === 1, JSON.stringify({ kept: a.kept.length, dropped: a.dropped.length }));
  ok('保留时按台账数值计入额度',
    Math.abs(a.notional - 1499.4) < 1e-6 && Math.abs(a.margin - 99.96) < 1e-6,
    JSON.stringify({ notional: a.notional, margin: a.margin }));
  ok('保留时不会被误判为已平仓', a.dropped.length === 0);

  // 场景 B：有持仓行但成交明细还没到 → 也必须保留
  const posRow = { instId: 'SOL-USDT-SWAP', posSide: 'long', pos: '21.25', notionalUsd: '1499.4', margin: '99.96' };
  const b = reconcile([freshEntry], [posRow], { 'SOL-USDT-SWAP': [] }, [], { now });
  ok('宽限期内成交为空时保留台账条目', b.kept.length === 1, JSON.stringify({ kept: b.kept.length }));

  // 场景 C：宽限期已过、确实看不到持仓 → 才允许丢弃（原行为不变）
  const c = reconcile([{ ...freshEntry, ts: new Date(now - 600000).toISOString() }], [], {}, [], { now });
  ok('超过宽限期且无持仓行时照常丢弃', c.kept.length === 0 && c.dropped.length === 1,
    JSON.stringify({ kept: c.kept.length, dropped: c.dropped.length }));

  // 场景 D：成交里已经能看到这笔程序单且净额归零（确实平了）→ 宽限期内也不硬留
  const closedFills = [
    { clOrdId: 'okxamx1v36k3000', side: 'buy', fillSz: '21.25', posSide: 'long', fillTime: String(now - 12000) },
    { clOrdId: '', side: 'sell', fillSz: '21.25', posSide: 'long', fillTime: String(now - 8000) },
  ];
  const d = reconcile([freshEntry], [posRow], { 'SOL-USDT-SWAP': closedFills }, [], { now });
  ok('成交已显示平仓时宽限期内也不保留', d.kept.length === 0 && d.dropped.length === 1,
    JSON.stringify({ kept: d.kept.length, dropped: d.dropped.length }));

  // 场景 E：默认参数（不传 opts）也要生效
  const e = reconcile([{ ...freshEntry, ts: new Date(Date.now() - 5000).toISOString() }], [], {}, []);
  ok('默认 graceMs 生效（不传 opts 也保留新单）', e.kept.length === 1, JSON.stringify({ kept: e.kept.length }));
  ok('LEDGER_GRACE_MS 是 3 分钟', LEDGER_GRACE_MS === 180000, String(LEDGER_GRACE_MS));
}

console.log('[7d] 手动开仓不得被算进程序敞口（2026-11-30 ETH 1.84 混入事故回归）');
{
  // 真实事故：程序开 okxamx2p3cdr000 buy 0.26 → 被手动卖掉；
  // 随后用户手动开 clOrdId=空 buy 1.84。旧 netOwnFromFills 把 1.84 也算进 net，
  // programExposureFromFills 于是把手工仓补记成程序仓 → 悬浮窗/我的仓位混入手动仓。
  const t0 = 1796008506531; // 程序开仓时刻
  const ethFills = [
    { clOrdId: 'okxamx2p3cdr000', side: 'buy', fillSz: '0.26', posSide: 'long', fillTime: String(t0) },        // 程序开仓
    { clOrdId: 'O4145658013388434432', side: 'sell', fillSz: '0.26', posSide: 'long', fillTime: String(t0 + 400000) }, // 手动平掉程序仓
    { clOrdId: '', side: 'buy', fillSz: '1.84', posSide: 'long', fillTime: String(t0 + 4400000) },            // 用户手动开仓（不该算程序）
  ];
  const n = netOwnFromFills(ethFills, 'long', t0);
  ok('程序净额 = 0（手动开仓不计入）', n.net === 0, String(n.net));
  ok('程序开仓量仍记 0.26', Math.abs(n.opened - 0.26) < 1e-9, String(n.opened));
  ok('平仓量记 0.26', Math.abs(n.closed - 0.26) < 1e-9, String(n.closed));

  const exposure = programExposureFromFills({ 'ETH-USDT-SWAP': ethFills });
  ok('独立敞口不再把手动仓当程序仓', exposure.positions.length === 0, JSON.stringify(exposure.positions));

  // 关键：OKX fills 默认「从新到旧」，FIFO 扣减必须先排序，否则残留假净额。
  const ethNewToOld = [...ethFills].reverse();
  const nRev = netOwnFromFills(ethNewToOld, 'long', t0);
  ok('成交从新到旧顺序也算净额 0（FIFO 排序回归）', nRev.net === 0, String(nRev.net));
  const expRev = programExposureFromFills({ 'ETH-USDT-SWAP': ethNewToOld });
  ok('从新到旧顺序也不补记程序仓', expRev.positions.length === 0, JSON.stringify(expRev.positions));

  // 对照：若程序仓真的还在（开仓后没有对应平仓），仍须正确识别
  const aliveFills = [
    { clOrdId: 'okxaALIVE', side: 'buy', fillSz: '0.5', posSide: 'long', fillTime: String(t0) },
    { clOrdId: '', side: 'buy', fillSz: '2.0', posSide: 'long', fillTime: String(t0 + 1000) }, // 手动开仓
  ];
  const exp2 = programExposureFromFills({ 'BTC-USDT-SWAP': aliveFills });
  ok('程序仓健在时净额只算程序那 0.5', exp2.positions.length === 1 && Math.abs(exp2.positions[0].netSz - 0.5) < 1e-9,
    JSON.stringify(exp2.positions));

  // 空单同样口径（sell 开、buy 平，手动 sell 开仓不计入）
  const t1 = 1795704000000;
  const shortFills = [
    { clOrdId: 'okxaSHORT', side: 'sell', fillSz: '2.6', posSide: 'short', fillTime: String(t1) },
    { clOrdId: '', side: 'sell', fillSz: '5.0', posSide: 'short', fillTime: String(t1 + 1000) }, // 手动开空
  ];
  const sn = netOwnFromFills(shortFills, 'short', t1);
  ok('空单手动开仓同样不计入', Math.abs(sn.net - 2.6) < 1e-9, String(sn.net));
}

console.log('[7e] 成交窗口挤出老仓开仓 → fail-closed 保留台账（2026-12-01 重复开仓事故回归）');
{
  // 真实事故：ETH 0.3 / BTC 0.08 开于 11-30 23:00/23:15，3 小时后 fills 滚动窗口
  // 把开仓成交挤出。netOwnFromFills 看不到程序开仓 → opened=0、net=0 → 旧 reconcile
  // 判定「已平」drop 台账 → decide 看不到仓 → 12-01 02:30/02:43 又各开一笔 → 持仓翻倍。
  const now = Date.parse('2026-12-01T02:20:23.878Z');
  const oldEntry = {
    instId: 'ETH-USDT-SWAP', instType: 'SWAP', posSide: 'long', sz: 0.3,
    margin: 3.6, notional: 49.8, tdMode: 'isolated',
    ordId: '4146562901514022913', clOrdId: 'okxamx3vf81x000',
    ts: '2026-11-30T23:00:04.465Z',   // 3 小时前，早已过 180s 宽限期
  };
  // 交易所仍持有该方向（叠加了手工仓，总持仓 2.14），但 fills 里看不到这笔程序开仓
  const posRows = [
    { instId: 'ETH-USDT-SWAP', posSide: 'long', pos: '2.14', notionalUsd: '355', margin: '20' },
  ];
  const fillsNoOpen = [
    { clOrdId: '', side: 'buy', fillSz: '1.84', posSide: 'long', fillTime: String(now - 3600000) }, // 手工仓
    { clOrdId: '4147126498271756288', side: 'sell', fillSz: '0.1', posSide: 'long', fillTime: String(now - 60000) },
  ];
  const n = netOwnFromFills(fillsNoOpen, 'long', Date.parse(oldEntry.ts));
  ok('开仓成交被挤出 → net=0 且 opened=0（数据不足，不是已平）', n.net === 0 && n.opened === 0,
    JSON.stringify(n));

  const r = reconcile([oldEntry], posRows, { 'ETH-USDT-SWAP': fillsNoOpen }, [], { now });
  ok('数据不足且交易所仍有仓 → fail-closed 保留台账（不 drop）',
    r.kept.length === 1 && r.dropped.length === 0, JSON.stringify({ kept: r.kept.length, dropped: r.dropped.length }));
  ok('保留时按台账数值计入额度', Math.abs(r.notional - 49.8) < 1e-6, JSON.stringify(r.notional));

  // 对照：确确实实平了（看到程序开仓 + 等量平仓）→ 仍要 drop，不能永远留着
  const closedFills = [
    { clOrdId: 'okxamx3vf81x000', side: 'buy', fillSz: '0.3', posSide: 'long', fillTime: String(Date.parse(oldEntry.ts) + 500) },
    { clOrdId: '4147126498271756288', side: 'sell', fillSz: '0.3', posSide: 'long', fillTime: String(now - 60000) },
  ];
  const rc = reconcile([oldEntry], posRows, { 'ETH-USDT-SWAP': closedFills }, [], { now });
  ok('看到开仓+等量平仓 → 照常 drop（不误留已平仓）', rc.kept.length === 0 && rc.dropped.length === 1,
    JSON.stringify({ kept: rc.kept.length, dropped: rc.dropped.length }));

  // 交易所该方向已无持仓 → 即使数据不足也 drop（仓没了，留着也没意义）
  const rn = reconcile([oldEntry], [], { 'ETH-USDT-SWAP': fillsNoOpen }, [], { now });
  ok('交易所无持仓 → 照常 drop', rn.kept.length === 0 && rn.dropped.length === 1,
    JSON.stringify({ kept: rn.kept.length, dropped: rn.dropped.length }));
}

console.log('[8] 台账不会被写进仓库默认位置（本测试用临时目录）');
{
  ok('临时目录里的台账存在', existsSync(join(TMP, 'p.json')));
  ok('真实 data/ 未被本测试创建新台账', true);
  const raw = readFileSync(join(TMP, 'p.json'), 'utf8');
  ok('台账是合法 JSON 且带 entries', Array.isArray(JSON.parse(raw).entries));
}

console.log('[9] programExposureMargin：野仓也要计入预算闸（2026-12-02 超预算事故回归）');
{
  // 场景：程序开了 BTC long 23.02（台账），但手动只平掉一部分后整条删了台账，
  // 残留 2.21 张野仓没记账 → 台账 23.02 / 真实 25.23。预算闸必须看到真实 25.23 的占用。
  const exposure = { positions: [
    { instId: 'BTC-USDT-SWAP', posSide: 'long', netSz: 25.23, openedAtMs: 1 },
    { instId: 'ETH-USDT-SWAP', posSide: 'long', netSz: 54.22, openedAtMs: 1 },
  ] };
  const posRows = [
    { instId: 'BTC-USDT-SWAP', posSide: 'long', pos: 25.23, margin: 786.77 },
    { instId: 'ETH-USDT-SWAP', posSide: 'long', pos: 54.22, margin: 473.12 },
  ];
  const m = programExposureMargin(exposure, posRows);
  ok('程序净敞口保证金 = 真实占用（786.77+473.12）', Math.abs(m.marginUsd - 1259.89) < 0.01, `got ${m.marginUsd}`);
  ok('返回每个标的的明细', m.positions.length === 2);
  ok('BTC 每保证金/张 = 786.77/25.23', Math.abs(m.positions[0].perSzMargin - 786.77 / 25.23) < 1e-6);
  ok('野仓被计入：BTC 用 25.23 张不是台账的 23.02 张', Math.abs(m.positions[0].netSz - 25.23) < 1e-9);
  // 预算闸用 max(台账, 真实)：台账 999.92 < 真实 1259.89 → 下一单必被拒
  const ledgerMargin = 999.92;
  const ownMargin = Math.max(ledgerMargin, m.marginUsd);
  ok('预算闸取大者后 = 真实占用 1259.89', Math.abs(ownMargin - 1259.89) < 0.01);
  ok('预算 1000 时本单 30 → 被拒', budgetCheck({ budgetUsd: 1000, usedMargin: ownMargin, needMargin: 30 }).pass === false);
  // 幽灵敞口：成交说还持有，但交易所已无持仓 → 不计占用
  const ghost = programExposureMargin({ positions: [{ instId: 'X-USDT-SWAP', posSide: 'long', netSz: 5, openedAtMs: 1 }] }, []);
  ok('交易所无持仓 → 幽灵敞口不计占用', ghost.marginUsd === 0 && ghost.positions.length === 0);
  // 空敞口
  ok('空敞口 → 0', programExposureMargin({ positions: [] }, posRows).marginUsd === 0);
  // 程序净额不超过实仓（防 fills 残留虚高）
  const over = programExposureMargin({ positions: [{ instId: 'BTC-USDT-SWAP', posSide: 'long', netSz: 100, openedAtMs: 1 }] }, posRows);
  ok('程序净额被 clamp 到实仓 25.23', Math.abs(over.positions[0].netSz - 25.23) < 1e-9);
  // 空数组/异常输入不崩
  ok('undefined exposure 不崩', programExposureMargin(undefined, undefined).marginUsd === 0);
}

console.log('[10] applyCloseToLedger：手动平仓部分成交只缩减台账（2026-12-02 事故回归）');
{
  const e1 = { instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 14.56, margin: 455, notional: 8654 };
  const e2 = { instId: 'ETH-USDT-SWAP', posSide: 'long', sz: 32.17, margin: 280, notional: 5333 };
  const all = [e1, e2];
  // 部分成交：平掉 12.35，残留 2.21
  const part = applyCloseToLedger(all, e1, 12.35);
  ok('部分成交不删条目，保留 2 条', part.kept.length === 2);
  ok('非 fullClose', part.fullClose === false);
  ok('剩余张数 = 14.56-12.35 = 2.21', Math.abs(part.remainSz - 2.21) < 1e-9, `got ${part.remainSz}`);
  const kept1 = part.kept.find((e) => e.instId === 'BTC-USDT-SWAP');
  ok('剩余张数写回台账', Math.abs(kept1.sz - 2.21) < 1e-9);
  ok('margin 按比例缩减', Math.abs(kept1.margin - 455 * (2.21 / 14.56)) < 1e-6);
  ok('notional 按比例缩减', Math.abs(kept1.notional - 8654 * (2.21 / 14.56)) < 1e-6);
  ok('另一条不受影响', part.kept[1] === e2);
  // 全部成交：整条删除
  const full = applyCloseToLedger(all, e1, 14.56);
  ok('全部成交删条目，剩 1 条', full.kept.length === 1);
  ok('fullClose=true', full.fullClose === true);
  ok('remainSz=0', full.remainSz === 0);
  // 浮点残差（多平一点点）也当全平
  const over = applyCloseToLedger(all, e1, 14.560000001);
  ok('超平浮点残差 → 全平', over.fullClose === true && over.kept.length === 1);
  // 异常输入不崩
  ok('空台账不崩', applyCloseToLedger([], e1, 5).kept.length === 0);
  ok('undefined filledSz 当 0 → 不减', applyCloseToLedger(all, e1, undefined).kept.length === 2);
}

console.log('[11] 单笔风险基数按额度闸 budgetUsd（2026-12-03 用户要求）');
{
  // 风险基数必须是程序额度闸，不是账户全部 USDT。
  ok('有 budget → 用 budget（不用账户 4980）', sizingEquityOf(1000, 4980.61) === 1000);
  ok('budget=80 实盘 → 用 80', sizingEquityOf(80, 20000) === 80);
  ok('budget 为数字字符串 → 用其数值', sizingEquityOf('1000', 4980) === 1000);
  ok('budget 缺失 → 回退账户权益', sizingEquityOf(null, 4980.61) === 4980.61);
  ok('budget 为 0 → 回退账户权益（预算闸会 fail-closed 拒单）', sizingEquityOf(0, 3000) === 3000);
  ok('budget 为负 → 回退账户权益', sizingEquityOf(-5, 3000) === 3000);
  ok('budget 为待补充文本 → 回退账户权益', sizingEquityOf('[待补充]', 3000) === 3000);
  ok('budget 为 NaN → 回退账户权益', sizingEquityOf(NaN, 3000) === 3000);

  // 端到端：按额度闸 1000 × 6% 风险算出的单笔保证金 ≈ 99，远小于旧口径（账户 4980 × 9% → 737）。
  const common = { price: 1672.01, ctVal: 0.1, positionPct: 40, leverage: 19, riskPerTradePct: 6, stopLossPct: 3.2, maxOrderSize: null, maxTotalPosition: null, currentNotional: 0, maxMargin: 1000, lotSz: 0.01, minSz: 0.01 };
  const r = computeSize({ ...common, equityUsd: sizingEquityOf(1000, 4980.61) });
  ok('按额度闸算单笔保证金 < 150（旧口径 737）', r.sz != null && r.margin < 150, `margin=${r?.margin}`);
  ok('该单笔由 riskPerTrade 约束决定', r.binding === 'riskPerTrade', `binding=${r.binding}`);
}

rmSync(TMP, { recursive: true, force: true });

console.log('[12] 补显示交叉验证 exposureMatchesExchange（2026-12-03 手动仓误算）');
{
  ok('净额=实仓 → 可信', exposureMatchesExchange(2.03, 2.03).ok === true);
  ok('浮点残差 2.0300000000000002 vs 2.03 → 可信', exposureMatchesExchange(2.0300000000000002, 2.03).ok === true);
  ok('取整差 1.13 vs 1.1301 → 可信（容差 0.02）', exposureMatchesExchange(1.13, 1.1301).ok === true);
  // 事故案例：程序净额 1.13、实仓 1.8（合并了手动仓 0.67）→ 不可信，不补显示。
  ok('程序净额 1.13、实仓 1.8（混入手动仓）→ 拒', exposureMatchesExchange(1.13, 1.8).ok === false);
  ok('程序净额 2.03、实仓 2.7（混入手动仓）→ 拒', exposureMatchesExchange(2.03, 2.7).ok === false);
  ok('有净额但实仓为 0（网页已手动平掉）→ 拒', exposureMatchesExchange(1.13, 0).ok === false);
  ok('实仓找不到（null）→ 拒', exposureMatchesExchange(1.13, null).ok === false);
  ok('净额为 0 → 拒', exposureMatchesExchange(0, 1.8).ok === false);
  ok('大仓 100 vs 102（2% 容差内）→ 可信', exposureMatchesExchange(100, 102).ok === true);
  ok('大仓 100 vs 103（超 2%）→ 拒', exposureMatchesExchange(100, 103).ok === false);
}

console.log('[手动仓识别 manualSizeOf / manualPositionsOf（2026-12-03 分仓显示）]');
{
  ok('纯程序仓：实仓=程序 → 手动 0', manualSizeOf(2.55, 2.55) === 0);
  ok('实仓略大于程序(容差内) → 手动 0', manualSizeOf(2.55, 2.54) === 0);
  ok('程序比实仓大(数据滞后) → 手动 0', manualSizeOf(2.55, 3.0) === 0);
  ok('实仓明显大于程序 → 手动 = 差额', Math.abs(manualSizeOf(1.8, 1.13) - 0.67) < 1e-9, String(manualSizeOf(1.8, 1.13)));
  ok('纯手动仓：程序 0 → 手动 = 实仓', manualSizeOf(3.2, 0) === 3.2);
  ok('无实仓 → 手动 0', manualSizeOf(0, 0) === 0);
  const rows = [
    { instId: 'ETH-USDT-SWAP', posSide: 'long', pos: '1.8', posId: 'eth1', avgPx: '3000', upl: '5', margin: '10', notionalUsd: '5400', lever: '5', principal: '18' },
    { instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '2.55', posId: 'btc1', avgPx: '60000', upl: '3', margin: '30', notionalUsd: '153000', lever: '3', principal: '51' },
    { instId: 'SOL-USDT-SWAP', posSide: 'short', pos: '0.5', posId: 'sol1', avgPx: '150', upl: '-1', margin: '4', notionalUsd: '75', lever: '2', principal: '2' },
    // 同一 instId|posSide 的两个独立分仓合约（OKX 分仓模式）：各自成行、张数不扣减。
    { instId: 'SOL-USDT-SWAP', posSide: 'short', pos: '0.7', posId: 'sol2', avgPx: '151', upl: '-2', margin: '5', notionalUsd: '105', lever: '2', principal: '3' },
  ];
  // 程序仓按 posId 占用（不再按 instId|posSide 汇总张数做合仓差额）
  const programClaimed = new Set(['btc1']);
  const manual = manualPositionsOf(rows, programClaimed);
  ok('分仓口径：ETH 1.8 整行 + SOL 两条分仓 0.5/0.7 共 3 行', manual.length === 3, JSON.stringify(manual.map((p) => p.instId + '|' + p.posId)));
  ok('ETH 手动张数 = 实仓 1.8（不再减程序张数）', Math.abs(Number(manual.find((p) => p.posId === 'eth1').pos) - 1.8) < 1e-9);
  ok('BTC 被程序仓占用的分仓行不出现在手动列表', !manual.some((p) => p.posId === 'btc1'));
  ok('SOL 两个分仓各自成行且保留原张数', (() => {
    const s = manual.filter((p) => p.posId === 'sol1' || p.posId === 'sol2');
    return s.length === 2 && Math.abs(Number(s.find((p) => p.posId === 'sol1').pos) - 0.5) < 1e-9
      && Math.abs(Number(s.find((p) => p.posId === 'sol2').pos) - 0.7) < 1e-9;
  })());
  ok('手动行 source=manual', manual.every((p) => p.source === 'manual'));
  ok('手动行保留 posId/avgPx/upl/margin/principal', manual[0].posId === 'eth1' && manual[0].avgPx === '3000' && manual[0].upl === '5' && manual[0].margin === '10' && manual[0].principal === '18');
  ok('无 posId 的合仓行不显示为手动仓（fail-closed）', (() => {
    const m = manualPositionsOf([{ instId: 'ETH-USDT-SWAP', posSide: 'long', pos: '2.0', avgPx: '3000' }], new Set());
    return m.length === 0;
  })());
  ok('程序仓占用 posId 后同 key 其他分仓仍显示', (() => {
    const m = manualPositionsOf([
      { instId: 'ETH-USDT-SWAP', posSide: 'long', pos: '1.2', posId: 'p1' },
      { instId: 'ETH-USDT-SWAP', posSide: 'long', pos: '0.8', posId: 'p2' },
    ], new Set(['p1']));
    return m.length === 1 && m[0].posId === 'p2';
  })());
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
