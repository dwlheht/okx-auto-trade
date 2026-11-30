// ui/ws_price.js
// OKX 公开 WebSocket 实时行情进程：订阅关注币的 tickers 频道，毫秒级推送，
// 写入价格快照文件供面板主进程读取。相比 CLI 轮询（冷启动 1.4~3s、抖动大），
// WS 推送稳定实时（每秒约 15 次），真正做到浮层数字 3 秒内（实际亚秒级）刷新。
// 无需登录（公开频道），只需币对列表。断线自动重连。
//
// 用法: node ui/ws_price.js <configPath> <snapshotFile>
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { preflight } from '../engine/config.js';

const [configPath, outFile] = process.argv.slice(2);
const WS_URL = 'wss://ws.okx.com:443/ws/v5/public';   // 8443 即将退役，用 443
const PING_INTERVAL = 25000;   // OKX 建议 25s 心跳，防连接被断
const RESUBSCRIBE_MS = 20000;  // 每 20s 重读关注列表，动态补订阅新加的币

// 每次都重读配置文件（不缓存）——用户在界面上加关注币后，无需重启本进程即可订阅。
function readConfig() {
  try { return JSON.parse(readFileSync(configPath, 'utf8')); }
  catch (e) { console.error('[ws-price] 读配置失败:', e.message); return null; }
}

// 订阅的币：关注列表 + 交易标的 + 主流兜底，去重，最多 80 个。
function instIdsOf() {
  const ids = new Set();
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
  return [...ids].filter((x) => /^[A-Z0-9-]+$/.test(x)).slice(0, 80);
}

let subscribed = new Set();   // 当前已订阅的币，用于找出新增
function subscribe(newIds) {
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

let idx = {};              // instId -> ticker row（内存累积）
let lastWrite = 0;
const WRITE_THROTTLE = 300;  // 最多每 300ms 写一次盘，避免磁盘 IO 过高
let ws = null;
let pingTimer = null;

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

function connect() {
  console.log(`[ws-price] 连接 ${WS_URL}...`);
  try {
    ws = new WebSocket(WS_URL);
  } catch (e) {
    console.error('[ws-price] WebSocket 创建失败:', e.message);
    return setTimeout(connect, 3000);
  }

  ws.onopen = () => {
    console.log('[ws-price] 已连接，发送订阅');
    subscribed = new Set();   // 新连接重置订阅集合
    subscribe(instIdsOf());
    // 心跳 + 定期重扫关注列表（动态补订阅新加的币）
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (ws && ws.readyState !== WebSocket.OPEN) return;
      ws.send('ping');
      resubscribe();
    }, PING_INTERVAL);
    // 首次 20s 后就扫一次，让刚加的币尽快生效
    setTimeout(resubscribe, RESUBSCRIBE_MS);
  };

  ws.onmessage = (e) => {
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
      writeSnapshot(false);
    }
  };

  ws.onerror = (e) => {
    console.error('[ws-price] WS 错误:', e.message || e.type);
  };

  ws.onclose = (e) => {
    console.log(`[ws-price] 连接关闭 (${e.code}), 3 秒后重连`);
    clearInterval(pingTimer);
    ws = null;
    setTimeout(connect, 3000);
  };
}

console.log('[ws-price] 启动（OKX WebSocket 实时行情）');
connect();
