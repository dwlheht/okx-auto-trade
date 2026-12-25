// ui/ws_price.js
// OKX 实时行情进程（双通道，主备自动切换）：
//   主通道：直连公开 WebSocket（wss://ws.okx.com），tickers 频道毫秒级推送，无需登录。
//   备通道：官方 CLI 的 Pilot 代理节点拉 market.tickers（直连被劫持/不通时自动降级）。
// 两通道写入同一份快照文件（结构完全一致：{ts, idx}，idx[instId]=OKX ticker row），
// 面板主进程只读快照，无需感知主备切换，也无需 spawnSync。
//
// 切换规则：
//   · 启动先试 WS；连接失败 / 连续出错 / 连上但 15s 无数据 → 降级到 Pilot。
//   · Pilot 模式下每 60s 后台重试 WS；一旦 WS 能收到数据 → 自动切回直连并停掉 Pilot 轮询。
//   · 全程只写快照，不碰交易/下单逻辑。
//
// 用法: node ui/ws_price.js <configPath> <snapshotFile>
import { readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { preflight, instTypeOfId } from '../engine/config.js';
import { market } from '../engine/okx.js';

const [configPath, outFile] = process.argv.slice(2);
const dataDir = dirname(outFile);
const WS_URL = 'wss://ws.okx.com:443/ws/v5/public';   // 8443 即将退役，用 443
const PING_INTERVAL = 25000;   // OKX 建议 25s 心跳，防连接被断
const RESUBSCRIBE_MS = 20000;  // 每 20s 重读关注列表，动态补订阅新加的币

// —— 主备切换参数（可用环境变量覆盖以便测试，生产走默认值）——
const envNum = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};
const WS_FAIL_THRESHOLD = envNum('OKX_WS_FAIL_THRESHOLD', 2);      // WS 连续失败 N 次后降级
const WS_DATA_TIMEOUT = envNum('OKX_WS_DATA_TIMEOUT', 15000);      // 连上但这么久没收到 ticker，视为假连接，降级
const WATCH_TICK = envNum('OKX_WS_WATCH_TICK', 5000);              // 无数据检测的轮询间隔
const WS_RECONNECT_DELAY = envNum('OKX_WS_RECONNECT_DELAY', 3000); // 降级前 WS 重连间隔
const PILOT_INTERVAL = envNum('OKX_PILOT_INTERVAL', 1000);         // Pilot 降级通道轮询间隔（实测热态约 0.4s/次；1s 才能让持仓最新价跟界面同步）
const WS_RETRY_IN_PILOT = envNum('OKX_WS_RETRY_IN_PILOT', 60000);  // Pilot 模式下每隔多久尝试恢复 WS

let mode = 'ws';                  // 'ws'（主）| 'pilot'（备）
let wsFailCount = 0;
let lastDataAt = 0;
let intentionalClose = false;     // 主动关闭 WS 时抑制 onclose 触发的失败计数
let connecting = false;

let subscribed = new Set();       // 当前已订阅的币，用于找出新增
let idx = {};                     // instId -> ticker row（内存累积）
let lastWrite = 0;
const WRITE_THROTTLE = 300;       // 最多每 300ms 写一次盘，避免磁盘 IO 过高
let ws = null;
let pingTimer = null;
let watchTimer = null;
let pilotTimer = null;
let wsRetryTimer = null;

// 每次都重读配置文件（不缓存）——用户在界面上加关注币后，无需重启本进程即可生效。
function readConfig() {
  try { return JSON.parse(readFileSync(configPath, 'utf8')); }
  catch (e) { console.error('[ws-price] 读配置失败:', e.message); return null; }
}

// 持仓币种：从实盘/模拟盘只读快照的 positions 里取 instId。
// 只按文件 mtime 变化时重新解析，避免 Pilot 每秒轮询都读两份 700KB 快照。
const SNAPSHOT_FILES = ['readonly_snapshot-live.json', 'readonly_snapshot-demo.json', 'readonly_snapshot.json'];
let posIdsCache = { key: '', ids: [] };
function positionInstIds() {
  let key = '';
  const files = [];
  for (const f of SNAPSHOT_FILES) {
    try {
      const p = join(dataDir, f);
      const st = statSync(p);
      key += `${f}:${st.mtimeMs}:${st.size};`;
      files.push(p);
    } catch { /* 快照尚未生成 */ }
  }
  if (!files.length) return [];
  if (key === posIdsCache.key) return posIdsCache.ids;
  const ids = new Set();
  for (const p of files) {
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      for (const row of (Array.isArray(j?.positions) ? j.positions : [])) {
        const id = String(row?.instId || '').trim().toUpperCase();
        if (id) ids.add(id);
      }
    } catch { /* 快照正在写入，下轮再读 */ }
  }
  posIdsCache = { key, ids: [...ids] };
  return posIdsCache.ids;
}

// 订阅的币：持仓 + 关注列表 + 交易标的 + 主流兜底，去重，最多 120 个。
// 持仓必须纳入：用户持仓币不在关注/交易列表时，也要有实时最新价（2026-12-24 用户反馈）。
function instIdsOf() {
  const ids = new Set();
  for (const id of positionInstIds()) ids.add(id);
  const config = readConfig();
  if (config) {
    try {
      const pf = preflight(config);
      for (const t of (pf.watchList || [])) ids.add(String(t.instId || t).toUpperCase());
      for (const t of (pf.tradeTargets || [])) ids.add(String(t.instId || t).toUpperCase());
    } catch { /* 配置未就绪时降级 */ }
  }
  // 兜底：常见主流币，保证浮层一定有东西显示
  for (const id of ['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP', 'DOGE-USDT-SWAP', 'XRP-USDT-SWAP']) ids.add(id);
  return [...ids].filter((x) => /^[A-Z0-9-]+$/.test(x)).slice(0, 120);
}

// 关注币涉及的 instType：用于 Pilot 降级时只拉需要的类型，避免无谓的 CLI 调用。
// instId 规则：-SWAP 结尾是永续；-C/-P 结尾是期权（如 ETH-USD-261225-2000-C）；
// -\d{6} 结尾是交割；其余按现货处理。
// 注意：期权必须排在交割判断之前 —— 否则 `-C`/`-P` 结尾会被当成现货，
// Pilot 通道拉 spot tickers 永远拿不到期权价（2026-12-02 实测浮层期权「无行情」根因）。
function instTypesNeeded() {
  const types = new Set(['SWAP']);  // 兜底币全是 SWAP，至少拉 SWAP
  for (const id of instIdsOf()) {
    // 与 ui/server.js / 前端共用同一套判定（engine/config.js:instTypeOfId），
    // 避免三处正则各写一份、期权再被判成现货。
    const t = instTypeOfId(id);
    if (t) types.add(t);
  }
  return [...types];
}

function subscribe(newIds) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const args = newIds.map((instId) => ({ channel: 'tickers', instId }));
  if (!args.length) return;
  ws.send(JSON.stringify({ op: 'subscribe', args }));
  for (const id of newIds) subscribed.add(id);
  console.log(`[ws-price] 订阅 ${args.length} 个币: ${newIds.join(',')}`);
}
function resubscribe() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const want = instIdsOf();
  const added = want.filter((id) => !subscribed.has(id));
  if (added.length) subscribe(added);
  // 按需退订已移除的关注币，避免长期累积无效订阅。
  const removed = [...subscribed].filter((id) => !want.includes(id) && !id.endsWith('-USD-SWAP'));
  if (removed.length) {
    ws.send(JSON.stringify({ op: 'unsubscribe', args: removed.map((instId) => ({ channel: 'tickers', instId })) }));
    for (const id of removed) { subscribed.delete(id); delete idx[id]; }
    console.log(`[ws-price] 退订 ${removed.length} 个币: ${removed.join(',')}`);
  }
}

function writeSnapshot(force) {
  const now = Date.now();
  if (!force && now - lastWrite < WRITE_THROTTLE) return;
  if (!Object.keys(idx).length) return;
  try {
    const tmp = outFile + '.tmp';
    writeFileSync(tmp, JSON.stringify({ ts: now, idx }));
    renameSync(tmp, outFile);
    lastWrite = now;
  } catch (e) {
    console.error('[ws-price] 写快照失败:', e.message);
  }
}

// ---------------- 主通道：WebSocket ---------------------------------------
function clearWsTimers() {
  clearInterval(pingTimer); pingTimer = null;
  clearInterval(watchTimer); watchTimer = null;
}

function openWs() {
  if (connecting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return;
  connecting = true;
  intentionalClose = false;
  console.log(`[ws-price] 连接 ${WS_URL}...`);
  let sock;
  try {
    sock = new WebSocket(WS_URL);
  } catch (e) {
    connecting = false;
    console.error('[ws-price] WebSocket 创建失败:', e.message);
    return handleWsFailure();
  }
  ws = sock;

  sock.onopen = () => {
    connecting = false;
    wsFailCount = 0;
    lastDataAt = Date.now();
    console.log('[ws-price] WS 已连接，发送订阅');
    subscribed = new Set();   // 新连接重置订阅集合
    subscribe(instIdsOf());
    // 心跳 + 定期重扫关注列表（动态补订阅新加的币）
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send('ping');
      resubscribe();
    }, PING_INTERVAL);
    setTimeout(resubscribe, RESUBSCRIBE_MS);
    // 无数据检测：连上却收不到 ticker（假连接/被劫持）时及时降级
    clearInterval(watchTimer);
    watchTimer = setInterval(() => {
      if (mode !== 'ws' || !ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastDataAt > WS_DATA_TIMEOUT) {
        console.warn(`[ws-price] WS ${WS_DATA_TIMEOUT / 1000}s 无数据，判定不可用`);
        demoteToPilot();
      }
    }, WATCH_TICK);
  };

  sock.onmessage = (e) => {
    let j;
    try { j = JSON.parse(e.data); } catch { return; }
    if (j.event === 'error' || (j.code && j.code !== '0')) {
      console.error('[ws-price] 订阅错误:', JSON.stringify(j).slice(0, 300));
      return;
    }
    if (j.arg && j.arg.channel === 'tickers' && Array.isArray(j.data)) {
      for (const row of j.data) {
        if (row && row.instId) idx[row.instId] = row;
      }
      lastDataAt = Date.now();
      if (mode === 'pilot') {
        promoteToWs();   // 备通道运行期间 WS 恢复了，切回直连
      } else {
        writeSnapshot(false);
      }
    }
  };

  sock.onerror = (e) => {
    console.error('[ws-price] WS 错误:', e.message || e.type);
  };

  sock.onclose = (e) => {
    connecting = false;
    clearWsTimers();
    if (ws === sock) ws = null;
    if (intentionalClose) return;   // 主动降级关闭，交给状态机处理
    console.log(`[ws-price] WS 连接关闭 (${e.code})`);
    handleWsFailure();
  };
}

function handleWsFailure() {
  wsFailCount++;
  if (mode === 'pilot') return;   // 备通道已在工作，恢复重试由 wsRetryTimer 负责
  if (wsFailCount >= WS_FAIL_THRESHOLD) {
    demoteToPilot();
  } else {
    console.log(`[ws-price] WS 失败 ${wsFailCount}/${WS_FAIL_THRESHOLD}，${WS_RECONNECT_DELAY / 1000}s 后重连`);
    setTimeout(openWs, WS_RECONNECT_DELAY);
  }
}

// 主动关闭 WS（抑制 onclose 的失败计数与自动重连）
function closeWsQuietly() {
  intentionalClose = true;
  clearWsTimers();
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  connecting = false;
}

// ---------------- 备用通道：CLI Pilot --------------------------------------
function pilotFetch() {
  const config = readConfig();
  if (!config) return;
  const want = new Set(instIdsOf());
  let got = 0;
  let touched = 0;
  for (const type of instTypesNeeded()) {
    // 期权全量 tickers 有 2798 行约 1MB、0.8s，每 1s 拉一次太浪费；
    // 改成只对「关注里的期权」逐个拉单 ticker（上限 3 个），够浮层显示。
    if (type === 'OPTION') {
      try {
        const optIds = [...want].filter((id) => /-[CP]$/.test(id)).slice(0, 3);
        for (const id of optIds) {
          const r = market.ticker(config, id);
          const row = r.ok ? (Array.isArray(r.data) ? r.data[0] : (r.data?.data?.[0])) : null;
          if (row && row.instId) { idx[row.instId] = row; touched++; }
        }
        got++;
      } catch (e) {
        console.error('[ws-price] Pilot 拉 OPTION 失败:', e.message);
      }
      continue;
    }
    try {
      const r = market.tickers(config, type);
      const arr = r.ok ? (Array.isArray(r.data) ? r.data : (r.data?.data || [])) : [];
      for (const row of arr) {
        if (!row || !row.instId) continue;
        // 只写关注的币，与主通道订阅范围一致（快照体积可控）
        if (want.has(String(row.instId).toUpperCase())) { idx[row.instId] = row; touched++; }
      }
      got++;
    } catch (e) {
      console.error(`[ws-price] Pilot 拉 ${type} 失败:`, e.message);
    }
  }
  if (touched) writeSnapshot(true);
  if (got) lastDataAt = Date.now();
}

function startPilotLoop() {
  if (pilotTimer) return;
  pilotFetch();
  pilotTimer = setInterval(pilotFetch, PILOT_INTERVAL);
  // 后台定期尝试恢复 WS
  clearInterval(wsRetryTimer);
  wsRetryTimer = setInterval(() => {
    if (mode !== 'pilot') return;
    console.log('[ws-price] Pilot 模式下尝试恢复 WS...');
    openWs();
  }, WS_RETRY_IN_PILOT);
}

function stopPilotLoop() {
  clearInterval(pilotTimer); pilotTimer = null;
  clearInterval(wsRetryTimer); wsRetryTimer = null;
}

// ---------------- 状态切换 -------------------------------------------------
function demoteToPilot(reason) {
  if (mode === 'pilot') return;
  console.warn(`[ws-price] 降级到 Pilot 备用通道${reason ? `（${reason}）` : ''}`);
  mode = 'pilot';
  closeWsQuietly();
  startPilotLoop();
}

function promoteToWs() {
  if (mode === 'ws') return;
  console.log('[ws-price] WS 恢复，切回直连通道，停止 Pilot 轮询');
  mode = 'ws';
  stopPilotLoop();
  wsFailCount = 0;
  lastDataAt = Date.now();
  writeSnapshot(true);
}

console.log('[ws-price] 启动（直连 WS 优先，失败降级 Pilot 备用通道）');
openWs();
