// engine/okx.js
// 官方 @okx_ai/okx-trade-cli 适配层。所有鉴权/签名/限频由官方 CLI 负责，
// 本插件不重写 OKX V5 签名，只做进程调用 + JSON 解析 + 全局参数注入。
// CLI 文档: https://github.com/okx/agent-trade-kit/blob/github-main/docs/cli-reference.md
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { isAllowedInstType, isManualInstType, ALLOWED_INST_TYPES, MANUAL_INST_TYPES } from './config.js';

// Windows 上 npm 全局包装器同时生成三个文件：okx（bash 脚本）、okx.cmd、okx.ps1。
// 直接写 'okx' 交给 cmd.exe 时，有的环境会命中那个无扩展名的 bash 脚本，
// 结果是「退出码 0、零输出」——看起来像鉴权失败，实际是命令根本没跑起来。
// 这里按 PATHEXT 显式解析成真实可执行文件（优先 .cmd/.exe），并把结果缓存。
const CLI_CACHE = new Map();
// 解析到真实可执行文件；找不到时原样返回（调用方用 cliResolveEx 判断 found）。
function resolveEx(cmd) {
  const name = String(cmd || '');
  if (process.platform !== 'win32') {
    // POSIX：用 PATH 扫一遍判断是否存在，找不到也原样返回（由 spawn 报 ENOENT）
    const dirs = String(process.env.PATH || '').split(':').filter(Boolean);
    for (const d of dirs) {
      const p = join(d, name);
      if (existsSync(p)) return { path: p, found: true };
    }
    return { path: name, found: false };
  }
  let out = name;
  let found = false;
  const exts = String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const lower = name.toLowerCase();
  const hasExt = exts.some((e) => lower.endsWith(e));
  // 已知扩展名就原样找；否则按 PATHEXT 逐个试，.cmd/.exe 优先于无扩展名的 bash 脚本。
  const cands = hasExt ? [name] : exts.map((e) => name + e);
  const isPath = isAbsolute(name) || name.includes('/') || name.includes('\\');
  if (isPath) {
    for (const c of cands) if (existsSync(c)) { out = c; found = true; break; }
  } else {
    const dirs = String(process.env.PATH || '').split(';').map((s) => s.trim()).filter(Boolean);
    outer: for (const d of dirs) {
      for (const c of cands) {
        const p = join(d, c);
        if (existsSync(p)) { out = p; found = true; break outer; }
      }
    }
  }
  return { path: out, found };
}

export function resolveCliCommand(cmd) {
  const name = String(cmd || '');
  if (CLI_CACHE.has(name)) return CLI_CACHE.get(name);
  const r = resolveEx(name);
  CLI_CACHE.set(name, r.path);
  return r.path;
}

// 带 found 标志的版本：用来区分「CLI 没装」和「CLI 装了但鉴权失败」。
export function resolveCliCommandEx(cmd) {
  const name = String(cmd || '');
  const key = 'ex:' + name;
  if (CLI_CACHE.has(key)) return CLI_CACHE.get(key);
  const r = resolveEx(name);
  CLI_CACHE.set(key, r);
  CLI_CACHE.set(name, r.path);
  return r;
}

// 全局参数：--demo / --profile / --json。任何命令都带上，保证脚本可解析。
//
// --profile 与 --demo 必须配套（已实测）：
//   --profile live        读 ~/.okx/config.toml 的 [profiles.live] 密钥 → 实盘
//   --profile demo --demo 读 [profiles.demo] 密钥 + x-simulated-trading:1 头 → 沙盒
//   错配（实盘 key 配 --demo，或沙盒 key 不带 --demo）都报
//   401 / code=50101「APIKey does not match current environment」。
//
// 现在的约定：config.mode=demo ⇒ 加 --demo；config.profile 缺省时按 mode 取
// （demo→demo / live→live），确保「实盘那份配置读实盘密钥」。
export function globalArgs(config) {
  const args = ['--json'];
  if (config.mode === 'demo') args.push('--demo');
  let prof = config.profile ?? config.account?.profile;
  // profile 缺省且不是 [待补充] 占位时，按 mode 推断（mode=demo→demo，否则 live）。
  if (!prof || String(prof).includes('[待补充')) {
    prof = config.mode === 'demo' ? 'demo' : 'live';
  }
  args.push('--profile', String(prof));
  return args;
}

// 所有参数都来自内部生成的 instId / 数值 / 周期 / flag，不允许出现 shell 元字符。
// 这是安全边界：外部配置里若有异常字符（含引号、管道、&、空格等）直接拒绝，不拼接执行。
const SAFE_ARG = /^[A-Za-z0-9._\-/:\[\],=@%+]+$/;
function assertSafe(argv) {
  for (const a of argv) {
    const s = String(a);
    if (!SAFE_ARG.test(s)) {
      throw new Error(`不安全的 CLI 参数（含 shell 元字符或空格）: ${JSON.stringify(s)}`);
    }
  }
}

// Windows 下 npm 全局命令是 .cmd/.ps1 shim，Node>=20 需要 shell 才能拉起；
// 为避免 DEP0190（shell:true 传 args 数组不转义），改为「单条已转义命令字符串」，
// 配合上面的白名单校验，既消除告警又杜绝拼接注入。POSIX 直接无 shell 调用。
function runCli(cmd, full, opts) {
  const isWin = process.platform === 'win32';
  if (isWin) {
    const q = (s) => '"' + String(s).replace(/"/g, '\\"') + '"';
    const commandStr = [cmd, ...full].map(q).join(' ');
    return spawnSync(commandStr, { ...opts, shell: true });
  }
  return spawnSync(cmd, full, { ...opts, shell: false });
}

// 调一次 okx CLI，返回结构化结果。不抛异常，统一 { ok, data, error, argv }。
//
// publicData=true：命令是 OKX 公开行情 API（不需要 API Key），只拼 --json，
//   不拼 --demo/--profile。原因：demo 沙盒（x-simulated-trading:1）会过滤掉
//   它不提供的合约（如 OKB-USDT-SWAP），导致同一合约「实盘/公开行情有价、
//   沙盒无行情」，看盘页/悬浮窗/实盘交易/虚拟盘交易四处数据不一致。
//   统一走公开通道后，四处行情数据源完全一致（都是 OKX 公开行情）。
//   账户/持仓/下单等私有命令仍走默认通道，保留 live/demo 环境隔离（安全边界）。
// 拼装完整 argv。publicData=true 时公开行情只带 --json（不带 --demo/--profile），
// 与 live/demo 环境无关；私有命令仍带 globalArgs 保证环境隔离。
// 抽成纯函数便于离线测试两种通道的参数语义。
export function buildArgv(config, argv, publicData = false) {
  return [...argv, ...(publicData ? ['--json'] : globalArgs(config))];
}

export function okx(config, argv, { timeoutMs, publicData = false } = {}) {
  const cfgCmd = config?.engine?.cliCommand || 'okx';
  const resolved = resolveCliCommandEx(cfgCmd);
  const cmd = resolved.path;
  const full = buildArgv(config, argv, publicData);
  const argvStr = [cmd, ...full].join(' ');
  // CLI 本身不存在：直接给 cli_missing 类的错误，不要去 spawn 拿一段乱码 stderr
  if (!resolved.found) {
    return {
      ok: false,
      argv: argvStr,
      status: null,
      cliMissing: true,
      error: `官方 CLI 未找到: ${cfgCmd}（请先 npm install -g @okx_ai/okx-trade-cli）`,
    };
  }
  let res;
  try {
    assertSafe(full);
    // cliCommand 若含空格（绝对路径），也校验其本身
    if (cmd.includes(' ')) return { ok: false, argv: argvStr, error: 'cliCommand 含空格不安全，请改用无空格路径' };
    res = runCli(cmd, full, {
      encoding: 'utf8',
      timeout: timeoutMs ?? config.engine?.timeoutMs ?? 20000,
      windowsHide: true,
    });
  } catch (e) {
    return { ok: false, argv: argvStr, error: String(e.message || e) };
  }

  if (res.error) return { ok: false, argv: argvStr, error: String(res.error.message || res.error) };
  if (res.status !== 0) {
    return {
      ok: false,
      argv: argvStr,
      status: res.status,
      stderr: (res.stderr || '').trim(),
      error: `exit ${res.status}: ${(res.stderr || '').trim() || (res.stdout || '').trim()}`,
    };
  }
  const rawOut = String(res.stdout || '');
  // 退出码 0 但没有任何输出：命令没真正执行（Windows 命中无扩展名 shim 的典型症状），
  // 单独标出来，否则会被误当成「JSON 解析失败」而掩盖真实原因。
  if (!rawOut.trim()) {
    return {
      ok: false,
      argv: argvStr,
      status: 0,
      emptyOutput: true,
      error: `CLI 无输出（退出码 0，可能命中了 Windows 的无扩展名包装器）: ${cmd}`,
    };
  }
  let data;
  try {
    data = JSON.parse(rawOut.trim());
  } catch {
    return { ok: false, argv: argvStr, error: `JSON 解析失败: ${rawOut.slice(0, 400)}` };
  }
  // OKX 业务错误：数组首元素 sCode != "0" 视为失败（CLI 也会 exit 1）。
  const first = Array.isArray(data) ? data[0] : data;
  if (first && first.sCode && first.sCode !== '0') {
    return { ok: false, argv: argvStr, data, error: `OKX ${first.sCode}: ${first.sMsg || ''}` };
  }
  return { ok: true, argv: argvStr, data };
}

// ---- 只读行情（无需 API Key）----------------------------------------------
// 统一公开行情通道：全部走 publicData（不带 --demo/--profile），
// 确保看盘页、悬浮窗、实盘交易、虚拟盘交易四处使用同一套 OKX 公开行情数据。
const PUB = { publicData: true };
export const market = {
  ticker: (c, instId) => okx(c, ['market', 'ticker', instId], PUB),
  tickers: (c, instType) => okx(c, ['market', 'tickers', instType], PUB),
  orderbook: (c, instId, sz = 5) => okx(c, ['market', 'orderbook', instId, '--sz', String(sz)], PUB),
  candles: (c, instId, bar, limit = 10) =>
    okx(c, ['market', 'candles', instId, '--bar', bar, '--limit', String(limit)], PUB),
  // instruments 默认走公开通道（看盘候选/合约规格用，四处一致）。
  instruments: (c, instType) => okx(c, ['market', 'instruments', '--instType', instType], PUB),
  // 下单能力校验专用：保留 live/demo 环境版，判断"当前环境能否下单某合约"。
  // 沙盒不提供的合约（如 OKB-USDT-SWAP）公开行情能看价，但沙盒不能下单，
  // 加入交易范围时必须用这个环境版拦截，避免下了必失败的单。
  instrumentsEnv: (c, instType) => okx(c, ['market', 'instruments', '--instType', instType]),
  indicator: (c, name, instId, bar) =>
    okx(c, ['market', 'indicator', name, instId, ...(bar ? ['--bar', bar] : [])], PUB),
  indicatorList: (c) => okx(c, ['market', 'indicator', 'list'], PUB),
  filter: (c, instType, extra = []) => okx(c, ['market', 'filter', '--instType', instType, ...extra], PUB),
  fundingRate: (c, instId) => okx(c, ['market', 'funding-rate', instId], PUB),
  openInterest: (c, instType) => okx(c, ['market', 'open-interest', '--instType', instType], PUB),
};

// ---- 账户 / 交易 ------------------------------------------------------------
export const account = {
  balance: (c) => okx(c, ['account', 'balance']),
  positions: (c) => okx(c, ['account', 'positions']),
  maxSize: (c, instId, tdMode) =>
    okx(c, ['account', 'max-size', '--instId', instId, '--tdMode', tdMode]),
  config: (c) => okx(c, ['account', 'config']),
  // 期权持仓不在 account.positions 里，必须走 option positions（按标的 uly，如 ETH-USD）。
  // 不传 uly 时 CLI 可能要求参数，调用方应尽量给全。
  optionPositions: (c, uly) =>
    okx(c, ['option', 'positions', ...(uly ? ['--uly', String(uly)] : [])]),
};

// 下单层白名单检查：只放行 ALLOWED_INST_TYPES（SWAP/FUTURES/SPOT/OPTION）。
// 现货 SPOT 自 2026-11-29 纳入（仅做多、现金账户）；期权 OPTION 自 2026-12-02 纳入（仅买方）。
// 手动买卖走 manualTradeModule（同一份白名单），自动与手动共用 placeOrderArgs 的期权分支。
export function assertTradeableInstType(instType) {
  if (!isAllowedInstType(instType)) {
    throw new Error(`交易范围限制：仅允许 ${ALLOWED_INST_TYPES.join('/')}，拒绝类型 ${JSON.stringify(instType)}`);
  }
}

// 根据 instType 路由到 swap / futures / spot / option 下单命令（官方 CLI 子命令用空格）。
// 硬约束：非白名单类型抛错，绝不回落到别的子命令，
// 也避免 trade.* 的查询命令拼出 `null place ...` 这种畸形 argv。
// OPTION 自 2.12.0 起纳入（用户 2026-12-02 授权，仅买方）：自动与手动共用同一条路由。
function tradeModule(instType) {
  assertTradeableInstType(instType);
  switch (String(instType).toUpperCase()) {
    case 'SWAP': return 'swap';
    case 'FUTURES': return 'futures';
    case 'SPOT': return 'spot';
    case 'OPTION': return 'option';
    default: throw new Error(`无法路由的交易类型: ${instType}`);
  }
}

// 手动买卖专用路由：额外允许 OPTION（仅买方，用户 2026-12-02 授权）。
// 与 tradeModule 严格分离——自动策略路径永远走不到这里，期权不会进自动循环。
function manualTradeModule(instType) {
  if (!isManualInstType(instType)) {
    throw new Error(`手动买卖仅支持 ${MANUAL_INST_TYPES.join('/')}，拒绝类型 ${JSON.stringify(instType)}`);
  }
  switch (String(instType).toUpperCase()) {
    case 'SWAP': return 'swap';
    case 'FUTURES': return 'futures';
    case 'SPOT': return 'spot';
    case 'OPTION': return 'option';
    default: throw new Error(`无法路由的手动交易类型: ${instType}`);
  }
}

// 压一个「键 + 值」到 argv。值以 '-' 开头时必须用 `--key=-1` 形式：
// 官方 CLI 用 commander 解析，`--tpOrdPx -1` 会把 -1 当成另一个选项而报
// "Option '--tpOrdPx' argument is ambiguous"，整单被拒（历史 bug：3 个信号 0 成交）。
export function pushOpt(a, key, value) {
  const s = String(value);
  if (s.startsWith('-')) a.push(`--${key}=${s}`);
  else a.push(`--${key}`, s);
  return a;
}

// 组单：把策略给出的字段映射成官方 CLI 参数。未确认字段不填。
export function placeOrderArgs(instType, o) {
  const mod = tradeModule(instType);
  const t = String(instType).toUpperCase();
  const isSpot = t === 'SPOT';
  const isOption = t === 'OPTION';
  // 期权（用户 2026-12-02 授权纳入自动买卖，只做买方）：
  //   · 开仓必须 side=buy（卖方风险无限，绝不开放）；平仓 reduceOnly 时走 sell。
  //   · **不支持市价单**（demo 实测 50016 instId and ordType don't match）→ 强制限价，必须带 px。
  //   · 无 --posSide、无 --lever；tdMode 只认 isolated/cross（cash 报 51000）。
  //   · 不传交易所侧 tp/sl（期权 OCO 语义不同，且流动性差常挂不上），由程序侧按权利金价格平仓。
  if (isOption) {
    const side = String(o.side || '').toLowerCase();
    if (!o.reduceOnly && side !== 'buy') {
      throw new Error('自动买卖期权仅支持买方（buy）：卖方风险无限，不开放');
    }
    const px = o.px != null ? o.px : o.refPrice;
    if (px == null || !(Number(px) > 0)) {
      throw new Error('期权下单必须带限价 px（期权不支持市价单）');
    }
    const a = ['option', 'place', '--instId', o.instId];
    pushOpt(a, 'tdMode', String(o.tdMode || '').toLowerCase() === 'cross' ? 'cross' : 'isolated');
    pushOpt(a, 'side', side);
    pushOpt(a, 'ordType', 'limit');
    pushOpt(a, 'px', px);
    if (o.sz != null) pushOpt(a, 'sz', o.sz);
    if (o.clOrdId) pushOpt(a, 'clOrdId', o.clOrdId);
    if (o.reduceOnly) a.push('--reduceOnly');
    return a;
  }
  const a = [mod, 'place', '--instId', o.instId, '--side', o.side, '--ordType', o.ordType || 'market'];
  // 现货：统一账户下**市价买入必须按 USDT 金额下单**（--tgtCcy quote_ccy）。
  // 2026-12-02 demo 实测：用币数量（base_ccy）下单，即使金额远超最小额也报
  // 51020「Your order should meet or exceed the minimum order amount」；
  // 同样一张单改成 --sz <USDT金额> --tgtCcy quote_ccy 立即成交。
  // 卖出仍用币数量（base_ccy 实测正常），因为卖出要精确减掉持仓。
  const spotQuote = isSpot && o.tgtCcy === 'quote_ccy' && o.szQuote != null;
  if (spotQuote) pushOpt(a, 'sz', o.szQuote);
  else if (o.sz != null) pushOpt(a, 'sz', o.sz);
  if (o.px != null) pushOpt(a, 'px', o.px);
  // 现货 CLI 不支持 --posSide；现金账户固定 --tdMode cash（不传 cross/isolated，那是保证金交易）。
  if (!isSpot && o.posSide) a.push('--posSide', o.posSide);
  if (isSpot) {
    a.push('--tdMode', 'cash');
    if (spotQuote) a.push('--tgtCcy', 'quote_ccy');
  } else if (o.tdMode) a.push('--tdMode', o.tdMode);
  // 程序自己的委托标记：交易所侧能认出「这单是自动程序下的」，
  // 对账时也用它区分程序仓位与用户手工仓位（用户手工单没有这个前缀）。
  if (o.clOrdId) pushOpt(a, 'clOrdId', o.clOrdId);
  // 只减仓：平掉程序自己的仓时必须带这个标志，交易所会拒绝任何「反向开新仓」的可能，
  // 这样即使张数算多了也只是减到 0，绝不会变成反向持仓。
  // 现货 CLI 不支持 --reduceOnly：平仓 sz 取台账币数量，cash 账户超卖会被交易所拒绝（不会开空）。
  if (o.reduceOnly && !isSpot) a.push('--reduceOnly');
  if (o.tpTriggerPx != null) pushOpt(a, 'tpTriggerPx', o.tpTriggerPx);
  if (o.tpOrdPx != null) pushOpt(a, 'tpOrdPx', o.tpOrdPx);
  if (o.slTriggerPx != null) pushOpt(a, 'slTriggerPx', o.slTriggerPx);
  if (o.slOrdPx != null) pushOpt(a, 'slOrdPx', o.slOrdPx);
  return a;
}

// 手动买卖组单：期权分支与 placeOrderArgs 一致（仅买方、限价、无 posSide/杠杆），
// 额外允许调用方不传 clOrdId（人工单不写程序台账）。
// 期权：无 --posSide、无 --lever、tdMode 必须是 isolated/cross（不能 cash），
// 且**只允许买方**（side=buy）——卖方风险无限，绝不开放。
// 现货：无 posSide、tdMode=cash、无 reduceOnly（同 placeOrderArgs）。
export function manualPlaceArgs(instType, o) {
  const mod = manualTradeModule(instType);
  const t = String(instType).toUpperCase();
  const isSpot = t === 'SPOT';
  const isOption = t === 'OPTION';
  if (isOption) {
    if (String(o.side).toLowerCase() !== 'buy') {
      throw new Error('期权手动买卖仅支持买方（buy）：卖方风险无限，不开放');
    }
    // 期权不支持市价单（实测 50016）→ 强制限价且必须带价，与 placeOrderArgs 保持一致。
    if (o.px == null || !(Number(o.px) > 0)) {
      throw new Error('期权手动买卖必须带限价 px（期权不支持市价单）');
    }
  }
  const a = [mod, 'place', '--instId', o.instId, '--side', o.side,
    '--ordType', isOption ? 'limit' : (o.ordType || 'market')];
  // 现货买入必须按 USDT 金额（--tgtCcy quote_ccy）下单，理由见 placeOrderArgs。
  const spotQuote = isSpot && o.tgtCcy === 'quote_ccy' && o.szQuote != null;
  if (spotQuote) pushOpt(a, 'sz', o.szQuote);
  else if (o.sz != null) pushOpt(a, 'sz', o.sz);
  if (o.px != null) pushOpt(a, 'px', o.px);
  if (!isSpot && !isOption) {
    // 合约按方向推导持仓方向；调用方显式给了 posSide 就用它（自动路径总会传）。
    const posSide = o.posSide || (String(o.side).toLowerCase() === 'buy' ? 'long' : 'short');
    if (posSide) a.push('--posSide', posSide);
  }
  if (isSpot) {
    a.push('--tdMode', 'cash');
    if (spotQuote) a.push('--tgtCcy', 'quote_ccy');
  } else if (o.tdMode) a.push('--tdMode', o.tdMode);
  if (o.clOrdId) pushOpt(a, 'clOrdId', o.clOrdId);
  // 期权手动单不设程序托管的止盈止损（用户手工单，程序不代管），也不传 reduceOnly。
  if (o.tpTriggerPx != null) pushOpt(a, 'tpTriggerPx', o.tpTriggerPx);
  if (o.tpOrdPx != null) pushOpt(a, 'tpOrdPx', o.tpOrdPx);
  if (o.slTriggerPx != null) pushOpt(a, 'slTriggerPx', o.slTriggerPx);
  if (o.slOrdPx != null) pushOpt(a, 'slOrdPx', o.slOrdPx);
  return a;
}

// 设置杠杆的 argv（纯函数，便于离线单测）。
// 对冲模式(long_short_mode)下 isolated 必须带 --posSide；cross 不带。
export function setLeverageArgs(instType, instId, lever, mgnMode, posSide) {
  const mod = tradeModule(instType);
  const mode = String(mgnMode).toLowerCase() === 'cross' ? 'cross' : 'isolated';
  const a = [mod, 'leverage', '--instId', instId, '--lever', String(lever), '--mgnMode', mode];
  if (mode === 'isolated' && posSide) a.push('--posSide', posSide);
  return a;
}

// 把白名单拒绝转换成 okx() 同构的失败结果，避免异常穿透到 tradeOnce / 循环。
function guardTrade(fn) {
  return (...a) => {
    try { return fn(...a); }
    catch (e) { return { ok: false, argv: '', error: String(e.message || e) }; }
  };
}

// 查询/修改已有的止损止盈算法单（OCO）。
// 改风控百分比后，已有仓位的挂单不会自己变，必须用 amend 改这两条触发价。
export function algoOrdersArgs(instType, instId) {
  const mod = tradeModule(instType);
  const a = [mod, 'algo', 'orders'];
  if (instId) a.push('--instId', instId);
  return a;
}

// 改挂单的止损/止盈触发价。只传要改的那个，另一个保持不动。
// newTpTriggerPx / newSlTriggerPx 是官方 CLI 的参数名（不是 tpTriggerPx）。
export function algoAmendArgs(instType, instId, algoId, { tpTriggerPx, slTriggerPx } = {}) {
  const mod = tradeModule(instType);
  const a = [mod, 'algo', 'amend', '--instId', instId, '--algoId', String(algoId)];
  if (tpTriggerPx != null) pushOpt(a, 'newTpTriggerPx', tpTriggerPx);
  if (slTriggerPx != null) pushOpt(a, 'newSlTriggerPx', slTriggerPx);
  return a;
}

export const trade = {
  place: guardTrade((c, instType, order) => okx(c, placeOrderArgs(instType, order))),
  // 手动买卖（用户主动点「买入/卖出」）：额外支持期权买方。
  // 自动策略绝不会调用这个入口，保证期权不进自动循环。
  placeManual: guardTrade((c, instType, order) => okx(c, manualPlaceArgs(instType, order))),
  cancel: guardTrade((c, instType, instId, ordId) =>
    okx(c, [tradeModule(instType), 'cancel', instId, '--ordId', ordId])),
  get: guardTrade((c, instType, instId, ordId) =>
    okx(c, [tradeModule(instType), 'get', '--instId', instId, '--ordId', ordId])),
  // orders 列未成交委托；传 instId 时只查该币（下单前紧邻查同币挂单，防重复）。
  orders: guardTrade((c, instType, instId) => {
    const a = [tradeModule(instType), 'orders'];
    if (instId) a.push('--instId', instId);
    return okx(c, a);
  }),
  fills: guardTrade((c, instType, instId) => {
    const mod = tradeModule(instType);
    const a = [mod, 'fills', '--instId', instId];
    // 2026-12-01 重复开仓事故：官方 fills 默认只返回最近若干条成交，老仓的开仓成交
    // 会被滚动窗口挤出 → reconcile 用净额判存活时误算成「已平」→ 台账被清 → 重复开仓。
    // swap/futures 支持 --archive 拉长历史，spot 不支持（现货 fills 无此参数）。
    if (mod !== 'spot') a.push('--archive');
    return okx(c, a);
  }),

  // 设置杠杆：官方下单命令 place 不支持 --lever，必须在下单前用本命令单独设置，
  // 否则成交会用账户默认杠杆（如 cross=100 / isolated=15），与策略档位的杠杆不一致。
  // 对冲模式（long_short_mode）下 isolated 必须对 long/short 分别设置；
  // cross 则不传 posSide。失败不抛异常，由调用方按 ok 决定是否放弃本次开仓（fail-safe）。
  setLeverage: guardTrade((c, instType, instId, lever, mgnMode, posSide) =>
    okx(c, setLeverageArgs(instType, instId, lever, mgnMode, posSide))),
  getLeverage: guardTrade((c, instType, instId, mgnMode, posSide) => {
    const mod = tradeModule(instType);
    const a = [mod, 'get-leverage', '--instId', instId, '--mgnMode', mgnMode];
    if (mgnMode === 'isolated' && posSide) a.push('--posSide', posSide);
    return okx(c, a);
  }),

  // 查已有止损止盈挂单（OCO/conditional），用来拿 algoId 和当前触发价。
  algoOrders: guardTrade((c, instType, instId) =>
    okx(c, algoOrdersArgs(instType, instId))),
  // 改挂单触发价：改风控止盈止损后同步到已有仓位靠这个。
  algoAmend: guardTrade((c, instType, instId, algoId, px) =>
    okx(c, algoAmendArgs(instType, instId, algoId, px))),
};
