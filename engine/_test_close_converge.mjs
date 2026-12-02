// engine/_test_close_converge.mjs
// 手动平仓「即时收敛补丁」纯函数测试。不联网、不下单、不碰真实配置。
import {
  CLOSE_CONVERGE_TTL_MS, closeConvergeKey, markClosedNow, isRecentlyClosed,
} from './close_converge.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

console.log('[1] key 归一化');
{
  ok('mode/instId/posSide 大小写归一', closeConvergeKey('LIVE', 'eth-usdt-swap', 'LONG') === 'live|ETH-USDT-SWAP|long');
  ok('不同盘不同 key', closeConvergeKey('live', 'ETH', 'long') !== closeConvergeKey('demo', 'ETH', 'long'));
  ok('不同方向不同 key', closeConvergeKey('live', 'ETH', 'long') !== closeConvergeKey('live', 'ETH', 'short'));
}

console.log('[2] mark / is 基本行为');
{
  const t = 100000;
  const s = new Map();
  ok('未记录 → false', isRecentlyClosed(s, t, 'demo', 'ETH-USDT-SWAP', 'long') === false);
  markClosedNow(s, t, 'demo', 'ETH-USDT-SWAP', 'long');
  ok('记录后 → true', isRecentlyClosed(s, t, 'demo', 'ETH-USDT-SWAP', 'long') === true);
  ok('TTL 内 → true', isRecentlyClosed(s, t + CLOSE_CONVERGE_TTL_MS - 1, 'demo', 'ETH-USDT-SWAP', 'long') === true);
  ok('到期 → false', isRecentlyClosed(s, t + CLOSE_CONVERGE_TTL_MS, 'demo', 'ETH-USDT-SWAP', 'long') === false);
  ok('到期后条目被清理', s.size === 0);
}

console.log('[3] fail-closed 边界');
{
  const t = 100000;
  const s = new Map();
  markClosedNow(s, t, 'live', 'BTC-USDT-SWAP', 'short', 5000);
  ok('自定义 TTL 生效', isRecentlyClosed(s, t + 4999, 'live', 'BTC-USDT-SWAP', 'short') === true
    && isRecentlyClosed(s, t + 5000, 'live', 'BTC-USDT-SWAP', 'short') === false);
  ok('别的 key 不受影响', isRecentlyClosed(s, t, 'live', 'BTC-USDT-SWAP', 'long') === false);
  ok('非法 now 不误判为有效', isRecentlyClosed(s, NaN, 'live', 'BTC-USDT-SWAP', 'short') === false);
  // 旧过期条目在 mark 新条目时被清理
  markClosedNow(s, t + 10000, 'live', 'ETH-USDT-SWAP', 'long');
  ok('mark 时清理过期条目', s.size === 1 && s.has(closeConvergeKey('live', 'ETH-USDT-SWAP', 'long')));
}

console.log('[4] 重新开仓不被补丁误伤');
{
  const t = 100000;
  const s = new Map();
  markClosedNow(s, t, 'demo', 'SOL-USDT-SWAP', 'short');
  // 重新开仓走主循环（台账有新条目），补丁只用于补显示分支过滤；此处仅验证补丁本身不主动屏蔽新开仓：
  // isRecentlyClosed 只回答「刚全平」，不代表「不许显示」——由调用方决定用途。
  ok('补丁只是标记，不等于禁用', isRecentlyClosed(s, t, 'demo', 'SOL-USDT-SWAP', 'short') === true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
