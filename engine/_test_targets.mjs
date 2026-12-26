// engine/_test_targets.mjs
// 盯盘合约并入交易目标（用户已确认：盯盘的货币也可以进行交易）
// 只用本地纯函数，不联网、不下单。
import { defaultConfig, preflight, tradeTargetsOf, inspectInstruments, stripBom } from './config.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}
function base() {
  const c = defaultConfig();
  c.mode = 'live';
  c.engine = { ...(c.engine || {}), enabled: true, dryRun: false };
  return c;
}
const ids = (arr) => arr.map((i) => i.instId);

console.log('[1] 盯盘里的 SWAP 会进交易目标');
{
  const c = base();
  c.scope = { ...c.scope, sectors: {} };
  c.watch = { ...c.watch, symbols: [{ instId: 'SOL-USDT-SWAP', instType: 'SWAP' }] };
  const pf = preflight(c);
  ok('scope 为空但盯盘有 SWAP -> tradeTargets 含 SOL', ids(pf.tradeTargets).join() === 'SOL-USDT-SWAP');
  ok('不因 scope 为空而阻断（交易目标非空）', !pf.blockers.some((b) => b.includes('交易目标为空')));
  ok('confirmedInstIds 含 SOL（风控第 1 道能过）', pf.confirmedInstIds.has('SOL-USDT-SWAP'));
  ok('instruments 仍是 0（scope 本身没变）', pf.instruments.length === 0);
}

console.log('[2] 两处都空 -> 零下单硬门禁仍然成立');
{
  const c = base();
  c.scope = { ...c.scope, sectors: {} };
  c.watch = { ...c.watch, symbols: [] };
  const pf = preflight(c);
  ok('tradeTargets 为 0', pf.tradeTargets.length === 0);
  ok('阻断里明确写「交易目标为空」', pf.blockers.some((b) => b.includes('交易目标为空')));
  ok('canTrade=false', pf.canTrade === false);
  ok('canWatch=false', pf.canWatch === false);
}

console.log('[3] 盯盘里的 OPTION 已被移除（不进交易目标也不进 watchList）；SPOT 已纳入可交易');
{
  const c = base();
  c.scope = { ...c.scope, sectors: {} };
  c.watch = { ...c.watch, symbols: [{ instId: 'BTC-USDT', instType: 'SPOT' }, { instId: 'BTC-USD-260327-60000-C', instType: 'OPTION' }] };
  const pf = preflight(c);
  ok('tradeTargets 只含 SPOT（OPTION 被过滤）', ids(pf.tradeTargets).join() === 'BTC-USDT', JSON.stringify(pf.tradeTargets));
  ok('watchList 只含 SPOT（OPTION 已移除）', pf.watchList.length === 1 && pf.watchList[0].instId === 'BTC-USDT');
  ok('canWatch=true', pf.canWatch === true);
  ok('无「交易目标为空」阻断', !pf.blockers.some((b) => b.includes('交易目标为空')));
}

console.log('[4] 默认配置（5 币：BTC/ETH/SOL/DOGE/OKB 永续）');
{
  const pf = preflight(base());
  ok('tradeTargets = 默认 5 币', ids(pf.tradeTargets).join() === 'BTC-USDT-SWAP,ETH-USDT-SWAP,SOL-USDT-SWAP,DOGE-USDT-SWAP,OKB-USDT-SWAP');
}

console.log('[5] 同一标的既在 scope 又在 watch -> 去重');
{
  const c = base();
  c.watch = { ...c.watch, symbols: [{ instId: 'BTC-USDT-SWAP', instType: 'SWAP' }] };
  const pf = preflight(c);
  ok('tradeTargets 去重后仍 5 个', ids(pf.tradeTargets).join() === 'BTC-USDT-SWAP,ETH-USDT-SWAP,SOL-USDT-SWAP,DOGE-USDT-SWAP,OKB-USDT-SWAP');
  ok('watchList 去重（BTC 只出现 1 次）', pf.watchList.filter(s => s.instId === 'BTC-USDT-SWAP').length === 1);
}

console.log('[6] 越界类型（OPTION）不会从盯盘混进交易目标；SPOT 已放行');
{
  const c = base();
  c.scope = { ...c.scope, sectors: {} };
  // 直接塞一个 OPTION 进 watch（绕过界面校验），确认 tradeTargetsOf 自己也会过滤
  c.watch = { ...c.watch, symbols: [{ instId: 'BTC-USD-260327-60000-C', instType: 'OPTION' }] };
  const t = tradeTargetsOf(c, []);
  ok('tradeTargetsOf 过滤掉 OPTION', t.length === 0);
  // SPOT 现在是合法交易类型，不再是越界
  ok('inspectInstruments 不再把 SPOT 判为越界', inspectInstruments({ scope: { sectors: { x: [{ instId: 'BTC-USDT', instType: 'SPOT' }] } } }).excluded.length === 0);
}

console.log('[7] 带 UTF-8 BOM 的配置文件也能读（Windows 记事本/PowerShell 默认写 BOM）');
{
  // 内存内验证 stripBom + JSON.parse 组合，不落盘、不碰用户真实配置
  const body = JSON.stringify({ mode: 'live', engine: { enabled: true } });
  const withBom = '\uFEFF' + body;
  let rawFailed = false;
  try { JSON.parse(withBom); } catch { rawFailed = true; }
  ok('未剥离 BOM 时 JSON.parse 会失败（复现原 bug）', rawFailed);
  ok('stripBom 后可以解析', JSON.parse(stripBom(withBom)).mode === 'live');
  ok('stripBom 不动正常内容', stripBom(body) === body);
  ok('stripBom 只去开头一个 BOM', stripBom('\uFEFF\uFEFFx') === '\uFEFFx');
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
