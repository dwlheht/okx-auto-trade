// engine/order-guard.js
// 防重复下单的三道纵深防御（2026-12-01 重复开仓事故后新增）：
//   1) 同币开仓冷却：N 分钟内同币不再开新仓（持久状态，按 profile 隔离）；
//   2) 下单前紧邻查询：该币有未完成挂单或最近已有程序开仓成交 → 跳过；
//   3) 可用余额校验：单笔保证金同时不得超过程序预算余额与账户真实可用 USDT（取更严）。
//
// 设计原则：
//   - 全部 fail-closed：查不到、算不出、接口报错 → 拒绝下单，绝不放行；
//   - 只认程序自己的成交（clOrdId 以 okxa 开头），用户手工仓不误伤；
//   - 冷却状态落盘（临时文件 + rename 原子替换），重启后仍生效；
//   - 纯函数判定拆出来，便于离线单测（见 _test_order_guard.mjs）。
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// 冷却默认 3 分钟（用户 2026-12-01 定）；0 或负数 = 关闭冷却（不推荐）。
export const DEFAULT_COOLDOWN_MS = 3 * 60 * 1000;
export const PROGRAM_CL_ORD_PREFIX = 'okxa';

// 配置归一化：engine.orderGuard.* → { cooldownMs, checkOpenOrders, checkRecentFills, checkAvailableBalance }
export function orderGuardOf(config) {
  const g = config?.engine?.orderGuard || {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    cooldownMs: Math.max(0, num(g.cooldownMs, DEFAULT_COOLDOWN_MS)),
    checkOpenOrders: g.checkOpenOrders !== false,   // 默认开
    checkRecentFills: g.checkRecentFills !== false, // 默认开
    checkAvailableBalance: g.checkAvailableBalance !== false, // 默认开
  };
}

// 冷却状态文件路径：与台账同目录，按 profile 隔离（live/demo 各存一份）。
// 从 programLedger 路径派生：把 program_positions-*.json 换成 order-cooldown-*.json。
export function cooldownPath(config) {
  const ledger = String(config?.engine?.programLedger || './data/program_positions.json');
  // program_positions-live.json → order-cooldown-live.json
  // program_positions.json       → order-cooldown.json
  const base = ledger.replace(/program_positions(-[^.]+)?\.json$/, (_m, suffix) =>
    `order-cooldown${suffix || ''}.json`);
  return resolve(base.endsWith('.json') ? base : base + '.json');
}

// 读冷却状态 { instId|posSide: 上次开仓毫秒 }。文件损坏/不存在 → 空（不 fail-open：
// 空状态只会让"间隔检查"放行，但措施 2 的成交查询会兜底，仍是纵深防御）。
export function readCooldowns(config) {
  const p = cooldownPath(config);
  try {
    if (!existsSync(p)) return {};
    const d = JSON.parse(readFileSync(p, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch {
    return {};
  }
}

// 原子写冷却状态（临时文件 + rename）。
export function writeCooldowns(config, state) {
  const p = cooldownPath(config);
  try {
    const dir = dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmp, p);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

const keyOf = (instId, posSide) => `${String(instId).toUpperCase()}|${String(posSide || 'net').toLowerCase()}`;

// 措施1 判定：同币（同方向）是否在冷却窗口内。
// 返回 { blocked, reason, waitMs }。
export function checkCooldown(state, instId, posSide, cooldownMs, now = Date.now()) {
  const k = keyOf(instId, posSide);
  const last = Number(state[k]);
  if (!Number.isFinite(last) || last <= 0 || cooldownMs <= 0) {
    return { blocked: false, reason: null, waitMs: 0 };
  }
  const elapsed = now - last;
  if (elapsed < 0 || elapsed < cooldownMs) {
    return {
      blocked: true,
      waitMs: Math.max(0, cooldownMs - elapsed),
      reason: `同币 ${instId} ${posSide === 'short' ? '空' : '多'}仓 ${Math.ceil((cooldownMs - elapsed) / 1000)}s 前刚开过，处于 ${Math.round(cooldownMs / 60000)} 分钟冷却期内 → 本轮不开新仓`,
    };
  }
  return { blocked: false, reason: null, waitMs: 0 };
}

// 开仓成功后记录冷却时间戳（写内存 state，调用方负责 writeCooldowns 落盘）。
export function markCooldown(state, instId, posSide, now = Date.now()) {
  state[keyOf(instId, posSide)] = now;
  return state;
}

// 措施2 判定：下单前紧邻查询——有同方向的未完成挂单或最近已有程序开仓成交 → 拒绝。
// openOrders: trade.orders 的行数组；recentFills: trade.fills 的行数组（需调用方已按 instId 查询）。
// recentOpenWindowMs: 只看最近多久的开仓成交（与冷却窗口一致）。
// 返回 { blocked, reason }。任一接口数据异常（非数组）时 fail-closed。
//
// 2026-12-03 用户要求：手动挂单只暂停「同币种同方向」的自动开单，反方向与其它币种不受影响。
// 挂单方向判定优先级：posSide（long/short）> side（buy/sell）；两者都取不到时按「方向不明」
// 保守拦（fail-closed），避免一条看不懂方向的挂单被放行、与自动单对冲。
export function checkRecentActivity({ openOrders, recentFills, instId, posSide, recentOpenWindowMs, now = Date.now() }) {
  const side = String(posSide || 'net').toLowerCase();
  const openSide = side === 'short' ? 'sell' : 'buy';

  // 未完成挂单：只拦与本次开仓「同方向」的 live 委托。
  //  - 自动开多（openSide=buy）：只被同向 buy 挂单拦，反向 sell 挂单放行；
  //  - 自动开空（openSide=sell）：只被同向 sell 挂单拦，反向 buy 挂单放行；
  //  - 方向字段缺失的挂单无法判定 → 按同向保守拦（fail-closed，不与自动单对冲）。
  if (Array.isArray(openOrders)) {
    const live = openOrders.filter((o) => o && String(o.state || '').toLowerCase() === 'live');
    const sameSide = live.filter((o) => {
      const ps = String(o.posSide || '').toLowerCase();
      if (ps === 'long') return openSide === 'buy';
      if (ps === 'short') return openSide === 'sell';
      const od = String(o.side || '').toLowerCase();
      if (od === 'buy') return openSide === 'buy';
      if (od === 'sell') return openSide === 'sell';
      return true;  // 方向字段都取不到 → 保守当作同向拦
    });
    if (sameSide.length) {
      return {
        blocked: true,
        reason: `下单前查询：${instId} 有 ${sameSide.length} 笔同方向(${openSide})未完成挂单 → 跳过本次开仓，避免同币种同方向重复`,
      };
    }
  } else if (openOrders != null) {
    // 接口返回了非数组（异常）→ fail-closed
    return { blocked: true, reason: `下单前查询：${instId} 挂单查询返回异常 → fail-closed 拒单` };
  }

  // 最近成交：只看程序自己的开仓（clOrdId 前缀 okxa + 开仓方向），
  // 且在冷却窗口内 → 说明刚开过，拒绝。
  if (Array.isArray(recentFills)) {
    for (const f of recentFills) {
      if (!f || typeof f !== 'object') continue;
      const isProgram = String(f.clOrdId || '').startsWith(PROGRAM_CL_ORD_PREFIX);
      const isOpenFill = String(f.side || '').toLowerCase() === openSide;
      if (!isProgram || !isOpenFill) continue;
      const t = Number(f.fillTime ?? f.ts) || 0;
      if (t > 0 && now - t >= 0 && now - t < recentOpenWindowMs) {
        return {
          blocked: true,
          reason: `下单前查询：${instId} 最近 ${Math.round(recentOpenWindowMs / 60000)} 分钟内已有程序开仓成交（${String(f.clOrdId).slice(0, 12)}）→ 跳过本次开仓`,
        };
      }
    }
  } else if (recentFills != null) {
    return { blocked: true, reason: `下单前查询：${instId} 成交查询返回异常 → fail-closed 拒单` };
  }

  return { blocked: false, reason: null };
}

// 措施3 判定：单笔保证金不得超过账户真实可用 USDT。
// availableUsd: 账户 USDT availBal；needMargin: 本单保证金。
// 可用余额取不到（非数值）→ fail-closed 拒单。
export function checkAvailableBalance({ availableUsd, needMargin }) {
  const avail = Number(availableUsd);
  const need = Math.abs(Number(needMargin) || 0);
  if (!Number.isFinite(avail)) {
    return { pass: false, reason: '账户可用 USDT 取不到 → 无法校验保证金，fail-closed 拒单' };
  }
  if (need > avail) {
    return {
      pass: false,
      reason: `本单保证金 ${need.toFixed(2)} USDT 超过账户实际可用 ${avail.toFixed(2)} USDT → 拒单`,
    };
  }
  return { pass: true, reason: null };
}

// 从 account.balance 返回里提取 USDT 可用余额（details[ccy=USDT].availBal）。
// 取不到返回 null（调用方 fail-closed）。
export function usdtAvailableFromBalance(res) {
  if (!res || res.ok === false) return null;
  let row = Array.isArray(res.data) ? res.data[0] : res.data;
  if (Array.isArray(row?.data)) row = row.data[0];
  const details = Array.isArray(row?.details) ? row.details : null;
  if (details) {
    const usdt = details.find((d) => d && String(d.ccy).toUpperCase() === 'USDT');
    const avail = Number(usdt?.availBal);
    if (Number.isFinite(avail) && avail >= 0) return avail;
  }
  return null;
}

// 最低可用资金硬规则（用户 2026-12-22 要求）：账户可用 USDT 不到 100U 不开新单。
// 独立于 orderGuard.checkAvailableBalance 开关（该开关不能关闭或放宽本规则）；
// 只用于开单路径，平仓/减仓不受此限。可用资金取不到 → fail-closed 拒开单。
export const MIN_OPEN_AVAILABLE_USD = 100;
export function checkMinOpenAvailable({ availableUsd }) {
  if (availableUsd === null || availableUsd === undefined || availableUsd === '') {
    return { pass: false, reason: `账户可用 USDT 取不到 → 无法校验最低可用资金 ${MIN_OPEN_AVAILABLE_USD}U，fail-closed 拒开单` };
  }
  const avail = Number(availableUsd);
  if (!Number.isFinite(avail) || avail < 0) {
    return { pass: false, reason: `账户可用 USDT 取不到 → 无法校验最低可用资金 ${MIN_OPEN_AVAILABLE_USD}U，fail-closed 拒开单` };
  }
  if (avail < MIN_OPEN_AVAILABLE_USD) {
    return { pass: false, reason: `账户可用资金 ${avail.toFixed(2)}U 不到 ${MIN_OPEN_AVAILABLE_USD}U → 不开单` };
  }
  return { pass: true, reason: null };
}
