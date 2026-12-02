// engine/close_converge.js
// 手动平仓「即时收敛补丁」——解决平仓后「我的仓位」/悬浮窗要等 3~15 秒才消失的问题。
//
// 根因（2026-12-03 调查）：全平成功后 writeLedger 已同步删除台账条目，主循环本就不会显示它；
// 真正让它"复活"的是 programPositions 的「补显示分支」——它从滞后约 15 秒的成交缓存
// （ui/data_refresher.js 每 5 轮≈15s 才拉一次 fills）里用 programExposureFromFills 算出敞口，
// 把刚平掉的仓重新补显示出来。
//
// 修法（fail-closed，绝不猜仓位）：
//   1) 只有后端回查真实成交张数、确认「全部成交」(remainSz===0) 才记录补丁；
//   2) 补丁带 TTL（默认 30s，足够成交缓存刷新 2 轮），到期自动失效 → 正常数据链接管；
//   3) 补丁只在「补显示分支」过滤幽灵敞口，不过滤主循环——用户重新开仓（台账有新条目）
//      仍由主循环正常显示，不受补丁影响；
//   4) 内存态、重启即失效，不落盘、不参与风控/预算闸。
//
// 纯函数（store 由调用方持有，便于单测）。

export const CLOSE_CONVERGE_TTL_MS = 30000;

export function closeConvergeKey(mode, instId, posSide) {
  return `${String(mode ?? '').toLowerCase()}|${String(instId ?? '').toUpperCase()}|${String(posSide ?? '').toLowerCase()}`;
}

// 记录一次「即时全平」：写入过期时间戳，并顺手清理已过期条目（避免 Map 无限增长）。
// 返回 store 本身，方便链式/测试。
export function markClosedNow(store, now, mode, instId, posSide, ttlMs = CLOSE_CONVERGE_TTL_MS) {
  const m = store instanceof Map ? store : new Map();
  const t = Number(now);
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : CLOSE_CONVERGE_TTL_MS;
  for (const [k, exp] of m) {
    if (!Number.isFinite(exp) || exp <= t) m.delete(k);
  }
  m.set(closeConvergeKey(mode, instId, posSide), t + ttl);
  return m;
}

// 判定某 key 是否刚被全平（TTL 内）。过期即删除并返回 false。
export function isRecentlyClosed(store, now, mode, instId, posSide) {
  const m = store instanceof Map ? store : new Map();
  const k = closeConvergeKey(mode, instId, posSide);
  const exp = m.get(k);
  if (!Number.isFinite(exp)) return false;
  if (exp <= Number(now)) {
    m.delete(k);
    return false;
  }
  return true;
}
