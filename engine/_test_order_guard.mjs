// engine/_test_order_guard.mjs
// order-guard 三道防线的离线单测（不联网、不下单）。
import { strict as assert } from 'node:assert';
import {
  DEFAULT_COOLDOWN_MS, orderGuardOf, cooldownPath, readCooldowns, writeCooldowns,
  checkCooldown, markCooldown, checkRecentActivity, checkAvailableBalance,
  usdtAvailableFromBalance, checkMinOpenAvailable, MIN_OPEN_AVAILABLE_USD,
} from './order-guard.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

console.log('[1] 配置归一化 orderGuardOf');
{
  ok('默认冷却 3 分钟', DEFAULT_COOLDOWN_MS === 180000, String(DEFAULT_COOLDOWN_MS));
  const d = orderGuardOf({});
  ok('缺省全开', d.cooldownMs === 180000 && d.checkOpenOrders && d.checkRecentFills && d.checkAvailableBalance, JSON.stringify(d));
  const c = orderGuardOf({ engine: { orderGuard: { cooldownMs: 60000, checkOpenOrders: false, checkRecentFills: false, checkAvailableBalance: false } } });
  ok('自定义生效', c.cooldownMs === 60000 && !c.checkOpenOrders && !c.checkRecentFills && !c.checkAvailableBalance, JSON.stringify(c));
  ok('负数冷却被夹到 0', orderGuardOf({ engine: { orderGuard: { cooldownMs: -5 } } }).cooldownMs === 0);
  ok('非法冷却回退默认', orderGuardOf({ engine: { orderGuard: { cooldownMs: 'abc' } } }).cooldownMs === 180000);
}

console.log('[2] 冷却路径按 profile 隔离');
{
  const live = cooldownPath({ engine: { programLedger: './data/program_positions-live.json' } });
  const demo = cooldownPath({ engine: { programLedger: './data/program_positions-demo.json' } });
  ok('live/demo 路径不同', live !== demo, `${live} vs ${demo}`);
  ok('live 文件名正确', live.endsWith('/order-cooldown-live.json'), live);
  ok('无后缀台账文件名正确', cooldownPath({ engine: { programLedger: './data/program_positions.json' } }).endsWith('/order-cooldown.json'));
}

console.log('[3] 措施1：同币冷却判定');
{
  const now = 1_800_000_000_000;
  const state = {};
  ok('无记录 → 放行', checkCooldown(state, 'BTC-USDT-SWAP', 'long', 180000, now).blocked === false);
  markCooldown(state, 'BTC-USDT-SWAP', 'long', now - 60000);
  const a = checkCooldown(state, 'BTC-USDT-SWAP', 'long', 180000, now);
  ok('60s 前开过 → 拦截', a.blocked === true, JSON.stringify(a));
  ok('剩余等待约 120s', a.waitMs >= 119000 && a.waitMs <= 120000, String(a.waitMs));
  const b = checkCooldown(state, 'BTC-USDT-SWAP', 'long', 180000, now + 130000);
  ok('超过 3 分钟 → 放行', b.blocked === false);
  ok('同币不同方向不受影响', checkCooldown(state, 'BTC-USDT-SWAP', 'short', 180000, now).blocked === false);
  ok('不同币不受影响', checkCooldown(state, 'ETH-USDT-SWAP', 'long', 180000, now).blocked === false);
  ok('冷却关闭(0) → 全放行', checkCooldown(state, 'BTC-USDT-SWAP', 'long', 0, now).blocked === false);
}

console.log('[4] 措施2：下单前查询挂单 + 最近成交');
{
  const now = 1_800_000_000_000;
  const base = { instId: 'ETH-USDT-SWAP', posSide: 'long', recentOpenWindowMs: 180000, now };
  // 挂单
  const liveOrder = [{ state: 'live', ordId: 'x1' }];
  ok('有未完成挂单 → 拦截', checkRecentActivity({ ...base, openOrders: liveOrder, recentFills: [] }).blocked === true);
  const filledOrder = [{ state: 'filled', ordId: 'x1' }];
  ok('只有已成交挂单 → 放行', checkRecentActivity({ ...base, openOrders: filledOrder, recentFills: [] }).blocked === false);

  // 2026-12-03 同币种同方向挂单判定（手动挂单只暂停同方向自动开单）
  ok('开多 + 同向 buy 挂单 → 拦截',
    checkRecentActivity({ ...base, openOrders: [{ state: 'live', side: 'buy', ordId: 'm1' }], recentFills: [] }).blocked === true);
  ok('开多 + 反向 sell 挂单 → 放行',
    checkRecentActivity({ ...base, openOrders: [{ state: 'live', side: 'sell', ordId: 'm2' }], recentFills: [] }).blocked === false);
  ok('开多 + 同向 long(posSide) 挂单 → 拦截',
    checkRecentActivity({ ...base, openOrders: [{ state: 'live', posSide: 'long', ordId: 'm3' }], recentFills: [] }).blocked === true);
  ok('开多 + 反向 short(posSide) 挂单 → 放行',
    checkRecentActivity({ ...base, openOrders: [{ state: 'live', posSide: 'short', ordId: 'm4' }], recentFills: [] }).blocked === false);
  const shortBase2 = { ...base, posSide: 'short' };
  ok('开空 + 同向 sell 挂单 → 拦截',
    checkRecentActivity({ ...shortBase2, openOrders: [{ state: 'live', side: 'sell', ordId: 'm5' }], recentFills: [] }).blocked === true);
  ok('开空 + 反向 buy 挂单 → 放行',
    checkRecentActivity({ ...shortBase2, openOrders: [{ state: 'live', side: 'buy', ordId: 'm6' }], recentFills: [] }).blocked === false);
  ok('混合挂单：只有反向 + 已成交 → 放行',
    checkRecentActivity({ ...base, openOrders: [
      { state: 'live', side: 'sell' }, { state: 'filled', side: 'buy' },
    ], recentFills: [] }).blocked === false);
  ok('混合挂单：含一笔同向 live → 拦截',
    checkRecentActivity({ ...base, openOrders: [
      { state: 'live', side: 'sell' }, { state: 'live', side: 'buy' },
    ], recentFills: [] }).blocked === true);
  ok('方向字段全缺的挂单 → 保守拦截(fail-closed)',
    checkRecentActivity({ ...base, openOrders: [{ state: 'live', ordId: 'm?' }], recentFills: [] }).blocked === true);
  // 最近程序开仓成交
  const progFill = [{ clOrdId: 'okxamxABC', side: 'buy', fillTime: String(now - 60000), posSide: 'long', fillSz: '0.3' }];
  ok('最近程序开仓成交 → 拦截', checkRecentActivity({ ...base, openOrders: [], recentFills: progFill }).blocked === true);
  const oldFill = [{ clOrdId: 'okxamxABC', side: 'buy', fillTime: String(now - 300000), posSide: 'long' }];
  ok('超出窗口的开仓成交 → 放行', checkRecentActivity({ ...base, openOrders: [], recentFills: oldFill }).blocked === false);
  const manualFill = [{ clOrdId: '', side: 'buy', fillTime: String(now - 60000), posSide: 'long' }];
  ok('手工开仓成交不误伤', checkRecentActivity({ ...base, openOrders: [], recentFills: manualFill }).blocked === false);
  const closeFill = [{ clOrdId: 'okxamxABC', side: 'sell', fillTime: String(now - 60000), posSide: 'long' }];
  ok('程序平仓成交不算开仓', checkRecentActivity({ ...base, openOrders: [], recentFills: closeFill }).blocked === false);
  // 空单方向
  const shortBase = { ...base, posSide: 'short' };
  const shortOpen = [{ clOrdId: 'okxamxSHORT', side: 'sell', fillTime: String(now - 60000), posSide: 'short' }];
  ok('空单开仓方向(sell)正确识别', checkRecentActivity({ ...shortBase, openOrders: [], recentFills: shortOpen }).blocked === true);
  // 未提供（undefined）= 该防线未启用 → 放行；非数组且非 null 的异常 → fail-closed 拦截
  ok('挂单 undefined → 放行(未提供)', checkRecentActivity({ ...base, openOrders: undefined, recentFills: [] }).blocked === false);
  ok('成交 undefined → 放行(未提供)', checkRecentActivity({ ...base, openOrders: [], recentFills: undefined }).blocked === false);
  ok('挂单异常结构(非数组字符串) → fail-closed 拦截',
    checkRecentActivity({ ...base, openOrders: 'BAD', recentFills: [] }).blocked === true);
  ok('成交异常结构(非数组字符串) → fail-closed 拦截',
    checkRecentActivity({ ...base, openOrders: [], recentFills: 'BAD' }).blocked === true);
}

console.log('[5] 措施3：账户可用余额校验');
{
  ok('保证金小于可用 → 通过', checkAvailableBalance({ availableUsd: 112, needMargin: 5 }).pass === true);
  ok('保证金超过可用 → 拒绝', checkAvailableBalance({ availableUsd: 3, needMargin: 5 }).pass === false);
  ok('刚好等于可用 → 通过', checkAvailableBalance({ availableUsd: 5, needMargin: 5 }).pass === true);
  ok('可用取不到 → fail-closed', checkAvailableBalance({ availableUsd: null, needMargin: 5 }).pass === false);
  ok('可用为 NaN → fail-closed', checkAvailableBalance({ availableUsd: 'abc', needMargin: 5 }).pass === false);
}

console.log('[6] 从 balance 提取 USDT 可用余额');
{
  const bal = { ok: true, data: [{ totalEq: '125', details: [
    { ccy: 'BTC', availBal: '0.5' },
    { ccy: 'USDT', availBal: '112.7359812' },
  ] }] };
  ok('提取 USDT availBal', Math.abs(usdtAvailableFromBalance(bal) - 112.7359812) < 1e-9, String(usdtAvailableFromBalance(bal)));
  ok('无 USDT 明细 → null', usdtAvailableFromBalance({ ok: true, data: [{ details: [{ ccy: 'BTC', availBal: '1' }] }] }) === null);
  ok('接口失败 → null', usdtAvailableFromBalance({ ok: false, error: 'x' }) === null);
  const wrapped = { ok: true, data: [{ data: [{ details: [{ ccy: 'USDT', availBal: '99' }] }] }] };
  ok('嵌套 data 结构也能提取', usdtAvailableFromBalance(wrapped) === 99);
}

console.log('[7] 最低可用资金规则：可用 USDT 不到 100U 不开单');
{
  ok('常量 MIN_OPEN_AVAILABLE_USD=100', MIN_OPEN_AVAILABLE_USD === 100);
  ok('可用=100 → 通过（刚好 100U）', checkMinOpenAvailable({ availableUsd: 100 }).pass === true);
  ok('可用=123.45 → 通过', checkMinOpenAvailable({ availableUsd: 123.45 }).pass === true);
  ok('可用=99.99 → 拒绝', checkMinOpenAvailable({ availableUsd: 99.99 }).pass === false);
  ok('可用=0 → 拒绝', checkMinOpenAvailable({ availableUsd: 0 }).pass === false);
  ok('可用负数 → 拒绝（fail-closed）', checkMinOpenAvailable({ availableUsd: -1 }).pass === false);
  ok('可用 null → fail-closed 拒绝', checkMinOpenAvailable({ availableUsd: null }).pass === false);
  ok('可用 undefined → fail-closed 拒绝', checkMinOpenAvailable({ availableUsd: undefined }).pass === false);
  ok('可用空串 → fail-closed 拒绝', checkMinOpenAvailable({ availableUsd: '' }).pass === false);
  ok('可用非数字 → fail-closed 拒绝', checkMinOpenAvailable({ availableUsd: 'abc' }).pass === false);
  ok('拒绝原因含 100U', /100/.test(checkMinOpenAvailable({ availableUsd: 50 }).reason || ''));
  ok('拒绝原因含实际不足金额', /50\.00/.test(checkMinOpenAvailable({ availableUsd: 50 }).reason || ''));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
