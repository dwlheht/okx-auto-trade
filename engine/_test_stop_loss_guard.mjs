// engine/_test_stop_loss_guard.mjs
// 强制止损闸纯函数测试（engine/stop-loss-guard.js）。
// 覆盖：期权豁免、正常多/空单、止损缺失/非数/非正、开仓价非法、方向错误、侧向错误。
// 用户 2026-12-21 要求：程序开仓必须带合法止损位，绝不裸仓（fail-closed）。
import { stopLossGuard } from './stop-loss-guard.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' | ' + JSON.stringify(extra) : ''}`); }
};

const cfg = {}; // guard 目前不读配置，保留参数位置便于未来扩展

// [1] 期权买方豁免
{
  const r = stopLossGuard({ instType: 'OPTION', side: 'buy', refPrice: 0.05, slTriggerPx: null }, cfg);
  ok('[1] 期权豁免通过', r.pass === true && r.exempt === true, r);
}

// [2] 正常多单 / 空单
{
  const long = stopLossGuard({ instType: 'SWAP', side: 'buy', refPrice: 60000, slTriggerPx: 58080 }, cfg);
  ok('[2] 多单止损低于开仓价通过', long.pass === true && long.exempt === false, long);
  const short = stopLossGuard({ instType: 'FUTURES', side: 'sell', refPrice: 60000, slTriggerPx: 61920 }, cfg);
  ok('[2] 空单止损高于开仓价通过', short.pass === true, short);
  const spot = stopLossGuard({ instType: 'SPOT', side: 'buy', refPrice: 60000, slTriggerPx: 58080 }, cfg);
  ok('[2] 现货多单通过', spot.pass === true, spot);
}

// [3] 止损位缺失 / 非数 / 非正 → fail-closed
{
  for (const [name, sl] of [
    ['缺失', undefined], ['null', null], ['非数', 'abc'], ['NaN', NaN],
    ['0', 0], ['负数', -100],
  ]) {
    const r = stopLossGuard({ instType: 'SWAP', side: 'buy', refPrice: 60000, slTriggerPx: sl }, cfg);
    ok(`[3] 止损${name}拒单`, r.pass === false, r);
  }
}

// [4] 开仓价非法 → fail-closed
{
  for (const [name, ref] of [
    ['缺失', undefined], ['0', 0], ['负数', -1], ['非数', 'x'],
  ]) {
    const r = stopLossGuard({ instType: 'SWAP', side: 'buy', refPrice: ref, slTriggerPx: 58080 }, cfg);
    ok(`[4] 开仓价${name}拒单`, r.pass === false, r);
  }
}

// [5] 方向非法 → fail-closed
{
  for (const side of ['hold', '', undefined, 'BUY_LONG']) {
    const r = stopLossGuard({ instType: 'SWAP', side, refPrice: 60000, slTriggerPx: 58080 }, cfg);
    ok(`[5] 方向 ${JSON.stringify(side)} 拒单`, r.pass === false, r);
  }
}

// [6] 止损侧向错误 → fail-closed
{
  const longBad = stopLossGuard({ instType: 'SWAP', side: 'buy', refPrice: 60000, slTriggerPx: 61920 }, cfg);
  ok('[6] 多单止损高于开仓价拒单', longBad.pass === false, longBad);
  const longEq = stopLossGuard({ instType: 'SWAP', side: 'buy', refPrice: 60000, slTriggerPx: 60000 }, cfg);
  ok('[6] 多单止损等于开仓价拒单', longEq.pass === false, longEq);
  const shortBad = stopLossGuard({ instType: 'SWAP', side: 'sell', refPrice: 60000, slTriggerPx: 58080 }, cfg);
  ok('[6] 空单止损低于开仓价拒单', shortBad.pass === false, shortBad);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
