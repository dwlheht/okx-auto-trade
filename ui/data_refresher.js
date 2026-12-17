// ui/data_refresher.js
// 常驻独立子进程：定时拉取所有「只读 CLI 数据」写快照文件。
// 面板主进程只读快照文件（纯 statSync + readFileSync，微秒级），永不 spawnSync →
// 悬浮窗 / 设置页的所有请求都 <3s，不再被同步 CLI 阻塞事件循环。
//
// 用法: node ui/data_refresher.js <configPath> <snapshotFile> [intervalMs]
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { market, account, trade } from '../engine/okx.js';
import { readLedger } from '../engine/budget.js';
import { preflight } from '../engine/config.js';
import { extractNumber } from '../engine/util.js';

const [configPath, outFile, intervalArg] = process.argv.slice(2);
const INTERVAL = Math.max(3000, Number(intervalArg) || 5000);
let config;
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'));
} catch (e) {
  console.error('[refresher] 读配置失败:', e.message);
  process.exit(1);
}

function instIdsOf() {
  try {
    const led = readLedger(config);
    const entries = (led.entries || []).map((e) => String(e.instId).toUpperCase());
    const pf = preflight(config);
    const targets = (pf.tradeTargets || []).map((t) => String(t.instId).toUpperCase());
    // 关注里可能含期权/冷门交割：批量 tickers 不含 OPTION，必须靠下面的单 ticker 补齐。
    const watch = (pf.watchList || []).map((t) => String(t.instId || t).toUpperCase());
    return [...new Set([...entries, ...targets, ...watch])];
  } catch {
    return [];
  }
}

let round = 0;
let cachedIdx = null;
let cachedPositions = null;
let cachedDoctor = null;
let cachedFills = {};
let cachedAlgo = {};

function refresh() {
  const t0 = Date.now();
  round++;
  const snap = { ts: t0 };

  // CLI 分摊：重活（全市场 tickers 3 次 CLI ~7s）不要每轮都跑，否则 CPU 持续被占、
  // 主进程处理浮层请求偶发被拖到 3s+。各类数据按自身变化速度分频刷新：
  //   · 全市场 tickers：每 3 轮（约 15~20s）—— 行情展示不需要秒级
  //   · 实盘持仓：每轮（1 次 CLI）—— 浮层着色要跟上
  //   · doctor/成交/OCO：每 5 轮（低频，变化慢）
  // 快照文件只写「本轮更新的部分 + 缓存的部分」，保证每轮都有完整数据可用。
  const fullTickers = round === 1 || round % 3 === 0;
  const slowData = round === 1 || round % 5 === 0;

  // 1) ticker 索引（设置页的「主流合约/现货」表全靠它）。
  //    SWAP 必须一起拉：高频 price_refresher 只覆盖已订阅的币，
  //    主流行情表里没订阅的币（BNB/ADA/LINK/AVAX 等）否则永远是空数据。
  //    代价是每 3 轮多 1 次 CLI（约 2s / 15s），换来整张表都有价。
  if (fullTickers) {
    try {
      const idx = { ...(cachedIdx || {}) };
      for (const t of ['SWAP', 'SPOT', 'FUTURES']) {
        const r = market.tickers(config, t);
        const arr = r.ok ? (Array.isArray(r.data) ? r.data : (r.data?.data || [])) : [];
        for (const row of arr) if (row && row.instId) idx[row.instId] = row;
      }
      if (Object.keys(idx).length) cachedIdx = idx;
    } catch { /* 保留上一轮 */ }
  }
  // 1b) 批量 tickers 不含 OPTION（2798 行约 1MB，太重），冷门交割也可能漏；
  //     对「配置里关注/盯盘、但批量索引里没有」的标的逐个补单 ticker。
  //     最多 4 个、每 3 轮一次：每个单 ticker 约 0.8s CLI，不能每轮都跑。
  if (fullTickers) {
    try {
      const idx = cachedIdx || {};
      const need = instIdsOf().filter((id) => !idx[id]).slice(0, 4);
      for (const id of need) {
        const r = market.ticker(config, id);
        const row = r.ok ? (Array.isArray(r.data) ? r.data[0] : (r.data?.data?.[0])) : null;
        if (row && row.instId) idx[String(row.instId).toUpperCase()] = row;
      }
      if (Object.keys(idx).length) cachedIdx = idx;
    } catch { /* 单个标的失败不影响整轮 */ }
  }
  if (cachedIdx) snap.idx = cachedIdx;

  // 2) 实盘持仓（浮层着色 + 我的仓位）—— 每轮 1 次 CLI
  try {
    const r = account.positions(config);
    if (r.ok && Array.isArray(r.data)) {
      cachedPositions = r.data
        .filter((p) => p && p.instId && Number(p.pos) > 0)
        .map((p) => {
          const notionalUsd = extractNumber(p.notionalUsd ?? p.notionalVal);
          const avgPx = extractNumber(p.avgPx);
          const markPx = extractNumber(p.markPx);
          const liqPx = extractNumber(p.liqPx);
          const lever = extractNumber(p.lever);
          // 本金 = 各笔开仓名义之和 ÷ 最终杠杆（用户 2026-12-04 要求：
          // 倍数一样直接相加；倍数不一样换算成最终倍数的本金）。
          // notionalUsd 按 markPx 计，avgPx 是加权开仓均价：
          //   开仓名义 = Σ(sz_i × px_i × ctVal) = notionalUsd × avgPx / markPx
          // 再除最终杠杆 lever → 固定本金，不随现价波动（旧的 notionalUsd/lever 会随行情变）。
          const principal = (notionalUsd > 0 && avgPx > 0 && markPx > 0 && lever > 0)
            ? notionalUsd * avgPx / markPx / lever
            : null;
          return {
            instId: String(p.instId).toUpperCase(),
            posSide: String(p.posSide || ''),
            pos: String(p.pos),
            upl: extractNumber(p.upl),
            avgPx,
            markPx,
            liqPx,
            notionalUsd,
            margin: extractNumber(p.margin),
            // 交易所权威杠杆：倍数优先用它（台账旧条目 margin/notional 都是 0，算不出）。
            lever,
            principal,
            // 分仓合约标识：OKX 分仓模式下每个子仓位有独立 posId/开仓时间，
            // 手动仓按分仓行原样显示（2026-12-17 用户要求：显示分仓合约、不显示合仓数据）。
            posId: (p.posId != null && String(p.posId) !== '') ? String(p.posId) : null,
            cTime: Number(p.cTime) > 0 ? Number(p.cTime) : null,
          };
        });
    }
  } catch { /* 保留上一轮 */ }
  if (cachedPositions) snap.positions = cachedPositions;

  // 3) doctor（CLI 健康 + 余额）—— 每 5 轮 2 次 CLI
  if (slowData) {
    try {
      cachedDoctor = { t: market.ticker(config, 'BTC-USDT'), b: account.balance(config) };
    } catch { /* 保留上一轮 */ }
  }
  if (cachedDoctor) snap.doctor = cachedDoctor;

  // 4) 成交 + OCO 挂单（台账核对 / 分仓）—— 每 5 轮
  if (slowData) {
    const instIds = instIdsOf();
    const fillsMap = {};
    const algoMap = {};
    for (const instId of instIds) {
      try {
        const r = trade.fills(config, 'SWAP', instId);
        if (r.ok) {
          let rows = Array.isArray(r.data) ? r.data : [];
          if (rows.length && Array.isArray(rows[0]?.data)) rows = rows[0].data;
          fillsMap[instId] = rows;
        }
      } catch { /* 单个标的失败不影响其它 */ }
      try {
        const r = trade.algoOrders(config, 'SWAP', instId);
        if (r.ok) {
          let rows = Array.isArray(r.data) ? r.data : [];
          if (rows.length && Array.isArray(rows[0]?.data)) rows = rows[0].data;
          algoMap[instId] = rows.filter((x) => x && x.state === 'live' && x.ordType === 'oco');
        }
      } catch { /* 单个标的失败不影响其它 */ }
    }
    cachedFills = fillsMap;
    cachedAlgo = algoMap;
  }
  snap.fillsMap = cachedFills;
  snap.algoMap = cachedAlgo;

  // 原子写：先写临时文件再 rename，避免主进程读到半截 JSON。
  try {
    const tmp = outFile + '.tmp';
    writeFileSync(tmp, JSON.stringify(snap));
    renameSync(tmp, outFile);
    console.log(`[refresher] 快照 ${Date.now() - t0}ms, tickers=${Object.keys(snap.idx || {}).length}, pos=${(snap.positions || []).length}`);
  } catch (e) {
    console.error('[refresher] 写快照失败:', e.message);
  }
}

function loop() {
  try { refresh(); } catch (e) { console.error('[refresher] 刷新异常:', e.message); }
  setTimeout(loop, INTERVAL);
}
console.log(`[refresher] 启动，周期 ${INTERVAL}ms`);
loop();
