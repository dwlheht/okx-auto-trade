// engine/exchange_bots.js
// OKX 交易所侧机器人（DCA 马丁格尔 / 网格）只读持仓快照。
// 与程序内四种交易范围（engine/bot*.js）是两个不同来源：交易所侧机器人由 OKX 服务器托管，
// 平仓/改参只能在 OKX 网页或 App 操作，本插件绝不代管、绝不发任何机器人指令。
//
// 数据由 ui/data_refresher.js 子进程低频拉取写入只读快照，主进程只读文件、不 spawnSync。
import { okx } from './okx.js';

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const arrOf = (data) => {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  return [];
};

function call(config, argv) {
  try {
    const r = okx(config, argv, { timeoutMs: 8000 });
    return r && r.ok ? r.data : null;
  } catch {
    return null;
  }
}

// 把交易所侧 DCA 机器人订单 + 持仓详情归一成悬浮窗行结构。
// 输入：okx bot dca orders / positions 的原始 JSON；纯函数便于离线测试。
export function mapDcaBots(orders, positionsById, algoOrdType) {
  const out = [];
  for (const o of (Array.isArray(orders) ? orders : [])) {
    if (!o || String(o.state || '') !== 'running') continue;
    const algoId = String(o.algoId || '');
    if (!algoId) continue;
    const p = (positionsById && positionsById[algoId]) || {};
    const instId = String(p.instId || o.instId || '').trim().toUpperCase();
    if (!instId) continue;
    const direction = String(o.direction || 'long').toLowerCase() === 'short' ? 'short' : 'long';
    out.push({
      algoId,
      algoOrdType,
      instId,
      instType: algoOrdType === 'contract_dca' ? 'SWAP' : 'SPOT',
      direction,
      posSide: direction,
      pos: num(p.sz),
      sz: num(p.sz),
      avgPx: num(p.avgPx),
      upl: num(p.upl),
      liqPx: num(p.liqPx),
      notionalUsd: num(p.notionalUsd),
      tpPx: num(p.tpPx),
      lever: num(o.lever),
      investmentAmt: num(o.investmentAmt),
      totalPnl: num(o.totalPnl),
      source: 'exchange_bot',
    });
  }
  return out;
}

// 把交易所侧网格机器人订单 + 持仓详情归一成悬浮窗行结构。
export function mapGridBots(orders, positionsById, algoOrdType) {
  const out = [];
  for (const o of (Array.isArray(orders) ? orders : [])) {
    if (!o || String(o.state || '') !== 'running') continue;
    const algoId = String(o.algoId || '');
    if (!algoId) continue;
    const p = (positionsById && positionsById[algoId]) || {};
    const instId = String(p.instId || o.instId || '').trim().toUpperCase();
    if (!instId) continue;
    const direction = String(o.direction || '').toLowerCase();
    out.push({
      algoId,
      algoOrdType,
      instId,
      instType: algoOrdType === 'contract_grid' ? 'SWAP' : 'SPOT',
      direction,
      posSide: direction,
      pos: num(p.sz),
      sz: num(p.sz),
      avgPx: num(p.avgPx),
      upl: num(p.upl),
      liqPx: num(p.liqPx),
      notionalUsd: num(p.notionalUsd),
      lever: num(o.lever),
      investmentAmt: num(o.investmentAmt),
      totalPnl: num(o.totalPnl),
      source: 'exchange_bot',
    });
  }
  return out;
}

function positionsOf(config, algoOrdType, algoIds, kind) {
  const byId = {};
  for (const algoId of algoIds) {
    const argv = kind === 'dca'
      ? ['bot', 'dca', 'positions', '--algoOrdType', algoOrdType, '--algoId', algoId]
      : ['bot', 'grid', 'positions', '--algoOrdType', algoOrdType, '--algoId', algoId];
    const raw = call(config, argv);
    const rows = arrOf(raw);
    byId[algoId] = rows.length ? (rows[0] || {}) : (raw && typeof raw === 'object' ? raw : {});
  }
  return byId;
}

// 只读拉取四类交易所机器人（合约/现货 DCA、合约/现货网格）。
// 任一接口失败只影响该类，不影响其它类与既有持仓快照。
export function fetchExchangeBots(config) {
  const empty = { contractDca: [], spotDca: [], contractGrid: [], spotGrid: [] };
  if (!config) return empty;
  try {
    const dcaOrders = arrOf(call(config, ['bot', 'dca', 'orders', '--algoOrdType', 'contract_dca']));
    const cPos = positionsOf(config, 'contract_dca', dcaOrders.filter((o) => o?.state === 'running' && o?.algoId).map((o) => String(o.algoId)), 'dca');
    empty.contractDca = mapDcaBots(dcaOrders, cPos, 'contract_dca');
  } catch { /* 保留空 */ }
  try {
    const dcaOrders = arrOf(call(config, ['bot', 'dca', 'orders', '--algoOrdType', 'spot_dca']));
    const sPos = positionsOf(config, 'spot_dca', dcaOrders.filter((o) => o?.state === 'running' && o?.algoId).map((o) => String(o.algoId)), 'dca');
    empty.spotDca = mapDcaBots(dcaOrders, sPos, 'spot_dca');
  } catch { /* 保留空 */ }
  try {
    const gridOrders = arrOf(call(config, ['bot', 'grid', 'orders', '--algoOrdType', 'contract_grid']));
    const gPos = positionsOf(config, 'contract_grid', gridOrders.filter((o) => o?.state === 'running' && o?.algoId).map((o) => String(o.algoId)), 'grid');
    empty.contractGrid = mapGridBots(gridOrders, gPos, 'contract_grid');
  } catch { /* 保留空 */ }
  try {
    const gridOrders = arrOf(call(config, ['bot', 'grid', 'orders', '--algoOrdType', 'grid']));
    empty.spotGrid = mapGridBots(gridOrders, {}, 'grid');
  } catch { /* 保留空 */ }
  return empty;
}
