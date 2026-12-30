// engine/liquidation-gate.js
// 开新仓前的「CoinGlass 清算地图方向门禁」（用户 2026-12-30 确认）：
//   - 只过滤冲突方向，不改技术信号的择时/止损止盈；
//   - 近处清算区 = 当前价 1.5% 内的档位，两侧金额差 ≥ 1.2 倍视为单边密集；
//   - 上方空单清算密集（轧空区）→ 只许做多、否决做空；下方多单清算密集 → 只许做空、否决做多；
//   - 地图取不到 / 过期 / 无有效价格 → fail-closed 拒开新仓；
//   - 仅作用于后续自动开仓，不平仓、不改已有仓位。
//
// 数据源：已登录浏览器的 CoinGlass 实时清算地图（btc-signal/coinglass_liq.mjs），
// 它复现页面签名 + 解密，读取 ego-lite 浏览器 Cookie 中的登录态 obe。

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NEAR_DISTANCE_PCT = 1.5;
export const DOMINANCE_RATIO = 1.2;
const CACHE_TTL_MS = 90 * 1000;        // 90 秒刷新一次（交易循环 1 秒一轮，不每轮打外部接口）
const MAX_MAP_AGE_MS = 12 * 60 * 1000; // 地图数据超过 12 分钟视为过期 → fail-closed

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT = resolve(HERE, '../../btc-signal/coinglass_liq.mjs');

const mapCache = new Map(); // SYMBOL -> { ts, data }

function symbolOf(instId) {
  const s = String(instId || '').toUpperCase();
  const m = s.match(/^([A-Z0-9]+)-/);
  return m ? m[1] : '';
}

function scriptPath() {
  return process.env.OKX_LIQ_MAP_SCRIPT || DEFAULT_SCRIPT;
}

function mapAgeMs(map, now) {
  const ts = Date.parse(map?.updatedAt || '');
  if (!Number.isFinite(ts) || ts <= 0) return Infinity;
  return Math.max(0, now - ts);
}

// 拉取单个币种的实时清算地图；返回 { ok, map, reason, stale }
// 缓存未过期直接复用；过期或首次拉取失败会尝试刷新，刷新失败且缓存仍新鲜则沿用缓存。
export function fetchLiquidationMap(symbol, { now = Date.now(), force = false } = {}) {
  const sym = String(symbol || '').toUpperCase();
  if (!['BTC', 'ETH'].includes(sym)) {
    return { ok: false, map: null, reason: `清算地图仅支持 BTC/ETH，当前品种 ${sym || '未知'} 无法判定 → fail-closed` };
  }
  const cached = mapCache.get(sym);
  const fresh = cached && (now - cached.ts) < CACHE_TTL_MS && mapAgeMs(cached.data, now) <= MAX_MAP_AGE_MS;
  if (fresh && !force) return { ok: true, map: cached.data, reason: null, stale: false };

  const script = scriptPath();
  if (!existsSync(script)) {
    if (cached && mapAgeMs(cached.data, now) <= MAX_MAP_AGE_MS) {
      return { ok: true, map: cached.data, reason: null, stale: true };
    }
    return { ok: false, map: null, reason: `清算地图脚本不存在: ${script} → fail-closed` };
  }
  let raw;
  try {
    const out = execFileSync(process.execPath, [script, sym], {
      encoding: 'utf8', timeout: 35000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env },
    });
    // 脚本 stdout 前面可能混有代理失败提示行（curl stderr 被回填），取最后一个完整 JSON 对象
    const start = out.indexOf('{');
    if (start < 0) throw new Error('清算地图脚本无 JSON 输出');
    raw = JSON.parse(out.slice(start));
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 300);
    if (cached && mapAgeMs(cached.data, now) <= MAX_MAP_AGE_MS) {
      return { ok: true, map: cached.data, reason: null, stale: true, refreshError: msg };
    }
    return { ok: false, map: null, reason: `CoinGlass 清算地图拉取失败（${msg}）→ fail-closed` };
  }
  if (!raw || raw.ok !== true || !Number.isFinite(Number(raw.basePrice)) || !(Number(raw.basePrice) > 0)
      || !Array.isArray(raw.levels)) {
    if (cached && mapAgeMs(cached.data, now) <= MAX_MAP_AGE_MS) {
      return { ok: true, map: cached.data, reason: null, stale: true };
    }
    return { ok: false, map: null, reason: 'CoinGlass 清算地图返回无效数据 → fail-closed' };
  }
  if (mapAgeMs(raw, now) > MAX_MAP_AGE_MS) {
    if (cached && mapAgeMs(cached.data, now) <= MAX_MAP_AGE_MS) {
      return { ok: true, map: cached.data, reason: null, stale: true };
    }
    return { ok: false, map: null, reason: `CoinGlass 清算地图已过期（${raw.updatedAt}）→ fail-closed` };
  }
  mapCache.set(sym, { ts: now, data: raw });
  return { ok: true, map: raw, reason: null, stale: false };
}

// 纯判定：给定地图与技术信号方向，返回是否放行。
//   signal: { instId, posSide, refPrice }
//   map: coinglass_liq.mjs 的 JSON（basePrice, updatedAt, levels[]）
// 返回 { pass, reason, aboveUsd, belowUsd, allowedSide, nearCount }
export function checkLiquidationDirection({ signal, map, nearPct = NEAR_DISTANCE_PCT, ratio = DOMINANCE_RATIO, now = Date.now() } = {}) {
  const posSide = String(signal?.posSide || '').toLowerCase();
  if (!['long', 'short'].includes(posSide)) {
    return { pass: false, reason: `开仓方向无法判定（${signal?.posSide}）→ fail-closed`, aboveUsd: 0, belowUsd: 0, allowedSide: null, nearCount: 0 };
  }
  if (!map || !Number.isFinite(Number(map.basePrice)) || !(Number(map.basePrice) > 0)) {
    return { pass: false, reason: '清算地图缺失或基准价无效 → fail-closed', aboveUsd: 0, belowUsd: 0, allowedSide: null, nearCount: 0 };
  }
  if (mapAgeMs(map, now) > MAX_MAP_AGE_MS) {
    return { pass: false, reason: `清算地图过期（${map.updatedAt}）→ fail-closed`, aboveUsd: 0, belowUsd: 0, allowedSide: null, nearCount: 0 };
  }
  const ref = Number(signal.refPrice) > 0 ? Number(signal.refPrice) : Number(map.basePrice);
  const near = Number(nearPct) > 0 ? Number(nearPct) : NEAR_DISTANCE_PCT;
  const minRatio = Number(ratio) > 1 ? Number(ratio) : DOMINANCE_RATIO;
  let aboveUsd = 0; // 上方空单清算（轧空：价格上涨）
  let belowUsd = 0; // 下方多单清算（轧多：价格下跌）
  let nearCount = 0;
  for (const lv of Array.isArray(map.levels) ? map.levels : []) {
    if (!lv || !Number.isFinite(Number(lv.price)) || !(Number(lv.price) > 0)) continue;
    const pct = (Number(lv.price) / ref - 1) * 100;
    if (Math.abs(pct) > near) continue;
    const usd = Math.max(0, Number(lv.amountUsd) || 0);
    if (usd <= 0) continue;
    nearCount++;
    const side = String(lv.side || '');
    if (pct > 0 && side.includes('空单清算')) aboveUsd += usd;
    else if (pct < 0 && side.includes('多单清算')) belowUsd += usd;
  }
  if (!nearCount) {
    return { pass: true, reason: `近处 ${near}% 内无清算档位 → 不因地图否决`, aboveUsd, belowUsd, allowedSide: 'both', nearCount };
  }
  const hi = Math.max(aboveUsd, belowUsd);
  const lo = Math.min(aboveUsd, belowUsd);
  if (lo <= 0 || hi / lo >= minRatio) {
    const allowedSide = aboveUsd > belowUsd ? 'long' : 'short';
    const denseText = allowedSide === 'long' ? `上方空单清算密集 $${(aboveUsd / 1e6).toFixed(1)}M（轧空区）` : `下方多单清算密集 $${(belowUsd / 1e6).toFixed(1)}M（轧多区）`;
    const pass = posSide === allowedSide;
    return {
      pass,
      reason: pass
        ? `顺清算密集区开 ${posSide}：${denseText}，上方 $${(aboveUsd / 1e6).toFixed(1)}M / 下方 $${(belowUsd / 1e6).toFixed(1)}M`
        : `逆清算密集区开 ${posSide} 被否决：${denseText}，只允许 ${allowedSide}（上方 $${(aboveUsd / 1e6).toFixed(1)}M / 下方 $${(belowUsd / 1e6).toFixed(1)}M，阈值 ${near}% / ${minRatio} 倍）`,
      aboveUsd, belowUsd, allowedSide, nearCount,
    };
  }
  return {
    pass: true,
    reason: `近处清算上下均衡（上方 $${(aboveUsd / 1e6).toFixed(1)}M / 下方 $${(belowUsd / 1e6).toFixed(1)}M，未达 ${minRatio} 倍）→ 不因地图否决`,
    aboveUsd, belowUsd, allowedSide: 'both', nearCount,
  };
}

// 交易循环调用的总入口：拉地图 + 判方向，返回 { pass, reason, ... }。
export function checkLiquidationGate(signal, { now = Date.now(), force = false } = {}) {
  const sym = symbolOf(signal?.instId);
  const got = fetchLiquidationMap(sym, { now, force });
  if (!got.ok) return { pass: false, reason: got.reason, aboveUsd: 0, belowUsd: 0, allowedSide: null, nearCount: 0 };
  const verdict = checkLiquidationDirection({ signal, map: got.map, now });
  return { ...verdict, stale: got.stale, refreshError: got.refreshError, mapUpdatedAt: got.map.updatedAt };
}
