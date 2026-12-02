// engine/_test_argv.mjs
// 组单 argv 的负值参数形态（历史 bug：`--tpOrdPx -1` 被 commander 当成另一个选项，
// 报 "Option '--tpOrdPx' argument is ambiguous"，导致有信号但 0 单成交）。
// 只用本地纯函数，不联网、不下单。
import { placeOrderArgs, pushOpt, assertTradeableInstType, setLeverageArgs, globalArgs } from './okx.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}
const has = (a, s) => a.includes(s);
const idx = (a, s) => a.indexOf(s);

console.log('[1] pushOpt 负值必须用 = 形式');
{
  const a = [];
  pushOpt(a, 'tpOrdPx', -1);
  ok('负值拼成 --tpOrdPx=-1', a.join(' ') === '--tpOrdPx=-1', a.join(' '));
  ok('不产生独立的 -1 元素', !has(a, '-1'));
  const b = [];
  pushOpt(b, 'sz', 3);
  ok('正值仍用空格形式', b.join(' ') === '--sz 3', b.join(' '));
  const c = [];
  pushOpt(c, 'px', '-0.5');
  ok('字符串负值也走 = 形式', c.join(' ') === '--px=-0.5', c.join(' '));
}

console.log('[2] 真实策略 signal 的组单 argv');
{
  const sig = {
    instId: 'BTC-USDT-SWAP', instType: 'SWAP', side: 'buy', posSide: 'long',
    tdMode: 'cross', ordType: 'market', sz: 1,
    slTriggerPx: 55000.5, slOrdPx: -1,
    tpTriggerPx: 61000.5, tpOrdPx: -1,
  };
  const a = placeOrderArgs('SWAP', sig);
  const line = a.join(' ');
  ok('走 swap place', a[0] === 'swap' && a[1] === 'place');
  ok('slOrdPx=-1 是 = 形式', has(a, '--slOrdPx=-1'), line);
  ok('tpOrdPx=-1 是 = 形式', has(a, '--tpOrdPx=-1'), line);
  ok('独立 -1 元素数为 0', a.filter((x) => x === '-1').length === 0, line);
  ok('不存在悬空的 --tpOrdPx 键', a[idx(a, '--tpOrdPx') + 1] === undefined || !a.includes('--tpOrdPx'), line);
  ok('止损触发价是空格形式', has(a, '--slTriggerPx') && a[idx(a, '--slTriggerPx') + 1] === '55000.5');
  ok('每个 -- 键后面都不是另一个 -- 键', a.every((v, i) => !(v.startsWith('--') && !v.includes('=') && a[i + 1] && a[i + 1].startsWith('--'))), line);
}

console.log('[3] 每个以 -- 开头的键都带值');
{
  const sig = {
    instId: 'ETH-USDT-SWAP', instType: 'SWAP', side: 'sell', posSide: 'short',
    tdMode: 'cross', ordType: 'market', sz: 2,
    slTriggerPx: 1800, slOrdPx: -1, tpTriggerPx: 1500, tpOrdPx: -1,
  };
  const a = placeOrderArgs('SWAP', sig);
  const dangling = a.filter((v, i) => v.startsWith('--') && v.indexOf('=') < 0 && (a[i + 1] === undefined || a[i + 1].startsWith('--')));
  ok('没有悬空选项', dangling.length === 0, dangling.join(','));
  const eq = a.filter((v) => v.startsWith('--') && v.includes('=')).map((v) => v.split('=')[0]);
  ok('= 形式只用于负值键', eq.every((k) => ['--tpOrdPx', '--slOrdPx'].includes(k)), eq.join(','));
}

console.log('[4] 可选字段缺省时不产生空参数');
{
  const a = placeOrderArgs('SWAP', { instId: 'BTC-USDT-SWAP', side: 'buy', ordType: 'market', sz: 1 });
  ok('无 tp/sl 时不出现相关键', !a.some((x) => x.startsWith('--tp') || x.startsWith('--sl')), a.join(' '));
  ok('无 posSide 时不出现该键', !has(a, '--posSide'));
}

console.log('[5] 交易类型白名单：四类放行（期权自 2026-12-02 起仅买方），未知类型拒');
{
  let threw = false;
  try { assertTradeableInstType('OPTION'); } catch { threw = true; }
  ok('OPTION 放行', !threw);
  threw = false;
  try { assertTradeableInstType('SPOT'); } catch { threw = true; }
  ok('SPOT 放行', !threw);
  threw = false;
  try { assertTradeableInstType('BOGUS'); } catch { threw = true; }
  ok('未知类型被拒', threw);
  // 期权组单：仅买方 + 强制限价带 px，且无 posSide / 无 lever
  const opt = placeOrderArgs('OPTION', { instId: 'ETH-USD-261225-2000-C', side: 'buy', sz: 1, px: 0.007, tdMode: 'isolated' });
  ok('OPTION 路由到 option place', opt[0] === 'option' && opt[1] === 'place', opt.join(' '));
  ok('OPTION 强制限价', opt[idx(opt, '--ordType') + 1] === 'limit', opt.join(' '));
  ok('OPTION 带 px', opt[idx(opt, '--px') + 1] === '0.007');
  ok('OPTION 无 posSide', !has(opt, '--posSide'));
  ok('OPTION 无 lever', !has(opt, '--lever'));
  let t2 = false;
  try { placeOrderArgs('OPTION', { instId: 'X', side: 'sell', sz: 1, px: 0.007 }); } catch { t2 = true; }
  ok('OPTION 卖方被拒', t2);
  const spot = placeOrderArgs('SPOT', { instId: 'BTC-USDT', side: 'buy', sz: 1, posSide: 'short', reduceOnly: true });
  ok('SPOT 路由到 spot place', spot[0] === 'spot' && spot[1] === 'place', spot.join(' '));
  ok('SPOT 固定 --tdMode cash', spot[idx(spot, '--tdMode') + 1] === 'cash', spot.join(' '));
  ok('SPOT 不传 --posSide（CLI 不支持）', !has(spot, '--posSide'), spot.join(' '));
  ok('SPOT 不传 --reduceOnly（CLI 不支持）', !has(spot, '--reduceOnly'), spot.join(' '));
  ok('FUTURES 路由正确', placeOrderArgs('FUTURES', { instId: 'BTC-USD-261127', side: 'buy', sz: 1 })[0] === 'futures');
}

console.log('[6] reduceOnly（平程序自己的仓，必须只减不增）');
{
  const close = placeOrderArgs('SWAP', {
    instId: 'BTC-USDT-SWAP', side: 'sell', posSide: 'long',
    tdMode: 'cross', ordType: 'market', sz: 3, reduceOnly: true,
    clOrdId: 'okxa1abc000',
  });
  const line = close.join(' ');
  ok('平仓 argv 带 --reduceOnly', has(close, '--reduceOnly'), line);
  ok('--reduceOnly 是独立开关（不带值）', !close.some((x) => x.startsWith('--reduceOnly=')), line);
  ok('平多 = sell + posSide long', close[idx(close, '--side') + 1] === 'sell' && close[idx(close, '--posSide') + 1] === 'long', line);
  ok('平仓不带止损止盈（避免挂单反手）', !close.some((x) => x.startsWith('--tp') || x.startsWith('--sl')), line);

  const open = placeOrderArgs('SWAP', { instId: 'BTC-USDT-SWAP', side: 'buy', posSide: 'long', tdMode: 'cross', sz: 1 });
  ok('开仓默认不带 --reduceOnly', !has(open, '--reduceOnly'), open.join(' '));

  const closeShort = placeOrderArgs('SWAP', { instId: 'ETH-USDT-SWAP', side: 'buy', posSide: 'short', tdMode: 'cross', sz: 2, reduceOnly: true });
  ok('平空 = buy + posSide short', closeShort[idx(closeShort, '--side') + 1] === 'buy' && closeShort[idx(closeShort, '--posSide') + 1] === 'short', closeShort.join(' '));
  ok('平空带 reduceOnly', has(closeShort, '--reduceOnly'));

  const spotClose = placeOrderArgs('SPOT', { instId: 'BTC-USDT', side: 'sell', sz: 1, reduceOnly: true });
  ok('SPOT 平仓也不带 --reduceOnly（CLI 不支持）', !has(spotClose, '--reduceOnly'), spotClose.join(' '));
}

console.log('[3] 杠杆设置 argv（下单前按策略档位设置）');
{
  const iso = setLeverageArgs('SWAP', 'ETH-USDT-SWAP', 20, 'isolated', 'long');
  ok('SWAP 路由到 swap leverage', iso[0] === 'swap' && iso[1] === 'leverage', iso.join(' '));
  ok('带 instId/lever/mgnMode', has(iso, 'ETH-USDT-SWAP') && iso[idx(iso, '--lever') + 1] === '20' && iso[idx(iso, '--mgnMode') + 1] === 'isolated', iso.join(' '));
  ok('逐仓带 posSide=long（对冲模式必须）', iso[idx(iso, '--posSide') + 1] === 'long', iso.join(' '));

  const cross = setLeverageArgs('SWAP', 'BTC-USDT-SWAP', 20, 'cross', 'long');
  ok('全仓不带 posSide', !has(cross, '--posSide'), cross.join(' '));

  const fut = setLeverageArgs('FUTURES', 'BTC-USD-261127', 20, 'isolated', 'short');
  ok('FUTURES 路由到 futures leverage', fut[0] === 'futures' && fut[1] === 'leverage', fut.join(' '));
  ok('逐仓 short posSide 正确', fut[idx(fut, '--posSide') + 1] === 'short', fut.join(' '));

  const bare = setLeverageArgs('SWAP', 'ETH-USDT-SWAP', 20, 'isolated', null);
  ok('逐仓缺 posSide 不拼 --posSide（由调用方保证）', !has(bare, '--posSide'), bare.join(' '));

  const badMode = setLeverageArgs('SWAP', 'X', 5, '乱填', 'long');
  ok('非法模式回退 isolated', badMode[idx(badMode, '--mgnMode') + 1] === 'isolated', badMode.join(' '));

  const spotLev = setLeverageArgs('SPOT', 'BTC-USDT', 1, 'cash', null);
  ok('SPOT 杠杆 argv 走 spot leverage（但 trader 层会跳过不调用）', spotLev[0] === 'spot' && spotLev[1] === 'leverage', spotLev.join(' '));
  // 期权没有 lever 概念：tradeModule 现在支持 OPTION，但 trader 层会显式跳过 setLeverage。
  // 这里只断言 argv 形状仍然合法（如有调用不会崩），不再要求抛错。
  const optLev = setLeverageArgs('OPTION', 'ETH-USD-261225-2000-C', 20, 'cross', null);
  ok('OPTION 杠杆 argv 走 option 模块', optLev[0] === 'option' && optLev[1] === 'leverage', optLev.join(' '));
}

console.log('[3] globalArgs：--profile 与 --demo 必须配套');
{
  const demo = globalArgs({ mode: 'demo' });
  ok('demo 模式带 --demo', has(demo, '--demo'), demo.join(' '));
  ok('demo 模式 profile=demo', demo[demo.indexOf('--profile') + 1] === 'demo', demo.join(' '));

  const live = globalArgs({ mode: 'live' });
  ok('live 模式不带 --demo', !has(live, '--demo'), live.join(' '));
  ok('live 模式 profile=live', live[live.indexOf('--profile') + 1] === 'live', live.join(' '));

  const explicit = globalArgs({ mode: 'live', profile: 'custom' });
  ok('显式 profile 优先', explicit[explicit.indexOf('--profile') + 1] === 'custom', explicit.join(' '));

  const pending = globalArgs({ mode: 'live', profile: '[待补充:profile]' });
  ok('占位符不传给 CLI（按 mode 推断）', pending[pending.indexOf('--profile') + 1] === 'live', pending.join(' '));

  const acct = globalArgs({ mode: 'demo', account: { profile: 'demo' } });
  ok('account.profile 也生效', acct[acct.indexOf('--profile') + 1] === 'demo', acct.join(' '));

  ok('总是带 --json', has(demo, '--json') && has(live, '--json'));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
