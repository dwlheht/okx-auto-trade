// engine/_test_liquidation_gate.mjs
// 开仓前清算地图方向门禁回归：过滤冲突方向、1.5% 近处 / 1.2 倍阈值、过期与缺失 fail-closed。
import { strict as assert } from 'node:assert';
import { checkLiquidationDirection, NEAR_DISTANCE_PCT, DOMINANCE_RATIO } from './liquidation-gate.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const now = Date.parse('2026-12-30T02:24:36.000Z');
const base = {
  ok: true, source: 'coinglass-liq-heatmap', basePrice: 48281.4,
  updatedAt: '2026-12-30T02:24:35.895Z',
  levels: [
    { price: 48656.4, side: '空单清算', amountUsd: 3315870 }, // +0.78%
    { price: 48494.2, side: '空单清算', amountUsd: 2689032 }, // +0.44%
    { price: 47629.3, side: '多单清算', amountUsd: 2181280 }, // -1.35%
    { price: 46331.8, side: '多单清算', amountUsd: 2170537 }, // -4.04% 远处
  ],
};

console.log('[1] 阈值常量');
ok('近处 1.5%、金额差 1.2 倍', NEAR_DISTANCE_PCT === 1.5 && DOMINANCE_RATIO === 1.2);

console.log('[2] 上方空单清算密集（轧空区）→ 只许做多');
{
  const short = checkLiquidationDirection({ signal: { instId: 'BTC-USDT-SWAP', posSide: 'short', refPrice: 48004 }, map: base, now });
  const long = checkLiquidationDirection({ signal: { instId: 'BTC-USDT-SWAP', posSide: 'long', refPrice: 48004 }, map: base, now });
  ok('short 被否决', short.pass === false && short.allowedSide === 'long', JSON.stringify(short));
  ok('long 放行', long.pass === true && long.allowedSide === 'long', JSON.stringify(long));
  ok('仅统计 1.5% 内档位（上方 6.0M / 下方 2.2M）', Math.abs(short.aboveUsd - 6004902) < 1 && Math.abs(short.belowUsd - 2181280) < 1, JSON.stringify(short));
  ok('nearCount = 3', short.nearCount === 3, String(short.nearCount));
}

console.log('[3] 下方多单清算密集（轧多区）→ 只许做空');
{
  const map = { ...base, levels: [
    { price: 48656.4, side: '空单清算', amountUsd: 1000000 },
    { price: 47629.3, side: '多单清算', amountUsd: 3000000 },
    { price: 47700.0, side: '多单清算', amountUsd: 2000000 },
  ] };
  const short = checkLiquidationDirection({ signal: { instId: 'BTC-USDT-SWAP', posSide: 'short', refPrice: 48281 }, map, now });
  const long = checkLiquidationDirection({ signal: { instId: 'BTC-USDT-SWAP', posSide: 'long', refPrice: 48281 }, map, now });
  ok('short 放行', short.pass === true && short.allowedSide === 'short', JSON.stringify(short));
  ok('long 被否决', long.pass === false && long.allowedSide === 'short', JSON.stringify(long));
}

console.log('[4] 两侧金额差未到 1.2 倍 → 两向均放行');
{
  const map = { ...base, levels: [
    { price: 48494.2, side: '空单清算', amountUsd: 2000000 },
    { price: 47629.3, side: '多单清算', amountUsd: 2000000 },
  ] };
  const a = checkLiquidationDirection({ signal: { posSide: 'short', refPrice: 48281 }, map, now });
  const b = checkLiquidationDirection({ signal: { posSide: 'long', refPrice: 48281 }, map, now });
  ok('short/long 均放行且 allowedSide=both', a.pass && b.pass && a.allowedSide === 'both');
}

console.log('[5] 近处无清算档位 → 不因地图否决');
{
  const map = { ...base, levels: [{ price: 51000, side: '空单清算', amountUsd: 5000000 }] };
  const a = checkLiquidationDirection({ signal: { posSide: 'short', refPrice: 48281 }, map, now });
  ok('无近处档位 → 放行', a.pass === true && a.nearCount === 0, JSON.stringify(a));
}

console.log('[6] fail-closed');
{
  const stale = checkLiquidationDirection({ signal: { posSide: 'long', refPrice: 48281 }, map: { ...base, updatedAt: '2026-12-30T01:00:00.000Z' }, now });
  ok('地图过期 → 拒单', stale.pass === false && /过期/.test(stale.reason), JSON.stringify(stale));
  const empty = checkLiquidationDirection({ signal: { posSide: 'long', refPrice: 48281 }, map: null, now });
  ok('地图缺失 → 拒单', empty.pass === false && /缺失/.test(empty.reason), JSON.stringify(empty));
  const badPrice = checkLiquidationDirection({ signal: { posSide: 'long', refPrice: 48281 }, map: { ...base, basePrice: 0 }, now });
  ok('基准价无效 → 拒单', badPrice.pass === false, JSON.stringify(badPrice));
  const badSide = checkLiquidationDirection({ signal: { posSide: 'net', refPrice: 48281 }, map: base, now });
  ok('方向无法判定 → 拒单', badSide.pass === false, JSON.stringify(badSide));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
