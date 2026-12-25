// ui/server.js
// OKX自动交易 · 本地设置界面 + 只读盯盘看板（零第三方依赖）
// 只监听 127.0.0.1；行情/鉴权/下单全部复用 engine/ 与官方 @okx_ai/okx-trade-cli。
// 安全边界：
//   - config.json 永不存放 api_key / secret_key / passphrase（凭据只在 ~/.okx/config.toml）
//   - 所有写操作要求同源自定义头 x-okx-ui: 1（挡跨站调用）
//   - 门禁仍由 engine/config.js preflight 全权负责，界面不绕过它
//   - 运行模式（模拟盘/实盘）由设置页的「运行模式」按钮写入 mode + dryRun；
//     自动买卖还受 engine.budgetUsd（程序可支配总金额）这道独立硬上限约束
import http from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, openSync, closeSync, readSync, fstatSync, statSync, readdirSync, renameSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  loadConfig, preflight, flattenInstruments, inspectInstruments,
  watchSymbols, allowedInstTypes, allowedBotTypes, scopeAllowedInstTypes, normalizeScopeSelection, normalizeScopeTypes, ALLOWED_INST_TYPES, MANUAL_INST_TYPES, isManualInstType,
  isValidInstId, WATCHABLE_INST_TYPES, isPending, defaultConfig, resolveTdMode,
  changeBasisOf, changePct, refreshMsOf, REFRESH_MIN_MS, REFRESH_DEFAULT_MS,
  aiOf, instTypeOfId, futuresMainIds,
} from '../engine/config.js';
import { readAiCache, testAiConnection } from '../engine/ai.js';
import { market, account, trade } from '../engine/okx.js';
import { watchOnce } from '../engine/watch.js';
import { tradeOnce } from '../engine/trader.js';
import { readBotState, botStateKey } from '../engine/bot-strategies.js';
import { extractNumber, beijingISO } from '../engine/util.js';
import { parseCandles, roundToTick } from '../engine/indicators.js';
import { contractSpec } from '../engine/strategy.js';
import {
  TIERS, TIER_IDS, STRATEGIES, riskPreset, preview as strategyPreview,
  matrix as strategyMatrix, derivedRiskNote, tierById, strategyById, normalizeTierId,
} from '../engine/strategies.js';
import { REQUIRED_RISK_KEYS } from '../engine/risk.js';
import {
  isValidUid, readIdentity, verifyBinding, withBinding, accountBound, permissionsSummary,
} from '../engine/account.js';
import {
  classifyAuthError, diagnoseAuth, modeConsistency, autoFix as authAutoFix,
} from '../engine/authfix.js';
import { VERSION } from '../engine/version.js';
import { mapExchangePositions } from '../engine/position_map.js';
import { pidAlive as _pidAlivePure, parseLoopState, reconcileDecision, orphanTradePids, findTradeProcesses } from '../engine/loops.js';
import { budgetOf, readLedger, writeLedger, makeClOrdId, netOwnFromFills, programExposureFromFills, programPositionVisible, applyCloseToLedger, exposureMatchesExchange, manualPositionsOf, manualSizeOf, applyViewOptions } from '../engine/budget.js';
import { closePlan } from '../engine/position.js';
import { roundToLot } from '../engine/indicators.js';
import { emit, alert } from '../engine/events.js';
import { checkMinOpenAvailable, usdtAvailableFromBalance, MIN_OPEN_AVAILABLE_USD } from '../engine/order-guard.js';
import { mergeEventsByTime } from '../engine/event_merge.js';
import { markClosedNow, isRecentlyClosed } from '../engine/close_converge.js';
import { isTripped as safetyIsTripped, readTripMarker, setTripMarker } from '../engine/safety.js';
import { regimeOf, regimeSummary } from '../engine/regime.js';
import {
  PROFILE_IDS, PROFILE_LABELS, readProfiles, writeProfiles,
  splitIntoProfiles, normalizeProfileConfig, activeProfileId, setProfileBudgetValue,
} from '../engine/profiles.js';
import { normalizeFloatFeed, validateFloatFeedList } from '../engine/float_feed.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CONFIG_FILE = join(ROOT, 'config.json');
// 实盘/模拟盘两份配置（各自完整一份）。config.json 仍是「当前生效」的运行时配置，
// 引擎照旧只读它 —— 这里只做一层 profile 管理层，切换时整份搬运。
const PROFILES_FILE = join(ROOT, 'config.profiles.json');
const INDEX_HTML = join(HERE, 'index.html');
// 界面偏好（主题等）单独存一个文件：不进 config.json，不参与引擎/风控/preflight，
// 也不会被「保存配置」覆盖掉。
const UI_PREFS_FILE = join(ROOT, 'ui_prefs.json');
// 只读数据快照：由独立子进程 ui/data_refresher.js 定时写入。
// 主进程只读这个文件（statSync + readFileSync，微秒级），永不因行情/持仓而 spawnSync。
const SNAPSHOT_FILE = join(ROOT, 'data', 'readonly_snapshot.json');
const REFRESHER_SCRIPT = join(HERE, 'data_refresher.js');
// 高频价格快照：由独立子进程 ui/price_refresher.js 只拉 SWAP 行情（~1.6s 一轮），
// 覆盖浮层所有关注币，让价格数字几秒内就变化。与低频快照分开，互不拖累。
const PRICE_SNAPSHOT_FILE = join(ROOT, 'data', 'price_snapshot.json');
const PRICE_REFRESHER_SCRIPT = join(HERE, 'ws_price.js');
// 悬浮窗滚动区（快捷播报）数据：由独立子进程 ui/feed_refresher.js 写入，主进程只读。
const FLOAT_FEED_FILE = join(ROOT, 'data', 'float_feed.json');
const FLOAT_FEED_SCRIPT = join(HERE, 'feed_refresher.js');
const THEMES = Object.freeze(['system', 'light', 'dark']);
const HOST = process.env.OKX_UI_HOST || '127.0.0.1';
const PORT = Number(process.env.OKX_UI_PORT || 8765);
const UI_HEADER = 'x-okx-ui';

process.chdir(ROOT); // 让 engine 的相对 logPath 与子进程 cwd 一致

// 只读展示用「主流币种」清单（已用官方 CLI `market tickers` 逐个核实真实存在）。
// 它们绝不写入 scope.sectors，不产生任何信号/委托，与「已确认交易范围」无关。
// 现货页只是只读看行情；交易范围仍被五层白名单锁定为 SWAP/FUTURES。
// 10 个不同主流币种（只用行情展示，绝不写入 scope.sectors）。均已核实是 OKX 真实存在的 USDT 永续。
const MAINSTREAM_CONTRACT = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'LINK', 'AVAX', 'OKB']
  .map((c) => ({ instId: `${c}-USDT-SWAP`, instType: 'SWAP', sector: '主流永续合约' }));
const MAINSTREAM_SPOT = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'LINK', 'AVAX', 'OKB']
  .map((c) => ({ instId: `${c}-USDT`, instType: 'SPOT', sector: '主流现货' }));

// 兼容旧 /api/symbols 的一键候选输出。
// 用户已确认：交易范围与盯盘货币的候选都只保留 BTC/ETH 两个，其余候选删掉；
// 需要别的标的时用「手动添加 instId」。
const SWAP_PRESETS = MAINSTREAM_CONTRACT.filter((s) => ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'].includes(s.instId))
  .map((s) => ({ instId: s.instId, instType: s.instType, sector: '常用永续合约' }));
const SPOT_PRESETS = MAINSTREAM_SPOT.filter((s) => ['BTC-USDT', 'ETH-USDT'].includes(s.instId))
  .map((s) => ({ instId: s.instId, instType: s.instType, sector: '常用现货' }));

// 循环管理。
//
// watch 只有一个（盯盘不需要分盘）。
// trade 有两个：'trade:live'（实盘）和 'trade:demo'（模拟盘）——
// 双盘并行时各跑各的进程，各读各的配置，各写各的台账/日志，互不干扰。
// 旧的 'trade' 键保留为「跟随当前生效盘」的别名，兼容老前端与老调用。
const loops = { watch: null, trade: null, 'trade:live': null, 'trade:demo': null };
const loopLog = { watch: [], trade: [], 'trade:live': [], 'trade:demo': [] };

// ---- 循环的进程号落盘 ----
// 面板重启（版本升级自动重启、手动重启、崩溃、DSH 重启）会丢掉内存里的 child 句柄，
// 但 spawn 出来的交易子进程是独立进程，可能还活着继续下单。那样界面会显示「未运行」
// （勾选框不勾），而实盘在无人监管地自动交易 —— 这正是「没勾选却自动下单」的根因。
// 所以把 pid 落到 data/loops.json：启动时据此恢复「运行中」状态；对没登记的孤儿交易
// 进程一律终止（安全底线：无人监管的自动下单进程绝不允许继续跑）。
const LOOPS_FILE = join(ROOT, 'data', 'loops.json');
let loopState = {};   // slot -> { pid, startedAt, cfgFile }

function saveLoopState() {
  try {
    mkdirSync(dirname(LOOPS_FILE), { recursive: true });
    writeFileSync(LOOPS_FILE, JSON.stringify(loopState, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.log(`[okx-ui] 循环状态落盘失败: ${redact(e.message)}`);
  }
}

function loadLoopState() {
  try {
    if (!existsSync(LOOPS_FILE)) return {};
    return parseLoopState(readFileSync(LOOPS_FILE, 'utf8'));
  } catch { return {}; }
}

const pidAlive = _pidAlivePure;

// 某槽位是否真的在跑：优先看内存里的子进程，其次看落盘 pid 是否还活着。
function loopAlive(slot) {
  const c = loops[slot];
  if (c && !c.killed) return true;
  const rec = loopState[slot];
  return !!(rec && pidAlive(rec.pid));
}

// 面板启动时对账：死 pid 清掉；仍活着的交易进程恢复为「运行中」；
// 没登记过的交易进程一律终止，避免无人监管地继续下单。
function reconcileLoopsOnBoot() {
  const saved = loadLoopState();
  const { keep, dropped } = reconcileDecision(saved, pidAlive);
  loopState = keep;
  for (const slot of dropped) console.log(`[okx-ui] 循环 ${slot} 的进程已不在，清理记录`);
  for (const [slot, rec] of Object.entries(keep)) {
    console.log(`[okx-ui] 检测到上次的${slot === 'watch' ? '盯盘' : '交易'}进程仍在（${slot} pid=${rec.pid}），恢复为运行中`);
  }
  for (const pid of orphanTradePids(findTradeProcesses(), loopState)) {
    try {
      process.kill(pid, 'SIGTERM');
      console.log(`[okx-ui] 已终止未登记的交易进程 pid=${pid}（无人监管，不能继续下单）`);
    } catch { /* ignore */ }
  }
  saveLoopState();

  // 用户「勾选过」的意图要在重启后继续生效：进程被面板重启带走、但 desired 仍为 true
  // 的槽位自动重新拉起，否则勾选框每次重启都会自己消失（用户反复报的就是这个）。
  const resume = Object.keys(saved).filter((slot) => saved[slot]?.desired === true && slot !== 'watch' && !loopAlive(slot));
  for (const slot of resume) {
    // 安全内核熔断标记：若该盘此前因异常自动熔断，重启面板不得静默恢复下单。
    // 必须由人工检查后调用 /api/safety/resume 解除标记，desired 才会重新生效。
    const pid = profileOfLoop(slot);
    if (pid) {
      try {
        const run = buildRunConfig(pid);
        const cfg = run.ok ? run.config : readConfig();
        if (safetyIsTripped(cfg)) {
          console.log(`[okx-ui] 交易盘 ${pid} 存在未解除的安全熔断标记，拒绝自动恢复。请人工检查后解除。`);
          continue;
        }
      } catch (e) {
        // 读不到配置/标记时 fail-closed：宁可不恢复，也不在异常状态自动下单。
        console.log(`[okx-ui] 安全检查失败，拒绝自动恢复 ${slot}: ${redact(e.message)}`);
        continue;
      }
    }
    const r = startLoop(slot, { confirm: true, autoResume: true });
    if (r?.ok) console.log(`[okx-ui] 已按上次勾选自动恢复 ${slot} 循环（pid=${r.pid}）`);
    else console.log(`[okx-ui] 未能自动恢复 ${slot}：${r?.error || '未知原因'}`);
  }
}


// 双盘并行：两个 trade 循环各自的配置副本（运行时生成，不进 profiles）。
const RUN_CONFIG_DIR = join(ROOT, 'data', 'run');
// 某盘的运行配置文件路径：data/run/<id>.json
function runConfigPath(profileId) {
  return join(RUN_CONFIG_DIR, `${profileId}.json`);
}
// 解析循环 kind → profile id。'trade' 表示「当前生效的那个盘」。
function profileOfLoop(kind) {
  if (kind === 'trade:live') return 'live';
  if (kind === 'trade:demo') return 'demo';
  if (kind === 'trade') {
    const p = activeProfileId(readConfig());
    return p === 'live' ? 'live' : 'demo';
  }
  return null;
}

function readConfig() { return loadConfig(CONFIG_FILE); }

// ---------------- 实盘 / 模拟盘 两份配置 ----------------
// config.profiles.json 里各存一份完整配置；config.json 是「当前生效」的那份。
// 读 profiles 时若文件不存在/损坏，自动用当前配置拆一份建起来（首次运行不丢东西）。
function readProfilesSafe() {
  const p = readProfiles(PROFILES_FILE);
  if (p) return p;
  const cur = readConfig();
  const act = activeProfileId(cur);
  const split = splitIntoProfiles(cur, act);
  try { writeProfiles(PROFILES_FILE, split); } catch { /* 写不了也不影响主流程 */ }
  return split;
}

// 实盘/模拟盘共用一套设置：把当前配置同步写入两份 profile（只保留各自的 mode/profile）。
function syncSharedProfiles(config) {
  try {
    const p = readProfilesSafe();
    for (const id of PROFILE_IDS) {
      const next = structuredClone(config);
      next.mode = id;
      next.profile = id;
      p[id] = normalizeProfileConfig(id, next);
    }
    writeProfiles(PROFILES_FILE, p);
    return { ok: true };
  } catch (e) {
    // profiles 写失败不应该阻断主流程（config.json 已经落盘了），只记录不抛。
    return { ok: false, error: String(e?.message || e) };
  }
}

// 切换 profile：把目标那份整份写进 config.json（引擎零改动地继续读它）。
function switchProfile(target) {
  const id = PROFILE_IDS.includes(String(target)) ? String(target) : null;
  if (!id) throw new Error(`未知运行模式：${target}（可选 ${PROFILE_IDS.join(' / ')}）`);
  const p = readProfilesSafe();
  const src = p[id];
  if (!src || typeof src !== 'object') throw new Error(`没有 ${PROFILE_LABELS[id]} 这份配置，无法切换`);
  const next = normalizeProfileConfig(id, src);
  // 落 config.json（引擎读的那份）
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  // 再同步回 profiles，保证两边完全一致
  p[id] = next;
  writeProfiles(PROFILES_FILE, p);
  return { ok: true, profile: id, label: PROFILE_LABELS[id], mode: next.mode, dryRun: next.engine?.dryRun === true };
}

// 界面用的 profile 摘要（不把整份配置抖给前端，只给关键字段做对比展示）。
function profilesView() {
  const p = readProfilesSafe();
  const cur = readConfig();
  const active = activeProfileId(cur);
  const brief = (id) => {
    const c = p[id] || {};
    const dryRun = c.engine?.dryRun === true;
    return {
      id,
      label: PROFILE_LABELS[id],
      exists: !!c,
      mode: c.mode || id,
      dryRun,
      // 会不会真的向交易所下单：
      //   dryRun=false 才会下单；mode 决定打到哪里去（live=真钱，demo=沙盒假钱）。
      ordersEnabled: !dryRun,
      // 下单去向（人话）：实盘真钱 / 模拟盘假钱 / 只演练不下单
      tradingTarget: dryRun ? '只演练，不下单' : (c.mode === 'live' ? '实盘真实下单（真钱）' : '模拟盘真实下单（假钱）'),
      budgetUsd: c.engine?.budgetUsd ?? null,
      strategyId: c.strategy?.strategyId ?? null,
      tier: c.strategy?.tier ?? null,
      bar: c.strategy?.bar ?? null,
      uid: c.account?.uid ?? null,
      scopeCount: Object.values(c.scope?.sectors || {}).reduce((n, a) => n + (Array.isArray(a) ? a.length : 0), 0),
      // 该盘是否允许同币种多空并存（前端勾选框状态来源）。
      allowHedge: c.engine?.allowHedge === true,
      // 同步开单开关（实盘主导、模拟盘跟随）；两盘各自读，便于前端核对是否都开启。
      tradeSyncEnabled: c.engine?.tradeSync?.enabled === true,
    };
  };
  return {
    active,
    activeLabel: PROFILE_LABELS[active],
    file: PROFILES_FILE,
    items: PROFILE_IDS.map(brief),
    // 两个盘各自的交易循环是否在跑（前端勾选框的状态来源）。
    // 实盘和模拟盘各是一个独立进程，可以同时开。
    loops: {
      tradeLive: loopAlive('trade:live'),
      tradeDemo: loopAlive('trade:demo'),
    },
  };
}

// 设置两盘共用的程序可支配总金额（实盘/模拟盘共用一套设置）。
// 写入两份 profile 的 engine.budgetUsd；同步 config.json 与两份运行副本。
function setProfileBudget(profileId, value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error('请填一个大于 0 的金额（USDT）');
  const p = readProfilesSafe();
  for (const id of PROFILE_IDS) {
    const cur = p[id];
    if (!cur || typeof cur !== 'object') continue;
    p[id] = normalizeProfileConfig(id, {
      ...cur,
      engine: { ...(cur.engine || {}), budgetUsd: n },
    });
  }
  writeProfiles(PROFILES_FILE, p);

  const cur = readConfig();
  const next = structuredClone(cur);
  next.engine = { ...(next.engine || {}), budgetUsd: n };
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');

  // 热更新：重建两份运行副本，交易循环下一轮即生效。
  const refreshed = {};
  for (const id of PROFILE_IDS) {
    const run = buildRunConfig(id);
    refreshed[id] = { ok: run.ok, error: run.ok ? null : run.error };
  }
  return {
    ok: true, budgetUsd: n, shared: true,
    configSynced: true,
    runConfigUpdated: refreshed,
    needRestart: false,
    running: loopAlive('trade:' + activeProfileId(cur)),
    profiles: profilesView(),
  };
}

// 设置两盘共用的引擎开关（dryRun / allowHedge）：同时写入两份 profile。
// 同步 config.json，并重建两份运行副本让正在跑的循环下一轮即生效。
function setProfileEngine(profileId, patch) {
  const fields = [];
  if (patch && typeof patch === 'object') {
    if ('dryRun' in patch) fields.push('dryRun');
    if ('allowHedge' in patch) fields.push('allowHedge');
  }
  if (!fields.length) throw new Error('没有可更新的开关字段（dryRun / allowHedge）');
  const p = readProfilesSafe();
  const vals = {};
  for (const f of fields) vals[f] = patch[f] === true;
  for (const id of PROFILE_IDS) {
    const cur = p[id];
    if (!cur || typeof cur !== 'object') continue;
    const eng = { ...(cur.engine || {}) };
    for (const f of fields) eng[f] = vals[f];
    p[id] = normalizeProfileConfig(id, { ...cur, engine: eng });
  }
  writeProfiles(PROFILES_FILE, p);

  const cur = readConfig();
  const c = structuredClone(cur);
  c.engine = { ...(c.engine || {}) };
  for (const f of fields) c.engine[f] = vals[f];
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2) + '\n', 'utf8');
  const refreshed = {};
  for (const id of PROFILE_IDS) {
    const run = buildRunConfig(id);
    refreshed[id] = { ok: run.ok, error: run.ok ? null : run.error };
  }
  const after = p.live?.engine || {};
  return {
    ok: true,
    dryRun: after.dryRun === true,
    allowHedge: after.allowHedge === true,
    configSynced: true,
    shared: true,
    runConfigUpdated: refreshed,
    profiles: profilesView(),
  };
}

// ---------------- 同步开单开关（实盘主导、模拟盘跟随） ----------------
// 两盘必须同时开启才有意义：live 写共享订单、demo 读并跟随。
// 关键：只改 engine.tradeSync.enabled 一个字段，绝不碰其它配置/预算/风控；
// 若改的是当前生效盘，同步 config.json；无论哪盘都重建运行副本（下一轮即生效）。
function setTradeSync(enabled) {
  const on = enabled === true;
  const p = readProfilesSafe();
  for (const id of PROFILE_IDS) {
    const cur = p[id] || {};
    const eng = { ...(cur.engine || {}) };
    eng.tradeSync = { ...(eng.tradeSync || {}), enabled: on };
    p[id] = { ...cur, engine: eng };
  }
  writeProfiles(PROFILES_FILE, p);

  const cur = readConfig();
  const active = activeProfileId(cur);
  const next = structuredClone(cur);
  next.engine = {
    ...(next.engine || {}),
    tradeSync: { ...(next.engine?.tradeSync || {}), enabled: on },
  };
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');

  const refreshed = {};
  for (const id of PROFILE_IDS) {
    const r = buildRunConfig(id);
    refreshed[id] = r.ok;
  }
  return {
    ok: true, enabled: on,
    configSynced: true,
    runConfigUpdated: refreshed,
    profiles: profilesView(),
  };
}

// ---------------- 界面偏好（主题） ----------------
// 只读/只写 ui_prefs.json；任何异常都退回默认值，绝不让界面因为偏好文件坏掉而打不开。
const UI_PREFS_DEFAULT = Object.freeze({ theme: 'system', floatFeed: ['news'] });

function readUiPrefs() {
  let raw = {};
  try {
    if (existsSync(UI_PREFS_FILE)) raw = JSON.parse(readFileSync(UI_PREFS_FILE, 'utf8')) || {};
  } catch {
    raw = {};
  }
  const theme = THEMES.includes(raw.theme) ? raw.theme : UI_PREFS_DEFAULT.theme;
  const floatFeed = normalizeFloatFeed(raw.floatFeed);
  return { theme, floatFeed };
}

function saveUiPrefs(patch) {
  const cur = readUiPrefs();
  const next = { ...cur };
  if (patch && typeof patch === 'object' && 'theme' in patch) {
    const t = String(patch.theme || '').trim();
    if (!THEMES.includes(t)) throw new Error(`主题只能是 ${THEMES.join(' / ')}`);
    next.theme = t;
  }
  if (patch && typeof patch === 'object' && 'floatFeed' in patch) {
    next.floatFeed = validateFloatFeedList(patch.floatFeed);
  }
  mkdirSync(dirname(UI_PREFS_FILE), { recursive: true });
  writeFileSync(UI_PREFS_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

// 悬浮窗滚动区的数据文件（子进程写入）；读不到就返回空壳，界面自行显示「暂无数据」。
function readFloatFeed() {
  try {
    if (existsSync(FLOAT_FEED_FILE)) {
      const raw = JSON.parse(readFileSync(FLOAT_FEED_FILE, 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    }
  } catch { /* ignore */ }
  return { ts: 0, selected: readUiPrefs().floatFeed };
}

// 任何从 CLI 回来的错误串都先脱敏，避免密钥/口令经界面回显。
function redact(s) {
  return String(s || '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[REDACTED]')
    .replace(/\b[0-9A-Fa-f]{32}\b/g, '[REDACTED]')
    .replace(/OK-ACCESS-[A-Z-]+\s*[:=]\s*\S+/gi, 'OK-ACCESS-***: [REDACTED]');
}

function pfView(pf) {
  return {
    canWatch: pf.canWatch,
    canTrade: pf.canTrade,
    blockers: pf.blockers,
    pending: pf.pending,
    instruments: pf.instruments,
    tradeTargets: pf.tradeTargets,
    allowedInstTypes: pf.allowedInstTypes,
    allowedBotTypes: pf.allowedBotTypes,
  };
}

// CORS：只允许本机来源（GUI 侧边栏 / 本机浏览器）跨端口调用。
// 自定义头 x-okx-ui 会触发预检；这里严格限制 Origin，避免任意站点读写本地服务。
const ALLOW_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
function corsOrigin(req) {
  const o = req.headers.origin;
  return o && ALLOW_ORIGIN.test(o) ? o : null;
}
function applyCors(res, origin) {
  if (!origin) return;
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, x-okx-ui');
  res.setHeader('access-control-max-age', '600');
  res.setHeader('vary', 'Origin');
}

function send(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((ok, bad) => {
    let s = '', done = false;
    req.on('data', (c) => {
      s += c;
      if (s.length > 1024 * 1024 && !done) { done = true; bad(new Error('请求体过大（>1MiB）')); }
    });
    req.on('end', () => { if (!done) { done = true; ok(s); } });
    req.on('error', (e) => { if (!done) { done = true; bad(e); } });
  });
}

// ---------- 只读数据 ----------

// 涨跌基准：'today' = 北京时间今日（sodUtc8，与 OKX App 行情列表一致，默认）；
//          '24h'   = 滚动 24 小时（open24h）。两者可差好几个百分点，必须跟用户所见一致。
// 纯函数与判定都放 engine/config.js，界面与悬浮窗共用同一套口径。

// ---------- 只读数据快照（主进程零 spawnSync） ----------
// 所有只读 CLI 数据（ticker/持仓/成交/OCO/余额）由独立子进程 ui/data_refresher.js
// 定时拉好写进 SNAPSHOT_FILE。这里只读文件（微秒级），主进程事件循环再也不被 CLI 阻塞。
let snapshotMem = { ts: 0, data: null };
// 按盘的只读快照（双盘并行：实盘/模拟盘各一个 refresher 子进程各写一份）
const SNAPSHOT_LIVE = join(ROOT, 'data', 'readonly_snapshot-live.json');
const SNAPSHOT_DEMO = join(ROOT, 'data', 'readonly_snapshot-demo.json');
const snapshotMemos = new Map();
function readSnapshot(file = SNAPSHOT_FILE) {
  let mem = snapshotMemos.get(file);
  try {
    if (!existsSync(file)) return mem?.data || (file === SNAPSHOT_FILE ? (snapshotMem.data || {}) : {});
    const st = statSync(file);
    if (mem && mem.data && st.mtimeMs <= mem.ts) return mem.data;
    const j = JSON.parse(readFileSync(file, 'utf8'));
    mem = { ts: st.mtimeMs, data: j };
    snapshotMemos.set(file, mem);
    if (file === SNAPSHOT_FILE) snapshotMem = mem;
    return j;
  } catch {
    return mem?.data || (file === SNAPSHOT_FILE ? (snapshotMem.data || {}) : {});
  }
}

// 全市场 ticker 索引：只从快照读，找不到时回空（绝不 spawnSync）。
// 高频价格快照（SWAP，~1.6s）覆盖到低频完整快照（SPOT/SWAP/FUTURES，~9s）之上，
// 这样浮层关注的 SWAP 币价格几秒内就新鲜，其余类型币仍走低频快照。
let bulkFallback = null;
let priceFallback = null;
function readPriceSnapshot() {
  try {
    if (!existsSync(PRICE_SNAPSHOT_FILE)) return priceFallback || {};
    const st = statSync(PRICE_SNAPSHOT_FILE);
    if (priceFallback && st.mtimeMs <= priceMem.ts) return priceFallback;
    const j = JSON.parse(readFileSync(PRICE_SNAPSHOT_FILE, 'utf8'));
    priceMem = { ts: st.mtimeMs };
    priceFallback = j && j.idx ? j.idx : {};
    return priceFallback;
  } catch {
    return priceFallback || {};
  }
}
let priceMem = { ts: 0 };
function tickerIndex(config) {
  const snap = readSnapshot();
  const merged = { ...(snap.idx || {}) };
  const hot = readPriceSnapshot();
  Object.assign(merged, hot);   // 高频 SWAP 价格覆盖低频快照
  if (Object.keys(merged).length) {
    bulkFallback = merged;
    return merged;
  }
  return bulkFallback || {};
}

// 批量索引里没有的标的（OPTION / 自定义 / 极少数没进批量表）：只从快照索引找。
// 主进程绝不 spawnSync（那会把事件循环堵死、浮层超时）——找不到就返回「无行情」。
function singleTicker(config, instId) {
  const snap = readSnapshot();
  const t = snap.idx && snap.idx[instId];
  if (t) return { value: t, error: null };
  if (bulkFallback && bulkFallback[instId]) return { value: bulkFallback[instId], error: null };
  return { value: null, error: '无行情' };
}

// 用批量索引补上行情 + 涨跌%；索引里没有的（如 OPTION / 自定义）回落到单 ticker。
function quoteRow(i, config, idx) {
  let t = idx[i.instId];
  let missErr = '无行情';
  if (!t) {
    const r = singleTicker(config, i.instId);
    t = r.value;
    missErr = r.error || missErr;
    if (!t) {
      return { ...i, ok: false, last: null, changePct: null, error: missErr };
    }
  }
  const last = Number(t.last);
  const basis = changeBasisOf(config);
  return {
    ...i,
    ok: true,
    last: Number.isFinite(last) ? last : null,
    changePct: changePct(t.last, t.open24h, basis, t.sodUtc8),
    changeBasis: basis,
    open24h: Number(t.open24h) || null,
    high24h: Number(t.high24h) || null,
    low24h: Number(t.low24h) || null,
    error: null,
  };
}
function rowsOf(list, config, idx) { return list.map((i) => quoteRow(i, config, idx)); }

// 手动添加标的用的实时候选：走 OKX 公开行情（market.instruments 公开通道），
// 列出真实存在、state=live 的合约，避免用户手输已到期/不存在的合约（如 placeholder
// 里写死的旧到期日）。公开行情与 live/demo 环境无关，四处候选统一；能否在沙盒下单
// 由加入交易范围时的 assertInstrumentExists（环境版）另行拦截。5 分钟缓存。
const _instrumentCache = new Map(); // key = instType → { ts, rows }（公开行情，与环境无关）
function availableInstruments(config, instType) {
  const key = instType;
  const now = Date.now();
  const hit = _instrumentCache.get(key);
  if (hit && now - hit.ts < 5 * 60 * 1000) return hit.rows;
  let rows = [];
  try {
    const r = market.instruments(config, instType);
    const data = Array.isArray(r?.data) ? r.data : [];
    const flat = data.length && data[0]?.data ? data[0].data : data;
    rows = flat
      .filter((x) => x && x.instId && String(x.state || '').toLowerCase() === 'live')
      .map((x) => ({ instId: x.instId, instType, ctType: x.ctType || '', ctValCcy: x.ctValCcy || '', state: x.state }));
  } catch { /* 查询失败返回空，前端保留手输入口 */ }
  _instrumentCache.set(key, { ts: now, rows });
  return rows;
}

// 首页行情视图：永续 / 交割 / 现货 / 期权 四类，每类「主流」+「我的关注」，全部只读、带涨跌%。
// 纯视图函数：由统一的 quotesFor() 调用，确保行情首页、仓位表、悬浮窗拿的是同一份行情快照。
function marketView(config, pf, idx) {
  // instType 优先；只给了 instId 时用统一判定兜底（期权 -C/-P 必须排在交割 -YYMMDD 前）。
  const typeOf = (s) => String(s.instType || instTypeOfId(s.instId) || '').toUpperCase();
  const favs = watchSymbols(config);
  // 关注按类型分组：永续 / 交割 / 现货 / 期权 各一页（用户 2026-12-02 要求四类型分开看）。
  const favGroup = (t) => favs.filter((s) => typeOf(s) === t);
  // 交割「主流」不写死合约（到期日会过期）：从快照索引里筛 BTC/ETH 的币本位交割，
  // 按 instId 排序取前 6 个 —— 主进程只读快照、不 spawnSync，不会阻塞事件循环。
  const futuresMain = futuresMainIds(Object.keys(idx), 6).map((instId) => ({ instId, instType: 'FUTURES' }));
  const spotMain = MAINSTREAM_SPOT;
  // 机器人板块：合约网格 / 合约马丁格尔（SWAP）、现货网格 / 现货马丁格尔（SPOT）。
  // 每板块「主流」沿用对应 instType 的主流，「我的关注」为该 instType 的关注标的（看板页签用）；
  // 「positions」= 实盘/模拟盘两盘有仓位的机器人币种（悬浮窗只显示这些，未开仓默认隐藏）。
  const botTypes = allowedBotTypes(config);
  const botState = readBotState(config);
  const botPositions = new Map(); // `${BOT_TYPE}|${INSTID}` → { botType, instId, posSide, layers, avgPx }
  const botRunConfig = (id) => {
    try {
      const raw = readFileSync(runConfigPath(id), 'utf8');
      const cfg = JSON.parse(raw);
      cfg.mode = id;
      return cfg;
    } catch {
      return { ...config, mode: id, engine: { ...(config.engine || {}), programLedger: `./data/program_positions-${id}.json` } };
    }
  };
  const addBotPos = (botType, instId, posSide, layers, avgPx) => {
    const key = `${String(botType).toUpperCase()}|${String(instId).toUpperCase()}`;
    const cur = botPositions.get(key) || {
      botType: String(botType).toUpperCase(),
      instId: String(instId).toUpperCase(),
      posSide: posSide || 'long',
      layers: 0,
      avgPx: null,
    };
    if (Number(layers) > Number(cur.layers || 0)) cur.layers = Number(layers) || 0;
    if (!cur.avgPx && Number(avgPx) > 0) cur.avgPx = Number(avgPx);
    botPositions.set(key, cur);
  };
  for (const id of ['live', 'demo']) {
    const cfg = botRunConfig(id);
    const st = readBotState(cfg);
    for (const [key, v] of Object.entries(st || {})) {
      const sep = String(key).indexOf('|');
      if (sep < 0) continue;
      const bt = String(key).slice(0, sep).toUpperCase();
      const instId = String(key).slice(sep + 1).toUpperCase();
      const layers = Number(v?.layers) || 0;
      if (layers > 0) addBotPos(bt, instId, /GRID$/.test(bt) ? 'neutral' : 'long', layers, v?.avgPx);
    }
    const led = readLedger(cfg);
    for (const e of (led.entries || [])) {
      const sid = String(e.strategyId || '');
      if (!sid.startsWith('bot:')) continue;
      const bt = sid.slice(4).toUpperCase();
      const instId = String(e.instId || '').toUpperCase();
      if (!instId) continue;
      const ps = /GRID$/.test(bt) ? 'neutral' : String(e.posSide || 'long').toLowerCase();
      addBotPos(bt, instId, ps, 0, e.avgPx ?? e.openPx ?? null);
    }
  }
  // OKX 交易所侧机器人（DCA 马丁格尔 / 网格）只读持仓：由 data_refresher 子进程低频写入快照，
  // 与程序内四种交易范围分属不同来源。两盘快照合并展示（按 algoId 去重），不提供任何操作入口。
  const EXCHANGE_BOT_KEY = {
    CONTRACT_GRID: 'contractGrid', CONTRACT_MARTINGALE: 'contractDca',
    SPOT_GRID: 'spotGrid', SPOT_MARTINGALE: 'spotDca',
  };
  const exchangeBotRows = (botType) => {
    const key = EXCHANGE_BOT_KEY[botType];
    if (!key) return [];
    const seen = new Set();
    const out = [];
    for (const file of [SNAPSHOT_LIVE, SNAPSHOT_DEMO, SNAPSHOT_FILE]) {
      const snap = readSnapshot(file) || {};
      for (const b of (snap.exchangeBots && snap.exchangeBots[key]) || []) {
        const id = String(b.algoId || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const instType = String(instTypeOfId(b.instId) || '').toUpperCase();
        out.push({
          ...quoteRow({ instId: b.instId, instType }, config, idx),
          __bot: b,
          botType,
        });
      }
    }
    return out;
  };
  const botSector = (botType, instType) => {
    const mainList = instType === 'SPOT' ? spotMain : [...MAINSTREAM_CONTRACT];
    const enabled = botTypes.includes(botType);
    const attach = (rows) => rows.map((r) => {
      const st = botState[botStateKey(botType, r.instId)];
      return {
        ...r, botType, botEnabled: enabled,
        botLayers: Number(st?.layers) || 0,
        botAvgPx: Number(st?.avgPx) || null,
      };
    });
    const positions = [];
    for (const p of botPositions.values()) {
      if (p.botType !== botType) continue;
      const row = quoteRow({ instId: p.instId, instType }, config, idx);
      positions.push({
        ...row,
        botType, botEnabled: enabled,
        botLayers: p.layers,
        botAvgPx: p.avgPx,
        botPosSide: p.posSide,
      });
    }
    return {
      mainstream: attach(rowsOf(mainList, config, idx)),
      favorites: attach(rowsOf(favGroup(instType), config, idx)),
      positions,
      exchangeBots: exchangeBotRows(botType),
      botType, enabled,
      hint: enabled ? '机器人策略已启用' : '未启用该交易范围（在「实盘设置 → 交易范围」勾选）',
    };
  };
  return {
    ts: beijingISO(),
    // 四类型分组（新前端用这个）
    swap: { mainstream: rowsOf([...MAINSTREAM_CONTRACT], config, idx), favorites: rowsOf(favGroup('SWAP'), config, idx) },
    futures: { mainstream: rowsOf(futuresMain, config, idx), favorites: rowsOf(favGroup('FUTURES'), config, idx) },
    spot: { mainstream: rowsOf(spotMain, config, idx), favorites: rowsOf(favGroup('SPOT'), config, idx) },
    option: {
      // 期权有 800+ 合约，不能列「主流」（会拖垮页面）；只显示关注里的，并给提示。
      mainstream: [],
      favorites: rowsOf(favGroup('OPTION'), config, idx),
      hint: '期权合约太多，手动添加期权合约后，可在悬浮窗与折线图查看行情。',
    },
    // 机器人板块（新增四种交易范围）：与「合约/现货」同一套行情，附机器人启用状态与层数。
    contractGrid: botSector('CONTRACT_GRID', 'SWAP'),
    contractMartingale: botSector('CONTRACT_MARTINGALE', 'SWAP'),
    spotGrid: botSector('SPOT_GRID', 'SPOT'),
    spotMartingale: botSector('SPOT_MARTINGALE', 'SPOT'),
    // 兼容旧前端：contract = 非现货（永续+交割+期权）、spot = 现货。
    contract: {
      mainstream: rowsOf([...MAINSTREAM_CONTRACT], config, idx),
      favorites: rowsOf(favs.filter((s) => typeOf(s) !== 'SPOT'), config, idx),
    },
    // 实际会被扫描的交易目标（scope.sectors ∪ 盯盘里在交易范围内的），带涨跌%。
    confirmed: rowsOf(pf.tradeTargets.slice(0, 60), config, idx),
  };
}

// 全站唯一行情装配入口：只读一次 tickerIndex（低频快照 + 高频价格快照合并），
// 同时产出四类型行情首页、关注/确认列表、持仓行情与主流快照。
// /api/market、/api/quotes、设置页看板、仓位表、浏览器浮层全部消费这一个结果。
function quotesFor(config) {
  const pf = preflight(config);
  const idx = tickerIndex(config);
  const market = marketView(config, pf, idx);
  // 持仓币种行情（两盘 + 共享快照兜底，按 instId 去重）：持仓币不在关注/主流列表时也要有最新价与涨跌。
  const posIds = new Map();
  const addPosRows = (rows) => {
    for (const p of (Array.isArray(rows) ? rows : [])) {
      const id = String(p?.instId || '').trim().toUpperCase();
      if (!id || posIds.has(id)) continue;
      posIds.set(id, instTypeOfId(id) || 'SWAP');
    }
  };
  addPosRows(readFreshSnapshot('live', SNAPSHOT_LIVE).positions);
  addPosRows(readFreshSnapshot('demo', SNAPSHOT_DEMO).positions);
  addPosRows(readSnapshot().positions);
  const posList = [...posIds.entries()].slice(0, 100).map(([instId, instType]) => ({ instId, instType, sector: '持仓' }));
  return {
    ts: market.ts,
    mode: config.mode,
    allowedInstTypes: pf.allowedInstTypes,
    custom: rowsOf(pf.watchList.slice(0, 100), config, idx),
    confirmed: market.confirmed,
    board: rowsOf(MAINSTREAM_CONTRACT.slice(0, 4), config, idx),
    positionQuotes: rowsOf(posList, config, idx),
    market,
  };
}

// 兼容旧调用：行情首页即统一结果里的 market 字段（不会再单独读另一套行情源）。
function marketHome(config) { return quotesFor(config).market; }

// ---------- K 线（行情页下方「坐标图」用） ----------
// 官方支持：1m 3m 5m 15m 30m 1H 2H 4H 6H 12H 1D 2D 3D 1W 1M 3M。
// 这里只放常用四档，够看趋势又不会一次拉太多数据。
const BAR_WHITELIST = Object.freeze(['15m', '1H', '4H', '1D']);
const CANDLE_LIMIT = 300;      // 官方单次最多 300 根；左侧价格刻度左对齐后给 K 线留出更多宽度

// 8 秒缓存：K 线不用跟行情一样勤，避免同一根 K 线反复打官方接口。
const candleCache = new Map();

// 账户身份（uid / 权限）几乎不变：60s 缓存，避免 /api/account 每次都同步 spawnSync
// 官方 CLI 把事件循环饿死（CLI 单次 ~0.8s，前端每 3s 轮询）。绑定/诊断仍用实时 readIdentity。
let identityCache = { ts: 0, mode: null, value: null };
function cachedIdentity(config) {
  const now = Date.now();
  if (identityCache.value && identityCache.mode === config?.mode && now - identityCache.ts < 60_000) {
    return identityCache.value;
  }
  const v = readIdentity(config);
  if (v.ok) identityCache = { ts: now, mode: config?.mode, value: v };
  return v;
}

// 持仓 instId 集合：浏览器浮层用来给「我的关注」里已持仓的币种着色。
// 持仓是私有接口、同步 spawnSync（单次 ~0.7s）；浮层每 5s 轮询，若每次真调会把
// 单线程事件循环再次饿死（此前 1s 盯盘曾导致「服务未连接」）。故 20s 缓存，按 mode 区分。
let positionsFallback = { ok: true, positions: [] };
function cachedPositions(config, snap) {
  // 只读快照（数据由 data_refresher 子进程拉好）。
  // 平仓/手动买卖后的即时刷新（freshPositions）优先于滞后快照，
  // 让「我的仓位」立即反映真实持仓，而不是最多等 refresher 下一轮（3s+）。
  let s = snap;
  if (!s) {
    s = readSnapshot();
    const mode = convergeModeOf(config);
    const f = freshPositions.get(mode);
    if (f) {
      const snapTs = Number(s?.ts) || 0;
      if (Date.now() - f.at > FRESH_POSITIONS_TTL_MS || snapTs >= f.at) freshPositions.delete(mode);
      else s = { ...(s && typeof s === 'object' ? s : {}), positions: f.rows };
    }
  }
  if (Array.isArray(s.positions)) {
    positionsFallback = { ok: true, positions: s.positions };
    return positionsFallback;
  }
  return positionsFallback;
}

// 程序自有仓位（「我的仓位」卡片专用）：只返回台账里程序自己开的仓。
// 用户手工仓不在台账里 → 天然不会显示。
// 关键：不能只看「实盘有同向持仓」就认为程序仓还在 —— 台账那笔可能早被用户手工卖掉，
// 实盘剩下的是用户自己开的仓（曾把 2.07 张人工 ETH 当成程序仓显示）。
// 这里用交易所成交记录核对：只统计 clOrdId 带程序前缀的成交，净额 > 0 才算程序仓还在。
// 成交明细 30s 缓存（与 cachedPositions 同节奏），避免轮询把同步 CLI 打满。
let fillsFallback = {};
function cachedFillsFor(config, instIds, snap) {
  // 只读快照（data_refresher 拉好 fillsMap）。
  const s = snap || readSnapshot();
  if (s.fillsMap && Object.keys(s.fillsMap).length) {
    fillsFallback = s.fillsMap;
  }
  return fillsFallback;
}

// OCO 挂单：每笔 OCO = 一笔程序开仓（分仓显示要用）。只读快照。
let algoFallback = {};
function cachedAlgoOrders(config, instIds, snap) {
  const s = snap || readSnapshot();
  if (s.algoMap && Object.keys(s.algoMap).length) {
    algoFallback = s.algoMap;
  }
  return algoFallback;
}

// 浮点残差过滤：平仓后成交张数累加可能残留 ~1e-15 的量级（IEEE754），
// 这种"仓位"既不真实也不可平（低于最小 lotSz），显示出来只会让用户困惑
// （曾出现张数列显示 7.105427357601002e-15）。阈值 1e-8 比最小合法 0.01 张小 6 个数量级。
const MIN_VISIBLE_SZ = 1e-8;
function visiblePos(p) {
  const sz = Math.abs(Number(p?.pos) || 0);
  return Number.isFinite(sz) && sz >= MIN_VISIBLE_SZ;
}


// 手动平仓「即时收敛补丁」内存态（engine/close_converge.js 的纯函数由此驱动）。
// 只记录后端回查真实成交、确认全平(remainSz===0)的 key；TTL 到期自动失效，
// 让正常数据链接管。不落盘、不参与风控/预算闸。重启即清空。
const closeConvergeStore = new Map();
// config 里带 profile/mode（runConfigOf 已设），用它区分实盘/模拟盘的补丁。
function convergeModeOf(config) {
  const m = String(config?.profile || config?.mode || '').toLowerCase();
  return m === 'live' || m === 'demo' ? m : 'live';
}

// 平仓/手动买卖成功后的即时持仓覆盖（memory only）：
//   - 仍在进行中的那一笔操作成功后立即 account.positions(config) 拉一次真实持仓，
//     按与 data_refresher 相同的映射存 rows；
//   - readFreshSnapshot 在快照尚未追上（snap.ts < f.at）时用 fresh rows 替换 positions；
//   - 一旦 refresher 写出的新快照 ts >= f.at，或超过 120s，就自动丢弃覆盖；
//   - 不参与风控/预算/台账，仅用于「我的仓位」等展示读取，重启即清空。
const FRESH_POSITIONS_TTL_MS = 120000;
const freshPositions = new Map(); // mode -> { at, rows }
function readFreshSnapshot(mode, file) {
  const snap = readSnapshot(file);
  const f = freshPositions.get(mode);
  if (!f) return snap;
  const snapTs = Number(snap?.ts) || 0;
  if (Date.now() - f.at > FRESH_POSITIONS_TTL_MS || snapTs >= f.at) {
    freshPositions.delete(mode);
    return snap;
  }
  return { ...(snap && typeof snap === 'object' ? snap : {}), positions: f.rows };
}
function refreshPositionsNow(config) {
  const mode = convergeModeOf(config);
  try {
    const r = account.positions(config);
    if (!r || !r.ok || !Array.isArray(r.data)) return false;
    freshPositions.set(mode, { at: Date.now(), rows: mapExchangePositions(r.data) });
    return true;
  } catch {
    // 刷新失败：保留旧快照，由下一轮 refresher / 下一次轮询接管。
    return false;
  }
}

function programPositions(config, snap) {
  const s = snap || readSnapshot();
  const led = readLedger(config);
  if (led.error) return { ok: false, error: led.error, positions: [] };
  const entries = led.entries || [];
  const live = cachedPositions(config, s);
  const liveRows = (live && Array.isArray(live.positions)) ? live.positions : [];

  // 查成交的标的 = 台账合约 ∪ 所有交易标的。
  // 2026-11-26 事故：SOL 空单漏记台账 → 只查台账合约就发现不了它。
  const tradeInstIds = (() => {
    try {
      return preflight(config).tradeTargets.map((t) => String(t.instId).toUpperCase());
    } catch { return []; }
  })();
  const instIds = [...new Set([
    ...entries.map((e) => String(e.instId).toUpperCase()),
    ...tradeInstIds,
  ])];
  const fillsMap = instIds.length ? cachedFillsFor(config, instIds, s) : {};

  // 独立敞口：从成交里找「clOrdId=okxa 开仓仍净持有」的仓位（含台账漏记的）。
  const exposure = programExposureFromFills(fillsMap);
  const exposureKeys = new Set(exposure.positions.map((p) => `${p.instId}|${p.posSide}`));

  const positions = [];
  const programPosIds = new Set();   // 已被程序仓认领的交易所分仓 posId（分仓行一对一占用）
  for (const e of entries) {
    const instId = String(e.instId).toUpperCase();
    const posSide = String(e.posSide || '');
    // 程序单成交净额判存活（fail-closed，与 engine/budget.js reconcile 同口径）。
    // 认领仓的 ts 是认领时间、真实开仓在 originalTs，成交窗口也可能挤出老成交 ——
    // 这些「数据不足」场景交易所实仓还在就必须显示，不能误判已平仓隐藏真实仓位。
    const fills = fillsMap[instId];
    const key = `${instId}|${posSide}`;
    const cands = liveRows.filter((r) => `${r.instId}|${r.posSide}` === key);
    const exchangeHasPos = cands.some((r) => Math.abs(Number(r.pos) || 0) > 0);
    if (!programPositionVisible(e, fills, exchangeHasPos)) continue;
    let best = null;
    let bestDiff = Infinity;
    let bestClaimed = false;
    for (const r of cands) {
      const d = Math.abs(Number(r.pos) - Math.abs(Number(e.sz) || 0));
      const pid = (r.posId != null && String(r.posId) !== '') ? String(r.posId) : '';
      const rClaimed = pid !== '' && programPosIds.has(pid);
      // 张数相近时优先认领还没被别的程序台账条目占用的分仓行
      // （合仓模式只有一行时自然退回共用同一行，兼容旧口径）。
      if (d < bestDiff - 1e-9 || (Math.abs(d - bestDiff) <= 1e-9 && bestClaimed && !rClaimed)) {
        bestDiff = d; best = r; bestClaimed = rClaimed;
      }
    }
    if (best && best.posId != null && String(best.posId) !== '') programPosIds.add(String(best.posId));
    // 倍数/保证金优先用交易所实仓快照（快照由 data_refresher 从 account.positions 拉，
    // 有真实 notionalUsd/margin/lever）；台账里的 margin/notional 只有新单才写，
    // 历史 recovered 条目全是 0 —— 光看台账会导致「方向/倍数」永远显示「—」。
    const pxNotional = best ? (best.notionalUsd ?? best.notional ?? null) : null;
    const pxMargin = best ? (best.margin ?? null) : null;
    const pxLever = best ? Number(best.lever) : null;
    positions.push({
      instId,
      posSide,
      pos: String(e.sz),
      exchangePos: best ? best.pos : null,   // 交易所合并持仓（比台账条目更权威）
      upl: best ? best.upl : null,
      avgPx: best ? (best.avgPx ?? null) : null,
      notional: (Number(pxNotional) > 0 ? pxNotional : (e.notional ?? null)),
      margin: (Number(pxMargin) > 0 ? pxMargin : (e.margin ?? null)),
      lever: (Number.isFinite(pxLever) && pxLever > 0 ? pxLever : null),
      // 本金 = 各笔开仓名义之和 ÷ 最终杠杆（data_refresher 算好，固定值不随现价变）。
      principal: best ? (best.principal ?? null) : null,
      // 强平价来自交易所实仓快照（杠杆/维持保证金率由交易所算，不自己猜）。
      liqPx: best ? (best.liqPx ?? null) : null,
      recovered: !!e.recovered,
      // 程序仓判定：程序下单必带 clOrdId；缺 clOrdId 的是「人工仓补记」（recovered），
      // 前端浮窗按 source 过滤，只显示 program。
      source: e.source || (e.clOrdId ? 'program' : 'manual'),
      clOrdId: e.clOrdId || null,
      ts: e.ts || null,
      // 程序仓占用的交易所分仓合约标识（手动仓按 posId 排除，不再用合仓差额）。
      posId: (best && best.posId != null && String(best.posId) !== '') ? String(best.posId) : null,
      cTime: (best && best.cTime != null) ? best.cTime : null,
    });
  }

  // 补显示「台账漏记、但成交确认仍是程序敞口」的仓位（2026-11-26 事故：SOL 空 17.87 张）。
  // 这些仓因为 bug 没进台账，之前「我的仓位」完全看不到——这里从独立敞口补回来。
  const shownKeys = new Set(positions.map((p) => `${p.instId}|${p.posSide}`));
  const convergeMode = convergeModeOf(config);
  for (const ex of exposure.positions) {
    const key = `${ex.instId}|${ex.posSide}`;
    if (shownKeys.has(key)) continue;   // 台账已显示的不再重复
    // 手动平仓即时收敛补丁：刚全平(remainSz===0)的 key 在 TTL 内不再从滞后成交缓存补显示，
    // 否则会把刚平掉的仓"复活"≈15 秒。TTL 到期自动失效，正常数据链接管；
    // 只作用于补显示分支，不影响主循环——重新开仓（台账有新条目）照常显示。
    if (isRecentlyClosed(closeConvergeStore, Date.now(), convergeMode, ex.instId, ex.posSide)) continue;
    // 从实盘行取开仓均价/盈亏/名义/保证金（拿不到就留空，不猜）
    const cands = liveRows.filter((r) => `${r.instId}|${r.posSide}` === key);
    // 交叉验证：刷新前必须确认交易所实仓张数 ≈ 成交净额，否则不补显示。
    // 成交缓存滞后约 15s，网页手动平掉程序仓后缓存里还是旧敞口，
    // 旧版会把手动仓/已平仓"复活"成程序仓（2026-12-03「我的仓位又算进手动仓」）。
    const bestMatch = cands.find((r) =>
      exposureMatchesExchange(ex.netSz, r.pos ?? r.exchangePos).ok);
    if (!bestMatch) continue;
    let best = null, bestDiff = Infinity;
    for (const r of cands) {
      const d = Math.abs(Number(r.pos) - Number(ex.netSz));
      if (d < bestDiff) { bestDiff = d; best = r; }
    }
    positions.push({
      instId: ex.instId,
      posSide: ex.posSide,
      pos: String(ex.netSz),
      exchangePos: best ? (best.pos ?? null) : null,
      upl: best ? (best.upl ?? null) : null,
      avgPx: best ? (best.avgPx ?? null) : null,
      notional: best ? (best.notionalUsd ?? null) : null,
      margin: best ? (best.margin ?? null) : null,
      principal: best ? (best.principal ?? null) : null,
      liqPx: best ? (best.liqPx ?? null) : null,
      recovered: true,   // 标记为「台账漏记补显示」，界面可提示
      source: 'program', // 成交确认是程序敞口（clOrdId 前缀 okxa），算程序仓
      clOrdId: null,
      ts: null,
      posId: (best && best.posId != null && String(best.posId) !== '') ? String(best.posId) : null,
      cTime: (best && best.cTime != null) ? best.cTime : null,
    });
  }
  // ---- 分仓显示：同一 instId|posSide 若有多笔独立开仓（多笔 OCO 挂单），拆成多行 ----
  // 交易所持仓是合并的（如 SOL 17.87 张一行），但每笔开仓有独立 OCO（2.55 张/笔）。
  // 用 OCO 挂单把合并仓拆回逐笔，方便用户看清每笔的开仓价、止损止盈。
  try {
    const algoMap = cachedAlgoOrders(config, [...new Set(positions.map((p) => String(p.instId).toUpperCase()))], s);
    const split = [];
    for (const p of positions) {
      const algos = (algoMap[String(p.instId).toUpperCase()] || [])
        .filter((a) => String(a.posSide || '').toLowerCase() === String(p.posSide || '').toLowerCase());
      if (algos.length <= 1) { split.push(p); continue; }  // 单笔或查不到 → 保持原样
      // 每笔 OCO 的 sz 即该笔开仓张数；开仓批次按 cTime 排序。
      const sorted = [...algos].sort((a, b) => Number(a.cTime) - Number(b.cTime));
      // 按每笔张数占合并仓的比例，拆分合并仓的 upl/名义/保证金，避免每笔都显示总盈亏。
      const totalSz = sorted.reduce((s, a) => s + Math.abs(Number(a.sz) || 0), 0);
      const mergedSz = Math.abs(Number(p.exchangePos) || Number(p.pos) || 0) || totalSz;
      const numOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
      sorted.forEach((a, i) => {
        const sz = Math.abs(Number(a.sz) || 0);
        if (!(sz > 0)) return;
        const share = totalSz > 0 ? sz / totalSz : sz / mergedSz;
        const scale = (v) => { const n = numOrNull(v); return n == null ? null : n * share; };
        split.push({
          ...p,
          pos: String(sz),
          upl: scale(p.upl),
          notional: scale(p.notional),
          margin: scale(p.margin),
          algoId: a.algoId || null,
          slTriggerPx: a.slTriggerPx != null ? Number(a.slTriggerPx) : null,
          tpTriggerPx: a.tpTriggerPx != null ? Number(a.tpTriggerPx) : null,
          openedAt: a.cTime ? new Date(Number(a.cTime)).toISOString() : null,
          partIndex: i + 1,
          partCount: sorted.length,
        });
      });
    }
    return applyView(config, split.filter(visiblePos), manualOf(split, s));
  } catch {
    // 分仓失败就退回合并显示，不影响主流程
    return applyView(config, positions.filter(visiblePos), manualOf(positions, s));
  }
}

// 按 config.view 显示开关收口：程序仓/手动仓分别可开可关，两类仓彻底分开互不合并。
// 实现在 engine/budget.js（纯函数，可单测）。
function applyView(config, progPositions, manualPositions) {
  const r = applyViewOptions(config, progPositions, manualPositions);
  return { ok: true, positions: r.positions, manual: r.manual };
}

// 从交易所持仓快照里挑出手动仓（分仓合约口径）：只取交易所真实分仓行，
// 按 posId 排除程序仓占用的分仓行；不再用「合并持仓 − 程序仓」差额（合仓数据）。
// 宁可少显示手动仓，也不能把程序仓标成手动（显示口径，不参与风控/预算）。
function manualOf(progPositions, snap) {
  const claimed = new Set();
  for (const p of (Array.isArray(progPositions) ? progPositions : [])) {
    const pid = (p && p.posId != null && String(p.posId) !== '') ? String(p.posId) : '';
    if (pid) claimed.add(pid);
  }
  const live = cachedPositions(null, snap);
  const rows = (live && Array.isArray(live.positions)) ? live.positions : [];
  return manualPositionsOf(rows, claimed);
}



// 读某个盘的「运行副本」配置：data/run/<id>.json 才有该盘独立的台账/日志路径。
// 没有运行副本时用当前配置派生一份（台账仍按盘分开）。
function runConfigOf(id) {
  const cfg = (() => {
    try { return JSON.parse(readFileSync(runConfigPath(id), 'utf8')); } catch { return null; }
  })() || JSON.parse(JSON.stringify(readConfig()));
  cfg.mode = id;
  cfg.profile = id;
  cfg.engine = { ...(cfg.engine || {}) };
  if (!cfg.engine.programLedger) cfg.engine.programLedger = `./data/program_positions-${id}.json`;
  if (!cfg.engine.logPath) cfg.engine.logPath = `./data/events-${id}.jsonl`;
  return cfg;
}

// 双盘程序仓：各自读自己的台账 + 自己的只读快照，并打上 mode 标记。
function dualProgramPositions() {
  const out = {};
  for (const id of ['live', 'demo']) {
    const cfg = runConfigOf(id);
    const snapFile = id === 'live' ? SNAPSHOT_LIVE : SNAPSHOT_DEMO;
    const snap = readFreshSnapshot(id, snapFile);
    const has = Object.keys(snap || {}).length > 0;
    const pos = programPositions(cfg, has ? snap : readSnapshot());
    (pos.positions || []).forEach((x) => { x.mode = id; });
    (pos.manual || []).forEach((x) => { x.mode = id; });
    out[id] = { ...pos, loop: loopAlive('trade:' + id), ledger: cfg.engine.programLedger };
  }
  return out;
}

// 手动平掉一个「程序自己的」仓位（设置页「我的仓位」表格的平仓按钮）。
// 安全边界：
//   - 只接受台账里确实存在的 instId+posSide，绝不凭前端传来的数字直接下单；
//   - 复用 closePlan 生成 reduceOnly 市价单 —— 张数算多了也只会减到 0，绝不会反手开新仓；
//   - 无 minSz/张数异常（浮点残差）直接拒绝；
//   - 走 preflight 门禁：门禁未过只记录平仓意图，不真实下单（fail-safe）；
//   - 成功后从台账摘掉该条并落盘，释放预算额度；
//   - 所有写操作由 POST 路由的 x-okx-ui 同源头保护。
function closeMyPosition(config, body) {
  const instId = String(body?.instId || '').trim().toUpperCase();
  const posSide = String(body?.posSide || '').trim().toLowerCase();
  if (!instId || !/^(long|short)$/.test(posSide)) {
    return { ok: false, error: '缺少有效的 instId / posSide' };
  }
  if (body?.confirm !== true) {
    return { ok: false, error: '平仓会真实下单，需要显式确认' };
  }
  const led = readLedger(config);
  if (led.error) return { ok: false, error: led.error };
  // 只认台账里的程序仓，且张数必须有效（浮点残差 < 1e-8 视为已平，拒绝）。
  const entry = (led.entries || []).find((e) =>
    String(e.instId).toUpperCase() === instId &&
    String(e.posSide || '').toLowerCase() === posSide);
  if (!entry) return { ok: false, error: '台账里没有这笔程序仓（人工仓不可由程序平）' };
  const plan = closePlan(entry, entry.instType, config);
  if (!plan.ok) return { ok: false, error: plan.reason };
  // 台账张数可能不是 lotSz 的整数倍（多次部分止盈累减的浮点残差、或历史手工改过），
  // 直接下单会被交易所拒（51121）。这里按合约规格对齐到 lotSz 向下取整；
  // 不足最小张数就明确报错，而不是发一笔必然被拒的单。
  if (plan.order.instType !== 'SPOT') {
    const spec = contractSpec(config, plan.order.instType, plan.order.instId);
    const lotSz = Number(spec?.lotSz) > 0 ? Number(spec.lotSz) : null;
    if (lotSz) {
      const aligned = roundToLot(Number(plan.order.sz), lotSz, spec.minSz);
      if (aligned == null) {
        return { ok: false, error: `台账张数 ${plan.order.sz} 不足最小下单量 ${spec.minSz}（lotSz=${lotSz}），无法平仓` };
      }
      plan.order.sz = aligned;
    }
  }
  const pf = preflight(config);
  const clOrdId = makeClOrdId(Math.floor(Math.random() * 1000));
  if (!pf.canTrade) {
    emit(config, 'close_intent', {
      ...plan.order, clOrdId,
      note: '手动平仓：门禁未过，只记录意图，未真实下单',
      blockers: pf.blockers,
    });
    return { ok: false, error: '自动买卖门禁未通过，未真实下单：\n' + pf.blockers.join('\n') };
  }
  const res = trade.place(config, plan.order.instType, { ...plan.order, clOrdId });
  if (!res.ok) {
    emit(config, 'close_error', { instId, posSide, argv: res.argv, error: res.error });
    return { ok: false, error: `平仓下单失败：${res.error}` };
  }
  const ord = Array.isArray(res.data) ? res.data[0] : res.data;
  // 2026-12-02 资金事故根因①：市价平仓可能只部分成交，旧代码只要下单成功就把台账
  // 那条「整条删除」，残留仓位变成没记账的野仓，预算闸看不见 → 重复开仓超预算。
  // 修法：回查订单真实成交张数（accFillSz），只按比例缩减台账条目；
  // 全部成交才删条目，部分成交保留剩余张数并等比缩减 margin/notional。
  let filledSz = 0;
  if (ord?.ordId) {
    const det = trade.get(config, plan.order.instType, instId, ord.ordId);
    let dd = Array.isArray(det.data) ? det.data[0] : det.data;
    if (Array.isArray(dd?.data)) dd = dd.data[0];
    const f = Number(dd?.accFillSz);
    if (Number.isFinite(f) && f > 0) filledSz = f;
  }
  // 回查拿不到就按委托张数兜底（下单接口通常已返回 filled/avgPx）；绝不因回查失败而整条删。
  if (!(filledSz > 0)) filledSz = Math.abs(Number(plan.order.sz) || 0);
  const openPx = Number(entry.openPx) || null;
  const closePx = Number(ord?.avgPx || ord?.px || entry.markPx) || null;
  const dir = posSide === 'long' ? 1 : posSide === 'short' ? -1 : 0;
  const pnlPct = openPx && closePx && dir && openPx > 0
    ? Number((dir * ((closePx - openPx) / openPx) * 100).toFixed(4)) : null;
  emit(config, 'position_closed', {
    instId, posSide, sz: filledSz, requestedSz: plan.order.sz,
    ordId: ord?.ordId || null, clOrdId,
    reason: '设置页手动平仓',
    strategyId: entry.strategyId ?? null, tier: entry.tier ?? null,
    openPx, closePx, pnlPct, pnlBasis: '估算(入场参考价vs市价,不含手续费)',
  });
  // 2026-12-02 资金事故根因①修复：只按真实成交张数缩减台账。
  // 部分成交 → 保留剩余张数（按比例缩 margin/notional），额度只释放对应的那部分；
  // 全部成交 → 才整条删除。绝不再“下单成功就整条删”，否则残留野仓逃出预算闸。
  const closed = applyCloseToLedger(led.entries || [], entry, filledSz);
  const kept = closed.kept;
  if (!closed.fullClose) {
    emit(config, 'position_partial_closed', {
      instId, posSide, filledSz, remainSz: closed.remainSz,
      note: '手动平仓只部分成交：台账按比例缩减，剩余仓位仍占额度（防止野仓逃出预算闸）',
    });
  }
  const w = writeLedger(config, kept);
  if (!w.ok) {
    alert(config, 'critical', `平仓成功后更新台账失败（请手动核对）：${instId} ${posSide} — ${w.error}`);
  }
  // 即时收敛补丁：只有真实成交确认「全平」(remainSz===0) 才记录。
  // 让「我的仓位」/悬浮窗立即不再从滞后成交缓存里把刚平掉的仓补显示出来（原来要等≈15s）。
  // 部分成交(remainSz>0) 不记录——那笔仓真实还在，必须继续显示。
  if (closed.fullClose && w.ok) {
    markClosedNow(closeConvergeStore, Date.now(), convergeModeOf(config), instId, posSide);
  }
  // 平仓成功后立即拉真实持仓覆盖滞后快照，让「我的仓位」秒级刷新，不把已平仓再次显示。
  refreshPositionsNow(config);
  return { ok: true, instId, posSide, sz: filledSz, remainSz: closed.remainSz, ordId: ord?.ordId || null, ledgerUpdated: w.ok };
}

// 代平「手动仓」（2026-12-04 用户明确授权，仅「我的仓位」平仓按钮可触发）。
// 手动仓 = 交易所真实持仓 − 程序台账仓（manualSizeOf 口径）。核心安全边界：
//   - 实时拉交易所持仓（不用滞后快照）算手动差额；差额在容差内（纯程序仓）一律拒平；
//   - 只下 reduceOnly 单，张数 = 手动差额按 lotSz 向下取整，绝不多平、绝不反手；
//     程序仓与手动仓在同一 instId|posSide 下是同一个交易所仓位，只要张数精确等于手动
//     差额，剩余持仓恰好就是程序仓，不会误伤程序仓；
//   - 复用 closePlan 生成各类型订单；走 preflight 门禁 + confirm=true（同源 x-okx-ui
//     由 POST 路由统一保护）；张数/方向取不到一律 fail-closed；
//   - 回查真实成交张数确认，发 position_closed 事件留痕；
//   - 不写程序台账（手动仓本就不在台账里），不动预算额度。
//   - 自动买卖循环永不调用此入口。
// 期权手动仓暂不开放：期权持仓在 option positions（读取路径不同、权利金以标的币计），
//   fail-closed 拒绝并提示用户到 OKX 网页/App 操作，避免用错口径误平。
function closeManualPosition(config, body) {
  const instId = String(body?.instId || '').trim().toUpperCase();
  let posSide = String(body?.posSide || '').trim().toLowerCase();
  if (!instId || !isValidInstId(instId)) return { ok: false, error: 'instId 不合法' };
  const instType = instTypeOfId(instId) || String(body?.instType || '').toUpperCase();
  if (!ALLOWED_INST_TYPES.includes(instType)) {
    return { ok: false, error: `只允许平 ${ALLOWED_INST_TYPES.join('/')}，收到 ${instType}` };
  }
  if (instType === 'OPTION') {
    return { ok: false, error: '期权手动仓暂不支持程序代平（持仓口径不同），请在 OKX 网页/App 自行平仓' };
  }
  // 现货只做多：posSide 归一化为 long；合约必须 long/short。
  if (instType === 'SPOT') posSide = 'long';
  if (!/^(long|short)$/.test(posSide)) return { ok: false, error: '缺少有效的 posSide' };
  if (body?.confirm !== true) return { ok: false, error: '平仓会真实下单，需要显式确认' };

  // 1) 程序台账仓张数（同一 instId|posSide 汇总）
  const led = readLedger(config);
  if (led.error) return { ok: false, error: led.error };
  let programSz = 0;
  for (const e of (led.entries || [])) {
    if (String(e.instId).toUpperCase() === instId &&
        String(e.posSide || '').toLowerCase() === posSide) {
      programSz += Math.abs(Number(e.sz) || 0);
    }
  }

  // 2) 实时拉交易所持仓（不用滞后快照，差额必须精确）
  const live = account.positions(config);
  if (!live.ok || !Array.isArray(live.data)) {
    return { ok: false, error: `读取交易所实时持仓失败：${live.error || '无数据'}` };
  }
  const row = live.data.find((r) => {
    if (!r || String(r.instId).toUpperCase() !== instId || !(Number(r.pos) > 0)) return false;
    if (instType === 'SPOT') return true;   // 现货无 posSide，忽略
    return String(r.posSide || '').toLowerCase() === posSide;
  });
  if (!row) return { ok: false, error: '交易所已无此持仓（可能已被平掉）' };
  const exchangeSz = Math.abs(Number(row.pos) || 0);

  // 3) 手动差额（容差内视为纯程序仓，拒平 → 绝不误平程序仓）
  const manualSz = manualSizeOf(exchangeSz, programSz);
  if (!(manualSz > 0)) {
    return { ok: false, error: '该仓为程序仓或无手动差额，拒绝平仓（避免误平程序仓）' };
  }

  // 4) 生成平仓计划（复用 closePlan，各类型分支统一处理）
  const pseudo = { instId, posSide, sz: manualSz, tdMode: undefined, instType };
  const plan = closePlan(pseudo, instType, config, {});
  if (!plan.ok) return { ok: false, error: plan.reason };

  // 5) 张数按 lotSz 向下取整，绝不多平（多平会误伤同仓位的程序仓）
  if (plan.order.instType !== 'SPOT') {
    const spec = contractSpec(config, plan.order.instType, instId);
    const lotSz = Number(spec?.lotSz) > 0 ? Number(spec.lotSz) : null;
    if (lotSz) {
      const aligned = roundToLot(Number(plan.order.sz), lotSz, spec.minSz);
      if (aligned == null) {
        return { ok: false, error: `手动差额 ${plan.order.sz} 不足最小下单量 ${spec.minSz}，无法平仓` };
      }
      plan.order.sz = aligned;
    }
  }

  // 6) 门禁（fail-safe：未过只记录意图，不真实下单）
  const pf = preflight(config);
  if (!pf.canTrade) {
    emit(config, 'close_intent', {
      ...plan.order, clOrdId: makeClOrdId(0),
      note: '代平手动仓：门禁未过，只记录意图，未真实下单', blockers: pf.blockers,
    });
    return { ok: false, error: '自动买卖门禁未通过，未真实下单：\n' + pf.blockers.join('\n') };
  }

  // 7) 下单（reduceOnly，只减不反手）
  const clOrdId = makeClOrdId(Math.floor(Math.random() * 1000));
  const res = trade.place(config, plan.order.instType, { ...plan.order, clOrdId });
  if (!res.ok) {
    emit(config, 'close_error', { instId, posSide, argv: res.argv, error: res.error, note: '代平手动仓失败' });
    return { ok: false, error: `平仓下单失败：${res.error}` };
  }

  // 8) 回查真实成交张数（下单成功≠全平，按真实成交算）
  const ord = Array.isArray(res.data) ? res.data[0] : res.data;
  let filledSz = 0;
  if (ord?.ordId) {
    const det = trade.get(config, plan.order.instType, instId, ord.ordId);
    let dd = Array.isArray(det.data) ? det.data[0] : det.data;
    if (Array.isArray(dd?.data)) dd = dd.data[0];
    const f = Number(dd?.accFillSz);
    if (Number.isFinite(f) && f > 0) filledSz = f;
  }
  if (!(filledSz > 0)) filledSz = Math.abs(Number(plan.order.sz) || 0);

  // 9) 留痕（不写台账，不动预算额度）
  emit(config, 'position_closed', {
    instId, posSide, sz: filledSz, requestedSz: plan.order.sz,
    ordId: ord?.ordId || null, clOrdId,
    reason: '代平手动仓（用户点「我的仓位」平仓按钮）',
    source: 'manual', strategyId: null, tier: null,
  });
  // 代平手动仓成功 → 立即刷新该盘真实持仓覆盖快照，前端 loadPositions 立刻拿到新状态。
  refreshPositionsNow(config);
  return {
    ok: true, instId, posSide, sz: filledSz,
    remainSz: Math.max(0, exchangeSz - filledSz),
    ordId: ord?.ordId || null, ledgerUpdated: false,
  };
}

// 手动买卖：在看板行情行点「买入 / 卖出」直接下的市价单。
// 与自动策略仓分开：这是用户主动操作，不写程序台账、程序不代管其风控/平仓。
// 安全闸：必须 confirm=true + 过 preflight 门禁（未过只记录意图，绝不真实下单）。
function manualOrder(config, body) {
  const instId = String(body?.instId || '').trim().toUpperCase();
  const instType = String(body?.instType || '').trim().toUpperCase();
  const side = String(body?.side || '').trim().toLowerCase();
  const szRaw = body?.sz;
  const sz = Number(szRaw);
  if (!instId || !isValidInstId(instId)) return { ok: false, error: 'instId 不合法' };
  // 四类都允许（期权仅买方）；自动与手动共用同一份 ALLOWED_INST_TYPES。
  if (!isManualInstType(instType)) {
    return { ok: false, error: `买卖仅支持 ${MANUAL_INST_TYPES.join('/')}，拒绝 ${instType}` };
  }
  if (!['buy', 'sell'].includes(side)) return { ok: false, error: 'side 必须是 buy 或 sell' };
  // 期权只开放买方：卖方风险无限，绝不开放（用户 2026-12-02 授权范围明确限定买方）。
  if (instType === 'OPTION' && side !== 'buy') {
    return { ok: false, error: '期权手动买卖仅支持买方（buy）：卖方风险无限，不开放' };
  }
  if (!Number.isFinite(sz) || sz <= 0) return { ok: false, error: 'sz 必须是正数（币数量 / 合约张数）' };
  if (body?.confirm !== true) return { ok: false, error: '手动买卖会真实下单，需要显式确认' };

  const isSpot = instType === 'SPOT';
  const isOption = instType === 'OPTION';
  // 现货现金账户：tdMode=cash，无 posSide；期权：tdMode 用配置档位(isolated/cross)、无 posSide；
  // 合约：按 side 定 long/short，tdMode 用配置档位。
  const mgnMode = resolveTdMode(config);
  const order = {
    instId, instType, side, ordType: 'market', sz,
    tdMode: isSpot ? 'cash' : mgnMode,
    ...(isSpot || isOption ? {} : { posSide: side === 'buy' ? 'long' : 'short' }),
  };
  // 现货买入按 USDT 金额下单（实测币数量无论多大都报 51020）；界面买入时输入的 sz 即 USDT 金额。
  // 现货卖出仍按币数量（base_ccy 实测正常），因为卖出要精确扣减持仓。
  if (isSpot && side === 'buy') { order.tgtCcy = 'quote_ccy'; order.szQuote = sz; }
  // 期权不支持市价单（demo 实测 50016「instId and ordType don't match」），必须限价。
  // 价格优先用调用方传的 px（前端取行情最新价），否则自己拉 ticker 的 last/ask/bid。
  if (isOption) {
    let px = Number(body?.px);
    if (!(px > 0)) {
      const tk = market.ticker(config, instId);
      let td = Array.isArray(tk?.data) ? tk.data[0] : tk?.data;
      if (Array.isArray(td?.data)) td = td.data[0];
      px = Number(td?.last) || Number(td?.askPx) || Number(td?.bidPx) || 0;
    }
    if (!(px > 0)) {
      return { ok: false, error: '期权只支持限价单：取不到最新价，请稍后重试或填写价格' };
    }
    order.ordType = 'limit';
    order.px = px;
  }
  const pf = preflight(config);
  const clOrdId = makeClOrdId(Math.floor(Math.random() * 1000));
  if (!pf.canTrade) {
    emit(config, 'manual_order_intent', {
      ...order, clOrdId,
      note: '手动买卖：门禁未过，只记录意图，未真实下单',
      blockers: pf.blockers,
    });
    return { ok: false, error: '自动买卖门禁未通过，未真实下单：\n' + pf.blockers.join('\n') };
  }
  // 最低可用资金硬规则（用户 2026-12-22 要求）：账户可用 USDT 不到 100U 不开新单。
  // 现货卖出属于卖出/减仓，不受此限；其余手动单（现货买入、合约开多/开空、期权买方）都要检查。
  // 不依赖配置开关，低余额或取不到 → fail-closed 拒单。
  if (!(isSpot && side === 'sell')) {
    const availUsd = usdtAvailableFromBalance(account.balance(config));
    const minAvail = checkMinOpenAvailable({ availableUsd: availUsd });
    if (!minAvail.pass) {
      emit(config, 'min_available_blocked', {
        ...order, source: 'manual', availableUsd: availUsd, minUsd: MIN_OPEN_AVAILABLE_USD, reason: minAvail.reason,
      });
      return { ok: false, error: minAvail.reason, availableUsd: availUsd, minUsd: MIN_OPEN_AVAILABLE_USD };
    }
  }
  // 走 placeManual：手动单不写程序台账、程序不代管；自动路径走 trade.place（同一白名单，期权仅买方）。
  const res = trade.placeManual(config, instType, { ...order, clOrdId });
  if (!res.ok) {
    emit(config, 'manual_order_error', { ...order, clOrdId, argv: res.argv, error: res.error });
    return { ok: false, error: `下单失败：${res.error}` };
  }
  const ord = Array.isArray(res.data) ? res.data[0] : res.data;
  emit(config, 'manual_order_placed', {
    ...order, clOrdId, ordId: ord?.ordId || null,
    reason: '看板行情行手动买卖',
    note: isOption
      ? '用户手动期权买方单：不写入程序台账，程序不代管其风控/平仓'
      : '用户手动单，不写入程序台账，程序不代管其风控/平仓',
  });
  // 手动买卖也会改变持仓 → 立即刷新该盘真实持仓覆盖快照。
  refreshPositionsNow(config);
  return { ok: true, instId, instType, side, sz, ordId: ord?.ordId || null, clOrdId };
}

// 把风控里的「止损% / 止盈%」同步到已有程序仓位的交易所挂单。
//
// 为什么需要：止盈止损是下单时一次性挂到交易所的 OCO 算法单上，
// 之后改 config.json 的 risk.stopLossPct / takeProfitPct，那些挂单不会自己变。
//
// 口径：以**开仓均价 avgPx** 为基准（不是现价），多单 SL=avg×(1−sl%)、TP=avg×(1+tp%)，
// 空单反过来；价格按合约 tickSz 对齐。这样和策略开仓时的算法一致，
// 也保证「止损永远在成本价的亏损侧」，不会因为现价漂移把止损挂到盈利区。
//
// 逐条返回结果，任何一条失败都不影响其它条，也不会让配置保存失败。
function syncRiskToPositions(config) {
  const slPct = Number(config?.risk?.stopLossPct);
  const tpPct = Number(config?.risk?.takeProfitPct);
  const out = { ok: true, slPct, tpPct, synced: [], failed: [], skipped: [] };
  if (!Number.isFinite(slPct) || slPct <= 0) {
    out.ok = false; out.error = 'stopLossPct 不是有效数字，未同步';
    return out;
  }
  if (!Number.isFinite(tpPct) || tpPct <= 0) {
    out.ok = false; out.error = 'takeProfitPct 不是有效数字，未同步';
    return out;
  }

  const pp = programPositions(config);
  if (!pp.ok) { out.ok = false; out.error = pp.error || '读取程序仓位失败'; return out; }

  for (const p of pp.positions || []) {
    const instId = String(p.instId || '').toUpperCase();
    const posSide = String(p.posSide || '').toLowerCase();
    const avg = Number(p.avgPx);
    const tag = `${instId} ${posSide}`;
    if (!instId) continue;
    if (!Number.isFinite(avg) || avg <= 0) {
      out.skipped.push({ instId, posSide, reason: '拿不到开仓均价 avgPx，跳过（不猜止损位）' });
      continue;
    }

    // 合约规格：拿 tickSz 对齐价格
    const spec = contractSpec(config, 'SWAP', instId);
    if (!spec.ok) {
      out.failed.push({ instId, posSide, error: `合约规格取不到：${spec.error}` });
      continue;
    }
    const isLong = posSide !== 'short';
    const slPx = roundToTick(isLong ? avg * (1 - slPct / 100) : avg * (1 + slPct / 100), spec.tickSz);
    const tpPx = roundToTick(isLong ? avg * (1 + tpPct / 100) : avg * (1 - tpPct / 100), spec.tickSz);

    // 找这条仓位的止损止盈挂单（OCO，reduceOnly，方向与仓位相反）
    const ao = trade.algoOrders(config, 'SWAP', instId);
    if (!ao.ok) {
      out.failed.push({ instId, posSide, error: `查询挂单失败：${ao.error}` });
      continue;
    }
    let rows = Array.isArray(ao.data) ? ao.data : [];
    if (rows.length && Array.isArray(rows[0]?.data)) rows = rows[0].data;
    const live = rows.filter((o) => o && o.state === 'live'
      && String(o.posSide || '').toLowerCase() === posSide
      && (o.slTriggerPx || o.tpTriggerPx));
    if (!live.length) {
      out.skipped.push({ instId, posSide, reason: '这条仓位没有存活的止损止盈挂单（可能已被触发或手工撤掉）' });
      continue;
    }

    for (const o of live) {
      const algoId = o.algoId;
      if (!algoId) continue;
      const curSl = extractNumber(o.slTriggerPx);
      const curTp = extractNumber(o.tpTriggerPx);
      // 两个触发价都没变就不必打接口（省一次 CLI，也避免无意义的 amend）
      const sameSl = curSl != null && Math.abs(curSl - slPx) < spec.tickSz / 2;
      const sameTp = curTp != null && Math.abs(curTp - tpPx) < spec.tickSz / 2;
      if (sameSl && sameTp) {
        out.synced.push({ instId, posSide, algoId, slTriggerPx: slPx, tpTriggerPx: tpPx, changed: false });
        continue;
      }
      const r = trade.algoAmend(config, 'SWAP', instId, algoId, { slTriggerPx: slPx, tpTriggerPx: tpPx });
      if (!r.ok) {
        out.failed.push({ instId, posSide, algoId, error: r.error });
        continue;
      }
      out.synced.push({
        instId, posSide, algoId, changed: true,
        from: { slTriggerPx: curSl, tpTriggerPx: curTp },
        slTriggerPx: slPx, tpTriggerPx: tpPx,
      });
    }
  }
  return out;
}

// 链路体检 doctor() 里两个同步 CLI（BTC-USDT ticker + balance）也容易被前端
// loadState（每 3s）带着刷：实测 ticker 单进程 89% CPU 把事件循环饿死，health 排队超时
// → 代理误报「服务未连接」。这里 20s 缓存（按 mode 区分），无论成败都缓存，
// 保证鉴权失败时也不会反复 spawn 打满 CPU；显式诊断走 authDiagnose 不受影响。
let doctorFallback = { t: { ok: false, error: '数据加载中' }, b: { ok: false, error: '数据加载中' } };
function cachedDoctorCli(config) {
  // 只读快照（data_refresher 拉好 doctor）。
  const snap = readSnapshot();
  if (snap.doctor && snap.doctor.t && snap.doctor.b) {
    doctorFallback = snap.doctor;
  }
  return doctorFallback;
}

function candlesFor(config, instId, bar) {
  const key = `${instId}|${bar}`;
  const hit = candleCache.get(key);
  // K 线缓存 30s 起：一根 1H K 线一秒内不会变；单次拉取是同步 CLI（1~2s），
  // 缓存太短会把事件循环反复占住，health 都排不上队。
  if (hit && Date.now() - hit.ts < Math.max(30_000, refreshMsOf(config) * 2)) return hit.value;

  const r = market.candles(config, instId, bar, CANDLE_LIMIT);
  if (!r.ok) {
    const value = { ok: false, instId, bar, candles: [], error: redact(r.error) };
    candleCache.set(key, { ts: Date.now(), value });
    return value;
  }
  const rows = parseCandles(r.data);
  // 官方返回「最新在前」，图表要「旧→新」，这里翻成升序。
  const candles = rows.slice().reverse().map((c) => ({
    ts: c.ts, open: c.open, high: c.high, low: c.low, close: c.close, vol: c.vol,
    confirmed: c.confirmed,
  }));
  const value = { ok: true, instId, bar, count: candles.length, candles, error: null };
  if (candles.length) candleCache.set(key, { ts: Date.now(), value });
  return value;
}

// 行情状态诊断（策略适配提示用）：复用 K 线缓存，对「代表性标的」算一次 regime。
// 标的优先级：第一个交易目标 → 第一个盯盘 SWAP/FUTURES → BTC-USDT-SWAP。
// 只读、纯提示，绝不进入下单决策。
function regime() {
  const config = readConfig();
  const pf = preflight(config);
  const bar = config.strategy?.bar || '1H';

  let instId = 'BTC-USDT-SWAP';
  const t = pf.tradeTargets.find((x) => x.instId);
  if (t) instId = t.instId;
  else {
    const w = pf.watchList.find((x) => x.instId);
    if (w) instId = w.instId;
  }

  const cres = candlesFor(config, instId, bar);
  if (!cres.ok || !cres.candles.length) {
    return { ok: false, instId, bar, reason: '取不到可用于诊断的 K 线' };
  }
  const r = regimeOf(cres.candles);
  if (!r.ok) return { ok: false, instId, bar, reason: r.reason };
  return { ok: true, instId, bar, regime: r, summary: regimeSummary(r) };
}

// 统一行情接口：与 /api/market 共用 quotesFor()，不再各自装配行情。
function quotes() { return quotesFor(readConfig()); }

// 交易范围「勾选格」候选（用户 2026-11-29 要求从 2 个扩到 10 个 + 现货 10 个）。
// 只是候选清单，勾选后才会写进 scope.sectors；默认勾选由 defaultConfig 决定。
const SCOPE_PRESETS = [
  ...MAINSTREAM_CONTRACT.map((s) => ({ instId: s.instId, instType: 'SWAP', sector: '自选永续合约' })),
  ...MAINSTREAM_SPOT.map((s) => ({ instId: s.instId, instType: 'SPOT', sector: '自选现货' })),
];

// 盯盘货币的勾选候选：与交易范围候选一致（10 合约 + 10 现货）。
const WATCH_PRESETS = [
  ...MAINSTREAM_CONTRACT.map((s) => ({ instId: s.instId, instType: 'SWAP', sector: '主流永续合约' })),
  ...MAINSTREAM_SPOT.map((s) => ({ instId: s.instId, instType: 'SPOT', sector: '主流现货' })),
];

function symbolCatalog() {
  const config = readConfig();
  const watchList = watchSymbols(config);
  const current = watchList.map((s) => s.instId);
  const scope = flattenInstruments(config);
  return {
    presets: SWAP_PRESETS,
    spotPresets: SPOT_PRESETS,
    watchableTypes: [...WATCHABLE_INST_TYPES],
    tradeableTypes: [...ALLOWED_INST_TYPES],
    current,
    // 盯盘货币勾选格用：候选 + 当前已勾选（含用户手动添加的）
    watchPresets: WATCH_PRESETS,
    watchCurrent: watchList.map((s) => ({ instId: s.instId, instType: s.instType, sector: s.sector })),
    // 交易范围勾选格用：候选 + 当前已勾选（含用户手动添加的）
    scopePresets: SCOPE_PRESETS,
    scopeCurrent: scope.map((s) => ({ instId: s.instId, instType: s.instType, sector: s.sector })),
    scopeExcluded: inspectInstruments(config).excluded,
  };
}

// 添加/移除一个自定义盯盘货币（勾选式）。只读用途：不改 scope.sectors、不产生信号/委托。
// 校验标的是否在「当前生效环境」真实存在（环境由 config.mode 决定：live=实盘 / demo=沙盒）。
// 这是手动添加标的的关键防护：沙盒只有约 196 个标的、实盘 554 个，
// 添加了当前环境没有的标的（如沙盒的 OKB-USDT-SWAP）会导致每轮 K 线报 51001。
// 策略：
//   - instruments 查询失败（网络故障/限频/CLI 异常）→ 放行，不在添加环节阻断（fail-open），
//     避免临时网络问题误伤正常添加；运行时另有降级处理。
//   - 查询成功但列表里找不到 instId → 拒绝，明确告诉用户当前环境不支持。
function assertInstrumentExists(config, instId, instType, { envOnly = true } = {}) {
  let r;
  // envOnly=false（盯盘关注）：只看行情，用公开通道校验"合约在 OKX 真实存在"即可，
  //   沙盒不支持的合约（如 OKB-USDT-SWAP）也能加关注、照常看公开行情价。
  // envOnly=true（交易范围，默认）：会下单，必须用环境版 instruments 校验
  //   "当前环境能否下单该合约"，沙盒不支持的在加入交易范围前拦截，避免下必失败的单。
  try { r = envOnly ? market.instrumentsEnv(config, instType) : market.instruments(config, instType); }
  catch { return; } // 异常也放行，交由运行时降级
  if (!r || !r.ok) return; // 网络/CLI 故障：不阻断添加
  const rows = Array.isArray(r.data) ? r.data : [];
  const flat = rows.length && rows[0]?.data ? rows[0].data : rows;
  if (!flat.some((x) => x && String(x.instId).toUpperCase() === instId)) {
    const env = config.mode === 'live' ? '实盘' : '模拟盘';
    if (envOnly) {
      throw new Error(`当前${env}没有 ${instId}（${instType}）。请先确认该标的是否在${env}支持，再添加；或切换运行模式后重试。`);
    }
    throw new Error(`OKX 不存在 ${instId}（${instType}），无法添加关注。`);
  }
}

function setWatchItem(body) {
  const instId = String(body?.instId || '').trim().toUpperCase();
  const instType = String(body?.instType || 'SWAP').toUpperCase();
  const on = body?.on !== false;
  if (!isValidInstId(instId)) throw new Error('instId 不合法（仅字母数字与 . _ -，长度 2-64）');
  if (!WATCHABLE_INST_TYPES.includes(instType)) {
    throw new Error(`盯盘类型仅允许 ${WATCHABLE_INST_TYPES.join('/')}`);
  }
  const c = structuredClone(readConfig());
  // 盯盘关注只看行情：用公开通道校验合约真实存在，沙盒不支持的合约也能关注看价。
  if (on) assertInstrumentExists(c, instId, instType, { envOnly: false }); // 只在校验开启时查（取消不查）

  let list = watchSymbols(c).filter((s) => s.instId !== instId);
  if (on) {
    if (list.length >= 100) throw new Error('盯盘货币最多 100 个');
    list = [...list, { instId, instType, sector: body?.sector || '自定义盯盘货币' }];
  }
  c.watch = { ...(c.watch || {}), symbols: list };
  saveConfig(c);
  return {
    ok: true, on, current: watchSymbols(readConfig()).map((s) => ({ instId: s.instId, instType: s.instType, sector: s.sector })),
  };
}

// 兼容旧的 /api/symbol/add · /api/symbol/remove（盯盘看板的「＋ 关注」「移除」按钮仍走这里）。
function addSymbol(body) {
  if (!isValidInstId(String(body?.instId || '').trim().toUpperCase())) {
    throw new Error('instId 不合法（仅字母数字与 . _ -，长度 2-64）');
  }
  if (watchSymbols(readConfig()).some((s) => s.instId === String(body.instId).trim().toUpperCase())) {
    throw new Error('该货币已在盯盘清单中');
  }
  return setWatchItem({ ...body, on: true });
}

// 删除一个自定义盯盘货币（按 instId）。兼容旧接口。
function removeSymbol(body) {
  const instId = String(body?.instId || '').trim().toUpperCase();
  const exists = watchSymbols(readConfig()).some((s) => s.instId === instId);
  if (!exists) throw new Error('该货币不在盯盘清单中');
  return setWatchItem({ ...body, on: false });
}

// ---------- 交易范围勾选 ----------
// scope.sectors 的内部结构是 { 板块名: [ {instId, instType} ] }，界面是「一个标的一个勾」。
// 这里做两层转换：读时摊平带板块名，写时按类型归组回去（保留用户原有板块名）。
function scopeEntries(config) {
  return flattenInstruments(config).map((s) => ({
    instId: s.instId, instType: s.instType, sector: s.sector,
  }));
}

function writeScope(config, entries) {
  const grouped = {};
  for (const e of entries) {
    const sector = e.sector || (e.instType === 'FUTURES' ? '自选交割期货'
      : (e.instType === 'SPOT' ? '自选现货' : '自选永续合约'));
    (grouped[sector] = grouped[sector] || []).push({ instId: e.instId, instType: e.instType });
  }
  config.scope = { ...(config.scope || {}), sectors: grouped };
}

// 勾选 / 取消勾选一个交易标的。取消后可再加回；清单为空即零订阅零下单（硬门禁不变）。
function setScopeItem(body) {
  const instId = String(body?.instId || '').trim().toUpperCase();
  const instType = String(body?.instType || 'SWAP').toUpperCase();
  const on = body?.on !== false;
  if (!isValidInstId(instId)) throw new Error('instId 不合法（仅字母数字与 . _ -，长度 2-64）');
  if (!ALLOWED_INST_TYPES.includes(instType)) {
    throw new Error(`交易范围仅限 ${ALLOWED_INST_TYPES.join('/')}，拒绝 ${instType}`);
  }
  const c = structuredClone(readConfig());
  if (on) assertInstrumentExists(c, instId, instType); // 加入交易范围前校验当前环境是否支持
  let list = scopeEntries(c).filter((x) => x.instId !== instId);
  if (on) {
    if (list.length >= 50) throw new Error('交易标的最多 50 个');
    list.push({ instId, instType, sector: body?.sector || '' });
  }
  writeScope(c, list);
  saveConfig(c);
  return { ok: true, on, current: scopeEntries(readConfig()) };
}

// 交易范围：技术类型（合约 SWAP / 交割 FUTURES / 现货 SPOT / 期权 OPTION）与
// 四种机器人策略类型（合约网格 / 合约马丁格尔 / 现货网格 / 现货马丁格尔）各自多选。
// 八项合计至少保留一项，且合约 SWAP 强制必选、不能取消；只传 types 的旧客户端仍兼容（保留现有 botTypes）。
export function setScopeTypes(body) {
  const cur = readConfig();
  const curTypes = Array.isArray(cur?.scope?.allowedInstTypes)
    ? cur.scope.allowedInstTypes : [...ALLOWED_INST_TYPES];
  const curBots = Array.isArray(cur?.scope?.allowedBotTypes) ? cur.scope.allowedBotTypes : [];
  // 合约 SWAP 必选：无论请求里有没有传，都强制保留（normalizeScopeSelection 会去重）。
  const typesRaw = ['SWAP', ...(Array.isArray(body?.types) ? body.types : curTypes)];
  const botRaw = Array.isArray(body?.botTypes) ? body.botTypes : curBots;
  const sel = normalizeScopeSelection(typesRaw, botRaw);
  const c = structuredClone(cur);
  // 引擎读取时会与白名单取交集，这里写什么都不会扩权；但写入前仍做一次校验。
  c.scope = { ...(c.scope || {}), allowedInstTypes: sel.types, allowedBotTypes: sel.botTypes };
  // 收窄范围后，原本在范围内但现在被排除的标的会从 tradeTargets 里消失；
  // 不自动删 scope.sectors（保留用户清单），由 preflight 的 excluded 提示用户清理。
  saveConfig(c);
  const after = readConfig();
  return {
    ok: true,
    allowedInstTypes: allowedInstTypes(after),
    allowedBotTypes: allowedBotTypes(after),
    current: scopeEntries(after),
    excluded: inspectInstruments(after).excluded,
  };
}

// 仓位显示开关即时生效（无需点「保存配置」）：只改 config.view 两个显示字段，
// 走 saveConfig 落盘并重建双盘运行副本（下一轮持仓读取即用新口径）。不碰其它配置字段，
// 避免整份表单提交覆盖用户正在编辑的内容。纯显示层，不影响风控/预算/下单。
export function setViewOptions(body) {
  const c = structuredClone(readConfig());
  const v = { ...(c.view || {}) };
  if (body && typeof body.showProgramPositions === 'boolean') v.showProgramPositions = body.showProgramPositions;
  if (body && typeof body.showManualPositions === 'boolean') v.showManualPositions = body.showManualPositions;
  delete v.manualCountsAsProgram;  // 2026-12-04 删除的旧开关：读配置时顺手清掉残留
  c.view = v;
  saveConfig(c);
  return { ok: true, view: v };
}

// 策略库 + 档位（界面「点选」数据源）。全部来自 engine/strategies.js，
// 界面与文档共用同一份数据，避免两边参数写不一致。
function strategyCatalog() {
  const config = readConfig();
  return {
    tiers: TIERS.map((t) => {
      const rp = riskPreset(t.id) || {};
      return {
        id: t.id,
        name: t.name,
        desc: t.desc,
        positionPct: rp.positionPct,
        leverage: rp.leverage,
        stopLossPct: rp.stopLossPct,
        takeProfitPct: rp.takeProfitPct,
        partialTakePct: rp.partialTakePct,
        partialTakePct2: rp.partialTakePct2,
        partialTakeFrac: rp.partialTakeFrac,
        slAtrMult: rp.slAtrMult,
        slAtrMinPct: rp.slAtrMinPct,
        slAtrMaxPct: rp.slAtrMaxPct,
        riskPerTradePct: rp.riskPerTradePct,
        maxDrawdownPct: rp.maxDrawdownPct,
        maxOrdersPerMinute: rp.maxOrdersPerMinute,
        circuitBreaker: rp.circuitBreaker,
      };
    }),
    strategies: STRATEGIES.map((s) => ({
      id: s.id,
      name: s.name,
      family: s.family,
      status: s.status || 'active',
      market: s.market,
      logic: s.logic,
      indicators: s.indicators,
      tiers: s.tiers,
    })),
    matrix: strategyMatrix(),
    current: {
      strategyId: strategyById(config.strategy?.strategyId) ? config.strategy.strategyId : null,
      tier: TIER_IDS.includes(normalizeTierId(config.strategy?.tier)) ? normalizeTierId(config.strategy.tier) : null,
      bar: config.strategy?.bar || '1H',
    },
    riskKeys: [...REQUIRED_RISK_KEYS],
    currentRisk: config.risk,
  };
}

// 选一个策略+档位，并把该档位的风控边界写进 config.risk（仍可手动微调）。
// 关键：这只改 strategy/risk 两段，不动范围、不动开关、不动 mode —— 选完仍然不会下单。
function applyPreset(body) {
  const strategyId = String(body?.strategyId || '');
  const tier = normalizeTierId(String(body?.tier || ''));
  const chosen = strategyById(strategyId);
  if (!chosen) throw new Error(`未知策略：${strategyId}（可选 ${STRATEGIES.map((s) => s.id).join(' / ')}）`);
  if (chosen.status === 'disabled') throw new Error(`策略已停用（2026-12-25 回溯评估）：${chosen.name}（${strategyId}），请改选其他策略`);
  if (!TIER_IDS.includes(tier)) throw new Error(`未知档位：${tier}（可选 ${TIER_IDS.join(' / ')}）`);

  const c = structuredClone(readConfig());
  const dflt = defaultConfig().strategy;
  c.strategy = { ...(c.strategy || {}), strategyId, tier };

  // 说明性字段（signalSource / openCondition / closeCondition / positionSizing）现在由
  // 策略库定义，不再是待用户手填的项。旧配置里如果还留着 [待补充] 文案，就换成当前默认说明；
  // 用户自己改过的内容一律保留。
  for (const k of ['signalSource', 'openCondition', 'closeCondition', 'positionSizing']) {
    if (isPending(c.strategy[k])) c.strategy[k] = dflt[k];
  }

  const preset = riskPreset(tier);

  // 允许手动微调：body.risk 里给出的数值字段覆盖预设（只接受预设里的键，且必须是数字/布尔）。
  const overrides = {};
  const given = body?.risk && typeof body.risk === 'object' ? body.risk : {};
  for (const k of REQUIRED_RISK_KEYS) {
    if (!(k in given)) continue;
    const v = given[k];
    if (k === 'circuitBreaker') {
      if (typeof v === 'boolean') overrides[k] = v;
      continue;
    }
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) overrides[k] = n;
  }

  c.risk = { ...(c.risk || {}), ...preset, ...overrides };
  saveConfig(c);
  return {
    ok: true,
    strategyId,
    tier,
    risk: c.risk,
    note: derivedRiskNote(tier),
    preview: strategyPreview(strategyId, tier),
  };
}

function doctor() {
  const config = readConfig();
  const { t, b } = cachedDoctorCli(config);
  const out = {
    cliOk: t.ok,
    last: t.ok ? extractNumber(t.data) : null,
    tickerError: t.ok ? null : redact(t.error),
    authOk: b.ok,
    authError: b.ok ? null : redact(b.error),
    mode: config.mode,
    modeConsistency: modeConsistency(config),
  };
  // 鉴权失败时顺手给分类诊断（不自动改任何东西，只报告）
  if (!b.ok) {
    const diag = classifyAuthError(b);
    out.authDiag = {
      category: diag.category,
      code: diag.code,
      title: diag.title,
      cause: diag.cause,
      hint: diag.hint,
      actions: diag.actions,
      autoFixable: diag.autoFixable,
      detail: redact(diag.detail),
    };
  }
  return out;
}

// ---------- 私有鉴权失败：自动诊断 / 自动修复 ----------
// 只读诊断：发一次私有请求，失败则分类 + 从本地 config.toml 读「key 属于哪个环境」（不读凭据）。
function authDiagnose() {
  const config = readConfig();
  const report = diagnoseAuth(config); // 不传 persist：诊断本身绝不写盘
  return {
    ...report,
    detail: report.detail ? redact(report.detail) : null,
    retried: report.retried
      ? { ...report.retried, error: report.retried.error ? redact(report.retried.error) : null }
      : null,
    consistency: modeConsistency(config),
  };
}

// 自动修复：只允许修「mode 与 API Key 环境不一致」这一种。
// 纯本地判定 + 官方 CLI 验证；改完立刻重诊，仍失败就把新的失败原因一并返回。
function authFix(body) {
  const config = readConfig();
  const diag = classifyAuthError(
    body?.error || account.balance(config),
  );
  const fix = authAutoFix(config, diag);
  if (!fix.changed) {
    return { ok: false, changed: false, note: fix.note, category: diag.category, title: diag.title };
  }
  const c = structuredClone(config);
  c[Object.keys(fix.patch)[0]] = fix.patch[Object.keys(fix.patch)[0]];
  saveConfig(c);
  const after = diagnoseAuth(readConfig());
  return {
    ok: after.ok,
    changed: true,
    prevMode: fix.prevMode,
    nextMode: fix.nextMode,
    note: fix.note,
    after: {
      ok: after.ok,
      category: after.category || null,
      title: after.title || null,
      cause: after.cause || null,
      hint: after.hint || null,
      message: after.message,
      detail: after.detail ? redact(after.detail) : null,
    },
  };
}

// 只读文件尾部若干字节，避免把整个 events.jsonl 读进内存。
// 事件文件会一直长（每轮盯盘都写），全量 readFileSync 会让面板内存随文件线性增长，
// 最终被 OOM 杀掉——表现就是设置页里 iframe 打不开、只剩一块黑底。
function readTailLines(p, limit) {
  // 一行事件约 200~600 字节，留 4KB/行余量，够拿到 limit 条完整行。
  const want = Math.max(64 * 1024, limit * 4096);
  const CHUNK = 64 * 1024;
  let fd;
  try {
    fd = openSync(p, 'r');
    const size = fstatSync(fd).size;
    if (!size) return [];
    // 最多往回读 want 字节；文件比 want 小就从头读。
    let start = Math.max(0, size - want);
    const chunks = [];
    let pos = start;
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, pos);
      if (n <= 0) break;
      chunks.push(buf.subarray(0, n));
      pos += n;
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let lines = text.split('\n');
    // 从中间截断时第一行大概率是半行，丢掉。
    if (start > 0 && lines.length) lines = lines.slice(1);
    return lines.filter((l) => l.trim()).slice(-limit);
  } catch (_) {
    return [];
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch (_) {} }
  }
}

// 事件流水合并实盘 + 模拟盘两盘日志文件，按时间倒序，每条标注盘别。
// 历史原因：面板过去读单文件 data/events.jsonl，而两盘交易循环各写
// data/events-<profile>.jsonl，导致面板一直显示旧内容、看不到真实成交。
function tailEvents(limit) {
  const out = [];
  for (const pid of ['live', 'demo']) {
    const p = resolve(`./data/events-${pid}.jsonl`);
    if (!existsSync(p)) continue;
    for (const l of readTailLines(p, limit)) {
      try { out.push({ ...JSON.parse(l), mode: pid }); }
      catch { out.push({ type: 'parse_error', mode: pid, raw: redact(l.slice(0, 200)) }); }
    }
  }
  return mergeEventsByTime(out, limit);
}

function state() {
  const config = readConfig();
  const ai = aiOf(config);
  // 安全内核熔断状态（两盘各一份）：前端据此显示红色告警胶囊，
  // 并阻止在熔断未解除时启动交易盘（后端也已 fail-closed，前端只做提示）。
  const safetyView = {};
  for (const pid of ['live', 'demo']) {
    try {
      const run = buildRunConfig(pid);
      const cfg = run.ok ? run.config : config;
      const tripped = safetyIsTripped(cfg);
      safetyView[pid] = { tripped, marker: tripped ? readTripMarker(cfg) : null };
    } catch (e) {
      safetyView[pid] = { tripped: null, error: e.message };
    }
  }
  return {
    version: VERSION,
    configFile: CONFIG_FILE,
    profilesFile: PROFILES_FILE,
    safety: safetyView,
    // 实盘/模拟盘两份配置摘要：当前生效的是哪一份、另一份长什么样。
    profiles: profilesView(),
    config,
    // 外部 AI 否决门当前状态（不含 apiKey 明文，也不含判定缓存，缓存走 /api/ai）。
    ai: {
      enabled: ai.enabled,
      endpoint: ai.endpoint,
      model: ai.model,
      hasApiKey: Boolean(ai.apiKey),
      failMode: ai.failMode,
      cooldownMs: ai.cooldownMs,
      timeoutMs: ai.timeoutMs,
    },
    // 行情刷新间隔（毫秒）：界面定时器、悬浮窗、ticker 缓存共用这一个值。
    // 前端不能自己写死间隔，否则改配置后界面不会跟着变。
    refreshMs: refreshMsOf(config),
    refreshMinMs: REFRESH_MIN_MS,
    refreshDefaultMs: REFRESH_DEFAULT_MS,
    ...pfView(preflight(config)),
    // 循环状态：watch 一个 + 实盘/模拟盘两个交易循环。
    // trade 字段 = 「当前生效盘」是否在跑（兼容老前端）；tradeLive/tradeDemo 分别是两边。
    loops: {
      watch: loopAlive('watch'),
      trade: loopAlive('trade:' + (activeProfileId(config) === 'live' ? 'live' : 'demo')),
      tradeLive: loopAlive('trade:live'),
      tradeDemo: loopAlive('trade:demo'),
    },
    // 实际在跑的盘（与「当前生效」分开呈现，避免两者混为一谈）
    running: {
      live: loopAlive('trade:live'),
      demo: loopAlive('trade:demo'),
      both: loopAlive('trade:live') && loopAlive('trade:demo'),
      none: !loopAlive('trade:live') && !loopAlive('trade:demo'),
    },
    loopLog: {
      watch: loopLog.watch.slice(-30),
      trade: loopLog['trade:' + (activeProfileId(config) === 'live' ? 'live' : 'demo')].slice(-30),
      tradeLive: loopLog['trade:live'].slice(-30),
      tradeDemo: loopLog['trade:demo'].slice(-30),
    },
    float: floatStatus(),
  };
}

const TRADE_PREFIXES = ['$.mode', '$.account', '$.scope', '$.strategy', '$.risk'];

function checklist() {
  const c = structuredClone(readConfig());
  c.mode = 'live';
  c.engine = { ...(c.engine || {}), enabled: true, dryRun: false };
  const pf = preflight(c);
  const r = c.risk || {};
  const tradePending = pf.pending.filter((p) =>
    TRADE_PREFIXES.some((pre) => p.path === pre || p.path.startsWith(pre + '.')));
  const ex = inspectInstruments(c).excluded;

  // 策略与风控现在由「策略库 + 档位」驱动：判断依据是有没有选中、参数是否数值。
  const sid = c.strategy?.strategyId;
  const tier = normalizeTierId(c.strategy?.tier);
  const strategyOk = !!strategyById(sid) && TIER_IDS.includes(tier);
  const riskOk = REQUIRED_RISK_KEYS.every((k) => typeof r[k] === 'number' || typeof r[k] === 'boolean');
  const pendingRisk = REQUIRED_RISK_KEYS.filter((k) => typeof r[k] !== 'number' && typeof r[k] !== 'boolean');
  const acct = { ...accountBound(c), uid: String(c.account?.uid || '').trim() };
  // 程序可支配总金额（engine.budgetUsd）：没设就不允许自动买卖（fail-closed）
  const bud = budgetOf(c);

  const items = [
    { label: '模式设为实盘 live', ok: c.mode === 'live' },
    { label: `交易范围（${scopeAllowedInstTypes(c).join('/')}，含机器人类型），无越界标的`, ok: ex.length === 0 },
    { label: `交易目标 ≥ 1（scope.sectors ∪ 盯盘里的交易范围标的）`, ok: pf.tradeTargets.length > 0 },
    { label: strategyOk ? `已选策略：${strategyById(sid).name} · ${tierById(tier).name}` : '已选策略 + 档位（9 选 1 × 3 选 1）', ok: strategyOk },
    { label: riskOk ? `风控 ${REQUIRED_RISK_KEYS.length} 项均为数值（已由档位自动填充）` : `风控仍有 ${pendingRisk.length} 项未填：${pendingRisk.join(', ')}`, ok: riskOk },
    { label: acct.bound ? `账户已绑定 UID ${acct.uid}（已由官方 CLI 校验）` : '账户已绑定 UID（填 UID 后点「绑定并校验」）', ok: acct.bound },
    { label: '范围/策略/风控/账户的 [待补充] 全部清除', ok: tradePending.length === 0 },
    { label: '运行模式为「实盘」（enabled=true 且 dryRun=false）', ok: true },
    {
      label: bud.ok
        ? `程序可支配总金额 ${bud.budget} USDT（自动买卖最多用这么多）`
        : '程序可支配总金额已填（engine.budgetUsd：自动买卖最多用这么多钱）',
      ok: bud.ok,
    },
  ];
  return { ready: pf.canTrade && bud.ok, blockers: pf.blockers, items };
}

// ---------- 账户绑定（UID）----------
// 用户只填 OKX 账户 UID；这里调官方 `okx account config` 读回真实 uid 比对，
// 一致才写盘（回填 perm/mainUid/label 与 permissions 说明），不一致一字不改。
function accountStatus(profileId) {
  let config = readConfig();
  let profile = activeProfileId(config);
  if (profileId && PROFILE_IDS.includes(String(profileId))) {
    profile = String(profileId);
    const p = readProfilesSafe();
    if (p[profile] && typeof p[profile] === 'object') config = normalizeProfileConfig(profile, p[profile]);
  }
  const a = config.account || {};
  const claimed = String(a.uid ?? '').trim();
  const bound = accountBound(config);
  const live = cachedIdentity(config);
  return {
    profile,
    profileLabel: PROFILE_LABELS[profile],
    claimedUid: claimed,
    verifiedAt: a.verifiedAt || '',
    permissions: a.permissions || '',
    bound: bound.bound,
    uidOk: bound.uidOk,
    verified: bound.verified,
    live: live.ok
      ? {
        ok: true,
        ...live.identity,
        permissions: permissionsSummary(live.identity),
        match: claimed ? String(live.identity.uid) === claimed : null,
      }
      : { ok: false, error: live.error },
  };
}

function bindAccount(body) {
  // 实盘与模拟盘共用一套设置：一次填 UID，分别用 live / demo 配置校验同一账户，
  // 两盘都匹配才同时写入两份 profile；任一份失败整体拒绝，不写任何配置。
  // 保留旧接口兼容：body.profile 传入时仍只绑定该盘（界面不再使用）。
  const want = String(body?.uid ?? '').trim();
  const wantProfile = String(body?.profile ?? body?.mode ?? '').trim();
  if (wantProfile) {
    const id = PROFILE_IDS.includes(wantProfile) ? wantProfile : null;
    if (!id) return { ok: false, error: `未知运行模式：${wantProfile}` };
    const p = readProfilesSafe();
    const src = p[id];
    if (!src || typeof src !== 'object') return { ok: false, error: `没有 ${PROFILE_LABELS[id]} 这份配置` };
    const config = normalizeProfileConfig(id, src);
    const r = verifyBinding(config, want);
    if (!r.ok) return { ok: false, error: r.error, actualUid: r.actualUid || null };
    const c = structuredClone(config);
    c.account = withBinding(c.account, r.identity, r.permissions);
    p[id] = normalizeProfileConfig(id, c);
    writeProfiles(PROFILES_FILE, p);
    const cur = readConfig();
    if (activeProfileId(cur) === id) {
      mkdirSync(dirname(CONFIG_FILE), { recursive: true });
      writeFileSync(CONFIG_FILE, JSON.stringify(p[id], null, 2) + '\n', 'utf8');
    }
    refreshRunConfigs();
    const after = normalizeProfileConfig(id, readProfilesSafe()[id]);
    const pf = preflight(after);
    return {
      ok: true,
      message: `已绑定${PROFILE_LABELS[id]}账户 ${r.identity.uid}${r.identity.mainUid === r.identity.uid ? '（主账户）' : `（子账户，主账户 ${r.identity.mainUid}）`}`,
      profile: id,
      account: after.account,
      profiles: profilesView(),
      pf: pfView(pf),
    };
  }

  const p = readProfilesSafe();
  const cur = readConfig();
  const active = activeProfileId(cur);
  const results = {};
  for (const id of PROFILE_IDS) {
    const src = p[id];
    if (!src || typeof src !== 'object') return { ok: false, error: `没有 ${PROFILE_LABELS[id]} 这份配置` };
    const cfg = normalizeProfileConfig(id, src);
    const r = verifyBinding(cfg, want);
    if (!r.ok) {
      return {
        ok: false,
        error: `${PROFILE_LABELS[id]}账户绑定校验失败：${r.error}`,
        actualUid: r.actualUid || null,
      };
    }
    results[id] = r;
  }
  // 校验通过：以当前配置为共享模板同步两盘，account 用各盘自己的校验结果。
  for (const id of PROFILE_IDS) {
    const r = results[id];
    const c = structuredClone(cur);
    c.mode = id;
    c.profile = id;
    c.account = withBinding(c.account, r.identity, r.permissions);
    p[id] = normalizeProfileConfig(id, c);
  }
  writeProfiles(PROFILES_FILE, p);
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(p[active], null, 2) + '\n', 'utf8');
  refreshRunConfigs();
  const liveR = results.live;
  const after = p[active];
  return {
    ok: true,
    message: `已绑定实盘与模拟盘账户 ${liveR.identity.uid}${liveR.identity.mainUid === liveR.identity.uid ? '（主账户）' : `（子账户，主账户 ${liveR.identity.mainUid}）`}`,
    profile: 'shared',
    account: after.account,
    profiles: profilesView(),
    pf: pfView(preflight(after)),
  };
}

// ---------- 写入 ----------

function findSecretKeys(o, path = '', out = []) {
  if (!o || typeof o !== 'object') return out;
  for (const [k, v] of Object.entries(o)) {
    const fullPath = path + k;
    // ai.apiKey 是外部 AI 否决门服务的 key（engine/config.js:253 设计上「仅存本地
    // config.json（0600），不随包分发」），不是 OKX 交易凭据，允许有值。
    // 其余任何位置的 apiKey 仍按凭据拦截。
    const isAiKey = ['ai.apiKey', '$.ai.apiKey', 'live.ai.apiKey', 'demo.ai.apiKey',
      '$.live.ai.apiKey', '$.demo.ai.apiKey'].includes(fullPath);
    if (['api_key', 'secret_key', 'passphrase', 'secretKey', 'apiSecret'].includes(k)
        || (k === 'apiKey' && !isAiKey)) {
      // 只看「有值的」：空字符串不算凭据。
      if (v != null && String(v).trim() !== '') out.push(fullPath);
    }
    if (v && typeof v === 'object') findSecretKeys(v, fullPath + '.', out);
  }
  return out;
}

function saveConfig(obj, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('配置必须是 JSON 对象');
  }
  const bad = findSecretKeys(obj);
  if (bad.length) {
    throw new Error('凭据不能写进 config.json（请在 ~/.okx/config.toml 配置）：' + bad.join(', '));
  }
  const cmd = obj?.engine?.cliCommand;
  if (cmd != null && String(cmd).includes(' ')) {
    throw new Error('engine.cliCommand 不能含空格（引擎 SAFE_ARG 会拒绝）');
  }
  // 交易范围硬约束：scope.sectors 里不允许出现非 SWAP/FUTURES 的条目。
  // 引擎层本就会排除它们（preflight 还会拦截），这里在写入前再挡一道，避免配置里留下越界脏数据。
  if (!opts.allowOutOfScope) {
    const { excluded } = inspectInstruments(obj);
    if (excluded.length) {
      const names = excluded.slice(0, 5).map((e) => `${e.instId}(${e.instType})`).join(', ');
      throw new Error(`交易范围仅限期货+合约（${ALLOWED_INST_TYPES.join('/')}），拒绝越界标的: ${names}${excluded.length > 5 ? ' …' : ''}`);
    }
  }
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  // 同步写回两份 profile（实盘/模拟盘共用一套设置，只保留各自的 mode/profile）。
  // opts.skipProfileSync 只在「正在切 profile」时用（避免把旧 profile 覆盖回去）。
  if (!opts.skipProfileSync) syncSharedProfiles(obj);
  // 热更新：重建双盘运行副本。所有走 saveConfig 的写路径（/api/config、关注/范围勾选、
  // 预设应用、账户绑定、鉴权修复）都统一在这里重建，交易循环每轮重读运行副本即生效。
  // skipProfileSync 表示「正在切 profile」，那种场景由 switchProfile 自己管理副本，不在这里重建。
  if (!opts.skipProfileSync) refreshRunConfigs();
}

// 配置界面内嵌在 harness 程序内（iframe 载入本机 UI 服务），不再弹独立窗口。


// 为某个 profile 生成「运行用」配置副本。
// 双盘并行时，每个循环必须读自己的配置副本 —— 不能都读 config.json
// （那是「当前生效」的那份，会被切换操作改写）。
// 副本里同时把台账/日志路径按 profile 分开，避免两边互相覆盖。
function buildRunConfig(profileId) {
  const profiles = readProfilesSafe();
  const base = profiles?.[profileId];
  if (!base) return { ok: false, error: `没有 ${profileId} 这份配置` };
  const cfg = JSON.parse(JSON.stringify(base));
  cfg.mode = profileId;
  cfg.profile = profileId;
  cfg.engine = { ...(cfg.engine || {}) };
  cfg.engine.enabled = true;
  // 台账/日志按 profile 分文件（双盘并行必需）
  cfg.engine.programLedger = `./data/program_positions-${profileId}.json`;
  cfg.engine.logPath = `./data/events-${profileId}.jsonl`;
  // 凭据绝不能落盘：跑配置里只允许有 profile 名，没有 apiKey 之类
  const bad = findSecretKeys(cfg);
  if (bad.length) return { ok: false, error: `配置含凭据，拒绝写入运行副本：${bad.join(', ')}` };
  try {
    mkdirSync(RUN_CONFIG_DIR, { recursive: true });
    const p = runConfigPath(profileId);
    // 原子写：先写临时文件再 rename，避免交易循环恰好在半写状态读到截断的 JSON。
    // 热更新后每个交易循环每轮都会重读这份文件，原子写是硬要求。
    const tmp = p + `.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    renameSync(tmp, p);
    return { ok: true, path: p, config: cfg };
  } catch (e) {
    return { ok: false, error: redact(e.message) };
  }
}

// 保存配置后重建实盘/模拟盘两份运行副本 —— 交易循环每轮重读运行副本，
// 这样「改输入框即生效」才能落到两个盘，而不是只在当前生效盘、甚至要重启才生效。
// 返回每份的重建结果，任一份失败都不阻断保存（config.json 已落盘，失败仅影响该盘热更新）。
function refreshRunConfigs() {
  const out = {};
  for (const id of PROFILE_IDS) {
    const r = buildRunConfig(id);
    out[id] = { ok: r.ok, error: r.ok ? null : r.error };
  }
  return out;
}

function startLoop(kind, body) {
  const valid = ['watch', 'trade', 'trade:live', 'trade:demo'];
  if (!valid.includes(kind)) return { ok: false, error: '未知循环类型' };
  if (loopAlive(kind)) return { ok: false, error: '循环已在运行' };

  // trade 系列的配置来源与落盘路径
  let cfgFile = CONFIG_FILE;
  let cfgForCheck = readConfig();
  if (kind !== 'watch') {
    const pid = profileOfLoop(kind);
    // 'trade' 别名：落到具体盘，避免 live/demo 两个键同时被同一个进程占用
    const slot = 'trade:' + pid;
    if (loopAlive(slot)) return { ok: false, error: `${pid === 'live' ? '实盘' : '模拟盘'}循环已在运行` };
    const run = buildRunConfig(pid);
    if (!run.ok) return { ok: false, error: run.error };
    cfgFile = run.path;
    cfgForCheck = run.config;

    const pf = preflight(cfgForCheck);
    if (!pf.canTrade) {
      return { ok: false, error: '自动买卖门禁未通过：\n' + pf.blockers.join('\n') };
    }
    // 程序可支配总金额没填 → 一分钱都不许自动用（fail-closed）
    const bud = budgetOf(cfgForCheck);
    if (!bud.ok) return { ok: false, error: bud.reason };
    if (body?.confirm !== true) {
      return { ok: false, error: '启动自动买卖循环需要显式确认' };
    }
  }

  // 命令必须按 kind 区分：watch 循环跑 cli.js watch（只刷新行情、绝不下单），
  // trade 系列才跑 cli.js trade。此前把 watch 也写成 trade，导致「自动盯盘」
  // 实际变成第二个交易进程，与主交易循环各算各的预算、有重复下单超预算风险。
  const cmd = kind === 'watch' ? 'watch' : 'trade';
  // --quiet：面板里的常驻循环不再打印整段启动横幅（策略/风控/范围/UID 那一大坨），
  // 只保留阻断原因与每轮 tick 摘要 —— 那些才是需要被看见的。CLI 手动运行时仍看完整信息。
  const child = spawn(process.execPath,
    [join(ROOT, 'engine', 'cli.js'), cmd, '--config', cfgFile, '--quiet'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const slot = kind === 'trade' ? 'trade:' + profileOfLoop(kind) : kind;
  loops[slot] = child;
  if (kind !== slot) loops[kind] = child;   // 别名键也指过去，便于旧前端判断
  loopState[slot] = { pid: child.pid, startedAt: beijingISO(), cfgFile, desired: true };
  saveLoopState();
  loopLog[slot] = [];
  const push = (s) => {
    for (const l of String(s).split('\n')) {
      if (l.trim()) {
        loopLog[slot].push(redact(l));
        if (loopLog[slot].length > 200) loopLog[slot].shift();
      }
    }
  };
  child.stdout?.on('data', push);
  child.stderr?.on('data', push);
  child.on('exit', (code) => {
    push(`[进程退出 code=${code}]`);
    // 竞态保护：stopLoop 发 SIGTERM 后旧进程可能几秒后才退出，
    // 若此时用户已经重新 start 了新的子进程，旧进程的 exit 会把新进程的 pid 清成 null
    // → 界面显示「未运行」而进程实际在跑（曾发生：重启循环后勾选框自动取消）。
    if (loops[slot] && loops[slot] !== child) {
      push('[旧进程退出，当前槽位已被新进程接管，忽略]');
      return;
    }
    loops[slot] = null;
    if (kind !== slot) loops[kind] = null;
    // 只清 pid、保留 desired：用户主动停止时 stopLoop 已把 desired 置 false；
    // 进程自己退出时 desired 仍为 true，重启面板后按用户意图恢复。
    loopState[slot] = { ...(loopState[slot] || {}), pid: null };
    saveLoopState();
  });
  child.on('error', (e) => {
    push(`[进程错误 ${redact(e.message)}]`);
    if (loops[slot] && loops[slot] !== child) return;
    loops[slot] = null;
    if (kind !== slot) loops[kind] = null;
    loopState[slot] = { ...(loopState[slot] || {}), pid: null };
    saveLoopState();
  });
  const align = kind === 'watch' ? { changed: false } : alignActiveToLoops();
  return { ok: true, pid: child.pid, kind: slot, profile: profileOfLoop(kind), activeAligned: align.changed === true };
}

function stopLoop(kind) {
  // 停 'trade' = 停当前生效的那个盘；停 'trade:live'/'trade:demo' = 停指定盘
  const slot = kind === 'trade' ? 'trade:' + profileOfLoop('trade') : kind;
  const c = loops[slot] || loops[kind];
  const rec = loopState[slot];
  // 面板重启后接管来的循环没有 child 句柄，只有落盘 pid —— 同样必须能停。
  const zombiePid = !c && rec && pidAlive(rec.pid) ? Number(rec.pid) : null;
  if (!c && !zombiePid) return { ok: false, error: '循环未运行' };
  try {
    if (c) c.kill('SIGTERM');
    else process.kill(zombiePid, 'SIGTERM');
  } catch { /* ignore */ }
  loops[slot] = null;
  if (kind !== slot) loops[kind] = null;
  // 保留记录、把 desired 置 false：这样重启面板不会再把用户刚停掉的循环拉起来。
  loopState[slot] = {
    pid: null,
    startedAt: rec?.startedAt || beijingISO(),
    cfgFile: rec?.cfgFile || '',
    desired: false,
  };
  saveLoopState();
  const align = kind === 'watch' ? { changed: false } : alignActiveToLoops();
  return { ok: true, kind: slot, activeAligned: align.changed === true };
}

// 让「当前生效」跟实际在跑的盘保持一致，避免配置页出现
// 「正在运行：模拟盘 / 当前生效：实盘」这种自相矛盾的显示。
// 规则：只有一个交易盘在跑 → 把 config.json 换成那一份（switchProfile）；
// 两个都在跑或都不在跑 → 不动（无从判断用户意图）。
function alignActiveToLoops() {
  const liveOn = !!loops['trade:live'];
  const demoOn = !!loops['trade:demo'];
  if (liveOn === demoOn) return { changed: false };
  const target = liveOn ? 'live' : 'demo';
  if (activeProfileId(readConfig()) === target) return { changed: false };
  try {
    const r = switchProfile(target);
    return r && r.ok ? { changed: true, active: target } : { changed: false };
  } catch (e) {
    return { changed: false, error: e.message };
  }
}

// ---------------- 悬浮窗（浏览器内浮层：跨平台、零系统依赖） ----------------
// 悬浮窗已改为 DSH 前端的浏览器内浮层（client.js 注册 shell.overlay），
// 不再 spawn pythonw 等系统进程，也不再依赖系统 Python / tkinter / ctypes。
// 这里只维护一个开关标记文件，状态源唯一；设置页按钮与浮层通过 /api/state 联动：
//   - data/float.on  存在 = 浮层开启（client.js 轮询到后渲染）
//   - data/float.off 存在 = 用户手动关过（历史兼容，守护逻辑已不再使用）
const FLOAT_ON_FILE = join(ROOT, 'data', 'float.on');
const FLOAT_OFF_FILE = join(ROOT, 'data', 'float.off');

function floatStatus() {
  return {
    running: existsSync(FLOAT_ON_FILE),
    mode: 'browser',            // 浏览器内浮层，无系统窗口、无独立进程
    pid: null,
    script: true,
    disabled: existsSync(FLOAT_OFF_FILE),
  };
}

function startFloat() {
  if (existsSync(FLOAT_ON_FILE)) {
    return { ok: true, note: '行情浮层已在 DSH 页面右上角显示', ...floatStatus() };
  }
  try {
    mkdirSync(dirname(FLOAT_ON_FILE), { recursive: true });
    writeFileSync(FLOAT_ON_FILE, '1', 'utf8');
  } catch (e) { return { ok: false, error: redact(e.message) }; }
  try { if (existsSync(FLOAT_OFF_FILE)) unlinkSync(FLOAT_OFF_FILE); } catch { /* ignore */ }
  return { ok: true, note: '已开启：行情浮层约 3 秒后出现在 DSH 页面右上角' };
}

function stopFloat() {
  try { if (existsSync(FLOAT_ON_FILE)) unlinkSync(FLOAT_ON_FILE); } catch { /* ignore */ }
  try { mkdirSync(dirname(FLOAT_OFF_FILE), { recursive: true }); writeFileSync(FLOAT_OFF_FILE, '1', 'utf8'); } catch { /* ignore */ }
  return { ok: true, note: '已关闭行情浮层' };
}

// ---------- HTTP ----------

const server = http.createServer(async (req, res) => {
  try {
    const origin = corsOrigin(req);
    applyCors(res, origin);
    if (req.method === 'OPTIONS') {
      if (origin) { res.writeHead(204); return res.end(); }
      return send(res, 403, { error: '跨站预检被拒绝（仅允许本机来源）' });
    }
    const u = new URL(req.url, `http://${HOST}:${PORT}`);
    const p = u.pathname;
    const q = u.searchParams;

    if (req.method === 'GET') {
      if (p === '/' || p === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(readFileSync(INDEX_HTML, 'utf8'));
      }
      if (p === '/api/health') {
        // 返回运行版本 + 文件版本，供宿主入口检测「代码已升级但进程还是旧的」：
        // 版本号在进程启动时固化（VERSION 常量），升级文件后老进程不会自己变。
        let fileVersion = VERSION;
        try {
          const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
          if (pkg && typeof pkg.version === 'string') fileVersion = pkg.version;
        } catch { /* 读不到文件版本时用运行版本，避免误判 */ }
        return send(res, 200, {
          ok: true, pid: process.pid, version: VERSION, fileVersion,
          tradeRunning: !!(loops['trade:live'] || loops['trade:demo']),
          tradeLive: !!loops['trade:live'],
          tradeDemo: !!loops['trade:demo'],
        });
      }
      if (p === '/api/state') return send(res, 200, state());
      if (p === '/api/prefs') return send(res, 200, readUiPrefs());
      if (p === '/api/float-feed') return send(res, 200, readFloatFeed());
      if (p === '/api/profiles') return send(res, 200, { ok: true, profiles: profilesView() });
      if (p === '/api/quotes') return send(res, 200, quotes());
      if (p === '/api/market') return send(res, 200, marketHome(readConfig()));
      if (p === '/api/available-instruments') {
        const instType = String(q.get('instType') || 'FUTURES').toUpperCase();
        if (!WATCHABLE_INST_TYPES.includes(instType)) {
          return send(res, 400, { ok: false, error: `不支持的类型 ${instType}` });
        }
        const cfg = readConfig();
        return send(res, 200, { ok: true, mode: cfg.mode, instType, rows: availableInstruments(cfg, instType) });
      }
      if (p === '/api/chart') {
        const instId = String(q.get('instId') || '').trim().toUpperCase();
        const bar = String(q.get('bar') || '1H').trim();
        if (!isValidInstId(instId)) return send(res, 400, { ok: false, error: 'instId 不合法' });
        if (!BAR_WHITELIST.includes(bar)) {
          return send(res, 400, { ok: false, error: `bar 只能取 ${BAR_WHITELIST.join(' / ')}` });
        }
        return send(res, 200, candlesFor(readConfig(), instId, bar));
      }
      if (p === '/api/events') {
        const n = Math.min(200, Math.max(1, Number(q.get('limit') || 60)));
        return send(res, 200, { events: tailEvents(n) });
      }
      if (p === '/api/doctor') return send(res, 200, doctor());
      if (p === '/api/checklist') return send(res, 200, checklist());
      if (p === '/api/symbols') return send(res, 200, symbolCatalog());
      if (p === '/api/strategy') return send(res, 200, strategyCatalog());
      if (p === '/api/regime') return send(res, 200, regime());
      if (p === '/api/account') return send(res, 200, accountStatus(q.get('profile') || ''));
      if (p === '/api/positions') return send(res, 200, cachedPositions(readConfig()));
      if (p === '/api/my-positions') {
        // 双盘合并：实盘 + 模拟盘各读自己的台账/快照，每条带 mode 供前端标注盘别。
        try {
          const d = dualProgramPositions();
          const merged = []
            .concat((d.live.positions || []).map((x) => ({ ...x, mode: 'live' })))
            .concat((d.demo.positions || []).map((x) => ({ ...x, mode: 'demo' })));
          // 手动仓：程序仓之外的交易所持仓，按盘带上，供前端「手动仓」区块显示。
          const manual = []
            .concat((d.live.manual || []).map((x) => ({ ...x, mode: 'live' })))
            .concat((d.demo.manual || []).map((x) => ({ ...x, mode: 'demo' })));
          const errs = [d.live.error, d.demo.error].filter(Boolean);
          return send(res, 200, { ok: errs.length === 0, positions: merged, manual, errors: errs });
        } catch (e) {
          return send(res, 400, { ok: false, error: e.message, positions: [] });
        }
      }
      if (p === '/api/positions/dual') {
        try {
          // 必须用「运行副本」读台账：data/run/<id>.json 才是按盘分开的台账/日志路径。
          // 直接读 config.json 会让两盘都指向同一个默认台账（都读不到各自的仓）。
          const readRunConfig = (id) => {
            try {
              const raw = readFileSync(runConfigPath(id), 'utf8');
              const cfg = JSON.parse(raw);
              cfg.mode = id;
              cfg.profile = id;
              cfg.engine = { ...(cfg.engine || {}) };
              if (!cfg.engine.programLedger) cfg.engine.programLedger = `./data/program_positions-${id}.json`;
              if (!cfg.engine.logPath) cfg.engine.logPath = `./data/events-${id}.jsonl`;
              return cfg;
            } catch {
              // 运行副本还没生成（该盘从没启动过）→ 用当前配置派生，但台账仍按盘分开
              const cfg = JSON.parse(JSON.stringify(readConfig()));
              cfg.mode = id;
              cfg.profile = id;
              cfg.engine = {
                ...(cfg.engine || {}),
                programLedger: `./data/program_positions-${id}.json`,
                logPath: `./data/events-${id}.jsonl`,
              };
              return cfg;
            }
          };
          const cfgLive = readRunConfig('live');
          const cfgDemo = readRunConfig('demo');
          // 每盘各自的只读快照（refresher 按盘起）：拿不到就退回共享快照
          const snapLive = readFreshSnapshot('live', SNAPSHOT_LIVE);
          const snapDemo = readFreshSnapshot('demo', SNAPSHOT_DEMO);
          const hasLive = Object.keys(snapLive || {}).length > 0;
          const hasDemo = Object.keys(snapDemo || {}).length > 0;
          const livePos = programPositions(cfgLive, hasLive ? snapLive : readSnapshot());
          const demoPos = programPositions(cfgDemo, hasDemo ? snapDemo : readSnapshot());
          (livePos.positions || []).forEach((x) => { x.mode = 'live'; });
          (demoPos.positions || []).forEach((x) => { x.mode = 'demo'; });
          (livePos.manual || []).forEach((x) => { x.mode = 'live'; });
          (demoPos.manual || []).forEach((x) => { x.mode = 'demo'; });
          return send(res, 200, {
            ok: true,
            live: { ...livePos, loop: !!loops['trade:live'], ledger: cfgLive.engine.programLedger },
            demo: { ...demoPos, loop: !!loops['trade:demo'], ledger: cfgDemo.engine.programLedger },
          });
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/ai') {
        // 外部 AI 否决门的当前配置 + 判定缓存。apiKey 永不回显（只返回是否有值）。
        try {
          const c = readConfig();
          const a = aiOf(c);
          return send(res, 200, {
            ok: true,
            enabled: a.enabled,
            endpoint: a.endpoint,
            model: a.model,
            hasApiKey: Boolean(a.apiKey),
            failMode: a.failMode,
            cooldownMs: a.cooldownMs,
            timeoutMs: a.timeoutMs,
            cache: readAiCache(),
          });
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      return send(res, 404, { error: 'not found' });
    }

    if (req.method === 'POST') {
      if (req.headers[UI_HEADER] !== '1') {
        return send(res, 403, { error: '仅允许本界面调用（缺少同源标记 x-okx-ui）' });
      }
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); }
      catch (e) { return send(res, 400, { error: '请求体不是合法 JSON: ' + e.message }); }

      if (p === '/api/prefs') {
        try { return send(res, 200, { ok: true, prefs: saveUiPrefs(body) }); }
        catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }

      // 实盘 / 模拟盘 两份配置：查看摘要 + 切换生效的那一份。
      if (p === '/api/profiles') {
        try { return send(res, 200, { ok: true, profiles: profilesView() }); }
        catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/mode/switch') {
        try {
          const target = String(body?.profile || body?.mode || '').trim();
          const before = profilesView();
          if (before.active === target && !body?.force) {
            return send(res, 200, { ok: true, already: true, profile: target, profiles: profilesView() });
          }
          const r = switchProfile(target);
          return send(res, 200, { ...r, profiles: profilesView() });
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/profile/budget') {
        try {
          const r = setProfileBudget(body?.profile, body?.budgetUsd);
          return send(res, 200, r);
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/profile/engine') {
        try {
          return send(res, 200, setProfileEngine(body?.profile, body));
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/trade-sync') {
        try {
          return send(res, 200, setTradeSync(body?.enabled === true));
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/ai/test') {
        // AI 设置卡「测试连通性」按钮：按当前已保存的 AI 配置发一次极小真实请求（不写判定缓存、不发事件）。
        try {
          const r = await testAiConnection(readConfig());
          return send(res, 200, r);
        } catch (e) { return send(res, 400, { ok: false, error: String(e.message || e) }); }
      }

      if (p === '/api/config') {
        try {
          const before = readConfig();
          saveConfig(body.config);
          const after = readConfig();
          // 改风控止盈止损后，把新价位同步到已有仓位的交易所挂单上。
          // 只有这两个值真的变了才同步，避免每次保存都白打一堆 CLI。
          const riskChanged =
            Number(before?.risk?.stopLossPct) !== Number(after?.risk?.stopLossPct) ||
            Number(before?.risk?.takeProfitPct) !== Number(after?.risk?.takeProfitPct);
          let sync = null;
          if (riskChanged) {
            try { sync = syncRiskToPositions(after); }
            catch (e) { sync = { ok: false, error: String(e.message || e) }; }
          }
          // 注：saveConfig 内部已统一重建双盘运行副本（热更新，下一轮即生效，无需重启）。
          return send(res, 200, { ok: true, pf: pfView(preflight(after)), riskChanged, sync });
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/symbol/add' || p === '/api/symbol/remove') {
        try {
          const r = p.endsWith('/add') ? addSymbol(body) : removeSymbol(body);
          return send(res, 200, r);
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/scope/toggle') {
        try { return send(res, 200, setScopeItem(body)); }
        catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/scope/types') {
        try { return send(res, 200, setScopeTypes(body)); }
        catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/view-options') {
        try { return send(res, 200, setViewOptions(body)); }
        catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/watch/toggle') {
        try { return send(res, 200, setWatchItem(body)); }
        catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/watch-once') {
        const s = watchOnce(readConfig(), new Map());
        return send(res, 200, { ok: true, summary: s });
      }
      if (p === '/api/trade-once') {
        const config = readConfig();
        const pf = preflight(config);
        if (pf.canTrade && body.confirm !== true) {
          return send(res, 400, { ok: false, error: '门禁已开启，本轮会真实下单，需要显式确认' });
        }
        const s = tradeOnce(config);
        return send(res, 200, {
          ok: true, summary: s,
          note: pf.canTrade ? '' : '门禁未开：只记录 order_intent，未真实下单',
        });
      }
      if (p === '/api/preset') {
        try {
          return send(res, 200, applyPreset(body));
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/account/bind') {
        try {
          const r = bindAccount(body);
          return send(res, r.ok ? 200 : 400, r);
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/auth/diagnose') {
        try { return send(res, 200, authDiagnose()); }
        catch (e) { return send(res, 500, { ok: false, error: redact(e.message) }); }
      }
      if (p === '/api/auth/fix') {
        try {
          const r = authFix(body);
          return send(res, r.ok ? 200 : 400, r);
        } catch (e) { return send(res, 400, { ok: false, error: redact(e.message) }); }
      }
      if (p === '/api/position/close') {
        try {
          // 双盘：按 body.mode 选对应盘的运行副本（默认当前生效盘），绝不用错账号平仓。
          const wantMode = String(body?.mode || '').toLowerCase();
          const cfg = (wantMode === 'live' || wantMode === 'demo') ? runConfigOf(wantMode) : readConfig();
          const r = closeMyPosition(cfg, body);
          return send(res, r.ok ? 200 : 400, r);
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/position/manual-close') {
        try {
          // 双盘：按 body.mode 选对应盘的运行副本，绝不用错账号平仓。
          const wantMode = String(body?.mode || '').toLowerCase();
          const cfg = (wantMode === 'live' || wantMode === 'demo') ? runConfigOf(wantMode) : readConfig();
          const r = closeManualPosition(cfg, body);
          return send(res, r.ok ? 200 : 400, r);
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/order/manual') {
        try {
          const r = manualOrder(readConfig(), body);
          return send(res, r.ok ? 200 : 400, r);
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/loop/start') {
        // 安全熔断未解除 → 拒绝启动交易盘（fail-closed，防止绕过熔断标记手动下单）。
        if (String(body.kind || '').startsWith('trade')) {
          const pid = profileOfLoop(body.kind);
          if (pid) {
            try {
              const run = buildRunConfig(pid);
              const cfg = run.ok ? run.config : readConfig();
              if (safetyIsTripped(cfg)) {
                return send(res, 400, {
                  ok: false,
                  error: `交易盘 ${pid} 存在未解除的安全熔断标记，禁止启动。请先人工检查原因，再调用解除熔断。`,
                  safetyTripped: true,
                });
              }
            } catch (e) {
              return send(res, 400, { ok: false, error: `安全检查失败，拒绝启动: ${e.message}`, safetyCheckError: true });
            }
          }
        }
        const r = startLoop(body.kind, body);
        return send(res, r.ok ? 200 : 400, r);
      }
      if (p === '/api/safety/status') {
        const out = {};
        for (const pid of ['live', 'demo']) {
          try {
            const run = buildRunConfig(pid);
            const cfg = run.ok ? run.config : readConfig();
            out[pid] = safetyIsTripped(cfg) ? { tripped: true, marker: readTripMarker(cfg) } : { tripped: false, marker: null };
          } catch (e) {
            out[pid] = { tripped: null, error: e.message };
          }
        }
        return send(res, 200, { ok: true, safety: out });
      }
      if (p === '/api/safety/resume') {
        // 人工确认后解除熔断标记；解除后需重新启动交易循环（不自动拉起）。
        const pid = String(body?.mode || '').toLowerCase();
        if (pid !== 'live' && pid !== 'demo') return send(res, 400, { ok: false, error: 'mode 必须是 live 或 demo' });
        if (body?.confirm !== true) return send(res, 400, { ok: false, error: '解除熔断需要显式确认（confirm:true）' });
        try {
          const run = buildRunConfig(pid);
          const cfg = run.ok ? run.config : readConfig();
          const r = setTripMarker(cfg, false);
          emit(cfg, 'safety_resumed', { mode: pid, by: 'manual' });
          return send(res, r.ok ? 200 : 400, { ok: r.ok, mode: pid, error: r.error });
        } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      }
      if (p === '/api/loop/stop') {
        const r = stopLoop(body.kind);
        return send(res, r.ok ? 200 : 400, r);
      }
      if (p === '/api/float/start') {
        const r = startFloat();
        return send(res, r.ok ? 200 : 400, r);
      }
      if (p === '/api/float/stop') {
        const r = stopFloat();
        return send(res, r.ok ? 200 : 400, r);
      }
      return send(res, 404, { error: 'not found' });
    }

    return send(res, 405, { error: 'method not allowed' });
  } catch (e) {
    return send(res, 500, { error: redact(e.stack || String(e)).slice(0, 900) });
  }
});

server.on('error', (e) => {
  console.error(`[okx-ui] 启动失败: ${e.message}`);
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log(`[okx-ui] 设置界面已启动: http://${HOST}:${PORT}`);
  console.log(`[okx-ui] 配置文件: ${CONFIG_FILE}`);
  console.log('[okx-ui] 仅监听本机；Ctrl+C 停止。');
  reconcileLoopsOnBoot();
  autoStartLoops();
  startDataRefresher();
  startProfileRefreshers();
  startPriceRefresher();
  startFloatFeed();
});

// 双盘只读快照：实盘 / 模拟盘 各起一个 refresher，各写各的快照文件。
// 没有运行副本（data/run/<id>.json）就先生成一份，保证两盘持仓都能被读到。
const profileRefreshers = new Map();   // id -> { proc, timer }
function startProfileRefreshers() {
  for (const id of ['live', 'demo']) startProfileRefresher(id);
}
function startProfileRefresher(id) {
  try {
    if (!existsSync(runConfigPath(id))) {
      const b = buildRunConfig(id);
      if (!b.ok) { setTimeout(() => startProfileRefresher(id), 5000); return; }
    }
    const out = id === 'live' ? SNAPSHOT_LIVE : SNAPSHOT_DEMO;
    const intervalMs = Math.max(3000, Math.min(8000, refreshMsOf(readConfig())));
    const proc = spawn(process.execPath, [REFRESHER_SCRIPT, runConfigPath(id), out, String(intervalMs)], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    });
    proc.unref();
    profileRefreshers.set(id, { proc, timer: null });
    console.log(`[okx-ui] ${id} 只读快照进程已启动 pid=${proc.pid} → ${out}`);
    proc.on('exit', () => {
      const slot = profileRefreshers.get(id);
      if (slot) slot.proc = null;
      const t = setTimeout(() => startProfileRefresher(id), 3000);
      if (slot) slot.timer = t;
    });
  } catch (e) {
    console.error(`[okx-ui] ${id} 快照进程启动失败: ${redact(e.message)}`);
    setTimeout(() => startProfileRefresher(id), 5000);
  }
}
function stopProfileRefreshers() {
  for (const { proc, timer } of profileRefreshers.values()) {
    if (timer) { try { clearTimeout(timer); } catch { /* ignore */ } }
    if (proc) { try { proc.kill(); } catch { /* ignore */ } }
  }
  profileRefreshers.clear();
}

// 启动独立只读数据刷新子进程：把 ticker/持仓/成交/OCO/余额 全部拉好写快照文件，
// 主进程只读文件、永不 spawnSync → 浮层与设置页请求一律 <3s。
// 子进程挂了会自动重启（每 3 秒检查一次），保证快照持续更新。
let refresherProc = null;
function startDataRefresher() {
  try {
    const intervalMs = Math.max(3000, Math.min(8000, refreshMsOf(readConfig())));
    refresherProc = spawn(process.execPath, [REFRESHER_SCRIPT, CONFIG_FILE, SNAPSHOT_FILE, String(intervalMs)], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    });
    refresherProc.unref();
    console.log(`[okx-ui] 只读数据刷新进程已启动 pid=${refresherProc.pid}（周期 ${intervalMs}ms）`);
    refresherProc.on('exit', () => {
      refresherProc = null;
      setTimeout(startDataRefresher, 3000);   // 崩了自动拉起
    });
  } catch (e) {
    console.error(`[okx-ui] 刷新进程启动失败: ${redact(e.message)}`);
    setTimeout(startDataRefresher, 5000);
  }
}

// 启动 WebSocket 实时行情进程：订阅关注币的 tickers 频道，毫秒级推送写价格快照。
// 相比 CLI 轮询（冷启动 1.4~3s、抖动大），WS 推送稳定实时，价格数字亚秒级更新。
let priceProc = null;
function startPriceRefresher() {
  try {
    priceProc = spawn(process.execPath, [PRICE_REFRESHER_SCRIPT, CONFIG_FILE, PRICE_SNAPSHOT_FILE], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    });
    priceProc.unref();
    console.log(`[okx-ui] WebSocket 实时行情进程已启动 pid=${priceProc.pid}`);
    priceProc.on('exit', () => {
      priceProc = null;
      setTimeout(startPriceRefresher, 3000);
    });
  } catch (e) {
    console.error(`[okx-ui] 价格进程启动失败: ${redact(e.message)}`);
    setTimeout(startPriceRefresher, 5000);
  }
}

// 启动悬浮窗播报子进程：拉即时新闻/多空比/资金费率/主动买卖量/K线/清算地图写 data/float_feed.json。
let feedProc = null;
function startFloatFeed() {
  try {
    feedProc = spawn(process.execPath, [FLOAT_FEED_SCRIPT, CONFIG_FILE, UI_PREFS_FILE, FLOAT_FEED_FILE, '15000'], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    });
    feedProc.unref();
    console.log(`[okx-ui] 悬浮窗播报进程已启动 pid=${feedProc.pid}`);
    feedProc.on('exit', () => {
      feedProc = null;
      setTimeout(startFloatFeed, 3000);
    });
  } catch (e) {
    console.error(`[okx-ui] 播报进程启动失败: ${redact(e.message)}`);
    setTimeout(startFloatFeed, 5000);
  }
}

// 插件一启动就自动跑：盯盘必开（只读，无风险）。
// 自动买卖循环默认仍要手动点「开始」——真钱下单不该在每次重启时静默发生。
// 想让买卖也随启动自动开：config.json 里设 engine.autoStartTrade = true（且门禁必须全绿）。
function autoStartLoops() {
  try {
    const cfg = readConfig();
    const pf = preflight(cfg);
    if (pf.watchList.length > 0) {
      const r = startLoop('watch');
      console.log(r.ok ? `[okx-ui] 自动盯盘已启动 pid=${r.pid}` : `[okx-ui] 自动盯盘未启动: ${r.error}`);
    } else {
      console.log('[okx-ui] 自动盯盘跳过：盯盘清单为空');
    }
    if (cfg.engine?.autoStartTrade === true) {
      const bud = budgetOf(cfg);
      if (pf.canTrade && bud.ok) {
        const r = startLoop('trade', { confirm: true });
        console.log(r.ok ? `[okx-ui] 自动买卖已启动 pid=${r.pid}` : `[okx-ui] 自动买卖未启动: ${r.error}`);
      } else if (!pf.canTrade) {
        console.log(`[okx-ui] 自动买卖未启动（门禁未通过）：${pf.blockers.join(' | ')}`);
      } else {
        console.log(`[okx-ui] 自动买卖未启动（${bud.reason}）`);
      }
    } else {
      console.log('[okx-ui] 自动买卖未自动启动（engine.autoStartTrade 未设为 true），请在「实盘」页手动开始');
    }
  } catch (e) {
    console.log(`[okx-ui] 自动运行启动失败: ${redact(e.message)}`);
  }
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  // 停掉交易/盯盘循环，避免残留进程继续下单。
  for (const k of Object.keys(loops)) {
    if (loops[k]) { try { loops[k].kill(); } catch { /* ignore */ } }
  }
  // 接管来的循环只有 pid：退出时一并结束，但**保留 desired**——
  // 用户勾选过就该在面板下次启动时自动恢复，这正是「重启后勾选消失」要修的。
  for (const [k, rec] of Object.entries(loopState)) {
    if (rec && pidAlive(rec.pid)) { try { process.kill(rec.pid, 'SIGTERM'); } catch { /* ignore */ } }
    loopState[k] = { pid: null, startedAt: rec?.startedAt || '', cfgFile: rec?.cfgFile || '', desired: rec?.desired === true };
  }
  saveLoopState();
  // 关键：data_refresher / ws_price 是 detached 子进程，父进程退出不会带走它们，
  // 必须显式 kill，否则变成孤儿继续抢写同一份快照（曾导致关注币时有时无）。
  if (refresherProc) { try { refresherProc.kill(); } catch { /* ignore */ } refresherProc = null; }
  try { stopProfileRefreshers(); } catch { /* ignore */ }
  if (priceProc) { try { priceProc.kill(); } catch { /* ignore */ } priceProc = null; }
  if (feedProc) { try { feedProc.kill(); } catch { /* ignore */ } feedProc = null; }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
