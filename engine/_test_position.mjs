// engine/_test_position.mjs
// 仓位去重 / 反向平仓（engine/position.js）单元测试。
// 针对两个真实资金风险：
//   ① 1 秒一轮的信号会不停重复加仓 —— 已有同向仓必须跳过
//   ② 双向持仓下反向信号会新开反仓 —— 必须先平掉程序自己的反向仓
// 另外必须保证：用户手工仓（不在台账里）永远不会被选中平掉。
import {
  normalizePosSide, oppositeSide, findOwn, findOpposite, closePlan, decide,
} from './position.js';

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) { pass++; }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`); }
}

function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
}

console.log('[1] normalizePosSide / oppositeSide');
eq('long', normalizePosSide('long'), 'long');
eq('SHORT 大写', normalizePosSide('SHORT'), 'short');
eq('带空格', normalizePosSide('  Long  '), 'long');
eq('net 无法判定', normalizePosSide('net'), null);
eq('空串', normalizePosSide(''), null);
eq('null', normalizePosSide(null), null);
eq('数字', normalizePosSide(1), null);
eq('long 的反向', oppositeSide('long'), 'short');
eq('short 的反向', oppositeSide('short'), 'long');
eq('net 的反向', oppositeSide('net'), null);
eq('null 的反向', oppositeSide(null), null);

console.log('[2] findOwn / findOpposite 只认台账');
const ledger = [
  { instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 3, margin: 30, notional: 300 },
  { instId: 'ETH-USDT-SWAP', posSide: 'short', sz: 2, margin: 20, notional: 200 },
];
ok('找到同向 long', findOwn(ledger, 'BTC-USDT-SWAP', 'long')?.sz === 3);
ok('找不到同向 short（只有 long）', findOwn(ledger, 'BTC-USDT-SWAP', 'short') === null);
// 反向必须是「同一标的」的反方向；ETH 的 short 不是 BTC 的反向仓，不能串台。
ok('不同标的的反向仓不算反向（ETH short ≠ BTC long 的反向）', findOpposite(ledger, 'BTC-USDT-SWAP', 'long') === null);
const hedge = [{ instId: 'BTC-USDT-SWAP', posSide: 'long', sz: 3, margin: 30, notional: 300 }];
ok('同标的反向 short 能被找到', findOpposite(hedge, 'BTC-USDT-SWAP', 'short')?.sz === 3);
ok('同标的反向 posSide 正确', findOpposite(hedge, 'BTC-USDT-SWAP', 'short')?.posSide === 'long');
ok('不同标的不会串台', findOwn(ledger, 'SOL-USDT-SWAP', 'long') === null);
ok('台账里没有的标的 → null（用户手工仓不会被选中）', findOwn([], 'BTC-USDT-SWAP', 'long') === null);
ok('台账 sz=0 视为没仓', findOwn([{ instId: 'X', posSide: 'long', sz: 0 }], 'X', 'long') === null);
ok('台账 entries 非数组不炸', findOwn(null, 'X', 'long') === null);
ok('posSide 无法判定时返回 null', findOwn(ledger, 'BTC-USDT-SWAP', 'net') === null);

console.log('[3] closePlan：只减仓、方向正确');
const p1 = closePlan({ instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'long', sz: 3 }, 'SWAP');
ok('平多 plan.ok', p1.ok === true, p1.reason);
eq('平多 = sell', p1.order.side, 'sell');
eq('平多 posSide = long', p1.order.posSide, 'long');
eq('平多 sz', p1.order.sz, 3);
eq('平多带 reduceOnly', p1.order.reduceOnly, true);
eq('平多 tdMode 默认逐仓', p1.order.tdMode, 'isolated');
eq('平多 ordType market', p1.order.ordType, 'market');
// 台账自带的 tdMode 优先（历史全仓单必须按全仓平，否则平不掉）
const pCross = closePlan({ instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'long', sz: 3, tdMode: 'cross' }, 'SWAP');
eq('台账 cross 优先', pCross.order.tdMode, 'cross');
// 配置显式全仓、台账无字段时按配置
const pCfgCross = closePlan({ instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'long', sz: 3 }, 'SWAP', { risk: { tdMode: 'cross' } });
eq('配置 cross 生效', pCfgCross.order.tdMode, 'cross');

const p2 = closePlan({ instId: 'ETH-USDT-SWAP', instType: 'SWAP', posSide: 'short', sz: 2 }, 'SWAP');
eq('平空 = buy', p2.order.side, 'buy');
eq('平空 posSide = short', p2.order.posSide, 'short');
eq('平空带 reduceOnly', p2.order.reduceOnly, true);

const pSpot = closePlan({ instId: 'BTC-USDT', instType: 'SPOT', posSide: 'long', sz: 0.5 }, 'SPOT');
ok('SPOT 平仓允许（现金账户卖出币）', pSpot.ok === true, pSpot.reason || '');
ok('SPOT 平仓 tdMode=cash', pSpot.order?.tdMode === 'cash', JSON.stringify(pSpot.order));
ok('SPOT 平仓不传 posSide', pSpot.order?.posSide === undefined, JSON.stringify(pSpot.order));
ok('SPOT 平仓不传 reduceOnly', pSpot.order?.reduceOnly === undefined, JSON.stringify(pSpot.order));
ok('SPOT 平仓 = sell', pSpot.order?.side === 'sell', JSON.stringify(pSpot.order));
// 期权自 2026-12-02 起可自动买卖（仅买方）：平仓必须限价，缺价拒绝（绝不猜价）。
const p3 = closePlan({ instId: 'ETH-USD-261225-2000-C', instType: 'OPTION', posSide: 'long', sz: 1 }, 'OPTION', {});
ok('OPTION 缺权利金价被拒', p3.ok === false);
ok('OPTION 拒绝理由提到 px', /px/.test(String(p3.reason)), String(p3.reason));
const p3b = closePlan({ instId: 'ETH-USD-261225-2000-C', instType: 'OPTION', posSide: 'long', sz: 1, tdMode: 'isolated' }, 'OPTION', {}, { px: 0.007 });
ok('OPTION 有价可平', p3b.ok === true, JSON.stringify(p3b));
ok('OPTION 平仓 = sell', p3b.order?.side === 'sell');
ok('OPTION 平仓限价带 px', p3b.order?.ordType === 'limit' && p3b.order?.px === 0.007);
ok('OPTION 平仓无 posSide', p3b.order?.posSide === undefined);
ok('OPTION 平仓带 reduceOnly', p3b.order?.reduceOnly === true);

ok('缺 instId 拒绝', closePlan({ posSide: 'long', sz: 1 })?.ok === false);
ok('sz=0 拒绝', closePlan({ instId: 'X', instType: 'SWAP', posSide: 'long', sz: 0 })?.ok === false);
ok('posSide=net 拒绝', closePlan({ instId: 'X', instType: 'SWAP', posSide: 'net', sz: 1 })?.ok === false);
ok('entry 为 null 不炸', closePlan(null)?.ok === false);
ok('平仓理由带上张数', String(p1.order.reason).includes('3'));

console.log('[4] decide：这是防重复加仓的关键');
const sigLong = { instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'long' };
const sigShort = { instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'short' };

eq('台账空 → open', decide(sigLong, [])?.action, 'open');
eq('已持同向 long → skip（不再加仓）', decide(sigLong, ledger)?.action, 'skip');
ok('skip 理由提到「不加仓」', String(decide(sigLong, ledger)?.reason).includes('不加仓'));
eq('持 long 时来 short 信号 → close-first', decide(sigShort, ledger)?.action, 'close-first');
ok('close-first 选出的是 long 那条', decide(sigShort, ledger)?.entry?.posSide === 'long');
ok('close-first 理由提到「先平掉」', String(decide(sigShort, ledger)?.reason).includes('先平掉'));
eq('另一标的方向匹配 → 各自独立', decide({ instId: 'ETH-USDT-SWAP', instType: 'SWAP', posSide: 'short' }, ledger)?.action, 'skip');
eq('台账没这个标的 → open', decide({ instId: 'SOL-USDT-SWAP', instType: 'SWAP', posSide: 'long' }, ledger)?.action, 'open');
eq('posSide=net 的信号 → skip（无法判定不下单）', decide({ instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'net' }, ledger)?.action, 'skip');
eq('signal 为 null 不炸', decide(null, ledger)?.action, 'skip');

console.log('[5] 用户手工仓隔离（最容易造成真实伤害的一条）');
// 场景：用户自己在 ETH 上重仓做多；程序台账为空。程序在 ETH 上出现做空信号。
// 期望：decide 返回 open（程序认为自己没仓），绝不会去平用户的 ETH 多单。
const userOwnedOnly = [];
eq('程序不认为有仓 → open，不会动用户仓', decide({ instId: 'ETH-USDT-SWAP', instType: 'SWAP', posSide: 'short' }, userOwnedOnly)?.action, 'open');
ok('台账里查不到用户手工仓', findOwn(userOwnedOnly, 'ETH-USDT-SWAP', 'long') === null);
ok('也查不到「反向」的用户仓', findOpposite(userOwnedOnly, 'ETH-USDT-SWAP', 'short') === null);

console.log('[6] 一轮多标的不会互相影响');
const multi = [
  { instId: 'A-USDT-SWAP', posSide: 'long', sz: 1, margin: 1, notional: 10 },
  { instId: 'B-USDT-SWAP', posSide: 'short', sz: 1, margin: 1, notional: 10 },
];
eq('A 同向 → skip', decide({ instId: 'A-USDT-SWAP', instType: 'SWAP', posSide: 'long' }, multi)?.action, 'skip');
eq('B 同向 → skip', decide({ instId: 'B-USDT-SWAP', instType: 'SWAP', posSide: 'short' }, multi)?.action, 'skip');
eq('C 无仓 → open', decide({ instId: 'C-USDT-SWAP', instType: 'SWAP', posSide: 'long' }, multi)?.action, 'open');


// [9] allowHedge：允许同币种对向并存
{
  const ledger = [{ instId: 'SOL-USDT-SWAP', posSide: 'long', sz: 21.25, margin: 100, notional: 1500 }];
  const sig = { instId: 'SOL-USDT-SWAP', posSide: 'short', strategyId: 'multi-factor-trend' };
  const off = decide(sig, ledger);
  ok('[9] 默认（allowHedge 关）持多遇到做空 → close-first', off.action === 'close-first');
  const on = decide(sig, ledger, { allowHedge: true });
  ok('[9] allowHedge 开 → 直接开仓，不平反向仓', on.action === 'open' && on.allowHedge === true);
  // 同向去重仍然生效：已经持空再出做空信号必须跳过，绝不允许同向加仓。
  const ledgerShort = [{ instId: 'SOL-USDT-SWAP', posSide: 'short', sz: 5, margin: 10, notional: 100 }];
  const same = decide(sig, ledgerShort, { allowHedge: true });
  ok('[9] allowHedge 开也不允许同向重复加仓', same.action === 'skip' && /同向/.test(same.reason));
  // 无反向仓时行为不变。
  const empty = decide(sig, [], { allowHedge: true });
  ok('[9] 无仓时照常开仓', empty.action === 'open');
  // 非法 posSide 仍然跳过（开关不能绕过方向校验）。
  const bad = decide({ instId: 'SOL-USDT-SWAP', posSide: 'net' }, ledger, { allowHedge: true });
  ok('[9] allowHedge 不绕过 posSide 校验', bad.action === 'skip');
}


// [10] 对冲模式下的台账口径（allowHedge=true 时多空并存互不影响）
{
  const both = [
    { instId: 'SOL-USDT-SWAP', posSide: 'long', sz: 10.63, margin: 50, notional: 750 },
    { instId: 'SOL-USDT-SWAP', posSide: 'short', sz: 5, margin: 12, notional: 180 },
  ];
  ok('[10] 同标的能同时找到多与空', findOwn(both, 'SOL-USDT-SWAP', 'long')?.sz === 10.63
    && findOwn(both, 'SOL-USDT-SWAP', 'short')?.sz === 5);
  ok('[10] 只持多时遇到做空：allowHedge 开 → open',
    decide({ instId: 'SOL-USDT-SWAP', posSide: 'short' }, [both[0]], { allowHedge: true }).action === 'open');
  ok('[10] 已经多空都在时，再来做空信号被同向去重',
    decide({ instId: 'SOL-USDT-SWAP', posSide: 'short' }, both, { allowHedge: true }).action === 'skip');
  ok('[10] 持多持空都在时，多的信号被同向去重',
    decide({ instId: 'SOL-USDT-SWAP', posSide: 'long' }, both, { allowHedge: true }).action === 'skip');
}

// [11] 台账浮点残差必须被归一，否则交易所会拒单（51121 lot size）
{
  const e = { instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'long', sz: 2.4699999999999998, tdMode: 'isolated' };
  const plan = closePlan(e, 'SWAP', {});
  ok('[11] 2.4699999999999998 → 2.47', plan.ok && plan.order.sz === 2.47);
  const e2 = { ...e, sz: 0.1 + 0.2 };   // 0.30000000000000004
  const p2 = closePlan(e2, 'SWAP', {});
  ok('[11] 0.1+0.2 → 0.3', p2.ok && p2.order.sz === 0.3);
  const e3 = { ...e, sz: 2.4700000000000006 };
  ok('[11] 2.4700000000000006 → 2.47', closePlan(e3, 'SWAP', {}).order.sz === 2.47);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
