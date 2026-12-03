// engine/trade-sync.js
// 跨进程共享的「成交意图」：实盘(live) 下单成功后写入，模拟盘(demo) 读取并跟随。
// 用于验证策略有效性：两盘在同一时刻、同一方向、同一策略开仓，张数各按自己预算缩放。
//
// 安全边界（严格遵守）：
//   - 本模块只做「读/写一个 JSON 文件 + 幂等去重」，不下单、不碰台账、不碰预算/风控。
//   - 只有 live 能写、只有 demo 能读；其它 profile 返回 off（不参与同步）。
//   - 跟随者拿到的只是「意图」，必须回到 trader.js 走完整的风控/预算/门禁/guard 链路，
//     绝不绕过任何 fail-closed 防线。
//   - 写入用「临时文件 + rename」原子替换，避免跟随者读到半截 JSON。
//   - 记录带 TTL：过期不再跟随（避免重启后补一堆积压旧单），默认 60 秒。
//   - 默认关闭：config.engine.tradeSync.enabled !== true 时角色一律 off。
//
// 共享文件结构：
//   { updatedAt, writer:'live', orders:[{ id, instId, instType, side, posSide,
//     strategyId, tier, refPrice, slTriggerPx, tpTriggerPx, ts }] }
//   orders 最多保留 MAX_ORDERS 条（新→旧），跟随者按 id 去重（游标落 data/shared/trade-sync-cursor-demo.json）。

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SHARE_PATH = './data/shared/trade-sync-orders.json';
export const CURSOR_PATH = './data/shared/trade-sync-cursor.json';
export const ORDER_TTL_MS = 60_000;
export const MAX_ORDERS = 200;

export function syncRole(config) {
  // 明确 opt-in：只有 enabled===true 才参与，默认 off（不改变现有任何行为）。
  if (config?.engine?.tradeSync?.enabled !== true) return 'off';
  if (config?.profile === 'live') return 'writer';
  if (config?.profile === 'demo') return 'reader';
  return 'off';
}

function sharePath(config) {
  return config?.engine?.tradeSync?.sharePath || SHARE_PATH;
}
function cursorPath(config) {
  return config?.engine?.tradeSync?.cursorPath || CURSOR_PATH;
}
function ttlMs(config) {
  const n = Number(config?.engine?.tradeSync?.ttlMs);
  return Number.isFinite(n) && n > 0 ? n : ORDER_TTL_MS;
}

// 写共享订单（原子替换）。orders 为数组，新单在前。
export function writeSharedOrders(config, orders, now = Date.now()) {
  const path = sharePath(config);
  const payload = {
    updatedAt: new Date(now).toISOString(),
    writer: 'live',
    orders: Array.isArray(orders) ? orders.slice(0, MAX_ORDERS) : [],
  };
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + '.tmp';
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, path);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `写入失败：${e?.message || e}` };
  }
}

// 读共享订单。校验 writer / 时效 / 结构，任何异常 -> ok:false（跟随者 fail-safe 不跟）。
export function readSharedOrders(config, now = Date.now()) {
  const path = sharePath(config);
  try {
    if (!existsSync(path)) return { ok: false, reason: '共享订单文件不存在' };
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const updatedAt = Date.parse(raw?.updatedAt);
    if (!Number.isFinite(updatedAt)) return { ok: false, reason: 'updatedAt 无效' };
    const ageMs = now - updatedAt;
    if (ageMs > ttlMs(config)) return { ok: false, reason: `共享订单过期（${Math.round(ageMs / 1000)}s）`, ageMs };
    if (raw.writer !== 'live') return { ok: false, reason: `共享来源非 live（${raw.writer}）`, ageMs };
    if (!Array.isArray(raw.orders)) return { ok: false, reason: 'orders 不是数组', ageMs };
    // 过滤掉结构不完整的记录，避免脏数据进入下单链路；尾部过期的也一并丢弃。
    const orders = raw.orders.filter((o) => {
      if (!o || typeof o !== 'object') return false;
      if (!o.id || !o.instId || !o.side) return false;
      const ts = Date.parse(o.ts);
      if (!Number.isFinite(ts) || now - ts > ttlMs(config)) return false;
      return true;
    });
    return { ok: true, orders, updatedAt, ageMs, writer: 'live' };
  } catch (e) {
    return { ok: false, reason: `读取失败：${e?.message || e}` };
  }
}

// 读游标（已跟随过的订单 id）。文件不存在/损坏 -> 空集合（跟随者全量尝试，靠下游去重）。
export function readSyncCursor(config) {
  const path = cursorPath(config);
  try {
    if (!existsSync(path)) return { ok: false, ids: [], reason: '游标文件不存在' };
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const ids = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string') : [];
    return { ok: true, ids };
  } catch (e) {
    return { ok: false, ids: [], reason: `游标读取失败：${e?.message || e}` };
  }
}

// 写游标（原子替换）。
export function writeSyncCursor(config, ids) {
  const path = cursorPath(config);
  const payload = { updatedAt: new Date().toISOString(), ids: Array.isArray(ids) ? ids.slice(-MAX_ORDERS) : [] };
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + '.tmp';
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, path);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `游标写入失败：${e?.message || e}` };
  }
}

// writer 追加一条已成交订单：合并现有记录、按 id 去重、只保留 TTL 内的新鲜订单。
// 只有 live 能调用；跟随者不写这个文件。
export function writerAppend(config, order, now = Date.now()) {
  if (syncRole(config) !== 'writer') return { ok: false, reason: '当前角色不是 writer' };
  if (!order || !order.id || !order.instId || !order.side) return { ok: false, reason: '订单字段不完整（缺 id/instId/side）' };
  const cur = readSharedOrders(config, now);
  const existing = cur.ok ? cur.orders : [];
  const byId = new Map(existing.map((o) => [String(o.id), o]));
  byId.set(String(order.id), { ...order, ts: order.ts || new Date(now).toISOString() });
  const merged = [...byId.values()]
    .filter((o) => Number.isFinite(Date.parse(o.ts)) && now - Date.parse(o.ts) <= ttlMs(config))
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return writeSharedOrders(config, merged, now);
}

// 从共享订单里挑出「未跟随过」的记录（按时间正序，老单先跟）。
// 返回 { orders:[...], seen:[...已有id] }；reader 拿 orders 去下单，成功后把 id 并入 seen 写回游标。
export function pendingFollowOrders(sharedRead, cursorRead) {
  if (!sharedRead?.ok) return { orders: [], seen: Array.isArray(cursorRead?.ids) ? [...cursorRead.ids] : [] };
  const seen = new Set(Array.isArray(cursorRead?.ids) ? cursorRead.ids : []);
  const pending = sharedRead.orders
    .filter((o) => o && o.id && !seen.has(o.id))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  return { orders: pending, seen: [...seen] };
}

// 生成共享订单 id：用 clOrdId（全局唯一）即可，确保跟随者幂等去重。
export function orderSyncId(o) {
  return String(o?.clOrdId || o?.ordId || o?.id || '');
}
