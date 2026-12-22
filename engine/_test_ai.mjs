// engine/_test_ai.mjs
// 离线单测：外部 AI 否决门（engine/ai.js + config.js 的 ai 段）。
// 不连网（stub 掉全局 fetch）、不碰真实 config/cache：
//   - 缓存/事件全部写入 mkdtemp 的临时目录（opts.cacheFile + config.engine.logPath）；
//   - globalThis.fetch 用受控替身，覆盖「成功 / 网络出错 / 白名单外 endpoint」三条路径。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseAiVerdict, isAllowedEndpoint, aiGateSync, aiFire,
  readAiCache, writeAiCache, buildAiContext, RETRY_THROTTLE_MS,
  aiChatUrl, testAiConnection,
} from './ai.js';
import { aiOf, aiEnabled } from './config.js';

let passed = 0;
let failed = 0;
const fails = [];
function ok(cond, label) {
  if (cond) passed += 1;
  else { failed += 1; fails.push(label); }
}
function eq(a, b, label) { ok(a === b, `${label}（期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}）`); }
function group(name) { console.log(`\n[${name}]`); }
function throws(fn) { try { fn(); return false; } catch { return true; } }

const TMP = mkdtempSync(join(tmpdir(), 'okx_ai_test_'));
const CACHE = join(TMP, 'ai_cache.json');
const LOG = join(TMP, 'events.jsonl');
const T0 = 1_000_000_000_000; // 任意基准时刻，便于精确控制 cooldown/节流

// 受控 fetch 替身：默认抛「网络禁用」，按测试逐条覆写 fetchStub。
const origFetch = globalThis.fetch;
let fetchStub = null;
globalThis.fetch = (...args) => {
  if (fetchStub) return fetchStub(...args);
  throw new Error('network disabled in test');
};

const baseConfig = {
  engine: { logPath: LOG },
  ai: {
    enabled: true,
    endpoint: 'https://api.test/v1/chat/completions',
    model: 'test-model',
    apiKey: 'k',
    failMode: 'closed',
    cooldownMs: 900000,
    timeoutMs: 20000,
  },
};
const ctx = (instId) => ({ instId, instType: 'SWAP', side: 'long', posSide: 'long', strategyId: 's', tier: 't' });

try {
  // ---- [1] parseAiVerdict ----
  group('1 parseAiVerdict');
  {
    const v = parseAiVerdict('{"action":"pass","confidence":0.8,"reason":"ok"}');
    eq(v.action, 'pass', '纯 JSON → pass');
    eq(v.confidence, 0.8, 'confidence 数值');
  }
  {
    const v = parseAiVerdict('Sure!\n```json\n{"action":"veto","confidence":0.9,"reason":"超卖"}\n```\nDone');
    eq(v.action, 'veto', '夹带文字/代码块也能解析出 veto');
  }
  ok(throws(() => parseAiVerdict('no json here')), '不含 JSON → throw');
  ok(throws(() => parseAiVerdict('{"action":"sideways"}')), 'action 非 pass/veto → throw');
  ok(throws(() => parseAiVerdict('{"action":"pass"')), '大括号不配平 → throw');
  eq(parseAiVerdict('{"action":"pass","confidence":"x"}').confidence, null, 'confidence 非数字归 null');

  // ---- [2] isAllowedEndpoint ----
  group('2 isAllowedEndpoint');
  eq(isAllowedEndpoint('https://api.openai.com/v1'), true, 'https 放行');
  eq(isAllowedEndpoint('HTTPS://X.Y'), true, '大小写不敏感');
  eq(isAllowedEndpoint('http://127.0.0.1:11434/v1'), true, '本机 http 放行');
  eq(isAllowedEndpoint('http://localhost:8080/v1'), true, 'localhost 放行');
  eq(isAllowedEndpoint('http://evil.com/v1'), false, '外网 http 拒');
  eq(isAllowedEndpoint('ftp://127.0.0.1'), false, '非 http/https 拒');
  eq(isAllowedEndpoint(''), false, '空串 拒');

  // ---- [3] aiOf / aiEnabled 归一化 ----
  group('3 aiOf / aiEnabled');
  eq(aiEnabled({ ai: { enabled: true } }), true, 'enabled=true');
  eq(aiEnabled({}), false, '缺 ai → false');
  eq(aiEnabled({ ai: { enabled: 'true' } }), false, '字符串 true 不算启用');
  {
    const a = aiOf({ ai: { failMode: 'open' } });
    eq(a.failMode, 'open', '显式 open 保留');
    eq(a.cooldownMs, 900000, 'cooldown 缺省 900000');
    eq(a.timeoutMs, 20000, 'timeout 缺省 20000');
  }
  eq(aiOf({ ai: { failMode: 'weird' } }).failMode, 'closed', '非法 failMode → closed(fail-safe)');
  eq(aiOf({ ai: { failMode: 'closed' } }).failMode, 'closed', 'closed 保留');
  eq(aiOf({}).apiKey, '', '缺 apiKey 归空串');

  // ---- [4] aiGateSync 各分支 ----
  group('4 aiGateSync 分支');
  {
    const r = aiGateSync({ ai: { enabled: false } }, ctx('X'), { cacheFile: CACHE, now: T0 });
    eq(r.verdict, 'pass', 'disabled → pass');
    eq(r.source, 'disabled', 'source=disabled');
  }
  {
    // cooldown 内的有效判定 → 直接复用（省 API）
    writeAiCache({ X: { ts: T0 - 60000, verdict: 'veto', confidence: 0.9, reason: 'r', source: 'api' } }, CACHE);
    const r = aiGateSync(baseConfig, ctx('X'), { cacheFile: CACHE, now: T0 });
    eq(r.verdict, 'veto', 'cache 复用 verdict');
    eq(r.source, 'cache', 'source=cache');
  }
  {
    // 刚失败过（60s 节流期内）→ 不重发，按 failMode 裁决
    writeAiCache({ X: { ts: T0 - 30000, verdict: null, error: 'boom', source: 'error' } }, CACHE);
    const r = aiGateSync(baseConfig, ctx('X'), { cacheFile: CACHE, now: T0 });
    eq(r.verdict, 'veto', 'fail-closed 拒单');
    eq(r.source, 'fail_closed', 'source=fail_closed');
  }
  {
    const openCfg = { ...baseConfig, ai: { ...baseConfig.ai, failMode: 'open' } };
    writeAiCache({ X: { ts: T0 - 30000, verdict: null, error: 'boom', source: 'error' } }, CACHE);
    const r = aiGateSync(openCfg, ctx('X'), { cacheFile: CACHE, now: T0 });
    eq(r.verdict, 'pass', 'fail-open 放行');
    eq(r.source, 'fail_open', 'source=fail_open');
  }
  {
    // 需要新判定（缓存清空）→ 后台发射，本轮按 failMode 给临时裁决
    writeAiCache({}, CACHE);
    const r = aiGateSync(baseConfig, ctx('Y'), { cacheFile: CACHE, now: T0 });
    eq(r.verdict, 'veto', 'pending_closed 暂拒');
    eq(r.source, 'pending_closed', 'source=pending_closed');
  }
  {
    writeAiCache({}, CACHE);
    const openCfg = { ...baseConfig, ai: { ...baseConfig.ai, failMode: 'open' } };
    const r = aiGateSync(openCfg, ctx('Y2'), { cacheFile: CACHE, now: T0 });
    eq(r.verdict, 'pass', 'pending_open 放行');
    eq(r.source, 'pending_open', 'source=pending_open');
  }
  eq(RETRY_THROTTLE_MS, 60000, '节流窗口 60s');

  // ---- [5] aiFire：成功 / 出错 / 白名单外 ----
  group('5 aiFire');
  {
    // 成功：OpenAI 形状响应
    fetchStub = async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '{"action":"veto","confidence":0.9,"reason":"超卖"}' } }] }),
    });
    writeAiCache({}, CACHE);
    const v = await aiFire(baseConfig, ctx('Z'), { cacheFile: CACHE });
    eq(v.action, 'veto', 'aiFire 解析出 veto');
    eq(readAiCache(CACHE)['Z'].verdict, 'veto', '成功写缓存 verdict');
    eq(readAiCache(CACHE)['Z'].source, 'api', '成功 source=api');
    fetchStub = null;
  }
  {
    // 出错：网络失败 → 写 verdict=null 的错误项（不当判定用，等节流期重发）
    fetchStub = async () => { throw new Error('boom'); };
    writeAiCache({}, CACHE);
    const v = await aiFire(baseConfig, ctx('Z2'), { cacheFile: CACHE });
    eq(v, null, '出错 aiFire 返回 null');
    eq(readAiCache(CACHE)['Z2'].verdict, null, '出错项 verdict=null');
    eq(readAiCache(CACHE)['Z2'].error, 'boom', '记录错误信息');
    fetchStub = null;
  }
  {
    // 白名单外 endpoint：不发请求，直接记错误
    fetchStub = null; // 用默认替身（应抛 network disabled）
    const badCfg = { ...baseConfig, ai: { ...baseConfig.ai, endpoint: 'http://evil.com/v1' } };
    writeAiCache({}, CACHE);
    const v = await aiFire(badCfg, ctx('Z3'), { cacheFile: CACHE });
    eq(v, null, '白名单外不发请求返回 null');
    ok(String(readAiCache(CACHE)['Z3'].error).includes('白名单'), '记录白名单拒绝');
  }

  // ---- [6] buildAiContext 只放事实字段（防注入）----
  group('6 buildAiContext');
  {
    const c = buildAiContext({
      instId: 'BTC-USDT-SWAP', side: 'long', posSide: 'long', strategyId: 'donchian-breakout',
      tier: 'balanced', refPrice: 100, sz: 1, notional: 100, margin: 10,
      slTriggerPx: 95, tpTriggerPx: 110, atr: 3, equityUsd: 500, programNotional: 20, budgetUsd: 100,
    });
    eq(c.instId, 'BTC-USDT-SWAP', '带 instId');
    eq(c.refPrice, 100, '带 refPrice');
    ok(c.time, '带时间戳');
    eq(c.instructions, undefined, '不接受任意指令字段（防注入）');
  }

  // ---- [7] aiChatUrl / testAiConnection ----
  group('7 aiChatUrl / testAiConnection');
  {
    eq(aiChatUrl('https://api.deepseek.com'), 'https://api.deepseek.com/chat/completions', '根地址补 /chat/completions');
    eq(aiChatUrl('https://api.deepseek.com/'), 'https://api.deepseek.com/chat/completions', '带尾斜杠根地址');
    eq(aiChatUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions', '带 /v1 根地址');
    eq(aiChatUrl('https://api.deepseek.com/v1/chat/completions'), 'https://api.deepseek.com/v1/chat/completions', '完整路径保持不变');
    eq(aiChatUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/chat/completions', '本地 /v1 补全');

    // 成功：请求发到补全后的 URL，带 Bearer，返回回复；不写缓存、不发事件
    let seenUrl = '', seenHeaders = {}, seenBody = null;
    fetchStub = async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers || {};
      seenBody = JSON.parse(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '正常' } }] }) };
    };
    writeAiCache({}, CACHE);
    const cfgRoot = { ...baseConfig, ai: { ...baseConfig.ai, endpoint: 'https://api.deepseek.com', apiKey: 'sk-test' } };
    const rOk = await testAiConnection(cfgRoot);
    eq(rOk.ok, true, '连通性测试成功');
    eq(rOk.reply, '正常', '返回回复文本');
    eq(seenUrl, 'https://api.deepseek.com/chat/completions', '请求走补全后的端点');
    eq(seenHeaders.authorization, 'Bearer sk-test', '带 Bearer 头');
    eq(seenBody.model, 'test-model', '请求带 model');
    eq(readAiCache(CACHE)['X'], undefined, '不写缓存');

    // 失败：HTTP 401 带错误详情
    fetchStub = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { message: 'invalid key' } }) });
    const rBad = await testAiConnection(cfgRoot);
    eq(rBad.ok, false, '失败 ok=false');
    ok(String(rBad.error).includes('401'), '带 HTTP 状态');
    ok(String(rBad.error).includes('invalid key'), '带错误详情');

    // 白名单外：不发请求
    fetchStub = null;
    const rBlocked = await testAiConnection({ ...baseConfig, ai: { ...baseConfig.ai, endpoint: 'http://evil.com/v1' } });
    eq(rBlocked.ok, false, '白名单外 ok=false');
    ok(String(rBlocked.error).includes('白名单'), '白名单外返回原因');
    fetchStub = null;
  }
} finally {
  globalThis.fetch = origFetch;
}

console.log(`\n[test:ai] ${passed} passed, ${failed} failed`);
if (failed) {
  fails.forEach((f) => console.error('  ✗ ' + f));
  process.exit(1);
}
