// ui/feed_refresher.js
// 悬浮窗滚动区（快捷播报）的独立刷新子进程：拉公开行情/新闻写入 data/float_feed.json。
// - 只读公开接口（CoinGlass 为主，Binance 现货公开 API + OKX 公开 API 辅助，加新闻 RSS），
//   不读凭据、不下单、不碰交易配置。
// - 仓位/交易数据只来自 OKX：例如「当前开仓币种」只读 OKX 快照文件 readonly_snapshot-*.json；
//   公开行情多源只用于播报指标，绝不作为持仓/成交/交易依据。
// - 健壮性：每个请求都有超时；OKX 网络异常/超时触发 60s 熔断（熔断期间直接走备用源，
//   到期后自动重新探测恢复），单项失败保留上一轮结果，多源逐级回退。
// - 主进程只读结果文件；本进程挂掉由 server.js 自动重启。
// - 每 2 秒检查一次 ui_prefs.json 的 floatFeed 选项：选项变化立即按需刷新，否则按周期刷新。
import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  normalizeFloatFeed, parseRssItems, mergeNewsItems, mergeNewsByPriority, formatCoinGlassEthNews,
  parseCandles, parseTakerVolume,
  parseLongShortRatio, parseFundingRate, summarizeLiquidations,
  parseBinanceKlines, parseCoinGlassPrice, parseBinanceTakerVolume,
  parseCoinGlassLongShortCard, parseCoinGlassTakerVolume,
  parseCoinGlassFundingList, parseCoinGlassLiquidation, parseSessionLiquidation,
  isChineseNewsTitle, parseTranslatedTitle,
} from '../engine/float_feed.js';

const [configPath, prefsPath, outFile, intervalArg] = process.argv.slice(2);
if (!configPath || !prefsPath || !outFile) {
  console.error('[float-feed] 用法: feed_refresher.js <config.json> <ui_prefs.json> <out.json> [intervalMs]');
  process.exit(2);
}
const REFRESH_MS = Math.max(5000, Number(intervalArg) || 15000);
const POLL_MS = 2000;
const OKX_HOST = 'www.okx.com';
const RSS_SOURCES = [
  // 用户 2026-12-22 要求：新闻全部用中文显示；英文消息翻译成中文新闻后展示。
  // 中英文 RSS 都抓取；英文标题经 MyMemory 免费翻译接口译为中文，
  // 翻译失败的英文条目丢弃（绝不原样显示英文），保证展示的全部是中文。
  { id: 'cointelegraph-cn', url: 'https://cn.cointelegraph.com/rss' },
  { id: 'cointelegraph', url: 'https://cointelegraph.com/rss' },
];
const TRANSLATE_URL = 'https://api.mymemory.translated.net/get';
const TRANSLATE_TIMEOUT_MS = 4000;
const TRANSLATE_MAX_PER_SOURCE = 6;
const TRANSLATE_CONCURRENCY = 4;
const TRANSLATE_FAIL_COOLDOWN_MS = 60000;
const BINANCE_SPOT_BASE = 'https://data-api.binance.vision';
const BINANCE_ANNOUNCEMENT_BASE = 'https://www.binance.com/bapi/composite/v1/public/cms/article/catalog/list/query';
const OKX_ANNOUNCEMENT_URL = 'https://www.okx.com/api/v5/support/announcements?page=1&limit=10';
const COINGLASS_BASE = 'https://capi.coinglass.com';
const CG_ETH_NEWS_MIN_INTERVAL_MS = 12 * 3600 * 1000; // 行情摘要每 12 小时最多刷新一次，避免滚动区被同一条刷屏
const NEWS_MAX_ITEMS = 8;
const REQUEST_TIMEOUT_MS = 6000;
const OKX_REQUEST_TIMEOUT_MS = 5000;
const OKX_COOLDOWN_MS = 60000;
const ITEM_TIMEOUT_MS = 20000;
const NEWS_TIMEOUT_MS = 8000;
const HOME = process.env.HOME || os.homedir();
const PILOT_BIN = process.env.OKX_PILOT_BINARY_PATH || join(HOME, '.okx', 'bin', 'okx-pilot');
const PILOT_CACHE = process.env.OKX_PILOT_CACHE_PATH || join(HOME, '.okx', 'pilot-cache.json');
const DATA_DIR = dirname(outFile);
const CG_DECRYPT_KEYS = ['170b070da9654622', '863f08689c97435b', 'd6537d845a964081'];
const BINANCE_BAR = { '1H': '1h', '4H': '4h', '1D': '1d', '1W': '1w' };
const COINGLASS_BAR = { '1H': '1h', '4H': '4h', '1D': '1d', '1W': '1w' };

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

// 当前运行模式对应 OKX 快照里的开仓持仓（只读 OKX 快照，不混入另一盘；仓位/交易数据仅来自 OKX）。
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
function fundingInsts(open, watch) {
  const seen = new Set();
  const out = [];
  for (const p of open) {
    if (!isSwap(p.instId)) continue;
    const coin = coinOf(p.instId);
    if (!coin || seen.has(coin)) continue;
    seen.add(coin);
    out.push({ coin, instId: p.instId });
  }
  // 无开仓币种时回退到关注列表里的永续（最多 3 个），保证滚动播报始终有资金费率
  if (!out.length) {
    for (const w of watch) {
      if (w.instType !== 'SWAP' || !isSwap(w.instId)) continue;
      const coin = coinOf(w.instId);
      if (!coin || seen.has(coin)) continue;
      seen.add(coin);
      out.push({ coin, instId: w.instId });
      if (out.length >= 3) break;
    }
    if (!out.length) out.push({ coin: 'BTC', instId: 'BTC-USDT-SWAP' });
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

// 异步解析代理节点，避免 execFileSync 卡住整个进程/其它数据源请求。
function resolveNode(exclude = []) {
  return new Promise((resolve) => {
    const args = ['--domain', OKX_HOST];
    if (exclude.length) args.push('--exclude', exclude.join(','));
    execFile(PILOT_BIN, args, { timeout: 6000, encoding: 'utf8', maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(stdout);
        if (j && j.code === 0 && j.data && j.data.host) {
          return resolve({ host: j.data.host, ip: j.data.ip || j.data.host });
        }
      } catch { /* ignore */ }
      resolve(null);
    });
  });
}

let activeNode = null;
let activeNodeAt = 0;
const NODE_TTL_MS = 30000;
async function currentNode() {
  if (activeNode && Date.now() - activeNodeAt < NODE_TTL_MS) return activeNode;
  activeNode = readCachedNode() || await resolveNode();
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

let okxBlockedUntil = 0;
let okxLastError = '';
function okxBlocked() { return Date.now() < okxBlockedUntil; }
function markOkxDown(e) {
  okxBlockedUntil = Date.now() + OKX_COOLDOWN_MS;
  okxLastError = String((e && e.message) || e || 'OKX 公开接口失败');
  activeNode = null;
  activeNodeAt = 0;
}
function markOkxUp() {
  okxBlockedUntil = 0;
  okxLastError = '';
  activeNodeAt = Date.now();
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
      timeout: OKX_REQUEST_TIMEOUT_MS,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          if (!j || String(j.code) !== '0') {
            const err = new Error((j && (j.code + ': ' + (j.msg || 'OKX API 返回异常'))) || 'OKX API 返回异常');
            // 5xxxx 多为 OKX 系统繁忙/限流/超时，视同暂时不可用触发熔断。
            err.network = !!(j && String(j.code || '').startsWith('5'));
            return reject(err);
          }
          resolve(j.data);
        } catch {
          const err = new Error('OKX 返回不是合法 JSON');
          err.network = true;
          reject(err);
        }
      });
      res.on('error', (e) => {
        const err = new Error(e && e.message ? e.message : 'OKX 响应错误');
        err.network = true;
        reject(err);
      });
    });
    req.on('timeout', () => {
      const err = new Error('OKX 请求超时');
      err.network = true;
      req.destroy(err);
    });
    req.on('error', (e) => {
      const err = e && e.network !== undefined ? e : Object.assign(new Error((e && e.message) || 'OKX 请求失败'), { network: true });
      reject(err);
    });
    req.end();
  });
}

async function okxGet(path) {
  if (okxBlocked()) {
    const sec = Math.max(1, Math.ceil((okxBlockedUntil - Date.now()) / 1000));
    const err = new Error('OKX 熔断中（约 ' + sec + 's 后重试）');
    err.code = 'OKX_BLOCKED';
    throw err;
  }
  const node = await currentNode();
  if (!node) {
    const err = new Error('无法解析 OKX 代理节点');
    err.network = true;
    markOkxDown(err);
    throw err;
  }
  try {
    const data = await httpsGetJson(node, path);
    markOkxUp();
    return data;
  } catch (e) {
    if (e && e.network) markOkxDown(e);
    throw e;
  }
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

// ---------------- 备用公开信息源：Binance（data-api 现货）与 CoinGlass ----------------
function memoGet(map, key, ttlMs, fn) {
  const now = Date.now();
  const hit = map.get(key);
  if (hit && hit.exp > now) return hit.p;
  const p = Promise.resolve().then(fn);
  map.set(key, { p, exp: now + ttlMs });
  p.catch(() => {
    const cur = map.get(key);
    if (cur && cur.p === p) map.delete(key);
  });
  return p;
}

async function binanceGet(path) {
  const r = await fetch(BINANCE_SPOT_BASE + path, {
    headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error('Binance HTTP ' + r.status);
  const j = await r.json();
  if (j && !Array.isArray(j) && typeof j === 'object' && j.code !== undefined && Number(j.code) < 0) {
    throw new Error('Binance: ' + String(j.code) + ' ' + String(j.msg || ''));
  }
  return j;
}

function binanceMemoGet(path) {
  return memoGet(binanceCache, path, 10000, () => binanceGet(path));
}
const binanceCache = new Map();

function cgDecryptBase64(b64, key) {
  const d = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]);
}
function cgStripQuotes(s) {
  let t = String(s == null ? '' : s).trim();
  if (t.startsWith('"')) t = t.slice(1);
  if (t.endsWith('"')) t = t.slice(0, -1);
  return t;
}
// CoinGlass 每日轮换 v（响应头），第一层密钥 Key0 = base64(seed)[:16]：
//   v=0 → 请求头 cache-ts-v2；v=1 → URL path；v=2 → 响应头 time；v=55/66/77 → 旧常量。
// 解出 user 头得到第二层 AES 密钥，再解 data 得到 gzip(JSON)。
function cgKey0Candidates(v, path, ts, timeHeader) {
  const legacy = { '55': CG_DECRYPT_KEYS[0], '66': CG_DECRYPT_KEYS[1], '77': CG_DECRYPT_KEYS[2] };
  const seeds = [
    v === '0' ? String(ts) : v === '1' ? path : v === '2' ? String(timeHeader || '') : legacy[String(v)],
    ...CG_DECRYPT_KEYS,
  ].filter(Boolean);
  return Array.from(new Set(seeds.map((q) => Buffer.from(q, 'utf8').toString('base64').slice(0, 16))));
}

function cgDecodePayload(userHeader, dataB64, meta) {
  const candidates = cgKey0Candidates(meta.v, meta.path, meta.ts, meta.timeHeader);
  let lastErr = null;
  for (const k1 of candidates) {
    try {
      const userText = zlib.gunzipSync(cgDecryptBase64(String(userHeader || ''), k1)).toString('utf8');
      const k2 = cgStripQuotes(userText);
      if (!k2) continue;
      const jsonText = zlib.gunzipSync(cgDecryptBase64(String(dataB64 || ''), k2)).toString('utf8');
      return JSON.parse(cgStripQuotes(jsonText));
    } catch (e) { lastErr = e; }
  }
  throw new Error('CoinGlass 响应解密失败（v=' + String(meta.v || '?') + '）' + (lastErr ? '：' + lastErr.message : ''));
}

async function cgFetch(path) {
  const ts = Date.now();
  const r = await fetch(COINGLASS_BASE + path, {
    headers: {
      Accept: 'application/json',
      encryption: 'true',
      'cache-ts-v2': String(ts),
      language: 'en',
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
      Referer: 'https://www.coinglass.com/',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error('CoinGlass HTTP ' + r.status);
  const j = await r.json();
  if (!j || String(j.code) !== '0') throw new Error('CoinGlass: ' + String((j && (j.msg || j.code)) || '返回异常'));
  if (typeof j.data === 'string') {
    return cgDecodePayload(r.headers.get('user'), j.data, {
      v: r.headers.get('v'), path, ts, timeHeader: r.headers.get('time'),
    });
  }
  if (j.data === undefined || j.data === null) throw new Error('CoinGlass 返回空数据');
  return j.data;
}
function cgGet(path) {
  return memoGet(cgCache, path, 10000, () => cgFetch(path));
}
const cgCache = new Map();

// 英文新闻标题 → 中文：MyMemory 免费翻译接口（无需 key），带缓存与失败冷却。
// 成功译文缓存（避免每 15 秒重复翻译同一条）；失败条目冷却 60 秒内不再重试，防止刷爆接口。
const translateCache = new Map();
const translateFailedAt = new Map();
const TRANSLATE_CACHE_MAX = 500;

function rememberTranslation(en, zh) {
  if (translateCache.size >= TRANSLATE_CACHE_MAX) {
    const first = translateCache.keys().next().value;
    if (first !== undefined) translateCache.delete(first);
  }
  translateCache.set(en, zh);
}

async function translateToChinese(text) {
  const title = String(text || '').trim();
  if (!title) return '';
  if (isChineseNewsTitle(title)) return title;
  if (translateCache.has(title)) return translateCache.get(title);
  const failedAt = Number(translateFailedAt.get(title)) || 0;
  if (Date.now() - failedAt < TRANSLATE_FAIL_COOLDOWN_MS) return '';
  try {
    const url = TRANSLATE_URL + '?q=' + encodeURIComponent(title.slice(0, 450)) + '&langpair=' + encodeURIComponent('en|zh-CN');
    const r = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const zh = parseTranslatedTitle(await r.json());
    if (!zh) throw new Error('翻译结果无中文');
    rememberTranslation(title, zh);
    translateFailedAt.delete(title);
    return zh;
  } catch {
    if (translateFailedAt.size >= TRANSLATE_CACHE_MAX) translateFailedAt.clear();
    translateFailedAt.set(title, Date.now());
    return '';
  }
}

// 限并发执行，避免同时向免费翻译接口发太多请求。
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch { out[i] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

// 新闻来源优先级（用户 2026-12-29 要求）：
// 1) 已登录浏览器的 CoinGlass 行情数据 → 生成中文 ETH 消息（优先展示）；
// 2) 币安公告；3) OKX 公告；前三级全部失败才回退 CoinTelegraph 中英文 RSS。
// 所有英文标题均经 MyMemory 译为中文，翻译失败直接丢弃，绝不展示英文。
async function fetchCoinGlassEthNews() {
  const paths = [
    '/api/futures/liquidation/today?symbol=ETH',
    '/api/openInterest/info?symbol=ETH',
    '/api/ls/card?time=h24&symbol=ETH',
    '/api/futures/home/statistics',
  ];
  const settled = await Promise.allSettled(paths.map((p) => cgGet(p)));
  const vals = settled.map((x) => (x.status === 'fulfilled' ? x.value : null));
  const [liq, oi, ls, stats] = vals;
  if (!liq && !oi && !ls && !stats) {
    const err = settled.filter((x) => x.status === 'rejected').map((x) => String((x.reason && x.reason.message) || x.reason)).join('；');
    throw new Error('CoinGlass 行情全部失败：' + err);
  }
  const item = formatCoinGlassEthNews({
    ticker: liq && liq.ticker,
    openInterest: oi,
    liq,
    ls,
    stats,
  });
  if (!item) throw new Error('CoinGlass ETH 行情数据无有效字段');
  return item;
}

async function fetchBinanceAnnouncements(limit = 4) {
  const url = BINANCE_ANNOUNCEMENT_BASE + '?catalogId=48&pageNo=1&pageSize=' + Math.max(4, limit * 3);
  const r = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
    signal: AbortSignal.timeout(NEWS_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error('Binance HTTP ' + r.status);
  const j = await r.json();
  if (!j || j.code !== '000000' || !j.data || !Array.isArray(j.data.articles)) {
    throw new Error('Binance 公告返回异常');
  }
  const titles = j.data.articles.slice(0, limit * 3).map((a) => String((a && a.title) || '').trim()).filter(Boolean);
  const translated = await mapLimit(titles, TRANSLATE_CONCURRENCY, async (t) => {
    const zh = await translateToChinese(t);
    return zh ? { title: zh, link: '', ts: 0, source: 'binance', translated: true } : null;
  });
  const items = translated.filter(Boolean).slice(0, limit);
  if (!items.length) throw new Error('币安公告翻译全部失败');
  return items;
}

async function fetchOkxAnnouncements(limit = 4) {
  const r = await fetch(OKX_ANNOUNCEMENT_URL, {
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
    signal: AbortSignal.timeout(NEWS_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error('OKX HTTP ' + r.status);
  const j = await r.json();
  if (!j || String(j.code) !== '0' || !Array.isArray(j.data)) throw new Error('OKX 公告返回异常');
  const raw = [];
  for (const group of j.data) {
    for (const d of Array.isArray(group && group.details) ? group.details : []) {
      if (!d || !d.title) continue;
      raw.push({ title: String(d.title).trim(), link: String(d.url || ''), ts: Number(d.businessPTime || d.pTime) || 0 });
    }
  }
  raw.sort((a, b) => b.ts - a.ts);
  const translated = await mapLimit(raw.slice(0, limit * 3), TRANSLATE_CONCURRENCY, async (it) => {
    const zh = await translateToChinese(it.title);
    return zh ? { ...it, title: zh, source: 'okx', translated: true } : null;
  });
  const items = translated.filter(Boolean).slice(0, limit);
  if (!items.length) throw new Error('OKX 公告翻译全部失败');
  return items;
}

async function fetchCoinTelegraphNews() {
  const settled = await Promise.allSettled(RSS_SOURCES.map(async (src) => {
    const r = await fetch(src.url, {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(NEWS_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const parsed = parseRssItems(await r.text(), 16, src.id);
    const zhItems = parsed.filter((it) => isChineseNewsTitle(it.title));
    const foreign = parsed.filter((it) => !isChineseNewsTitle(it.title));
    if (!foreign.length) return { items: zhItems, transErr: null };
    // 英文标题翻译成中文后保留；翻译失败的丢弃（绝不显示英文原文）。
    const translated = await mapLimit(foreign.slice(0, TRANSLATE_MAX_PER_SOURCE), TRANSLATE_CONCURRENCY, async (it) => {
      const zh = await translateToChinese(it.title);
      return zh ? { ...it, title: zh, source: src.id, translated: true } : null;
    });
    const okTranslated = translated.filter(Boolean);
    const lost = foreign.slice(0, TRANSLATE_MAX_PER_SOURCE).length - okTranslated.length;
    return {
      items: zhItems.concat(okTranslated),
      transErr: lost > 0 ? src.id + ': ' + lost + ' 条英文标题翻译失败（已丢弃）' : null,
    };
  }));
  const lists = [];
  const errs = [];
  settled.forEach((x, i) => {
    if (x.status === 'fulfilled') {
      lists.push(x.value.items);
      if (x.value.transErr) errs.push(x.value.transErr);
    } else errs.push(RSS_SOURCES[i].id + ': ' + String((x.reason && x.reason.message) || x.reason));
  });
  const items = mergeNewsItems(lists, NEWS_MAX_ITEMS).filter((it) => isChineseNewsTitle(it.title));
  if (!items.length) throw new Error('新闻源全部失败' + (errs.length ? '（' + errs.join('；') + '）' : ''));
  return items;
}

let cgEthNewsCache = { ts: 0, item: null };
async function fetchNews() {
  const errs = [];
  const lists = [];
  // 第一来源：CoinGlass ETH 行情（每 12 小时更新一次摘要，避免滚动区被同一条占满）
  if (Date.now() - cgEthNewsCache.ts < CG_ETH_NEWS_MIN_INTERVAL_MS && cgEthNewsCache.item) {
    lists.push([cgEthNewsCache.item]);
  } else {
    try {
      const cg = await fetchCoinGlassEthNews();
      cgEthNewsCache = { ts: Date.now(), item: cg };
      lists.push([cg]);
    } catch (e) {
      errs.push('coinglass=' + String((e && e.message) || e));
      if (cgEthNewsCache.item) lists.push([cgEthNewsCache.item]);
    }
  }
  // 第二、第三来源：币安公告、OKX 公告，按优先级补足
  for (const [name, fn] of [['binance', fetchBinanceAnnouncements], ['okx', fetchOkxAnnouncements]]) {
    if (lists.reduce((n, l) => n + l.length, 0) >= NEWS_MAX_ITEMS) break;
    try { lists.push(await fn(4)); }
    catch (e) { errs.push(name + '=' + String((e && e.message) || e)); }
  }
  // 前三级全失败时才回退 CoinTelegraph RSS
  if (!lists.length) {
    try { lists.push(await fetchCoinTelegraphNews()); }
    catch (e) { errs.push('cointelegraph=' + String((e && e.message) || e)); }
  }
  const items = mergeNewsByPriority(lists, NEWS_MAX_ITEMS).filter((it) => isChineseNewsTitle(it.title));
  if (!items.length) throw new Error('新闻源全部失败' + (errs.length ? '（' + errs.join('；') + '）' : ''));
  return items;
}

// 按顺序尝试多个数据源，返回第一个成功的结果与来源名；全部失败把各自的错误拼起来抛出。
async function chain(sources) {
  const errs = [];
  for (const [source, fn] of sources) {
    try {
      const value = await fn();
      if (value !== undefined && value !== null) return { value, source };
    } catch (e) {
      errs.push(source + '=' + String((e && e.message) || e));
    }
  }
  throw new Error(errs.join('；') || '无可用数据源');
}

function withTimeout(promise, ms, message) {
  const p = Promise.resolve(promise);
  p.catch(() => {});
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(message);
      e.code = 'TIMEOUT';
      reject(e);
    }, ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// 播报数据源优先级（2026-12-26 用户要求）：CoinGlass 为主，Binance / OKX 辅助。
// 仅影响悬浮窗滚动播报；仓位与交易数据始终只读取 OKX。
async function fetchLongShort(coin) {
  const r = await chain([
    ['coinglass', async () => {
      const data = await cgGet('/api/ls/card?time=h24');
      const x = parseCoinGlassLongShortCard(data);
      if (!x) throw new Error('24H 多空比数据为空');
      return x;
    }],
    ['okx', async () => {
      const data = await okxGet('/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=' + encodeURIComponent(coin) + '&period=1D');
      const x = parseLongShortRatio(data);
      if (!x) throw new Error('24H 多空比数据为空');
      return x;
    }],
  ]);
  return { coin, ...r.value, source: r.source };
}

async function fetchFunding(open, prev, watch) {
  const insts = fundingInsts(open, watch);
  if (!insts.length) return [];
  const prevArr = Array.isArray(prev && prev.funding) ? prev.funding : [];
  const settled = await Promise.allSettled(insts.map(async (it) => {
    const r = await chain([
      ['coinglass', async () => {
        const data = await cgGet('/api/fundingRate/list?symbol=' + encodeURIComponent(it.coin) + '&pageSize=10&pageNum=1');
        const x = parseCoinGlassFundingList(data, { coin: it.coin, instId: it.instId });
        if (!x) throw new Error('资金费率数据为空');
        return x;
      }],
      ['okx', async () => {
        const data = await okxGet('/api/v5/public/funding-rate?instId=' + encodeURIComponent(it.instId));
        const x = parseFundingRate(data);
        if (!x) throw new Error('资金费率数据为空');
        return x;
      }],
    ]);
    return { coin: it.coin, ...r.value, source: r.source };
  }));
  const byCoin = new Map();
  const errs = [];
  settled.forEach((x, i) => {
    const it = insts[i];
    if (x.status === 'fulfilled') byCoin.set(it.coin, x.value);
    else {
      errs.push(it.coin + ': ' + String((x.reason && x.reason.message) || x.reason));
      const old = prevArr.find((y) => y && y.coin === it.coin);
      if (old) byCoin.set(it.coin, old);
    }
  });
  if (errs.length) console.error('[float-feed] 部分资金费率失败:', errs.join('；'));
  const arr = insts.map((it) => byCoin.get(it.coin)).filter(Boolean);
  if (!arr.length) throw new Error('资金费率全部失败：' + errs.join('；'));
  return arr;
}

async function fetchTakerVolume(coin) {
  const r = await chain([
    ['coinglass', async () => {
      const data = await cgGet('/api/ls/card?time=h24');
      const x = parseCoinGlassTakerVolume(data);
      if (!x) throw new Error('主动买卖量数据为空');
      return x;
    }],
    ['binance', async () => {
      const data = await binanceMemoGet('/api/v3/klines?symbol=' + encodeURIComponent(coin + 'USDT') + '&interval=1h&limit=24');
      const x = parseBinanceTakerVolume(data);
      if (!x) throw new Error('主动买卖量数据为空');
      return x;
    }],
    ['okx', async () => {
      const data = await okxGet('/api/v5/rubik/stat/taker-volume?ccy=' + encodeURIComponent(coin) + '&instType=CONTRACTS&period=1D');
      const x = parseTakerVolume(data);
      if (!x) throw new Error('主动买卖量数据为空');
      return x;
    }],
  ]);
  return { coin, ...r.value, source: r.source };
}

async function fetchKlines(primaryInst, coin) {
  const bars = {};
  const barSources = {};
  const barErr = [];
  for (const bar of ['1H', '4H', '1D', '1W']) {
    try {
      const r = await chain([
        ['coinglass', async () => {
          const data = await cgGet('/api/price?symbol=' + encodeURIComponent(coin) + '&interval=' + COINGLASS_BAR[bar] + '&limit=3&minLimit=false');
          const x = parseCoinGlassPrice(data);
          if (!x) throw new Error('K线数据为空');
          return x.pct;
        }],
        ['binance', async () => {
          const data = await binanceMemoGet('/api/v3/klines?symbol=' + encodeURIComponent(coin + 'USDT') + '&interval=' + BINANCE_BAR[bar] + '&limit=2');
          const x = parseBinanceKlines(data);
          if (!x) throw new Error('K线数据为空');
          return x.pct;
        }],
        ['okx', async () => {
          const data = await okxGet('/api/v5/market/candles?instId=' + encodeURIComponent(primaryInst) + '&bar=' + bar + '&limit=2');
          const x = parseCandles(data);
          if (!x) throw new Error('K线数据为空');
          return x.pct;
        }],
      ]);
      bars[bar] = r.value;
      barSources[bar] = r.source;
    } catch (e) {
      barErr.push(bar + ': ' + String((e && e.message) || e));
    }
  }
  if (!Object.keys(bars).length) throw new Error('K线全部失败：' + barErr.join('；'));
  const srcs = Array.from(new Set(Object.values(barSources)));
  return {
    instId: primaryInst,
    coin,
    bars,
    barSources,
    source: srcs.length === 1 ? srcs[0] : 'mixed',
  };
}

// 清算地图固定用 CoinGlass：优先取「BTC 开仓提示（每 10 分钟）」会话最新推送里的 CoinGlass 消息，
// 会话不可用时回退 CoinGlass 公开接口；绝不使用 OKX 强平明细拼档位。
// 会话文件变化时才重新解压尾部消息，命中 mtime+size 缓存零开销。
const BTC_SESSION_FILE = '/vol5/@apphome/fn-deepseek-harness/sessions/--vol5-~0040appshare-fn-deepseek-harness--/session-d5a870e8-0e70-4319-9851-ee4f59a3cc2e/session.v4.jsonl.zstd';
const ZSTD_BIN = '/usr/bin/zstd';
let btcSessionLiqCache = { key: '', value: null };
function readBtcSessionLiquidation() {
  try {
    const st = statSync(BTC_SESSION_FILE);
    const key = st.mtimeMs + ':' + st.size;
    if (btcSessionLiqCache.key === key) return btcSessionLiqCache.value;
    const stdout = execFileSync('/bin/sh', ['-c', ZSTD_BIN + ' -dc ' + JSON.stringify(BTC_SESSION_FILE) + ' | tail -n 600'], {
      timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
    });
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    let found = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      let d;
      try { d = JSON.parse(lines[i]); } catch { continue; }
      if (d.type !== 'assistant/message' || !d.data || !d.data.message) continue;
      const content = d.data.message.content;
      const texts = Array.isArray(content)
        ? content.filter((b) => b && b.type === 'text').map((b) => b.text)
        : (typeof content === 'string' ? [content] : []);
      for (let k = texts.length - 1; k >= 0; k--) {
        const v = parseSessionLiquidation(texts[k], { coin: 'BTC', ts: Number(d.time) || Date.now() });
        if (v) { found = v; break; }
      }
      if (found) break;
    }
    btcSessionLiqCache = { key, value: found };
    return found;
  } catch {
    return null;
  }
}

async function fetchLiquidation(_primaryInst, coin) {
  const fromSession = readBtcSessionLiquidation();
  if (fromSession) return { coin: coin || 'BTC', ...fromSession };
  const data = await cgGet('/api/futures/liquidation/today?symbol=' + encodeURIComponent(coin));
  const x = parseCoinGlassLiquidation(data, { coin });
  if (!x) throw new Error('24h 内暂无清算数据');
  return { coin, ...x, source: 'coinglass' };
}

// ---------------- 一轮采集 ----------------
async function collect(selected, prev) {
  const open = readOpenPositions();
  const watchInsts = readWatchInsts();
  const primaryInst = pickPrimaryInst(open, watchInsts);
  const coin = coinOf(primaryInst);
  const out = { ts: Date.now(), selected: [...selected] };
  const errors = {};
  const sources = {};

  const run = async (key, fn) => {
    if (!selected.includes(key)) return;
    try {
      const v = await withTimeout(Promise.resolve().then(fn), ITEM_TIMEOUT_MS, key + ' 采集超时');
      if (v !== undefined) out[key] = v;
    } catch (e) {
      errors[key] = String((e && e.message) || e);
      // 失败时保留上一轮同一项，避免滚动区突然空白；错误单独写入 errors 便于排查。
      if (prev && prev[key] !== undefined) out[key] = prev[key];
    }
  };

  await Promise.all([
    run('news', fetchNews),
    run('longShort', () => fetchLongShort(coin)),
    run('funding', () => fetchFunding(open, prev, watchInsts)),
    run('takerVolume', () => fetchTakerVolume(coin)),
    run('klines', () => fetchKlines(primaryInst, coin)),
    run('liquidation', () => fetchLiquidation(primaryInst, coin)),
  ]);

  for (const key of selected) {
    const v = out[key];
    if (Array.isArray(v)) {
      const srcs = Array.from(new Set(v.map((x) => x && x.source).filter(Boolean)));
      if (srcs.length) sources[key] = srcs.join('+');
    } else if (v && typeof v === 'object' && typeof v.source === 'string') {
      sources[key] = v.source;
    }
  }
  if (Object.keys(sources).length) out.sources = sources;
  out.meta = {
    okxBlocked: okxBlocked(),
    okxBlockedUntil: okxBlocked() ? okxBlockedUntil : 0,
    okxError: okxLastError || undefined,
  };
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
      if (next.errors) console.error('[float-feed] 部分信息源失败:', JSON.stringify(next.errors));
    }
  } catch (e) {
    console.error('[float-feed] 刷新失败:', (e && e.message) || e);
  } finally {
    running = false;
  }
}

process.on('unhandledRejection', (e) => {
  console.error('[float-feed] unhandledRejection:', (e && e.message) || e);
});

tick();
setInterval(tick, POLL_MS);
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
