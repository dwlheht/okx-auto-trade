// 交易范围「类型」配置 + 手动/自动组单 — 离线单测。
// 覆盖：仅 SWAP/SPOT 白名单（2026-12-26 交割与期权已移除）、normalizeScopeTypes 校验、
//       allowedInstTypes 收窄、manualPlaceArgs/placeOrderArgs 的 argv。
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

console.log('[1] 类型白名单：仅 SWAP/SPOT（交割与期权已移除）');
{
  ok('ALLOWED 恰为 SWAP/SPOT',
    JSON.stringify(ALLOWED_INST_TYPES) === JSON.stringify(['SWAP', 'SPOT']),
    ALLOWED_INST_TYPES.join(','));
  ok('ALLOWED 不含 OPTION', !isAllowedInstType('OPTION'));
  ok('ALLOWED 不含 FUTURES', !isAllowedInstType('FUTURES'));
  ok('WATCHABLE 不含 OPTION', !WATCHABLE_INST_TYPES.includes('OPTION'));
  ok('WATCHABLE 不含 FUTURES', !WATCHABLE_INST_TYPES.includes('FUTURES'));
  ok('MANUAL 不含 OPTION', !isManualInstType('OPTION'));
  ok('MANUAL 含 SPOT', isManualInstType('SPOT'));
  ok('MANUAL 含 SWAP', isManualInstType('SWAP'));
  ok('MANUAL 拒 FOOBAR', !isManualInstType('FOOBAR'));
  ok('大小写不敏感', isManualInstType('spot') && isAllowedInstType('swap'));
}

console.log('[2] normalizeScopeTypes：校验 + 规范化');
{
  ok('合法两项原样', JSON.stringify(normalizeScopeTypes(['SWAP', 'SPOT'])) === '["SWAP","SPOT"]');
  ok('小写转大写', JSON.stringify(normalizeScopeTypes(['swap'])) === '["SWAP"]');
  ok('去重保持顺序', JSON.stringify(normalizeScopeTypes(['SWAP', 'swap', 'SPOT'])) === '["SWAP","SPOT"]');
  ok('单项合法', JSON.stringify(normalizeScopeTypes(['SPOT'])) === '["SPOT"]');
  let threw = false, msg = '';
  try { normalizeScopeTypes([]); } catch (e) { threw = true; msg = e.message; }
  ok('空数组拒绝', threw && msg.includes('至少'), msg);
  threw = false; msg = '';
  try { normalizeScopeTypes(['SWAP', 'OPTION']); } catch (e) { threw = true; msg = e.message; }
  ok('含 OPTION 被拒', threw && msg.includes('OPTION'), msg);
  threw = false; msg = '';
  try { normalizeScopeTypes(['SWAP', 'FUTURES']); } catch (e) { threw = true; msg = e.message; }
  ok('含 FUTURES 被拒', threw && msg.includes('FUTURES'), msg);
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
  ok('OPTION 被过滤（已移除）', JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['OPTION'] } })) === '[]');
  ok('混合保留合法项',
    JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['SPOT', 'OPTION'] } })) === '["SPOT"]');
  ok('未知类型被过滤',
    JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['SPOT', 'BOGUS'] } })) === '["SPOT"]');
  ok('大小写兼容',
    JSON.stringify(allowedInstTypes({ scope: { allowedInstTypes: ['spot'] } })) === '["SPOT"]');
}

console.log('[4] manualPlaceArgs：仅 SWAP/SPOT，期权与交割被拒');
{
  let threw = false, msg = '';
  try {
    manualPlaceArgs('OPTION', { instId: 'ETH-USD-261202-1200-C', side: 'buy', ordType: 'market', sz: 1, tdMode: 'isolated', px: 0.007 });
  } catch (e) { threw = true; msg = e.message; }
  ok('期权下单被拒', threw && /OPTION/.test(msg), msg);

  threw = false; msg = '';
  try {
    manualPlaceArgs('FUTURES', { instId: 'BTC-USD-261225', side: 'buy', ordType: 'market', sz: 1, tdMode: 'isolated' });
  } catch (e) { threw = true; msg = e.message; }
  ok('交割下单被拒', threw && /FUTURES/.test(msg), msg);

  threw = false; msg = '';
  try {
    placeOrderArgs('OPTION', { instId: 'ETH-USD-261225-2000-C', side: 'buy', sz: 2, tdMode: 'isolated', px: 0.007, reduceOnly: false });
  } catch (e) { threw = true; msg = e.message; }
  ok('自动路径期权下单被拒', threw && /OPTION/.test(msg), msg);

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

console.log('[5] trade.placeManual 是唯一手动下单入口');
{
  ok('trade.placeManual 存在', typeof trade.placeManual === 'function');
  ok('trade.place 仍存在（自动路径不变）', typeof trade.place === 'function');
}

console.log('[6] 交易所门槛错误识别（不应触发熔断）');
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
