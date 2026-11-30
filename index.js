/**
 * 宿主半侧（Cordis 插件入口）。
 *
 * 只做一件事，且刻意保持「失败不影响 DSH 启动」：
 * 在 DSH Web 服务上注册同源反向代理 /api/okx -> 127.0.0.1:8765，
 * 让设置面板的 iframe / API 走同源相对路径 —— 这样无论本地、fnOS 网关、
 * DSH remote 还是端口映射/VPN，只要能打开 DSH Web 就能打开面板。
 * 面板 UI 仍只监听 127.0.0.1，不对外暴露新端口（符合安全规则）。
 *
 * 悬浮窗自 1.0.0 起是浏览器内浮层（client.js 的 shell.overlay），
 * 不再需要任何桌面进程 / Python / Windows 守护，故此处不再拉起外部程序。
 * 真正的下单/盯盘引擎在 engine/ 与 ui/server.js，均不在此加载。
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openSync, closeSync } from 'node:fs';

// 声明依赖：Cordis 会在 apply 前把 webServer 服务注入到 ctx，
// 否则 ctx.webServer 为 undefined，代理路由无法注册（参考 dsh-host-open-in-app）。
export const inject = ['webServer'];

// 同源反向代理：DSH Web 的 /api/okx/* -> 本机面板 127.0.0.1:8765/*
const UI_PROXY_PREFIX = '/api/okx';
const UI_BACKEND_HOST = '127.0.0.1';
const UI_BACKEND_PORT = Number(process.env.OKX_UI_PORT || 8765);

// 面板脚本路径：用 import.meta.url 定位，不依赖 cwd（DSH 从任意目录启动都能拉起）。
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const UI_SERVER_SCRIPT = join(PLUGIN_DIR, 'ui', 'server.js');
const UI_SERVER_LOG = join(PLUGIN_DIR, 'ui_server.log');

// DSH 重启后面板独立进程会停（用户反复遇到）：在插件 apply 时自动检查并拉起。
// 另外：版本号在面板进程启动时固化，升级文件后老进程不会自己更新 —— 检测
// 「运行版本 ≠ 文件版本」时自动重启面板，并在升级前 trade 在跑时自动恢复交易。
// 全程异步 + 容错，绝不阻塞或拖垮 DSH 启动。
let uiSpawning = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 三段式版本比较：a > b 返回 1，相等 0，a < b -1；非法返回 null。
function cmpVersion(a, b) {
  const parse = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))
    ? v.split('.').map(Number) : null;
  const pa = parse(a), pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

// 探测面板健康：返回 null（不在跑）或 { pid, version, fileVersion, tradeRunning, tradeLive, tradeDemo }。
function probeHealth() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: UI_BACKEND_HOST, port: UI_BACKEND_PORT, path: '/api/health', timeout: 1800 },
      (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try { resolve(JSON.parse(body)); } catch { resolve({ ok: true }); }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// 停掉当前面板进程（给它发 SIGTERM，server.js 的 shutdown 会连带停掉循环与子进程）。
async function stopPanel(info) {
  if (!info || !info.pid) return;
  try { process.kill(info.pid, 'SIGTERM'); } catch { /* 已退出 */ }
  // 等端口释放，最多 8 秒。
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    if (!(await probeHealth())) return;
  }
}

function spawnPanel() {
  let logFd = -1;
  try { logFd = openSync(UI_SERVER_LOG, 'a'); } catch { /* 日志失败不影响拉起 */ }
  const child = spawn(process.execPath, [UI_SERVER_SCRIPT], {
    cwd: PLUGIN_DIR,
    detached: true,
    stdio: ['ignore', logFd >= 0 ? logFd : 'ignore', logFd >= 0 ? logFd : 'ignore'],
  });
  child.unref();
  if (logFd >= 0) closeSync(logFd);
  return child.pid;
}

// 恢复自动买卖循环（带 confirm，POST 走同源面板 API）。
// kind 决定恢复哪个盘：'trade' = 当前生效盘；'trade:live'/'trade:demo' = 指定盘。
// 双盘并行时两个循环都要恢复，所以可以传数组。
function resumeTrade(kinds = ['trade']) {
  const list = Array.isArray(kinds) ? kinds : [kinds];
  for (const kind of list) {
    const body = JSON.stringify({ kind, confirm: true });
    const req = http.request(
      {
        host: UI_BACKEND_HOST, port: UI_BACKEND_PORT,
        path: '/api/loop/start', method: 'POST', timeout: 60000,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-okx-ui': '1' },
      },
      (res) => { res.resume(); console.log(`[okx-auto-trade] 自动买卖已恢复 kind=${kind} (HTTP ${res.statusCode})`); }
    );
    req.on('error', (e) => console.error(`[okx-auto-trade] 恢复自动买卖失败 kind=${kind}: ${e.message}`));
    req.on('timeout', () => { req.destroy(); console.error(`[okx-auto-trade] 恢复自动买卖超时 kind=${kind}`); });
    req.end(body);
  }
}

async function ensureUiServer() {
  if (uiSpawning) return;
  uiSpawning = true;
  try {
    const info = await probeHealth();
    if (!info) {
      // 面板没在跑：直接拉起。
      const pid = spawnPanel();
      console.log(`[okx-auto-trade] 面板服务已自动拉起 pid=${pid}`);
      return;
    }
    // 面板在跑：仅当「文件版本 > 运行版本」时才重启（真实发版只会递增）。
    // 用数值比较而非字符串，避免 '1.5.10' < '1.5.9' 这类字典序陷阱；异常版本不重启。
    const { version, fileVersion, tradeRunning, tradeLive, tradeDemo } = info;
    const parse = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))
      ? v.split('.').map(Number) : null;
    const rv = parse(version), fv = parse(fileVersion);
    const newer = rv && fv && fv.some((n, i) => n > rv[i] && fv.slice(0, i).every((m, j) => m === rv[j]));
    if (newer) {
      // 双盘并行：两个循环都要恢复，各自恢复自己的盘。
      const resumeKinds = [];
      if (tradeLive) resumeKinds.push('trade:live');
      if (tradeDemo) resumeKinds.push('trade:demo');
      // 旧版面板没有 tradeLive/tradeDemo 字段 → 退回 tradeRunning 判断（恢复当前生效盘）
      if (!resumeKinds.length && tradeRunning) resumeKinds.push('trade');
      console.log(`[okx-auto-trade] 检测到面板版本落后 ${version} -> ${fileVersion}，自动重启${
        resumeKinds.length ? '并恢复交易' : ''}`);
      await stopPanel(info);
      const pid = spawnPanel();
      console.log(`[okx-auto-trade] 面板已升级到 ${fileVersion} pid=${pid}`);
      // 等新面板就绪后恢复交易（重启前在跑的才恢复）。
      if (resumeKinds.length) {
        for (let i = 0; i < 20; i++) {
          await sleep(1000);
          const up = await probeHealth();
          if (up && up.version === fileVersion) { resumeTrade(resumeKinds); break; }
        }
      }
    }
  } catch (e) {
    console.error(`[okx-auto-trade] 面板检查/拉起失败: ${e.message}`);
  } finally {
    uiSpawning = false;
  }
}

function registerUiProxy(ctx) {
  const ws =
    (ctx && ctx.webServer) ||
    (ctx && typeof ctx.get === 'function' ? ctx.get('webServer') : null);
  if (!ws || typeof ws.register !== 'function') return;

  // 后端面板是单线程 Node，偶发被同步 CLI（spawnSync）占满事件循环时，代理连过去
  // 会瞬时失败（ECONNREFUSED / reset / 超时），前端就报「服务未连接」。
  // 对幂等的 GET/HEAD 做有限重试即可自愈；POST 涉及下单/改配置，绝不重试，避免重复执行。
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 250;
  // 面板后端是单进程 + 同步 spawn okx CLI，冷缓存那一下（批量 tickers 三次合计 ~7s，
  // 加上成交/持仓核对）偶尔会超过 15s。超时太短会把「后端正忙」误报成「服务未启动」，
  // 用户看到的就是设置页 iframe 一片空白/黑底。放宽到 40s，只兜真正的死连接。
  const UPSTREAM_TIMEOUT_MS = 40_000;

  const forward = (req, res, attempt) => {
    // 去掉代理前缀再转发：/api/okx/api/state -> /api/state，/api/okx/ -> /
    const raw = req.url || '/';
    let target = raw.slice(UI_PROXY_PREFIX.length);
    if (!target || target.charAt(0) !== '/') target = '/' + target;

    const headers = { ...req.headers };
    headers.host = `${UI_BACKEND_HOST}:${UI_BACKEND_PORT}`;
    delete headers.connection;
    delete headers['proxy-connection'];

    let settled = false;
    const upstream = http.request(
      {
        hostname: UI_BACKEND_HOST,
        port: UI_BACKEND_PORT,
        path: target,
        method: req.method,
        headers,
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (up) => {
        settled = true;
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      }
    );
    const fail = () => {
      if (settled) return;
      settled = true;
      // GET/HEAD 幂等：稍等再试，后端忙完这一轮通常就能连上。
      if ((req.method === 'GET' || req.method === 'HEAD') && attempt < MAX_ATTEMPTS) {
        setTimeout(() => forward(req, res, attempt + 1), RETRY_DELAY_MS);
        return;
      }
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: 'OKX 面板服务未启动（127.0.0.1:' + UI_BACKEND_PORT + ' 不可达）' }));
    };
    upstream.on('error', fail);
    upstream.on('timeout', () => { if (!settled) { upstream.destroy(); fail(); } });
    // GET/HEAD 没有请求体：直接 end，保证重试安全（req 流不被重复 pipe）。
    if (req.method === 'GET' || req.method === 'HEAD') upstream.end();
    else req.pipe(upstream);
  };

  const handler = (req, res) => forward(req, res, 1);

  const route = { kind: 'prefix', path: UI_PROXY_PREFIX, handler };
  try {
    if (ctx && typeof ctx.effect === 'function') {
      ctx.effect(() => ws.register(route), 'okx-auto-trade: proxy /api/okx -> 127.0.0.1:8765');
    } else {
      ws.register(route);
    }
  } catch (_) {
    /* 代理注册失败不影响插件其它功能 */
  }
}

export function apply(ctx) {
  try { registerUiProxy(ctx); } catch (_) { /* 绝不拖垮 DSH 启动 */ }
  // 自动拉起面板：延迟 1.5s 异步执行，避开 DSH 启动高峰；探测到已在跑则跳过。
  // 用 timer 句柄在 effect 里登记，插件卸载时清掉，不留下悬挂定时器。
  try {
    const t = setTimeout(() => { ensureUiServer().catch(() => {}); }, 1500);
    if (ctx && typeof ctx.effect === 'function') {
      // effect callback 在作用域激活时立即执行，必须把 clearTimeout 作为 cleanup 返回，
      // 否则一注册就把刚设的定时器清掉，自动拉起永远不触发。
      ctx.effect(() => () => clearTimeout(t), 'okx-auto-trade: cancel pending panel autostart');
    }
  } catch (_) { /* 绝不拖垮 DSH 启动 */ }
}
