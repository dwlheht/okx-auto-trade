// engine/ai.js
// 外部 AI 否决门（可选，默认关闭）：开仓下单前把市场上下文 + 信号发给外部 LLM
// （OpenAI 兼容 /chat/completions，可指向本地模型），让它决定是否「否决」本单。
//
// 安全边界（不得放宽）：
//   - AI 只能「否决」，不能开单、不能改参数 —— 它没有下单权，只有一票否决权；
//   - endpoint 白名单：https:// 或 http://127.0.0.1/ 或 http://localhost/（本地模型）；
//   - 出错/超时按 ai.failMode：closed（默认）= 拒单（fail-safe）；open = 放行；
//   - 每标的 cooldown 期内复用上次判定（持久缓存 data/ai_cache.json），省 API 费用；
//   - 错误结果不写缓存（不用一次网络故障污染后续判定）。
//   - ai.enabled=false 时完全不调用外部 API（零成本、零延迟），不影响任何交易。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aiOf } from './config.js';
import { emit, alert } from './events.js';
import { parseAiDecision } from './ai-optimizer.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const AI_CACHE_FILE = join(HERE, '..', 'data', 'ai_cache.json');

export const SYSTEM_PROMPT = [
  '你是加密货币期货交易系统的风控官。用户会发一段 JSON，描述当前一笔开仓信号：标的、方向、策略、市场状态(regime)、关键指标数值、账户与仓位状态。',
  '你的唯一任务是判断这一单是否应该被否决：若出现明显不利迹象（趋势与入场方向明显矛盾、指标处于极端超买/超卖、价格刚跌破/突破关键位、风险回报明显不利、账户已接近预算上限仍加仓等），输出 veto；否则输出 pass。',
  '你不得建议新的订单，不得放宽任何参数，不得修改全局配置。',
  '当且仅当 action=pass 且你认为本单需要收紧风险时，可附带 adjust 字段，只允许以下「收紧」数字：',
  '  sizeScale（0.50~1.00，本单张数折扣）、partialFrac（0.70~0.85，第一段落袋比例上调）、',
  '  partialPct / partialPct2（按当前档位值向下调整，不得上调）。省略 adjust 表示不调整。',
  '严格只输出一个 JSON 对象，不要输出任何其它文字（不要 markdown 代码块）：',
  '{"action":"pass","confidence":0.8,"reason":"50 字以内简明中文"} 或 {"action":"pass","confidence":0.6,"reason":"50 字以内简明中文","adjust":{"sizeScale":0.7}} 或 {"action":"veto","confidence":0.8,"reason":"50 字以内简明中文"}。',
  'confidence 为 0 到 1 的数字，表示你对该判定的置信度。',
].join('\n');

// 组 prompt 用的市场上下文（只放数字与事实，不放指令性文字——防注入）
export function buildAiContext(ctx) {
  return {
    instId: ctx.instId,
    instType: ctx.instType,
    side: ctx.side,
    posSide: ctx.posSide,
    strategyId: ctx.strategyId,
    tier: ctx.tier,
    adaptive: ctx.adaptive || null,
    signalNote: ctx.reason || '',
    refPrice: ctx.refPrice ?? null,
    sz: ctx.sz ?? null,
    notionalUsd: ctx.notional ?? null,
    marginUsd: ctx.margin ?? null,
    slTriggerPx: ctx.slTriggerPx ?? null,
    tpTriggerPx: ctx.tpTriggerPx ?? null,
    atr: ctx.atr ?? null,
    equityUsd: ctx.equityUsd ?? null,
    programNotionalUsd: ctx.programNotional ?? null,
    budgetUsd: ctx.budgetUsd ?? null,
    time: new Date().toISOString(),
  };
}

// 从模型输出里解析出判定。允许模型在 JSON 前后夹带文字（取第一个配平的大括号块）。
export function parseAiVerdict(text) {
  const parsed = parseAiDecision(text);
  return { action: parsed.action, confidence: parsed.confidence, reason: parsed.reason };
}

// endpoint 白名单：公网一律 https；http 仅限本机（本地 LLM）。
export function isAllowedEndpoint(url) {
  const u = String(url || '').toLowerCase();
  return (
    u.startsWith('https://') ||
    u.startsWith('http://127.0.0.1') ||
    u.startsWith('http://localhost')
  );
}

// 兼容「填服务根地址」的写法：https://api.deepseek.com 或 https://host/v1
// 自动补 /chat/completions；已经完全指向 /chat/completions 的地址保持原样。
export function aiChatUrl(endpoint) {
  const raw = String(endpoint || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const p = u.pathname.replace(/\/+$/, '');
    if (p === '' || p === '/v1') u.pathname = `${p}/chat/completions`;
    return u.toString();
  } catch {
    return raw;
  }
}

// 「测试连通性」按钮专用：对当前配置的 endpoint/model/apiKey 发一次极小的真实请求。
// 不写判定缓存、不 emit 事件、不影响交易门控；成功返回回复文本，失败返回原因。
export async function testAiConnection(config, opts = {}) {
  const ai = aiOf(config);
  const url = aiChatUrl(ai.endpoint);
  const t0 = Date.now();
  if (!url || !isAllowedEndpoint(url)) {
    return { ok: false, error: 'endpoint 未配置或不在白名单（仅允许 https:// 或 127.0.0.1/localhost）', ms: 0, endpoint: url };
  }
  if (!ai.model) return { ok: false, error: 'ai.model 为空', ms: 0, endpoint: url };
  const timeoutMs = Math.max(1000, Math.min(Number(ai.timeoutMs) || 20000, 15000));
  const fetchImpl = opts.fetchImpl || fetch;
  let timer;
  try {
    const ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ai.apiKey ? { authorization: `Bearer ${ai.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: ai.model,
        temperature: 0,
        // 推理型模型（如 deepseek-flash）会先消耗 reasoning tokens，16 会被推理吃光导致 content 为空；
        // 给 128 足以拿到「正常」两个字，同时仍是一次极小的测试请求。
        max_tokens: 128,
        messages: [
          { role: 'system', content: '你是连通性测试助手。只回复两个字：正常。' },
          { role: 'user', content: '连通性测试，请回复：正常' },
        ],
      }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    const ms = Date.now() - t0;
    if (!res.ok) {
      let detail = '';
      try {
        const j = JSON.parse(text);
        detail = j?.error?.message ? `：${String(j.error.message).slice(0, 200)}` : '';
      } catch { /* 非 JSON 错误体 */ }
      return { ok: false, status: res.status, error: `HTTP ${res.status}${detail}`, ms, model: ai.model, endpoint: url };
    }
    let reply = text;
    try {
      const j = JSON.parse(text);
      const msg = j?.choices?.[0]?.message;
      // content 为空的推理模型：回退到 reasoning_content 的首段，至少能证明端点确实返回了响应。
      reply = msg?.content || msg?.reasoning_content || text;
    } catch { /* 按纯文本处理 */ }
    return {
      ok: true, status: res.status, ms, model: ai.model,
      reply: String(reply ?? '').trim().slice(0, 200), endpoint: url,
    };
  } catch (e) {
    return {
      ok: false,
      error: e.name === 'AbortError' ? `超时（${timeoutMs}ms）` : String(e.message || e),
      ms: Date.now() - t0, model: ai.model, endpoint: url,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---- 判定缓存（持久化；交易循环重启后仍生效）----
export function readAiCache(file = AI_CACHE_FILE) {
  try {
    const o = JSON.parse(readFileSync(file, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

export function writeAiCache(cache, file = AI_CACHE_FILE) {
  try {
    const p = resolve(file);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cache), 'utf8');
  } catch (e) {
    console.error(`[ai] 缓存写入失败: ${e.message}`);
  }
}

// ---- 门控（trader 调用，必须同步）----
// 模式：同步读缓存；没有新鲜判定时「发射」后台请求（内存去重），
// 本轮按 failMode 决定：closed = 拒单等下一轮（fail-safe）；open = 放行。
// 判定在后台 Promise 里写入缓存 + emit 事件，下一轮（~1.5s 后）自然复用。
// 错误结果写缓存时 verdict=null（只用于节流重试，不当作判定用）。

// 同一标的在途请求去重（防循环 1.5s 一轮却每轮重复打 API）。
const inFlight = new Map(); // instId -> Promise

// 「同一判定只提示一次」：结果带 repeat 标记，trader 对 repeat=true 不再 emit/alert。
const lastNotified = new Map(); // instId -> 签名

// 出错后 60s 内不重复发请求（节流），期内按 failMode 直接裁决。
export const RETRY_THROTTLE_MS = 60000;
// 连续失败告警节流：同 instId 每 5 分钟最多一条 warn，避免无效 Key 每轮刷屏。
const errorAlertAt = new Map();

export function inFlightOf() {
  return [...inFlight.keys()];
}

/**
 * 同步门控。返回 { verdict: 'pass'|'veto', source, confidence?, reason }。
 * source: disabled | cache | pending_closed | pending_open | fail_closed | fail_open。
 * （verdict='veto' 且 source 以 pending 开头 = 判定还没回来，本轮先拒。）
 * opts.now / opts.cacheFile 仅供测试注入。
 */
export function aiGateSync(config, ctx, opts = {}) {
  const ai = aiOf(config);
  if (!ai.enabled) return { verdict: 'pass', source: 'disabled', reason: '外部 AI 未启用' };
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const entry = readAiCache(opts.cacheFile)[ctx.instId];
  const base = () => {
    // 同一「判定身份」（来源+结论+缓存条目的 ts）在新一轮里保持不变 → repeat=true，
    // 调用方只在第一次看到该判定时 emit/alert。
    const sig = `${res.source}:${res.verdict}:${(entry && Number.isFinite(entry.ts)) ? entry.ts : 'live'}`;
    const repeat = lastNotified.get(ctx.instId) === sig;
    lastNotified.set(ctx.instId, sig);
    res.repeat = repeat;
    return res;
  };
  let res;
  // 1) cooldown 内的有效判定 → 直接复用（省 API 费用）
  if (entry && Number.isFinite(entry.ts) && entry.verdict && now - entry.ts < ai.cooldownMs) {
    const ageMin = Math.max(0, Math.round((now - entry.ts) / 60000));
    res = {
      verdict: entry.verdict, source: 'cache',
      confidence: entry.confidence ?? null,
      adjust: entry.adjust ?? null,
      reason: `复用 ${ageMin} 分钟前的判定：${entry.reason || '无理由'}`,
    };
  }
  // 2) 刚失败过（60s 节流期内）→ 不重发，按 failMode 裁决
  else if (entry && Number.isFinite(entry.ts) && !entry.verdict && now - entry.ts < RETRY_THROTTLE_MS) {
    if (ai.failMode === 'open') {
      res = { verdict: 'pass', source: 'fail_open', reason: `AI 出错（${entry.error || '未知'}）→ open 放行` };
    } else {
      res = { verdict: 'veto', source: 'fail_closed', reason: `AI 出错（${entry.error || '未知'}）→ closed 拒单` };
    }
  }
  // 3) 需要新判定：后台发射（在途则跳过），本轮按 failMode 先给一个临时裁决
  else {
    if (!inFlight.has(ctx.instId)) {
      const p = aiFire(config, ctx, { cacheFile: opts.cacheFile });
      inFlight.set(ctx.instId, p);
      p.then(
        () => inFlight.delete(ctx.instId),
        () => inFlight.delete(ctx.instId),
      );
    }
    if (ai.failMode === 'open') {
      res = { verdict: 'pass', source: 'pending_open', reason: 'AI 判定进行中，按 fail-open 放行' };
    } else {
      res = { verdict: 'veto', source: 'pending_closed', reason: 'AI 判定进行中，按 fail-closed 暂拒' };
    }
  }
  return base();
}

/**
 * 后台发射一次 AI 请求（结果写缓存 + emit）。
 * 成功：缓存 { ts, verdict, confidence, reason, source:'api', model } + emit ai_verdict。
 * 失败：缓存 { ts, verdict:null, error } + emit ai_error（不写判定，等节流期后重发）。
 */
export async function aiFire(config, ctx, opts = {}) {
  const ai = aiOf(config);
  const now = Date.now();
  const url = aiChatUrl(ai.endpoint);
  if (!url || !isAllowedEndpoint(url)) {
    return recordError(config, ctx, ai, 'endpoint 未配置或不在白名单（仅允许 https:// 或 127.0.0.1/localhost）', now, opts);
  }
  if (!ai.model) return recordError(config, ctx, ai, 'ai.model 为空', now, opts);
  try {
    const body = {
      model: ai.model,
      temperature: ai.temperature,
      max_tokens: ai.maxTokens,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(buildAiContext(ctx)) },
      ],
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, ai.timeoutMs));
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(ai.apiKey ? { authorization: `Bearer ${ai.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let content = text;
    try {
      const j = JSON.parse(text);
      content = j.choices?.[0]?.message?.content ?? text;
    } catch {
      /* 非 OpenAI 形状的响应，按纯文本处理 */
    }
    const v = parseAiDecision(content);
    const cache = readAiCache(opts.cacheFile);
    cache[ctx.instId] = {
      ts: now, verdict: v.action, confidence: v.confidence, reason: v.reason,
      adjust: v.adjust || null,
      source: 'api', model: ai.model,
    };
    writeAiCache(cache, opts.cacheFile);
    emit(config, 'ai_verdict', { instId: ctx.instId, verdict: v.action, confidence: v.confidence, reason: v.reason, model: ai.model });
    return v;
  } catch (e) {
    return recordError(config, ctx, ai, e.name === 'AbortError' ? `超时（${ai.timeoutMs}ms）` : String(e.message || e), now, opts);
  }
}

function recordError(config, ctx, ai, reason, now, opts) {
  const cache = readAiCache(opts.cacheFile);
  cache[ctx.instId] = { ts: now, verdict: null, error: reason, source: 'error' };
  writeAiCache(cache, opts.cacheFile);
  emit(config, 'ai_error', {
    instId: ctx.instId, reason, failMode: ai.failMode,
    note: ai.failMode === 'closed' ? '拒单（fail-closed）' : '放行（fail-open）',
  });
  // 连续失败时明确告警：fail-open 下 AI 门等于失效，必须让用户看到而不是静默放行。
  // 同 instId 每 5 分钟最多一条 warn，避免 API Key 无效时每轮刷屏。
  const lastAlert = errorAlertAt.get(ctx.instId) || 0;
  if (now - lastAlert >= 5 * 60 * 1000) {
    errorAlertAt.set(ctx.instId, now);
    alert(config, 'warn', `AI 门调用失败（${ctx.instId}）：${reason}；` +
      (ai.failMode === 'open'
        ? '当前 fail-open 已放行本单，AI 风控实际未生效，请修复 Key 或改为 fail-closed'
        : '当前 fail-closed 已拒单'),
    { instId: ctx.instId, failMode: ai.failMode, reason });
  }
  return null;
}
