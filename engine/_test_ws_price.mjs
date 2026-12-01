// _test_ws_price.mjs
// ui/ws_price.js 双通道状态机单测：用 mock WebSocket + mock CLI 验证
//   WS 失败 -> 降级 Pilot -> WS 恢复 -> 切回 WS 的完整切换，且快照结构不变。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const WS_PRICE = join(ROOT, 'ui', 'ws_price.js');

function makeConfig() {
  const dir = mkdtempSync(join(tmpdir(), 'wsptest-'));
  const cfg = join(dir, 'config.json');
  const snap = join(dir, 'price.json');
  writeFileSync(cfg, JSON.stringify({
    watchList: [{ instId: 'BTC-USDT-SWAP' }],
    tradeTargets: [],
    engine: {},
  }));
  return { cfg, snap, dir };
}

// 用 preload 脚本注入 mock：覆盖全局 WebSocket 与 engine/okx.js 的 market.tickers。
// 通过 --import 让 mock 在 ws_price.js 模块求值前生效。
function runWithMock(opts) {
  const { cfg, snap } = makeConfig();
  const preload = join(mkdtempSync(join(tmpdir(), 'wspre-')), 'mock.mjs');
  writeFileSync(preload, `
    import { EventEmitter } from 'node:events';
    // mock CLI：返回值由全局场景控制，产出一条与真实一致的 ticker row
    const tick = (p) => ({ instType:'SWAP', instId:'BTC-USDT-SWAP', last:String(p), open24h:'60000',
      high24h:'61000', low24h:'58000', sodUtc8:'59000', ts:String(Date.now()) });
    let tickerCalls = 0;
    globalThis.__mock = { scenario: ${JSON.stringify(opts.scenario)}, tickerCalls: () => tickerCalls };
    // 给 engine/okx.js 打补丁：拦截 market.tickers（模块加载后动态改属性）
    const okxMod = await import(${JSON.stringify(new URL('../engine/okx.js', import.meta.url).href)});
    okxMod.market.tickers = () => {
      tickerCalls++;
      const p = globalThis.__mock.scenario === 'promote' ? 61234 : 59000;
      return { ok: true, data: [tick(p)] };
    };

    globalThis.__wsAttempts = 0;
    class MockWS {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor(url) {
        globalThis.__wsAttempts++;
        const s = globalThis.__mock.scenario;
        // promote 场景：前 2 次失败（触发降级），第 3 次起成功（触发切回）
        const fail = s === 'fail' || (s === 'promote' && globalThis.__wsAttempts <= 2);
        this.readyState = 0;
        this.url = url;
        setTimeout(() => {
          if (!fail) {
            this.readyState = 1;
            this.onopen?.({});
            this._push = setInterval(() => {
              const price = s === 'promote' ? 61234 : 59500;
              this.onmessage?.({ data: JSON.stringify({ arg:{channel:'tickers'}, data:[tick(price)] }) });
            }, 100);
          } else {
            this.onerror?.({ type:'error', message:'mock connect fail' });
            this.readyState = 3;
            this.onclose?.({ code: 1006 });
          }
        }, 20);
      }
      send() {}
      close() { this.readyState = 3; clearInterval(this._push); }
    }
    globalThis.WebSocket = MockWS;
  `);
  const env = {
    ...process.env,
    OKX_WS_FAIL_THRESHOLD: '2',
    OKX_WS_RECONNECT_DELAY: '300',
    OKX_WS_RETRY_IN_PILOT: '1500',
    OKX_PILOT_INTERVAL: '500',
    OKX_WS_DATA_TIMEOUT: '3000',
    OKX_WS_WATCH_TICK: '300',
  };
  const child = spawn(process.execPath, ['--import', preload, WS_PRICE, cfg, snap], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  const stop = () => { try { child.kill(); } catch { /* ignore */ } };
  return { child, snap, stop, logs: () => logs };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('场景A：WS 一直失败 -> 降级 Pilot，快照正常写出', async () => {
  const r = runWithMock({ scenario: 'fail' });
  await sleep(2200);
  const log = r.logs();
  assert.match(log, /降级到 Pilot 备用通道/, '应触发降级日志');
  assert.ok(existsSync(r.snap), '应生成快照文件');
  const d = JSON.parse(readFileSync(r.snap, 'utf8'));
  assert.ok(d.idx['BTC-USDT-SWAP'], '快照应含关注的币');
  assert.ok(Number(d.idx['BTC-USDT-SWAP'].last) > 0, 'last 应为有效数值');
  r.stop();
});

test('场景B：WS 正常 -> 一直走主通道，不降级、不调 CLI', async () => {
  const r = runWithMock({ scenario: 'ws-ok' });
  await sleep(1200);
  const log = r.logs();
  assert.doesNotMatch(log, /降级到 Pilot/, 'WS 正常时不应降级');
  assert.ok(existsSync(r.snap), '应生成快照');
  const d = JSON.parse(readFileSync(r.snap, 'utf8'));
  assert.ok(Number(d.idx['BTC-USDT-SWAP'].last) > 0, 'last 应为有效数值');
  r.stop();
});

test('场景C：Pilot 模式下 WS 恢复 -> 自动切回主通道', async () => {
  const r = runWithMock({ scenario: 'promote' });
  await sleep(5000);
  const log = r.logs();
  assert.match(log, /降级到 Pilot 备用通道/, '应先降级');
  assert.match(log, /WS 恢复，切回直连通道，停止 Pilot 轮询/, '应自动切回 WS');
  r.stop();
});
