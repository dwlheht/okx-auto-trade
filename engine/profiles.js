// engine/profiles.js
// 实盘 / 模拟盘 两份配置分开保存。
//
// 为什么要分两份：
//   同一台机器上，实盘与模拟盘的配置天然不同 —— 账户 UID 不同、可交易标的不同
//   （OKX 沙盒不提供部分合约，例如 OKB-USDT-SWAP 在沙盒里不存在）、
//   预算与风控微调也可能不同。若共用一份 config.json，每次切模式都要手工
//   改 mode / dryRun / 交易范围 / 预算，很容易漏改，把实盘配置带进沙盒或反之。
//
// 机制：
//   config.profiles.json —— { live: {…}, demo: {…} }，各存一份完整配置。
//   config.json         —— 「当前生效」的运行时配置，引擎照旧读它（引擎零改动）。
//   切模式 = 把目标 profile 整份写入 config.json，并把 config.json 的 mode/dryRun
//   校正成该 profile 的语义（live ⇒ mode=live；demo ⇒ mode=demo）。
//   任何对 config.json 的保存（设置页、风控、勾选标的…）都会同步写回当前 profile，
//   所以两边的改动不会互相覆盖。
//
// mode 与 dryRun 是两件事，不要混为一谈：
//   mode      —— 走哪套交易所接口。'live' → 实盘域名真钱；'demo' → 沙盒域名假钱。
//   dryRun    —— 只记意图不真实下单。true = 纯演练，任何模式都不下单。
// 组合起来：
//   live + dryRun=false → 实盘真钱真实下单（最危险）
//   live + dryRun=true  → 实盘接口但只演练
//   demo + dryRun=false → 模拟盘真实下单（安全：沙盒里是假钱，但能真实观察
//                        持仓、成交、盈亏，这是「模拟盘跑一段看效果」想要的东西）
//   demo + dryRun=true  → 什么都不下单
// 所以 demo profile 的 dryRun 必须是 false —— 否则模拟盘永远跑不出数据。
//
// 凭据（api_key / secret_key / passphrase）永远不进这里，只在 ~/.okx/config.toml。

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { stripBom } from './config.js';

export const PROFILE_IDS = Object.freeze(['live', 'demo']);
export const PROFILE_LABELS = Object.freeze({ live: '实盘', demo: '模拟盘' });

// 凭据键：配置文件里出现即视为泄露（与 ui/server.js 的 findSecretKeys 同一套口径）。
const SECRET_KEY_RE = /^(api_?key|secret_?key|passphrase|password|passwd|token)$/i;

export function findSecretKeys(obj, path = '$', out = []) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const p = `${path}.${k}`;
    if (SECRET_KEY_RE.test(k)) {
      // ai.apiKey 是外部 AI 否决门服务的 key（engine/config.js:253 设计上「仅存
      // 本地 config.json（0600），不随包分发」），不是 OKX 交易凭据，允许有值。
      // 无论出现在 config.json($.ai.apiKey) 还是 profile($.live.ai.apiKey) 都豁免；
      // 其余任何位置匹配到凭据键名仍按泄露处理。
      if (p === '$.ai.apiKey' || /^(\$\.)?(live|demo)\.ai\.apiKey$/.test(p)) continue;
      // 只看「有值的」：空字符串不算凭据（ai.apiKey 默认就是空串）。
      if (v != null && String(v).trim() !== '') out.push(p);
      continue;
    }
    if (v && typeof v === 'object') findSecretKeys(v, p, out);
  }
  return out;
}

// profile 的语义校正：mode 必须与 profile id 一致。
//
// 注意 dryRun 这里不做「按 id 强推」：
//   mode=demo + dryRun=false 是合法且必要的组合 —— 模拟盘真实下单到沙盒，
//   才能观察持仓/成交/盈亏，这是「模拟盘跑一段看效果」的核心诉求。
//   dryRun=true 是用户主动选择的「只演练不下单」，两份 profile 都尊重它。
// 真正必须硬约束的是 mode：live profile 绝不能是 mode=demo（否则拿实盘密钥
// 打到沙盒、或反之），demo profile 也绝不能是 mode=live（否则模拟盘配置
// 误当实盘跑）。mode 错了是灾难性的，dryRun 只是保守程度。
export function normalizeProfileConfig(profileId, obj) {
  const raw = String(profileId);
  const known = PROFILE_IDS.includes(raw);
  // 未知 id 一律按「更安全」处理：mode 归 demo，绝不因为 id 写错就当成实盘。
  const id = known ? raw : 'demo';
  const c = { ...(obj && typeof obj === 'object' ? obj : {}) };
  c.mode = id;
  c.engine = { ...(c.engine || {}) };
  c.engine.enabled = true;
  // dryRun 沿用原值；只在「完全没这个字段」时给一个保守默认（true = 只演练）。
  if (c.engine.dryRun == null) c.engine.dryRun = true;
  c.engine.dryRun = c.engine.dryRun === true;
  // OKX CLI 的两件事必须配套（已实测）：
  //   --profile X  决定读 ~/.okx/config.toml 里 [profiles.X] 的哪把密钥
  //   --demo       决定请求带不带 x-simulated-trading:1（沙盒接口）
  // 实盘密钥配 --demo 会报 50101「APIKey does not match current environment」，
  // 沙盒密钥去掉 --demo 也一样 50101。所以这里把 profile 名与 id 绑死，
  // 免得「实盘那份配置」却读沙盒密钥、或反之。
  c.profile = id;
  // 双盘并行（实盘 + 模拟盘同时跑）时，两边必须各写各的台账和日志，
  // 否则会互相覆盖：实盘的单会记进模拟盘台账（反之亦然），
  // 预算占用与持仓统计全乱，日志也会混在一起没法排查。
  //
  // 但**不能无条件改路径** —— 升级后行为必须不变（老用户的台账还在原路径）。
  // 只有显式开启双盘（c.dualMode === true）时才按 profile 分文件。
  if (c.dualMode === true) {
    c.engine.programLedger = `./data/program_positions-${id}.json`;
    c.engine.logPath = `./data/events-${id}.jsonl`;
  }
  return c;
}

// 从一份「当前配置」拆出两个 profile。
// active 那份保留当前原样（只校正 mode）；另一份继承同一份内容，但 mode 归它自己。
export function splitIntoProfiles(current, active = 'live') {
  const act = PROFILE_IDS.includes(String(active)) ? String(active) : 'live';
  const live = normalizeProfileConfig('live', current);
  const demo = normalizeProfileConfig('demo', current);
  // 若当前是 live，demo 继承当前内容但 mode=demo；反之亦然。
  // 这样首次拆分不会丢配置。
  const out = { live, demo };
  if (act === 'live') out.demo = normalizeProfileConfig('demo', current);
  else out.live = normalizeProfileConfig('live', current);
  return out;
}

// 读 profiles 文件。文件不存在/坏了 → 返回 null（调用方决定是新建还是报错）。
export function readProfiles(file) {
  const p = resolve(file);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(stripBom(readFileSync(p, 'utf8')));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    for (const id of PROFILE_IDS) {
      const v = raw[id];
      if (v && typeof v === 'object' && !Array.isArray(v)) out[id] = v;
    }
    if (!out.live && !out.demo) return null;
    return out;
  } catch {
    return null;
  }
}

// 写 profiles 文件（原子：先写临时文件再 rename，避免半截文件）。
export function writeProfiles(file, profiles) {
  const p = resolve(file);
  const bad = findSecretKeys(profiles);
  if (bad.length) {
    throw new Error(`凭据不能写进 profiles 文件（请在 ~/.okx/config.toml 配置）：${bad.join(', ')}`);
  }
  const out = {};
  for (const id of PROFILE_IDS) {
    const v = profiles?.[id];
    if (v && typeof v === 'object') out[id] = v;
  }
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', 'utf8');
  // 同分区内 rename 是原子的：不会留下半截的 profiles 文件
  renameSync(tmp, p);
  return out;
}

// 当前生效的是哪个 profile：以 config.json 的 mode 为准（mode 缺失时按 dryRun 推断）。
// 只修改指定 profile 的预算，返回新的 profiles 对象（不改另一份）。
// 纯函数，便于单测「两份预算互不影响」。校验失败抛错。
export function setProfileBudgetValue(profiles, profileId, value) {
  const id = PROFILE_IDS.includes(String(profileId)) ? String(profileId) : null;
  if (!id) throw new Error(`未知运行模式：${profileId}`);
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error('请填一个大于 0 的金额（USDT）');
  const next = JSON.parse(JSON.stringify(profiles || {}));
  if (!next[id] || typeof next[id] !== 'object') throw new Error(`没有 ${PROFILE_LABELS[id]} 这份配置`);
  next[id].engine = { ...(next[id].engine || {}), budgetUsd: n };
  next[id] = normalizeProfileConfig(id, next[id]);
  return { profiles: next, profile: id, budgetUsd: n };
}

export function activeProfileId(config) {
  const m = String(config?.mode ?? '').trim().toLowerCase();
  if (PROFILE_IDS.includes(m)) return m;
  return config?.engine?.dryRun === false ? 'live' : 'demo';
}
