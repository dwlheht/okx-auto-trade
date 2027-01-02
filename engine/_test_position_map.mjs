// engine/_test_position_map.mjs
// 持仓映射纯函数测试：OKX account/positions 原始行 → 面板/浮层统一结构。
// 不联网、不下单、不碰真实配置。
import { mapExchangePositions } from './position_map.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

console.log('[1] 基础过滤');
{
  ok('非数组 → 空数组', mapExchangePositions(null).length === 0 && mapExchangePositions({}).length === 0);
  const rows = [
    { instId: 'btc-usdt-swap', pos: '1', posSide: 'long' },
    { instId: 'ETH-USDT-SWAP', pos: '0', posSide: 'long' },
    { instId: 'SOL-USDT-SWAP', pos: '-2', posSide: 'short' },
    { pos: '1' },
    null,
  ];
  const out = mapExchangePositions(rows);
  ok('过滤非正张数与缺 instId 行', out.length === 1 && out[0].instId === 'BTC-USDT-SWAP');
  ok('张数保留原始字符串', out[0].pos === '1' && out[0].posSide === 'long');
}

console.log('[2] 字段与本金计算');
{
  const out = mapExchangePositions([{
    instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '2',
    upl: '12.5', avgPx: '100', markPx: '110', liqPx: '50',
    notionalUsd: '1000', margin: '100', lever: '10',
    posId: '4186261836268466177', cTime: '1797262724843',
  }]);
  ok('映射出一条', out.length === 1);
  const p = out[0];
  ok('upl 数值化', p.upl === 12.5);
  ok('avgPx/markPx/liqPx 数值化', p.avgPx === 100 && p.markPx === 110 && p.liqPx === 50);
  ok('notionalUsd/margin/lever 数值化', p.notionalUsd === 1000 && p.margin === 100 && p.lever === 10);
  ok('principal = notional*avgPx/markPx/lever', Math.abs(p.principal - (1000 * 100 / 110 / 10)) < 1e-9);
  ok('posId 转字符串（超长数字不丢精度）', p.posId === '4186261836268466177');
  ok('cTime 数值化', p.cTime === 1797262724843);
}

console.log('[3] 回退字段与缺失值');
{
  const out = mapExchangePositions([
    { instId: 'ETH-USDT-SWAP', pos: '3', posSide: 'short', notionalVal: '300', avgPx: '0', markPx: '2', lever: '5' },
    { instId: 'SOL-USDT-SWAP', pos: '1', posSide: 'long' },
  ]);
  ok('notionalVal 回退为 notionalUsd', out[0].notionalUsd === 300);
  ok('avgPx 为 0 时 principal=null', out[0].principal === null);
  ok('缺 posId → null，缺 cTime → null', out[1].posId === null && out[1].cTime === null);
  ok('缺 upl → null', out[1].upl === null || out[1].upl === 0);
}

console.log('[4] 分仓合约逐行保留，不合并');
{
  const out = mapExchangePositions([
    { instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '1', posId: '111', cTime: '100' },
    { instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '2', posId: '222', cTime: '200' },
  ]);
  ok('同一 instId+posSide 两行分仓都在', out.length === 2);
  ok('posId 各不相同', out[0].posId === '111' && out[1].posId === '222');
  ok('张数各自保留', out[0].pos === '1' && out[1].pos === '2');
}

console.log('[5] 交易所占用保证金（与 OKX APP 对齐）');
{
  const out = mapExchangePositions([
    { instId: 'ZEC-USDT-SWAP', posSide: 'long', pos: '126', avgPx: '978', markPx: '908.39',
      notionalUsd: '1143.175022892', lever: '75', margin: '', imr: '15.260952', upl: '-87.7086' },
    { instId: 'ETH-USDT-SWAP', posSide: 'long', pos: '60.64', avgPx: '1538.79', markPx: '1529.02',
      notionalUsd: '9260.5727479456', lever: '19', margin: '491.11697684210526', imr: '', upl: '-59.24528' },
    { instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '1', avgPx: '100', markPx: '110',
      notionalUsd: '1000', lever: '10' },
  ]);
  ok('实盘 margin 为空时取 imr', Math.abs(out[0].exchangeMargin - 15.260952) < 1e-9);
  ok('实盘 principal 仍是固定开仓本金', Math.abs(out[0].principal - (1143.175022892 * 978 / 908.39 / 75)) < 1e-9);
  ok('模拟盘取 margin', Math.abs(out[1].exchangeMargin - 491.11697684210526) < 1e-9);
  ok('margin/imr 都缺时 exchangeMargin=null（前端回退 principal）', out[2].exchangeMargin === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
