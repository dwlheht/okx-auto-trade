// engine/authfix.js
// 私有（需签名鉴权）接口失败时的自动诊断 + 自动修复/自动建议。
//
// 设计原则（安全边界，写在代码里）：
//   1) 绝不读、不打印、不修改任何凭据。~/.okx/config.toml 只读 demo / site 两个非敏感字段，
//      api_key / secret_key / passphrase 一律跳过，绝不进入本模块的返回值。
//   2) 只自动修「用真实事实纠正本地配置」这一类，即 mode 与 API Key 所属环境不一致：
//      官方 CLI 是唯一权威（key 属于哪个环境，CLI 最有发言权），配置跟着事实走。
//      自动修只改 config.mode 一个字段，且落事件、界面可见、可回滚（记录 prevMode）。
//   3) 改密码/换 key/加 IP 白名单/校时这类必须用户手动，本模块只给「可执行动作建议」。
//   4) 未知错误不猜原因，原样透传并标记 unknown。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { account } from './okx.js';
import { emit } from './events.js';

export const AUTH_CATEGORIES = Object.freeze({
  env_mismatch: 'API Key 与环境不匹配',
  passphrase_wrong: 'PASSPHRASE 不正确',
  header_encoding: '请求头含非 ASCII 字符（全角标点）',
  clock_skew: '请求时间戳超出允许窗口（本机时间偏差）',
  ip_not_whitelisted: 'IP 不在白名单',
  key_invalid: 'API Key 无效或已删除',
  permission_denied: 'API Key 权限不足',
  cli_missing: '官方 CLI 未安装或不在 PATH',
  network: '网络不可达或超时',
  unknown: '未识别的鉴权失败',
});

// 非敏感字段白名单：读 config.toml 时只取这些，凭据字段绝不进入结果。
const SAFE_TOML_KEYS = new Set(['demo', 'site', 'default_profile']);

// 只读解析 ~/.okx/config.toml 的「非敏感」结构：default_profile 与当前 profile 的 demo/site。
// 返回 { ok, profile, demo:boolean|null, site, file }；绝不返回 api_key/secret_key/passphrase。
export function readKeyEnvironment(file = join(homedir(), '.okx', 'config.toml')) {
  if (!existsSync(file)) return { ok: false, reason: 'config.toml 不存在', file };
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, reason: `config.toml 读取失败: ${e.message}`, file };
  }
  const lines = text.split(/\r?\n/);
  let section = '';
  let defaultProfile = '';
  const profiles = {};
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) { section = sec[1].trim(); continue; }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    if (val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
    if (section === '' && key === 'default_profile') { defaultProfile = val; continue; }
    const pm = section.match(/^profiles\.(.+)$/);
    if (pm && SAFE_TOML_KEYS.has(key)) {
      const name = pm[1];
      profiles[name] = profiles[name] || {};
      profiles[name][key] = val;
    }
  }
  const name = defaultProfile || Object.keys(profiles)[0] || '';
  const p = profiles[name] || {};
  const demo = p.demo == null ? null : /^true$/i.test(String(p.demo));
  return { ok: true, file, profile: name, demo, site: p.site || '', profiles: Object.keys(profiles) };
}

// 把一段错误文本/返回归一成分类。入参可以是：
//   - okx() 的失败结果 { error, code, stderr, status }
//   - 一个纯错误字符串
// 返回 { category, code, title, cause, hint, autoFixable, detail }
export function classifyAuthError(input) {
  const r = typeof input === 'string' ? { error: input } : (input || {});
  const raw = String(r.error || '');
  const stderr = String(r.stderr || '');
  const text = `${raw}\n${stderr}`;
  const m = text.match(/\bCode:\s*([0-9]{3,6})\b/) || text.match(/\b(50[0-9]{3})\b/);
  const code = String(r.code || (m ? m[1] : '') || '');
  const has = (re) => re.test(text);

  const emitDiag = (category, cause, hint, actions, autoFixable = false) => ({
    category,
    code,
    title: AUTH_CATEGORIES[category] || AUTH_CATEGORIES.unknown,
    cause,
    hint,
    actions,
    autoFixable,
    detail: text.trim().slice(0, 600),
  });

  // 1) API Key 与环境不匹配（--demo 与实盘 key 混用，或反之）
  if (code === '50101' || has(/does not match current environment/i)) {
    return emitDiag('env_mismatch',
      '这把 API Key 属于另一个环境（模拟盘 / 实盘），当前 mode 与它不一致。',
      'mode 是本地配置、API Key 的环境是官方事实，两者必须一致。可自动按 key 环境修正 mode。',
      [
        { id: 'auto_mode', kind: 'auto', label: '按 API Key 环境自动修正 mode（只改 mode 一个字段）' },
        { id: 'manual_key', kind: 'manual', label: '或去 OKX 换成当前环境对应的 API Key（需你手动操作）' },
      ], true);
  }

  // 2) PASSPHRASE 不正确
  if (code === '50105' || has(/PASSPHRASE incorrect/i)) {
    return emitDiag('passphrase_wrong',
      'PASSPHRASE 与创建 API Key 时设定的口令不一致。',
      '常见原因：① 全角字符（！（）等，进不了 HTTP header）；② 复制时带上了首尾空格；③ 创建 key 时记错了。',
      [
        { id: 'check_fullwidth', kind: 'manual', label: '检查 ~/.okx/config.toml 的 passphrase 是否含全角标点/首尾空格' },
        { id: 'rotate_key', kind: 'manual', label: '或去 OKX 删除并重建 API Key（新口令只存本地，不要贴聊天里）' },
      ]);
  }

  // 3) 请求头含非 ASCII（全角字符进 header）
  if (has(/ByteString|characters.*greater than 255|Failed to execute 'fetch'/i)) {
    return emitDiag('header_encoding',
      'API Key / PASSPHRASE 里含非 ASCII 字符（多见于全角标点，如 ！）。',
      'HTTP header 只接受 Latin-1 可见字符；把所有全角标点改成半角。',
      [{ id: 'fix_fullwidth', kind: 'manual', label: '把凭据里的全角字符改成半角后重试' }]);
  }

  // 4) 时间戳窗口
  if (code === '50102' || has(/TIMESTAMP|timestamp request expired/i)) {
    return emitDiag('clock_skew',
      '本机时间与 OKX 服务器时间偏差超过允许窗口。',
      '官方 CLI 每次请求都会重新取本地时间，先校准系统时间（Windows：设置→时间和语言→立即同步），再重试。',
      [{ id: 'sync_clock', kind: 'manual', label: '校准系统时间后重试（本模块会自动重试一次）' }]);
  }

  // 5) IP 白名单
  if (code === '50110' || has(/IP.*not.*whitelist|IP address not allowed|Unrecognized IP/i)) {
    return emitDiag('ip_not_whitelisted',
      '本机出口 IP 不在 API Key 的 IP 白名单里。',
      '去 OKX → API 管理 → 该 Key 的 IP 白名单，加入本机出口 IP（或临时清空白名单）。',
      [{ id: 'add_ip', kind: 'manual', label: '在 OKX 后台把本机 IP 加入白名单' }]);
  }

  // 6) Key 无效 / 权限不足
  if (code === '50111' || code === '50113' || has(/Invalid API Key|API key.*invalid/i)) {
    return emitDiag('key_invalid',
      'API Key 不存在、已被删除或粘贴错误。',
      '确认 ~/.okx/config.toml 里是当前有效的那把 key。',
      [{ id: 'recheck_key', kind: 'manual', label: '核对/更换 API Key（凭据只写本地 config.toml）' }]);
  }
  if (code === '50114' || has(/permission|not authorized|No permission/i)) {
    return emitDiag('permission_denied',
      '这把 API Key 没有调用该接口的权限（例如只读 key 去下单）。',
      '去 OKX 给这把 Key 勾上「交易」权限；本插件不会要求提现/划转权限。',
      [{ id: 'grant_trade', kind: 'manual', label: '在 OKX 给 Key 勾选「交易」权限' }]);
  }

  // 7) 官方 CLI 不在 PATH（含 okx.js 主动判定的 cliMissing）
  // 7) 官方 CLI 不可用（未安装 / PATH 里只有无扩展名的 bash 包装器 → 退出码 0 但零输出）
  if (r.cliMissing === true || r.emptyOutput === true || has(/官方 CLI 未找到|CLI 无输出|ENOENT|not recognized as|不是内部或外部命令|command not found|spawn .* ENOENT/i)) {
    const empty = r.emptyOutput === true;
    return emitDiag('cli_missing',
      empty
        ? 'okx 命令被解析到了无扩展名的 bash 包装器：退出码 0 但没有输出，命令其实没执行。'
        : '找不到 okx 命令，官方 CLI 未安装或不在 PATH。',
      '安装：npm install -g @okx_ai/okx-trade-cli @okx_ai/okx-trade-mcp；确认 PATH 里的 okx.cmd 可用（本插件已按 PATHEXT 自动优先解析 .cmd/.exe）。',
      [{ id: 'install_cli', kind: 'command', label: 'npm install -g @okx_ai/okx-trade-cli @okx_ai/okx-trade-mcp' }]);
  }

  // 8) 网络
  if (has(/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|fetch failed|网络|超时/i)) {
    return emitDiag('network',
      '网络不可达或请求超时（DNS / 代理 / 防火墙）。',
      '本模块会自动重试一次；仍失败请检查网络与代理。',
      [{ id: 'retry', kind: 'auto', label: '自动重试一次' }]);
  }

  return emitDiag('unknown',
    '未识别的失败原因，未做任何自动修改。',
    '原始错误见下，按提示人工判断。',
    [{ id: 'raw', kind: 'manual', label: '查看原始错误并人工处理' }]);
}

// 自动修复：只处理 env_mismatch（mode 与 key 环境不一致）。
// 纯函数：不写盘，返回 patch 让调用方决定是否落盘。绝不触碰凭据字段。
export function autoFix(config, diag, keyEnv = undefined) {
  const out = { changed: false, prevMode: config?.mode, nextMode: config?.mode, patch: {}, note: '' };
  if (!diag || diag.category !== 'env_mismatch') {
    out.note = '该类失败不可自动修复，只给建议';
    return out;
  }
  const env = keyEnv === undefined ? readKeyEnvironment() : keyEnv;
  if (!env || env.ok !== true || env.demo == null) {
    out.note = '读不到 ~/.okx/config.toml 的 demo 标志，无法确定 key 属于哪个环境；请手动改 mode';
    return out;
  }
  const want = env.demo ? 'demo' : 'live';
  if (config?.mode === want) {
    out.note = `mode 已是 ${want}，与 key 环境一致；可能是别的原因导致失败，请重试`;
    return out;
  }
  out.changed = true;
  out.nextMode = want;
  out.patch = { mode: want };
  out.note = `已按 API Key 环境把 mode 从 ${config?.mode || '未设置'} 修正为 ${want}`
    + '（只改 mode 一个字段；enabled/dryRun 未动，因此不会因此下单）';
  return out;
}

// 完整诊断：先试一次私有接口，失败则分类 → 尝试自动修 → 用修正后的配置重试一次。
// 返回结构化报告，供 CLI / 界面 / 事件共用。
// opts.persist：为 true 时由本函数写盘（CLI 用）；界面传自己的 saveConfig 更合适。
export function diagnoseAuth(config, opts = {}) {
  const mode = String(config?.mode || '');
  const first = account.balance(config);
  if (first.ok) {
    return { ok: true, mode, attempts: 1, category: null, message: '私有接口可用（account balance 成功）' };
  }
  const diag = classifyAuthError(first);
  const keyEnv = readKeyEnvironment();
  const fix = autoFix(config, diag, keyEnv);
  const report = {
    ok: false,
    mode,
    attempts: 1,
    category: diag.category,
    title: diag.title,
    code: diag.code,
    cause: diag.cause,
    hint: diag.hint,
    actions: diag.actions,
    detail: diag.detail,
    keyEnv: keyEnv.ok
      ? { profile: keyEnv.profile, demo: keyEnv.demo, site: keyEnv.site }
      : { ok: false, reason: keyEnv.reason },
    autoFix: { changed: fix.changed, prevMode: fix.prevMode, nextMode: fix.nextMode, note: fix.note },
  };

  // 自动修后重试一次（真的再发一次请求，验证修正是否生效）
  if (fix.changed) {
    const retryCfg = { ...config, ...fix.patch };
    report.attempts = 2;
    const second = account.balance(retryCfg);
    report.retried = { ok: second.ok, error: second.ok ? null : second.error };
    if (second.ok) {
      report.ok = true;
      report.resolved = true;
      report.message = `自动修复成功：${fix.note}`;
      if (opts.persist && typeof opts.persist === 'function') {
        try { opts.persist(fix.patch); } catch (e) { report.persistError = String(e.message || e); }
      }
      return report;
    }
    // 重试仍失败：可能是修了 mode 但还有别的问题（如口令错）
    const diag2 = classifyAuthError(second);
    report.categoryAfterFix = diag2.category;
    report.titleAfterFix = diag2.title;
    report.causeAfterFix = diag2.cause;
    report.hintAfterFix = diag2.hint;
    report.actionsAfterFix = diag2.actions;
  }
  report.message = fix.changed
    ? `已尝试自动修正 mode（${fix.prevMode} → ${fix.nextMode}），但重试仍失败`
    : '未能自动修复，请按建议手动处理';
  return report;
}

// 循环/单轮里的轻量版：只分类 + 降噪落事件，不阻塞主流程、不自动写盘。
// 同一 category 在 cooldownMs 内只落一次，避免每 1 秒刷一条。
const lastEmit = new Map();
export function noteAuthFailure(config, errInput, { where = 'unknown', cooldownMs = 60000 } = {}) {
  const diag = classifyAuthError(errInput);
  const now = Date.now();
  const prev = lastEmit.get(diag.category) || 0;
  if (now - prev < cooldownMs) return { ...diag, suppressed: true };
  lastEmit.set(diag.category, now);
  emit(config, 'auth_error', {
    where,
    category: diag.category,
    code: diag.code,
    title: diag.title,
    cause: diag.cause,
    hint: diag.hint,
    autoFixable: diag.autoFixable,
  });
  return { ...diag, suppressed: false };
}

// 供界面/CLI 内省：当前 key 环境与配置 mode 是否一致（不发请求，纯本地比对）。
// mode 还没填（[待补充] 或空）时返回 modeUnset=true —— 这是「未配置」，不是「配错了」，
// 界面不应该按不一致报警。
export function modeConsistency(config) {
  const env = readKeyEnvironment();
  if (!env.ok || env.demo == null) {
    return { known: false, reason: env.ok ? 'config.toml 未写 demo 标志' : env.reason };
  }
  const want = env.demo ? 'demo' : 'live';
  const mode = String(config?.mode ?? '');
  const modeUnset = mode !== 'demo' && mode !== 'live';
  return {
    known: true,
    keyEnv: want,
    mode: config?.mode,
    modeUnset,
    consistent: !modeUnset && mode === want,
    profile: env.profile,
  };
}
