// ui/feed_refresher.js
// 悬浮窗滚动区（快捷播报）的独立刷新子进程：拉公开行情/新闻写入 data/float_feed.json。
// - 只读公开接口（OKX 公开 API + 中文加密货币新闻 RSS），不读凭据、不下单、不碰交易配置。
// - 主进程只读结果文件；本进程挂掉由 server.js 自动重启。
// - 每 2 秒检查一次 ui_prefs.json 的 floatFeed 选项：选项变化立即按需刷新，否则按周期刷新。
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import {
  normalizeFloatFeed, parseRssItems, parseCandles, parseTakerVolume,
  parseLongShortRatio, parseFundingRate, summarizeLiquidations,
} from '../engine/float_feed.js';

const [configPath, prefsPath, outFile, intervalArg] = process.argv.slice(2);
if (!configPath || !prefsPath || !outFile) {
  console.error('[float-feed] 用法: feed_refresher.js <config.json> <ui_prefs.json> <out.json> [intervalMs]');
  process.exit(2);
}
const REFRESH_MS = Math.max(5000, Number(intervalArg) || 15000);
const POLL_MS = 2000;
const OKX_HOST = 'www.okx.com';
const RSS_URL = 'https://cn.cointelegraph.com/rss';
const HOME = process.env.HOME || os.homedir();
const PILOT_BIN = process.env.OKX_PILOT_BINARY_PATH || join(HOME, '.okx', 'bin', 'okx-pilot');
const PILOT_CACHE = process.env.OKX_PILOT_CACHE_PATH || join(HOME, '.okx', 'pilot-cache.json');
const DATA_DIR = dirname(outFile);

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function readSelected() {
  const raw = readJson(prefsPath) || {};
  return normalizeFloatFeed(raw.floatFeed);
}

function readMode() {
  const cfg = readJson(configPath) || {};
  return String(cfg.mode || '').toLowerCase() === 'demo' ? 'demo' : 'live';
}

// 当前运行模式对应快照里的开仓持仓（只取当前模式，不混入另一盘）。
function readOpenPositions() {
  const mode = readMode();
  const file = join(DATA_DIR, 'readonly_snapshot-' + mode + '.json');
  const snap = readJson(file) || readJson(join(DATA_DIR, 'readonly_snapshot.json')) || {};
  const list = Array.isArray(snap.positions) ? snap.positions : [];
  const out = [];
  const seen = new Set();
  for (const p of list) {
    if (!p || !p.instId) continue;
    const sz = Number(p.pos);
    if (!Number.isFinite(sz) || sz === 0) continue;
    const key = String(p.instId) + '|' + String(p.posSide || '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ instId: String(p.instId), posSide: String(p.posSide || ''), pos: sz });
  }
  return out;
}

function readWatchInsts() {
  const cfg = readJson(configPath) || {};
  const raw = cfg.watch && Array.isArray(cfg.watch.symbols) ? cfg.watch.symbols : [];
  const out = [];
  for (const s of raw) {
    if (typeof s === 'string') out.push({ instId: s, instType: 'SWAP' });
    else if (s && typeof s === 'object' && s.instId) out.push({ instId: String(s.instId), instType: String(s.instType || 'SWAP').toUpperCase() });
  }
  return out;
}

function coinOf(instId) {
  return String(instId || '').split('-')[0].toUpperCase();
}
function isSwap(instId) {
  return /-SWAP$/.test(String(instId || ''));
}
function pickPrimaryInst(open, watchInsts) {
  const op = open.find((p) => isSwap(p.instId));
  if (op) return op.instId;
  const wp = watchInsts.find((w) => w.instType === 'SWAP' && isSwap(w.instId));
  if (wp) return wp.instId;
  return 'BTC-USDT-SWAP';
}
function fundingInsts(open) {
  const seen = new Set();
  const out = [];
  for (const p of open) {
    if (!isSwap(p.instId)) continue;
    const coin = coinOf(p.instId);
    if (!coin || seen.has(coin)) continue;
    seen.add(coin);
    out.push({ coin, instId: p.instId });
  }
  return out;
}

// ---------------- OKX 公开接口：走 okx CLI 同款 Pilot 节点代理（直连常被重置） ----------------
function readCachedNode() {
  try {
    const entry = (readJson(PILOT_CACHE) || {})[OKX_HOST];
    if (!entry) return null;
    if (entry.mode === 'direct') return { host: OKX_HOST, ip: OKX_HOST };
    if (entry.mode === 'proxy' && entry.node && entry.node.host) {
      const ttlMs = Math.min(Number(entry.node.ttl) > 0 ? Number(entry.node.ttl) * 1000 : 3600 * 1000, 3600 * 1000);
      if (!entry.updatedAt || Date.now() - entry.updatedAt <= ttlMs) {
        return { host: entry.node.host, ip: entry.node.ip || entry.node.host };
      }
    }
  } catch { /* ignore */ }
  return null;
}

function resolveNode(exclude = []) {
  try {
    const args = ['--domain', OKX_HOST];
    if (exclude.length) args.push('--exclude', exclude.join(','));
    const out = execFileSync(PILOT_BIN, args, { timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const j = JSON.parse(out);
    if (j && j.code === 0 && j.data && j.data.host) {
      return { host: j.data.host, ip: j.data.ip || j.data.host };
    }
  } catch { /* ignore */ }
  return null;
}

let activeNode = null;
let activeNodeAt = 0;
const NODE_TTL_MS = 30000;
function currentNode() {
  if (activeNode && Date.now() - activeNodeAt < NODE_TTL_MS) return activeNode;
  activeNode = readCachedNode() || resolveNode();
  activeNodeAt = Date.now();
  return activeNode;
}

function createLookup(node) {
  const ip = node.ip || node.host;
  return (hostname, options, callback) => {
    if (net.isIP(ip) > 0) {
      if (options && options.all) callback(null, [{ address: ip, family: 4 }]);
      else callback(null, ip, 4);
      return;
    }
    dns.lookup(ip, { family: 4 }, (err, address, family) => {
      if (err) callback(err, '', 0);
      else if (options && options.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    });
  };
}

function httpsGetJson(node, path) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: node.host,
      port: 443,
      path,
      servername: node.host,
      headers: {
        Host: node.host,
        'User-Agent': 'OKX/@okx_ai/okx-trade-cli/1.5.2',
        Accept: 'application/json',
      },
      lookup: createLookup(node),
      timeout: 12000,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          if (!j || String(j.code) !== '0') {
            return reject(new Error((j && (j.code + ': ' + (j.msg || 'OKX API 返回异常'))) || 'OKX API 返回异常'));
          }
          resolve(j.data);
        } catch { reject(new Error('OKX 返回不是合法 JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('OKX 请求超时')));
    req.on('error', reject);
    req.end();
  });
}

async function okxGet(path) {
  const tried = [];
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    const node = i === 0 ? currentNode() : resolveNode(tried);
    if (!node) { lastErr = lastErr || new Error('无法解析 OKX 代理节点'); continue; }
    try {
      return await httpsGetJson(node, path);
    } catch (e) {
      lastErr = e;
      tried.push(node.ip || node.host);
      activeNode = null;
      activeNodeAt = 0;
    }
  }
  throw lastErr || new Error('无法连接 OKX 公开接口');
}

const instMetaCache = new Map();
async function getSwapMeta(instId) {
  const hit = instMetaCache.get(instId);
  if (hit && Date.now() - hit.at < 3600 * 1000) return hit.meta;
  const data = await okxGet('/api/v5/public/instruments?instType=SWAP&instId=' + encodeURIComponent(instId));
  const row = Array.isArray(data) ? data[0] : null;
  const meta = row ? {
    instId: String(row.instId || instId),
    instFamily: String(row.instFamily || ''),
    ctVal: Number(row.ctVal) || 0,
    ctType: String(row.ctType || ''),
  } : null;
  instMetaCache.set(instId, { at: Date.now(), meta });
  return meta;
}

async function fetchNews() {
  const r = await fetch(RSS_URL, {
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/rss+xml, application/xml, text/xml' },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('新闻 RSS HTTP ' + r.status);
  return parseRssItems(await r.text(), 8);
}

// ---------------- 一轮采集 ----------------
async function collect(selected, prev) {
  const open = readOpenPositions();
  const watchInsts = readWatchInsts();
  const primaryInst = pickPrimaryInst(open, watchInsts);
  const coin = coinOf(primaryInst);
  const out = { ts: Date.now(), selected: [...selected] };
  const errors = {};

  const run = async (key, fn) => {
    if (!selected.includes(key)) return;
    try {
      const v = await fn();
      if (v !== undefined) out[key] = v;
    } catch (e) {
      errors[key] = String((e && e.message) || e);
      // 失败时保留上一轮同一项，避免滚动区突然空白；错误单独写入 errors 便于排查。
      if (prev && prev[key] !== undefined) out[key] = prev[key];
    }
  };

  await run('news', fetchNews);
  await run('longShort', async () => {
    const data = await okxGet('/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=' + encodeURIComponent(coin) + '&period=1D');
    const r = parseLongShortRatio(data);
    if (!r) throw new Error('24H 多空比数据为空');
    return { coin, ...r };
  });
  await run('funding', async () => {
    const arr = [];
    for (const it of fundingInsts(open)) {
      const data = await okxGet('/api/v5/public/funding-rate?instId=' + encodeURIComponent(it.instId));
      const r = parseFundingRate(data);
      if (r) arr.push({ coin: it.coin, ...r });
    }
    return arr;
  });
  await run('takerVolume', async () => {
    const data = await okxGet('/api/v5/rubik/stat/taker-volume?ccy=' + encodeURIComponent(coin) + '&instType=CONTRACTS&period=1D');
    const r = parseTakerVolume(data);
    if (!r) throw new Error('主动买卖量数据为空');
    return { coin, ...r };
  });
  await run('klines', async () => {
    const bars = {};
    for (const bar of ['1H', '4H', '1D', '1W']) {
      const data = await okxGet('/api/v5/market/candles?instId=' + encodeURIComponent(primaryInst) + '&bar=' + bar + '&limit=2');
      const r = parseCandles(data);
      if (r) bars[bar] = r.pct;
    }
    if (!Object.keys(bars).length) throw new Error('K线数据为空');
    return { instId: primaryInst, coin, bars };
  });
  await run('liquidation', async () => {
    const meta = await getSwapMeta(primaryInst);
    if (!meta || !(meta.ctVal > 0)) throw new Error('拿不到合约面值 ctVal');
    const family = meta.instFamily || (coin + '-USDT');
    const data = await okxGet('/api/v5/public/liquidation-orders?instType=SWAP&instFamily=' + encodeURIComponent(family) + '&state=filled');
    const r = summarizeLiquidations(data, { instId: primaryInst, ctVal: meta.ctVal, nowMs: Date.now() });
    if (!r) throw new Error('24h 内暂无清算数据');
    return { coin, ...r };
  });

  if (Object.keys(errors).length) out.errors = errors;
  return out;
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

let prev = readJson(outFile);
if (!prev || typeof prev !== 'object') prev = {};
let lastPrefsKey = null;
let lastRefreshAt = 0;
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    const selected = readSelected();
    const key = selected.join(',');
    const now = Date.now();
    const prefChanged = key !== lastPrefsKey;
    const due = !lastRefreshAt || now - lastRefreshAt >= REFRESH_MS;
    if (prefChanged || due) {
      lastPrefsKey = key;
      lastRefreshAt = now;
      const next = await collect(selected, prev);
      prev = next;
      writeAtomic(outFile, JSON.stringify(next, null, 2) + '\n');
    }
  } catch (e) {
    console.error('[float-feed] 刷新失败:', (e && e.message) || e);
  } finally {
    running = false;
  }
}

tick();
setInterval(tick, POLL_MS);
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
