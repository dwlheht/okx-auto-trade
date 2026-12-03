// engine/_test_trade_sync.mjs
// 同步开单共享模块测试：角色开关 / 原子读写 / TTL / 游标去重 / 脏数据过滤 / 盘别隔离。
// 纯离线：只读写临时目录，不联网、不碰真实配置。
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SHARE_PATH, CURSOR_PATH, ORDER_TTL_MS, MAX_ORDERS, syncRole,
  writeSharedOrders, readSharedOrders, readSyncCursor, writeSyncCursor,
  pendingFollowOrders, orderSyncId, writerAppend,
} from './trade-sync.js';
import { defaultConfig } from './config.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const tmp = mkdtempSync(join(tmpdir(), 'okx-trade-sync-'));
const share = join(tmp, 'shared', 'trade-sync-orders.json');
const cursor = join(tmp, 'shared', 'trade-sync-cursor.json');
function cfg(profile = 'live', enabled = true) {
  return { profile, engine: { tradeSync: { enabled, sharePath: share, cursorPath: cursor } } };
}
const ord = (id, ts, extra = {}) => ({
  id, clOrdId: id, ordId: 'o-' + id, instId: 'BTC-USDT-SWAP', instType: 'SWAP',
  side: 'buy', posSide: 'long', strategyId: 'multi-factor-trend', tier: 'aggressive',
  refPrice: 60000, ts: new Date(ts).toISOString(), ...extra,
});

console.log('[1] 角色与开关（默认关闭，不写不读）');
{
  ok('默认 off：未开启时 live 也不是 writer', syncRole({ profile: 'live' }) === 'off');
  ok('enabled=true 时 live=writer', syncRole(cfg('live')) === 'writer');
  ok('enabled=true 时 demo=reader', syncRole(cfg('demo')) === 'reader');
  ok('其它 profile=off', syncRole(cfg('watch')) === 'off');
  ok('关闭开关后 live=off', syncRole(cfg('live', false)) === 'off');
  ok('缺省路径常量正确', SHARE_PATH.endsWith('trade-sync-orders.json') && CURSOR_PATH.endsWith('trade-sync-cursor.json'));
  ok('defaultConfig 默认关闭同步', defaultConfig().engine.tradeSync.enabled === false);
  ok('defaultConfig 有 sharePath/cursorPath/ttlMs', !!defaultConfig().engine.tradeSync.sharePath && !!defaultConfig().engine.tradeSync.cursorPath && defaultConfig().engine.tradeSync.ttlMs === 60000);
}

console.log('[2] 原子写入 / 读取 / writer 校验');
{
  const now = Date.now();
  const w = writeSharedOrders(cfg('live'), [ord('a', now - 5000)]);
  ok('写入成功', w.ok, w.reason);
  ok('文件已创建', existsSync(share));
  const payload = JSON.parse(readFileSync(share, 'utf8'));
  ok('writer 恒为 live', payload.writer === 'live');
  ok('orders 正确写入', payload.orders.length === 1 && payload.orders[0].id === 'a');
  const r = readSharedOrders(cfg('demo'), now);
  ok('reader 读取成功', r.ok, r.reason);
  ok('读到订单', r.orders.length === 1 && r.orders[0].id === 'a');
  ok('writer=live 字段随读取返回', r.writer === 'live');
}

console.log('[3] TTL 过期 / 脏数据过滤 / 上限截断');
{
  const now = Date.now();
  // 整体过期：updatedAt 本身超过 TTL（模拟实盘很久没下单）
  writeSharedOrders(cfg('live'), [ord('stale', now - ORDER_TTL_MS - 1000)], now - ORDER_TTL_MS - 1000);
  const r0 = readSharedOrders(cfg('demo'), now);
  ok('整体过期 → ok:false', r0.ok === false && /过期/.test(r0.reason), r0.reason);
  const mixed = [ord('fresh', now - 1000), ord('old', now - ORDER_TTL_MS - 1000), { id: 'bad' }, null];
  writeSharedOrders(cfg('live'), mixed, now);
  const r1 = readSharedOrders(cfg('demo'), now);
  ok('混合记录：只保留新鲜且结构完整的', r1.ok && r1.orders.length === 1 && r1.orders[0].id === 'fresh', JSON.stringify(r1.orders));
  const many = Array.from({ length: MAX_ORDERS + 50 }, (_, i) => ord('id' + i, now - i * 100));
  writeSharedOrders(cfg('live'), many, now);
  ok('写入截断到 MAX_ORDERS', JSON.parse(readFileSync(share, 'utf8')).orders.length === MAX_ORDERS);
  // writer 非 live → 拒绝
  const raw = JSON.parse(readFileSync(share, 'utf8'));
  raw.writer = 'demo';
  writeFileSync(share, JSON.stringify(raw));
  ok('非 live 写入来源 → reader 拒绝', readSharedOrders(cfg('demo'), now).ok === false);
  writeSharedOrders(cfg('live'), [ord('x', now)], now);
}

console.log('[4] 游标去重 / 幂等');
{
  const now = Date.now();
  writeSharedOrders(cfg('live'), [ord('o1', now - 3000), ord('o2', now - 2000), ord('o3', now - 1000)], now);
  writeSyncCursor(cfg('demo'), ['o1']);
  const c = readSyncCursor(cfg('demo'));
  ok('游标读取成功', c.ok && c.ids.length === 1 && c.ids[0] === 'o1');
  const p = pendingFollowOrders(readSharedOrders(cfg('demo'), now), c);
  ok('已跟随的 o1 被跳过', p.orders.length === 2 && !p.orders.some((o) => o.id === 'o1'), JSON.stringify(p.orders.map((o) => o.id)));
  ok('待跟随按时间正序（老单先跟）', p.orders[0].id === 'o2' && p.orders[1].id === 'o3');
  ok('seen 保留已有 id', p.seen.includes('o1'));
  const next = [...p.seen, ...p.orders.map(orderSyncId)];
  writeSyncCursor(cfg('demo'), next);
  const p2 = pendingFollowOrders(readSharedOrders(cfg('demo'), now), readSyncCursor(cfg('demo')));
  ok('全部写回游标后无待跟随', p2.orders.length === 0);
  const p3 = pendingFollowOrders({ ok: false, reason: '过期' }, { ids: ['o1'] });
  ok('共享读取失败时 fail-safe 不跟单', p3.orders.length === 0 && p3.seen[0] === 'o1');
  ok('orderSyncId 优先 clOrdId', orderSyncId({ clOrdId: 'cl', ordId: 'od', id: 'i' }) === 'cl');
}

console.log('[5] 新增订单再次被跟随（重开仓）');
{
  const now = Date.now();
  writeSharedOrders(cfg('live'), [ord('o4', now)], now);
  const p = pendingFollowOrders(readSharedOrders(cfg('demo'), now), readSyncCursor(cfg('demo')));
  ok('新 id 不被旧游标挡住', p.orders.length === 1 && p.orders[0].id === 'o4', JSON.stringify(p.orders));
}

console.log('[6] writerAppend：writer 追加 / 去重 / 只读本盘 / TTL 清理');
{
  const now = Date.now();
  writeSyncCursor(cfg('demo'), []);
  writeSharedOrders(cfg('live'), [], now);  // 清空 [5] 残留，保证本组独立
  const wcfg = cfg('live');
  ok('writer 追加首单成功', writerAppend(wcfg, ord('w1', now - 1000), now).ok);
  ok('reader 追加被拒（只读共享）', writerAppend(cfg('demo'), ord('w2', now - 500), now).ok === false);
  ok('字段不全被拒', writerAppend(wcfg, { id: 'x' }, now).ok === false);
  ok('追加后读到 1 单', readSharedOrders(cfg('demo'), now).orders.length === 1);
  ok('同 id 追加去重（不新增）', writerAppend(wcfg, ord('w1', now - 1000), now).ok && readSharedOrders(cfg('demo'), now).orders.length === 1);
  ok('追加新单后变 2 单', writerAppend(wcfg, ord('w2', now - 500), now).ok && readSharedOrders(cfg('demo'), now).orders.length === 2);
  ok('writer 恒为 live（即便传入 reader 配置也拒）', writerAppend(cfg('demo'), ord('w3', now), now).ok === false);
  const p = pendingFollowOrders(readSharedOrders(cfg('demo'), now), readSyncCursor(cfg('demo')));
  ok('两单都待跟随且按时间正序', p.orders.length === 2 && p.orders[0].id === 'w1' && p.orders[1].id === 'w2', JSON.stringify(p.orders.map((o) => o.id)));
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n[trade-sync] ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
