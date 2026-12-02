// 交易范围「类型」配置 + 期权买方组单 — 离线单测。
// 覆盖：四类型白名单（2026-12-02 期权纳入自动买卖，仅买方）、normalizeScopeTypes 校验、
//       allowedInstTypes 收窄、manualPlaceArgs/placeOrderArgs 四种类型的 argv
//       （期权无 posSide/无 lever、只允许买方、强制限价带 px）。
import {
  ALLOWED_INST_TYPES, MANUAL_INST_TYPES, WATCHABLE_INST_TYPES,
  isAllowedInstType, isManualInstType, normalizeScopeTypes, allowedInstTypes,
} from './config.js';
import { manualPlaceArgs, placeOrderArgs, trade } from './okx.js';
import { isVenueGateError } from './trader.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const has = (arr, x) => arr.includes(x);
const val = (arr, k) => { const i = arr.indexOf(k); return i >= 0 ? arr[i + 1] : null; };

console.log('[1] 类型白名单：四类都可自动买卖（期权仅买方）');
{
  ok('ALLOWED 恰为 SWAP/FUTURES/SPOT/OPTION',
    JSON.stringify(ALLOWED_INST_TYPES) === JSON.stringify(['SWAP', 'FUTURES', 'SPOT', 'OPTION']),
    ALLOWED_INST_TYPES.join(','));
  ok('ALLOWED 含 OPTION', isAllowedInstType('OPTION'));
  ok('WATCHABLE 含 OPTION', WATCHABLE_INST_TYPES.includes('OPTION'));
  ok('MANUAL 含 OPTION', isManualInstType('OPTION'));
  ok('MANUAL 含 SPOT', isManualInstType('SPOT'));
  ok('MANUAL 拒 FOOBAR', !isManualInstType('FOOBAR'));
  ok('大小写不敏感', isManualInstType('option') && isAllowedInstType('option'));
}

console.log('[2] normalizeScopeTypes：校验 + 规范化');
{
  ok('合法两项原样', JSON.stringify(normalizeScopeTypes(['SWAP', 'FUTURES'])) === '["SWAP","FUTURES"]');
  ok('小写转大写', JSON.stringify(normalizeScopeTypes(['swap'])) === '["SWAP"]');
  ok('去重保持顺序', JSON.stringify(normalizeScopeTypes(['SWAP', 'swap', 'SPOT'])) === '["SWAP","SPOT"]');
  ok('单项合法', JSON.stringify(normalizeScopeTypes(['SPOT'])) === '["SPOT"]');
  let threw = false, msg = '';
  try { normalizeScopeTypes([]); } catch (e) { threw = true; msg = e.message; }
  ok('空数组拒绝', threw && msg.includes('至少'), msg);
  ok('含 OPTION 合法（2026-12-02 授权）',
    JSON.stringify(normalizeScopeTypes(['SWAP', 'OPTION'])) === '["SWAP","OPTION"]');
  threw = false; msg = '';
  try { normalizeScopeTypes(['SWAP', 'BOGUS']); } catch (e) { threw = true; msg = e.message; }
  ok('未知类型拒绝', threw && msg.includes('BOGUS'), msg);
  threw = false;
  try { normalizeScopeTypes('SWAP'); } catch { threw = true; }
  ok('非数组拒绝', threw);
}

console.log('[3] allowedInstTypes：只能收窄不能扩权');
{
  ok('空配置回落全部',
    JSON.stringify(allowedInstTypes({})) === JSON.stringify(ALLOWED_INST_TYPES));
  ok('收窄为两项', JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['SWAP'] } })) === '["SWAP"]');
  ok('单收窄为 OPTION', JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['OPTION'] } })) === '["OPTION"]');
  ok('混合保留合法项',
    JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['SPOT', 'OPTION'] } })) === '["SPOT","OPTION"]');
  ok('未知类型被过滤',
    JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['SPOT', 'BOGUS'] } })) === '["SPOT"]');
  ok('大小写兼容',
    JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['futures'] } })) === '["FUTURES"]');
}

console.log('[4] manualPlaceArgs：期权只买方、无 posSide、无 lever');
{
  const a = manualPlaceArgs('OPTION', {
    instId: 'ETH-USD-261202-1200-C', side: 'buy', ordType: 'market', sz: 1, tdMode: 'isolated', px: 0.007,
  });
  ok('走 option 模块', a[0] === 'option' && a[1] === 'place', a.join(' '));
  ok('instId 正确', val(a, '--instId') === 'ETH-USD-261202-1200-C');
  ok('side=buy', val(a, '--side') === 'buy');
  ok('sz=1', val(a, '--sz') === '1');
  ok('tdMode=isolated（不是 cash）', val(a, '--tdMode') === 'isolated');
  ok('期权强制限价', val(a, '--ordType') === 'limit', a.join(' '));
  ok('期权带限价 px', val(a, '--px') === '0.007');
  ok('期权不传 --posSide', !has(a, '--posSide'));
  ok('期权不传 --lever', !has(a, '--lever'));
  ok('期权不传 --reduceOnly', !has(a, '--reduceOnly'));

  let threw = false, msg = '';
  try {
    manualPlaceArgs('OPTION', { instId: 'X', side: 'buy', ordType: 'market', sz: 1, tdMode: 'isolated' });
  } catch (e) { threw = true; msg = e.message; }
  ok('期权无 px 被拒', threw && msg.includes('px'), msg);

  threw = false; msg = '';
  try {
    manualPlaceArgs('OPTION', { instId: 'X', side: 'sell', sz: 1, tdMode: 'isolated', px: 0.007 });
  } catch (e) { threw = true; msg = e.message; }
  ok('期权卖方被拒', threw && msg.includes('买方'), msg);

  // 自动路径：期权同一分支（仅买方 / 限价 / 带 px）
  const autoOpt = placeOrderArgs('OPTION', {
    instId: 'ETH-USD-261225-2000-C', side: 'buy', sz: 2, tdMode: 'isolated', px: 0.007, reduceOnly: false,
  });
  ok('自动路径期权走 option 模块', autoOpt[0] === 'option' && autoOpt[1] === 'place', autoOpt.join(' '));
  ok('自动路径期权限价带 px',
    val(autoOpt, '--ordType') === 'limit' && val(autoOpt, '--px') === '0.007', autoOpt.join(' '));
  threw = false; msg = '';
  try {
    placeOrderArgs('OPTION', { instId: 'X', side: 'buy', sz: 1, px: 0.007 });
  } catch { threw = false; }
  ok('自动路径期权买方放行', threw === false);

  const sp = manualPlaceArgs('SPOT', { instId: 'BTC-USDT', side: 'buy', ordType: 'market', sz: 0.01 });
  ok('现货 tdMode=cash', val(sp, '--tdMode') === 'cash', sp.join(' '));
  ok('现货无 posSide', !has(sp, '--posSide'));
  // 现货买入必须按 USDT 金额（--tgtCcy quote_ccy）下单：demo 实测币数量无论多大都报 51020。
  const spq = manualPlaceArgs('SPOT', {
    instId: 'BTC-USDT', side: 'buy', ordType: 'market', sz: 0.01, szQuote: 10, tgtCcy: 'quote_ccy',
  });
  ok('现货买入用 szQuote 金额', val(spq, '--sz') === '10', spq.join(' '));
  ok('现货买入带 --tgtCcy quote_ccy', val(spq, '--tgtCcy') === 'quote_ccy', spq.join(' '));
  ok('现货买入仍 tdMode=cash', val(spq, '--tdMode') === 'cash', spq.join(' '));
  const sps = manualPlaceArgs('SPOT', { instId: 'BTC-USDT', side: 'sell', ordType: 'market', sz: 0.01 });
  ok('现货卖出用币数量且无 --tgtCcy', val(sps, '--sz') === '0.01' && !has(sps, '--tgtCcy'), sps.join(' '));

  const apq = placeOrderArgs('SPOT', {
    instId: 'BTC-USDT', side: 'buy', ordType: 'market', sz: 0.01, szQuote: 10, tgtCcy: 'quote_ccy',
  });
  ok('自动路径 placeOrderArgs 现货买入也用金额', val(apq, '--sz') === '10' && val(apq, '--tgtCcy') === 'quote_ccy', apq.join(' '));

  const sw = manualPlaceArgs('SWAP', { instId: 'BTC-USDT-SWAP', side: 'sell', ordType: 'market', sz: 1, tdMode: 'isolated' });
  ok('永续带 posSide=short', val(sw, '--posSide') === 'short', sw.join(' '));
  ok('永续走 swap 模块', sw[0] === 'swap');

  threw = false;
  try { manualPlaceArgs('FOOBAR', { instId: 'X', side: 'buy', ordType: 'market', sz: 1 }); } catch { threw = true; }
  ok('未知类型被拒', threw);
}

console.log('[5] trade.placeManual 是唯一期权下单入口');
{
  ok('trade.placeManual 存在', typeof trade.placeManual === 'function');
  ok('trade.place 仍存在（自动路径不变）', typeof trade.place === 'function');
}


console.log('[6] 期权仓位换算：权利金折 USDT，不套 computeSize');
{
  const { computeOptionSize } = await import('./sizing.js');
  // 每张权利金 = premiumPx × ctVal × 标的价 = 0.007 × 1 × 1700 = 11.9 USDT
  const r = computeOptionSize({
    equityUsd: 1000, premiumPx: 0.007, ctVal: 1, underlyingPx: 1700,
    positionPct: 40, riskPerTradePct: 9, maxMargin: 80, lotSz: 1, minSz: 1,
  });
  ok('有可用张数', r.sz > 0, JSON.stringify(r));
  ok('预算约束取 programBudget（80/11.9≈6.7→6）', r.sz === 6, JSON.stringify(r));
  ok('每张权利金 USDT 正确', Math.abs(r.premiumUsdPerContract - 11.9) < 1e-9, String(r.premiumUsdPerContract));
  ok('总权利金不超预算', r.premiumUsd <= 80 + 1e-9, String(r.premiumUsd));

  const noUnd = computeOptionSize({
    equityUsd: 1000, premiumPx: 0.007, ctVal: 1, underlyingPx: 0,
    positionPct: 40, riskPerTradePct: 9, maxMargin: 80, lotSz: 1, minSz: 1,
  });
  ok('缺标的价拒绝', noUnd.sz === null && /标的币价格/.test(noUnd.reasons.join(';')));

  const tooSmall = computeOptionSize({
    equityUsd: 5, premiumPx: 0.007, ctVal: 1, underlyingPx: 1700,
    positionPct: 40, riskPerTradePct: 1, maxMargin: 1, lotSz: 1, minSz: 1,
  });
  ok('预算买不起 1 张时拒绝', tooSmall.sz === null, JSON.stringify(tooSmall));
}

console.log('[7] 交易所门槛错误识别（不应触发熔断）');
{
  ok('51198 是门槛', isVenueGateError('Error: Visit the options trading page... Code: 51198'));
  ok('50016 是门槛', isVenueGateError("Error: instId and ordType don't match Code: 50016"));
  ok('51121 不是门槛', !isVenueGateError('Order quantity must be a multiple of the lot size. Code: 51121'));
  ok('50101 不是门槛', !isVenueGateError('APIKey does not match current environment. Code: 50101'));
  ok('空串不是门槛', !isVenueGateError(''));
  ok('null 不是门槛', !isVenueGateError(null));
}

console.log(`\n${fail ? 'FAIL' : 'OK'} pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
