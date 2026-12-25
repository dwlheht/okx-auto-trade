// engine/config.js
// 配置加载与「待补充」门禁。原则：任何 [待补充:……] 未确认项都不做假设；
// 已确认标的集合为空 => 遍历集合为空 => 零订阅、零下单。
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const PENDING = '[待补充';

// 交易范围（用户 2026-11-29 首轮放宽 SWAP/FUTURES/SPOT；2026-12-02 再次要求纳入 OPTION）。
// 四类型均可纳入自动买卖，但各自的硬约束不同：
//   · SWAP   永续：双向、按档位杠杆。
//   · FUTURES 交割：币本位反向合约，双向、按档位杠杆。
//   · SPOT   现货：只做多、现金账户（tdMode=cash）、不加杠杆、无 posSide/reduceOnly；
//            统一账户下**市价买入必须按 USDT 金额 + --tgtCcy quote_ccy**（2026-12-02 实测 51020）。
//   · OPTION 期权（用户 2026-12-02 明确授权纳入自动买卖）：**只做买方**（buy 开仓 / sell 平仓，
//            风险有界=权利金），无 posSide、无杠杆、tdMode 必须 isolated/cross（不能 cash）、
//            **不支持市价单**（实测 50016）→ 只能限价；持仓在 `option positions` 不在 account.positions；
//            价格是权利金、以标的币计价（反向合约），张数按「权利金折 USDT」算，不套用 computeSize。
// 这是结构性硬约束，不随 config.json 放宽：即便配置里写了别的类型，也只取这里的交集；
// 下单层（okx.js）、风控层（risk.js）、扫单层（trader.js）会各自再拦一次。
// 注意：放宽交易范围不改变资金上限硬约束（budgetUsd）。
export const ALLOWED_INST_TYPES = Object.freeze(['SWAP', 'FUTURES', 'SPOT', 'OPTION']);

// 交易范围新增的四种机器人策略类型（2026-12-25 用户要求）：
//   CONTRACT_GRID 合约网格、CONTRACT_MARTINGALE 合约马丁格尔、
//   SPOT_GRID 现货网格、SPOT_MARTINGALE 现货马丁格尔。
// 它们是「程序内策略状态机」而不是 OKX 交易所侧机器人，生成的信号仍走同一条下单链路
// （预算闸 / 最低可用资金 / 风控 / 止损闸 / 防重复 / 台账），不绕过任何安全边界。
// 每个机器人类型隐含一个底层 instType（合约网格/马丁作用于 SWAP，现货网格/马丁作用于 SPOT），
// 用于决定哪些标的归它运行；同一标的只运行优先级最高的一个机器人类型（见 bot-strategies.js）。
export const BOT_SCOPE_TYPES = Object.freeze([
  'CONTRACT_GRID', 'CONTRACT_MARTINGALE', 'SPOT_GRID', 'SPOT_MARTINGALE',
]);
export const BOT_SCOPE_LABELS = Object.freeze({
  CONTRACT_GRID: '合约网格',
  CONTRACT_MARTINGALE: '合约马丁格尔',
  SPOT_GRID: '现货网格',
  SPOT_MARTINGALE: '现货马丁格尔',
});
// 机器人类型 → 隐含底层 instType。
export const BOT_SCOPE_INST = Object.freeze({
  CONTRACT_GRID: 'SWAP',
  CONTRACT_MARTINGALE: 'SWAP',
  SPOT_GRID: 'SPOT',
  SPOT_MARTINGALE: 'SPOT',
});
// 手动买卖类型与自动一致（期权手动也仅买方）。保留该常量是为了区分「手动入口」语义。
export const MANUAL_INST_TYPES = Object.freeze([...ALLOWED_INST_TYPES]);
// 盯盘列表允许看所有类型参考价（含 OPTION 只读）。
export const WATCHABLE_INST_TYPES = Object.freeze(['SPOT', 'SWAP', 'FUTURES', 'OPTION']);
// instId 白名单：仅字母数字与 . _ -，不含空格/引号/shell 元字符（与 okx.js 的 SAFE_ARG 对齐）。
export const VALID_INST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

export function isAllowedInstType(t) {
  return ALLOWED_INST_TYPES.includes(String(t || '').toUpperCase());
}
// 手动买卖可用类型（含期权买方）。注意：这**不是**自动交易白名单，
// 自动策略/风控/扫单层用的仍是 isAllowedInstType（不含 OPTION）。
export function isManualInstType(t) {
  return MANUAL_INST_TYPES.includes(String(t || '').toUpperCase());
}
// 从 instId 反推类型（只有 instId、没有 instType 时的兜底）。
// 顺序很重要：期权结尾是 -C/-P，必须排在交割的 -YYMMDD 之前判断，
// 否则 ETH-USD-261225-2000-C 会被误判（历史上 ws_price 就这么错过一次，
// 导致浮层期权行永远「无行情」）。现货无后缀，落最后。
export function instTypeOfId(instId) {
  const s = String(instId || '').toUpperCase();
  if (!s) return '';
  if (/-SWAP$/.test(s)) return 'SWAP';
  if (/-[CP]$/.test(s)) return 'OPTION';
  if (/-\d{6}$/.test(s)) return 'FUTURES';
  return 'SPOT';
}
// 交割「主流」清单：不写死到期日（会过期），从当前快照里筛 BTC/ETH 的币本位交割，
// 按 instId 排序取前 limit 个。期权（-C/-P 结尾）与永续（-SWAP）天然不匹配，
// 但仍显式排除一次，防止以后改正则时把期权漏进来。
export function futuresMainIds(instIds, limit = 6) {
  const out = (Array.isArray(instIds) ? instIds : [])
    .map((x) => String(x || '').toUpperCase())
    .filter((k) => /^(BTC|ETH)-USD-\d{6}$/.test(k) && !/-[CP]$/.test(k));
  return [...new Set(out)].sort().slice(0, Math.max(1, Number(limit) || 6));
}
// 保证金模式：默认逐仓 isolated；配置显式写 cross 才用全仓。
// 任何非法/缺失值一律回退 isolated（fail-safe，风险隔离优先）。
export function resolveTdMode(config) {
  const v = String(config?.risk?.tdMode ?? '').toLowerCase();
  return v === 'cross' ? 'cross' : 'isolated';
}

// 多时间框架共振：返回 HTF（高级别）K 线周期。与 bar 相同或缺省则表示不启用共振。
// 合法值见 OKX candles 的 --bar：1m/3m/5m/15m/30m/1H/2H/4H/6H/12H/1D/1W/1M/3M。
export function htfBarOf(config) {
  const b = String(config?.strategy?.bar ?? '1H').toUpperCase();
  const h = String(config?.strategy?.htfBar ?? b).toUpperCase();
  if (!h || h === b) return null; // 不启用共振
  return h;
}

// 是否启用了 HTF 共振过滤（htfBar 与 bar 不同且都合法）。
export function htfEnabled(config) {
  return htfBarOf(config) != null;
}

// 外部 AI 否决门是否启用（只有 ai.enabled === true 才调用外部 API）。
export function aiEnabled(config) {
  return config?.ai?.enabled === true;
}

// 归一化 ai 配置（缺字段给安全缺省；非法 failMode 一律按 closed 处理——fail-safe）。
export function aiOf(config) {
  const a = config?.ai || {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: a.enabled === true,
    endpoint: String(a.endpoint ?? '').trim(),
    model: String(a.model ?? '').trim(),
    apiKey: String(a.apiKey ?? '').trim(),
    failMode: String(a.failMode ?? 'closed') === 'open' ? 'open' : 'closed',
    cooldownMs: num(a.cooldownMs, 900000),
    timeoutMs: num(a.timeoutMs, 20000),
    temperature: num(a.temperature, 0),
    maxTokens: num(a.maxTokens, 200),
  };
}
export function isValidInstId(s) {
  return typeof s === 'string' && VALID_INST_ID.test(s);
}

export function isPending(v) {
  if (v == null) return false;
  if (typeof v === 'string') return v.includes(PENDING);
  if (Array.isArray(v)) return v.some(isPending);
  if (typeof v === 'object') return Object.values(v).some(isPending);
  return false;
}

export function collectPending(obj, path = '$', out = []) {
  if (typeof obj === 'string' && obj.includes(PENDING)) {
    out.push({ path, value: obj });
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => collectPending(v, `${path}[${i}]`, out));
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) collectPending(v, `${path}.${k}`, out);
  }
  return out;
}

// 出厂默认：所有未给出信息一律 [待补充:……]；范围/规则/盯盘货币集合为空。
// 注意：「交易范围仅限期货+合约」「可自定义盯盘货币」是用户已确认项，不再是 [待补充]。
export function defaultConfig() {
  return {
    mode: '[待补充:实盘/模拟盘 — 填 "demo" 或 "live"]',
    targetPlatform: '[待补充:插件目标平台]',
    runtime: '[待补充:运行环境]',
    // 账户绑定：只填 UID（OKX 账户 UID），不再要求用户理解 config.toml 的 profile。
    // 绑定动作由界面 / CLI 调官方 `okx account config` 读回真实 uid 比对后才算成功。
    account: {
      uid: '[待补充:账户 UID（OKX 账户 UID，填写后由官方 CLI 读回真实 uid 校验）]',
      verifiedAt: '',      // 最近一次校验通过的时间（ISO 字符串），空 = 未校验
      mainUid: '',         // 校验通过后回填：主账户 UID（与 uid 相同即主账户）
      perm: '',            // 校验通过后回填：API Key 权限，如 read_only,trade
      label: '',           // 校验通过后回填：API Key 备注名
      permissions: '[待补充:账户权限（API Key 权限、是否含提现、IP 白名单）]',
    },
    scope: {
      sectorsDefinition: '已确认：交易范围含 OKX 交割期货(FUTURES)、合约(SWAP)、现货(SPOT，仅做多)、期权(OPTION，仅买方)，以及合约网格、合约马丁格尔、现货网格、现货马丁格尔；八项在设置页「交易范围」卡各自勾选是否纳入自动买卖',
      // 允许的 instType。引擎会与 ALLOWED_INST_TYPES 取交集，配置不能扩权。
      allowedInstTypes: ['SWAP', 'FUTURES', 'SPOT'],
      // 机器人策略类型（多选，可为空 = 不启用任何机器人）。与 allowedInstTypes 合计至少保留一项。
      allowedBotTypes: [],
      // 机器可读来源：{ 板块名: [ { instId, instType, ... } ] }。
      // 默认 5 币（BTC/ETH/SOL/DOGE/OKB 永续，用户 2026-11-29 确认）；界面可勾选/取消/手动添加删除。
      // 全部取消 => {} => 零订阅、零下单（这条硬门禁不变）。
      sectors: {
        '自选永续合约': [
          { instId: 'BTC-USDT-SWAP', instType: 'SWAP' },
          { instId: 'ETH-USDT-SWAP', instType: 'SWAP' },
          { instId: 'SOL-USDT-SWAP', instType: 'SWAP' },
          { instId: 'DOGE-USDT-SWAP', instType: 'SWAP' },
          { instId: 'OKB-USDT-SWAP', instType: 'SWAP' },
        ],
      },
    },
    strategy: {
      // 策略库选择（9 选 1，另有 2 个策略已停用）：见 engine/strategies.js 的 STRATEGIES。
      // donchian-breakout | ema-trend-pullback | macd-momentum | dual-ma-cross
      // | volume-breakout | keltner-breakout | volatility-squeeze | volume-energy
      // | multi-factor-trend（停用：bollinger-reversion、rsi-extreme）
      strategyId: '[待补充:策略选择（九选一）]',
      // 风险档位（3 选 1，由激进到保守）：aggressive | balanced | steady
      // 老档位 id 自动归并兼容：extreme/growth/plus→aggressive、even→balanced、cautious/conservative/ultra→steady
      tier: '[待补充:风险档位（三选一）]',
      // 可选开关（默认均 false，不擅自开启）：
      //   regimeFilter: true → 信号生成阶段按行情硬过滤，strategyFit=poor 时跳过本轮（落 regime_filtered 事件）；
      //   adaptive: true     → 趋势市/震荡市自动切换策略池（donchian-breakout / bollinger-reversion）。
      // 两者都是策略择时，非资金安全红线；数据不足/中性一律放行（fail-open）。
      bar: '1H',
      // 多时间框架共振周期（可选）：与 bar 不同则启用 HTF 趋势过滤。
      // 例如 bar='15m'、htfBar='4H' 时：只有 15m 信号方向与 4H 趋势一致才开仓。
      // 缺省与 bar 相同（'1H'），即不启用共振（向后兼容）。
      htfBar: '1H',
      // 选定策略+档位后由界面/CLI 自动填充的风控边界会覆盖下面 risk 段的数值；
      // 这里保留「可手动微调」的痕迹（一旦微调，selected() 仍按用户值执行）。
      signalSource: '已改为策略库（9 启用策略 × 3 档位，另 2 个已停用），不再手填阈值',
      openCondition: '由 engine/strategies.js 的所选策略定义（见 interface 的策略说明）',
      closeCondition: 'ATR 止损 / 档位止盈 / 反向通道突破',
      positionSizing: '按实时 totalEq × 档位 positionPct/leverage/riskPerTradePct 自动换算张数（engine/sizing.js）',
      rules: [],
    },
    risk: {
      // 以下 4 项为档位预设的核心数值（选定档位后自动填入，允许手动微调）
      positionPct: '[待补充:仓位比例（占权益 %，选定档位后自动填）]',
      leverage: '[待补充:杠杆倍数（选定档位后自动填）]',
      stopLossPct: '[待补充:止损百分比（选定档位后自动填）]',
      takeProfitPct: '[待补充:止盈百分比（选定档位后自动填）]',
      // 两段式部分止盈：第一段浮盈达 partialTakePct% 时 reduceOnly 平 partialTakeFrac 比例（默认 70%），
      // 第二段浮盈达 partialTakePct2% 时 reduceOnly 平掉剩余全部。选档后由 preset 自动填入（默认开启）；
      // 未选档时保持 0 = 关闭（fail-closed，preflight 本就会因 [待补充] 字段拒单）。见 engine/partial.js。
      partialTakePct: 0,
      partialTakeFrac: 0.70,
      partialTakePct2: 0,
      // 止损止盈按 ATR 归一化（0=关闭，用上面的固定百分比；>0 时 SL=k×ATR%，TP 按原 RR 同比放大）
      slAtrMult: 0,
      slAtrMinPct: 1.0,
      slAtrMaxPct: 8.0,
      riskPerTradePct: '[待补充:单笔风险上限（占权益 %，选定档位后自动填）]',
      // 以下为附加边界
      maxDrawdownPct: '[待补充:最大回撤]',
      maxOrdersPerMinute: '[待补充:下单频率]',
      circuitBreaker: '[待补充:熔断]',
      // 名义金额上限：留 [待补充] 表示「由 positionPct/leverage 运行时派生」，
      // 不是缺失项 —— preflight 不把这两项算进未确认（见 DERIVED_RISK_KEYS）。
      maxOrderSize: '[待补充:单笔名义上限（留空则由 positionPct×leverage 派生）]',
      maxTotalPosition: '[待补充:总仓位上限（留空则由 positionPct×leverage×3 派生）]',
      // 保证金模式：isolated=逐仓（默认，风险隔离到单仓）/ cross=全仓（共享保证金）。
      // 开仓与平仓必须用同一模式；逐笔实际模式记在台账，历史无该字段的按 cross 处理。
      tdMode: 'isolated',
    },
    watch: {
      // 轮询间隔：允许的最小值（engine/watch.js 与 engine/trader.js 都把下限 clamp 在 1000ms）。
      intervalMs: 1000,
      // 界面看板 / 悬浮窗的行情刷新间隔（毫秒）。三处共用这一个值：
      // 设置界面看板、桌面悬浮窗、服务端 ticker 缓存 TTL，改一处全都跟着变。
      // 下限 2000ms 的由来：一轮全市场 tickers 要 3 次 CLI 调用（SPOT/SWAP/FUTURES），
      // 本机实测 1.5~1.8s；官方行情接口限速 20 次/2s（按 IP），再快只会排队而不是更快。
      refreshMs: 3000,
      bar: '1H',
      // 涨跌% 基准：'today' = 北京时间今日（sodUtc8，与 OKX App 行情列表一致）；
      //            '24h'   = 滚动 24 小时（open24h）。
      changeBasis: 'today',
      // 用户自定义盯盘货币：[{ instId, instType, sector? }]，可在设置界面增删。
      // 其中的四类型只要在 scope.allowedInstTypes 内就一并纳入自动买卖扫描（现货仅做多、期权仅买方）。
      // 空 => 除公开行情速览外不订阅任何货币。
      symbols: [],
      indicators: '[待补充:盯盘指标]',
      channels: '[待补充:告警通道（面板 / 推送 / 声音 / Webhook）]',
      webhookUrl: '[待补充:告警 Webhook 地址（选用 Webhook 时填，否则留空字符串）]',
      // 单条: { id, field, op: gt|gte|lt|lte, value, cooldownMs }
      alertRules: [],
    },
    engine: {
      enabled: true,        // 自动买卖总开关：默认开（插件启动即自动运行）
      dryRun: true,         // 演练模式：默认开 = 模拟盘，只记意图不真实下单
      // 程序可支配总金额（USDT，按保证金占用计）。自动买卖累计占用的保证金
      // 不能超过这笔钱；没填 = 不下单（fail-closed，不猜金额）。
      // 这笔额度独立于用户手工仓位：用户自己开的仓既不计入、也不会被程序平掉。
      budgetUsd: '[待补充:程序可支配总金额（USDT）]',
      // 程序自有仓位台账（判断「程序还占着多少钱」的唯一依据）。
      programLedger: './data/program_positions.json',
      // 是否随插件启动就自动开「自动买卖」循环（默认 false：真钱下单不静默发生）
      autoStartTrade: false,
      maxOrdersPerMinute: 5,
      // 是否允许「同一币种同时持多和空」（对冲/对向仓）。默认 false：
      // 持多时出现做空信号会先平掉多仓（避免两边同时吃手续费、风险敞口翻倍）。
      // 打开后两个方向各自独立开仓，同向仍然只持一笔（不会每轮重复加仓）。
      allowHedge: false,
      // 防重复下单三道防线（2026-12-01 重复开仓事故后新增，默认全开）：
      //   cooldownMs       同币同向开仓冷却（毫秒），3 分钟内不再对同币开新仓；
      //   checkOpenOrders  下单前紧邻查同币未完成挂单，有则跳过；
      //   checkRecentFills 下单前查同币最近程序开仓成交，有则跳过；
      //   checkAvailableBalance 本单保证金不得超过账户实际可用 USDT（与预算闸取更严）。
      // 全部 fail-closed：查不到/算不出 → 拒单，绝不放行。
      orderGuard: {
        cooldownMs: 180000,
        checkOpenOrders: true,
        checkRecentFills: true,
        checkAvailableBalance: true,
      },
      // 运行期安全内核（2026-12-01 系统性防御，默认全开）：
      //   异常不是单点记录就完事 —— 按轮聚合，达阈值自动熔断停循环 + 落标记，
      //   重启面板也不会静默恢复，必须人工检查解除。
      //   rejectWarn/rejectTrip  连续拒单轮数阈值（无成功下单才累计）；
      //   errorTrip              下单/循环错误累计阈值；
      //   exposureTolerancePct   台账占用 vs 独立成交敞口允许偏差比例（两者都可用才判）。
      safety: {
        enabled: true,
        rejectWarn: 3,
        rejectTrip: 6,
        errorTrip: 3,
        exposureTolerancePct: 20,
      },
      logPath: './data/events.jsonl',
      // 低频心跳间隔（毫秒）：交易循环每隔这么久写一条 heartbeat 事件，证明进程还活着。
      // 默认 5 分钟；设 0 关闭。只记事件、不下单、不影响交易逻辑。
      heartbeatMs: 300000,
      // 同步开单（用户 m31930）：实盘主导、模拟盘跟随、验证策略有效性。
      //   默认关闭（enabled=false），零行为变化。开启后：
      //     - live（writer）：照常独立扫描下单，成交后写共享订单文件；
      //     - demo（reader）：跳过自身扫描，只跟随实盘订单（方向/策略一致，张数按自己预算算）。
      //   sharePath/cursorPath 用相对路径（相对于插件 cwd），两盘各自可配游标避免互相干扰。
      tradeSync: {
        enabled: false,
        sharePath: './data/shared/trade-sync-orders.json',
        cursorPath: './data/shared/trade-sync-cursor.json',
        ttlMs: 60000,
      },
      cliCommand: 'okx',   // 官方 CLI 可执行名；Windows 可改为 okx.cmd
      timeoutMs: 20000,
    },
    // 外部 AI 否决门（可选，默认关闭）。开仓下单前把市场上下文 + 信号发给
    // 外部 LLM（OpenAI 兼容 /chat/completions，可指向本地模型），AI 只能「否决」，
    // 不能开单、不能改参数（安全边界：AI 无下单权）。所有值都不是 [待补充] 门禁项：
    // 这是可选项，关着时不影响任何交易。
    ai: {
      enabled: false,       // 总开关：false 时完全不调用外部 API（零成本、零延迟）
      endpoint: '',         // 如 https://api.openai.com/v1/chat/completions 或 http://127.0.0.1:11434/v1/chat/completions（本地）
      model: '',            // 模型名（如 deepseek-chat / gpt-4o-mini / qwen2.5:14b）
      apiKey: '',          // 仅存本地 config.json（0600），不随包分发；本地模型可留空
      failMode: 'closed',  // closed = AI 出错/超时时拒单（默认，fail-safe）；open = 出错放行
      cooldownMs: 900000,  // 每标的判定有效期（15 分钟）：期内直接复用上次判定，省 API 费用
      timeoutMs: 20000,    // 单次调用超时
      temperature: 0,      // 0 = 判定尽量稳定
      maxTokens: 200,
    },
    // 显示层开关（「我的仓位」/悬浮窗显示哪些仓）。纯显示口径，不参与任何风控计算。
    // 2026-12-04 用户要求：程序仓与手动仓彻底分开，不再有「手动加仓并入程序仓」开关。
    view: {
      showProgramPositions: true,   // 显示程序仓（程序下单的仓位）
      showManualPositions: false,   // 显示手动仓（网页/手动开的仓）
    },
  };
}

function deepMerge(base, over) {
  if (Array.isArray(over)) return over.slice();
  if (over && typeof over === 'object' && base && typeof base === 'object' && !Array.isArray(base)) {
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
    return out;
  }
  return over === undefined ? base : over;
}

// 去掉 UTF-8 BOM。Windows 记事本 / PowerShell Set-Content 默认会写 BOM，
// 而 JSON.parse 遇到 BOM 直接抛 "Unexpected token '﻿'" —— 用户手改配置后打不开界面。
export function stripBom(s) {
  return String(s).replace(/^\uFEFF/, '');
}

// 供常驻循环（tradeLoop/watchLoop）热更新使用：重读运行副本，并把「锁定的状态文件路径」
// 覆盖回去 —— 参数（间隔/风控/策略等）可以即时生效，但台账/日志文件的落点绝不能随配置漂移，
// 否则熔断状态、程序台账、事件日志会在一次「保存配置」后换文件，导致历史丢失、重复开仓。
// 返回 null 表示读取/解析失败，调用方 fail-safe 沿用上一份配置。
export function reloadLoopConfig(configFile, locks = {}) {
  try {
    const fresh = loadConfig(configFile);
    const { programLedger, logPath } = locks;
    if (programLedger != null || logPath != null) {
      fresh.engine = { ...(fresh.engine || {}) };
      if (programLedger != null) fresh.engine.programLedger = programLedger;
      if (logPath != null) fresh.engine.logPath = logPath;
    }
    return fresh;
  } catch {
    return null;
  }
}

export function loadConfig(file) {
  const p = resolve(file);
  let user = {};
  if (existsSync(p)) {
    try {
      user = JSON.parse(stripBom(readFileSync(p, 'utf8')));
    } catch (e) {
      throw new Error(`配置文件解析失败 ${p}: ${e.message}`);
    }
  }
  // 兼容旧配置：profile 名已不再是用户要填的东西（账户改为 UID 绑定）。
  // 若旧文件里仍是 [待补充] 占位，直接丢掉，避免它继续出现在未确认清单里；
  // 若旧文件里填了真实 profile 名，保留（引擎仍会用 --profile 传下去）。
  if (user && typeof user === 'object' && 'profile' in user) {
    if (String(user.profile ?? '').includes('[待补充')) {
      delete user.profile;
    }
  }
  return deepMerge(defaultConfig(), user);
}

// 配置里的 allowedInstTypes 只能收窄、不能扩权：永远返回 ALLOWED_INST_TYPES 的子集。
// 字段缺失（非数组）→ 兼容旧配置，回落全部；显式空数组 → 返回空（表示技术策略不跑任何标的，
// 此时可以只靠 allowedBotTypes 里的机器人范围运行；「合计至少一项」由 normalizeScopeSelection 校验）。
export function allowedInstTypes(config) {
  const raw = config?.scope?.allowedInstTypes;
  if (!Array.isArray(raw)) return [...ALLOWED_INST_TYPES];
  return ALLOWED_INST_TYPES.filter((t) =>
    raw.some((x) => String(x).toUpperCase() === t));
}

// 机器人交易范围（多选，可为空 = 不启用机器人；字段缺失/非数组同样视为空）。
export function allowedBotTypes(config) {
  const raw = config?.scope?.allowedBotTypes;
  if (!Array.isArray(raw)) return [];
  return BOT_SCOPE_TYPES.filter((t) =>
    raw.some((x) => String(x).toUpperCase() === t));
}

// 机器人类型 → 隐含底层 instType 集合（保序、去重）。
export function botInstTypesFor(botTypes) {
  const list = Array.isArray(botTypes) ? botTypes : [];
  const out = [];
  for (const t of list) {
    const inst = BOT_SCOPE_INST[String(t || '').toUpperCase()];
    if (inst && !out.includes(inst)) out.push(inst);
  }
  return out;
}

// 交易目标实际允许的 instType 集合 = 技术类型 allowedInstTypes ∪ 机器人隐含类型。
// 用于 inspectInstruments / tradeTargetsOf：只勾机器人类型时，其隐含的 SWAP/SPOT 标的仍要进目标。
export function scopeAllowedInstTypes(config) {
  const tech = allowedInstTypes(config);
  const bot = botInstTypesFor(allowedBotTypes(config));
  return ALLOWED_INST_TYPES.filter((t) => tech.includes(t) || bot.includes(t));
}

// 机器人类型规范化（纯函数）：未知类型拒绝；允许空数组（= 不启用机器人）。
export function normalizeBotScopeTypes(raw) {
  if (!Array.isArray(raw)) throw new Error('botTypes 必须是数组，如 ["CONTRACT_GRID","SPOT_GRID"]');
  const want = [...new Set(raw.map((t) => String(t || '').toUpperCase()).filter(Boolean))];
  const bad = want.filter((t) => !BOT_SCOPE_TYPES.includes(t));
  if (bad.length) {
    throw new Error(`机器人交易范围仅限 ${BOT_SCOPE_TYPES.join('/')}，拒绝 ${bad.join('/')}（未知类型）`);
  }
  return want;
}

// 八项合计规范化（纯函数）：技术类型数组允许为空（只勾机器人时），但两者合计至少一项。
export function normalizeScopeSelection(typesRaw, botTypesRaw) {
  const typesList = Array.isArray(typesRaw) ? typesRaw : [];
  const botTypes = normalizeBotScopeTypes(botTypesRaw);
  const types = typesList.length ? normalizeScopeTypes(typesList) : [];
  if (types.length === 0 && botTypes.length === 0) {
    throw new Error('至少要保留一种交易范围，否则自动买卖零目标（零下单）');
  }
  return { types, botTypes };
}

// 界面「交易范围」提交的类型清单 → 规范化 + 校验（纯函数，便于离线单测）。
// 规则：每项必须在 ALLOWED_INST_TYPES 内（四类型都可选，期权仅买方）；
//       去重、大写；空数组拒绝（自动买卖零目标 = 零下单，属误操作）。
export function normalizeScopeTypes(raw) {
  if (!Array.isArray(raw)) throw new Error('types 必须是数组，如 ["SWAP","FUTURES"]');
  const want = [...new Set(raw.map((t) => String(t || '').toUpperCase()).filter(Boolean))];
  const bad = want.filter((t) => !ALLOWED_INST_TYPES.includes(t));
  if (bad.length) {
    throw new Error(`交易类型仅限 ${ALLOWED_INST_TYPES.join('/')}，拒绝 ${bad.join('/')}（未知类型）`);
  }
  if (want.length === 0) throw new Error('至少要保留一种交易类型，否则自动买卖零目标（零下单）');
  return want;
}

// 涨跌% 基准：'today' = 北京时间今日 00:00 开盘（OKX 字段 sodUtc8，与 App 行情列表一致，默认）；
//            '24h'   = 滚动 24 小时（OKX 字段 open24h）。
// 两者可差好几个百分点（例如某天全市场 24h 涨 5%、今日跌 1.5%），界面必须与用户所见同口径。
export const CHANGE_BASES = Object.freeze(['today', '24h']);
export function changeBasisOf(config) {
  const b = String(config?.watch?.changeBasis || '').trim().toLowerCase();
  return CHANGE_BASES.includes(b) ? b : 'today';
}

// 行情刷新间隔（毫秒）：界面看板、桌面悬浮窗、服务端 ticker 缓存共用这一个值。
// 下限 2000ms 是硬下限，理由见 docs/DETAIL.md「刷新频率」：
//   一轮全市场 tickers = 3 次 CLI（SPOT/SWAP/FUTURES），本机实测 1.5~1.8s；
//   OKX 行情接口官方限速 20 次/2s（按 IP），再快只会排队，不会更快。
export const REFRESH_MIN_MS = 2000;
export const REFRESH_MAX_MS = 60000;
export const REFRESH_DEFAULT_MS = 3000;
export function refreshMsOf(config) {
  const n = Number(config?.watch?.refreshMs);
  if (!Number.isFinite(n) || n <= 0) return REFRESH_DEFAULT_MS;
  return Math.min(REFRESH_MAX_MS, Math.max(REFRESH_MIN_MS, Math.round(n)));
}

// 涨跌% = (last − 基准) / 基准 × 100，保留 2 位。基准缺失时返回 null（界面显示 —）。
// 只做算术，不联网、不下单，可安全用于测试。
// 注意：Number(null) === 0、Number('') === 0，会算出 -100% 这种假跌幅，
// 所以先把 null/undefined/空白统一判为无效，再转数字。
function numOrNaN(v) {
  if (v == null) return NaN;
  if (typeof v === 'string' && v.trim() === '') return NaN;
  return Number(v);
}
export function changePct(last, open24h, basis = 'today', sodUtc8 = null) {
  const l = numOrNaN(last);
  const primary = numOrNaN(basis === '24h' ? open24h : sodUtc8);
  const fallback = numOrNaN(open24h);
  const o = Number.isFinite(primary) && primary !== 0 ? primary : fallback;
  if (!Number.isFinite(l) || !Number.isFinite(o) || o === 0) return null;
  return Math.round(((l - o) / o) * 10000) / 100;
}

// 自定义盯盘货币：归一化 + 格式校验 + 去重。只读用途，允许 SPOT/OPTION 参考价。
export function watchSymbols(config) {
  const raw = config?.watch?.symbols;
  if (!Array.isArray(raw)) return [];
  const out = [], seen = new Set();
  for (const s of raw) {
    const obj = (typeof s === 'string') ? { instId: s, instType: 'SWAP' } : s;
    if (!obj || typeof obj !== 'object') continue;
    const instId = String(obj.instId || '').trim();
    const instType = String(obj.instType || 'SWAP').toUpperCase();
    if (!isValidInstId(instId) || isPending(instId)) continue;
    if (!WATCHABLE_INST_TYPES.includes(instType) || isPending(instType)) continue;
    if (seen.has(instId)) continue;
    seen.add(instId);
    out.push({
      instId,
      instType,
      sector: (typeof obj.sector === 'string' && obj.sector) || '自定义盯盘货币',
    });
  }
  return out.slice(0, 100);
}

// 展平已确认交易标的：只认 scope.sectors 里 instId 合法、instType 在期货/合约白名单内的条目。
// 越界条目（SPOT/OPTION 等）不返回，单独记入 excluded 供界面提示与门禁拦截。
export function inspectInstruments(config) {
  const allowed = scopeAllowedInstTypes(config);
  const sectors = config?.scope?.sectors;
  const instruments = [], excluded = [], seen = new Set();
  if (sectors && typeof sectors === 'object') {
    for (const [sector, list] of Object.entries(sectors)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const instId = String(item.instId || '').trim();
        const instType = String(item.instType || '').toUpperCase();
        if (!isValidInstId(instId) || isPending(instId) || isPending(instType)) continue;
        if (!allowed.includes(instType)) {
          excluded.push({
            instId, instType, sector,
            reason: `类型 ${instType} 不在交易范围（仅 ${allowed.join('/')}）`,
          });
          continue;
        }
        if (seen.has(instId)) continue;
        seen.add(instId);
        instruments.push({ ...item, instId, instType, sector });
      }
    }
  }
  return { instruments, excluded };
}

// 兼容旧调用方：只要已确认标的数组。
export function flattenInstruments(config) {
  return inspectInstruments(config).instruments;
}

// 盯盘清单 = 自定义盯盘货币 ∪ 已确认交易标的（按 instId 去重）。
export function watchListOf(config, instruments) {
  const out = [], seen = new Set();
  for (const i of [...watchSymbols(config), ...(instruments || [])]) {
    if (seen.has(i.instId)) continue;
    seen.add(i.instId);
    out.push(i);
  }
  return out;
}

// 交易目标 = 已确认交易标的(scope.sectors) ∪ 盯盘货币里类型在 scope.allowedInstTypes 内的那些。
// 用户已确认：盯盘的货币也可以交易，所以它们要进扫描、能被下单；
// 是否纳入仍由 scope.allowedInstTypes 决定（四种类型都可勾选）。
export function tradeTargetsOf(config, instruments) {
  const allowed = scopeAllowedInstTypes(config);
  const out = [], seen = new Set();
  for (const i of [...(instruments || []), ...watchSymbols(config)]) {
    if (seen.has(i.instId)) continue;
    if (!allowed.includes(String(i.instType || '').toUpperCase())) continue;
    seen.add(i.instId);
    out.push(i);
  }
  return out;
}

const TRADE_PENDING_PREFIXES = [
  '$.mode', '$.account', '$.scope', '$.strategy', '$.risk',
];

// 这两项不要求用户手填：它们的值由 positionPct × leverage 在运行时按实时权益派生。
// 所以它们出现在 defaultConfig 里只是「说明文字」，不算未确认项。
export const DERIVED_RISK_KEYS = Object.freeze(['maxOrderSize', 'maxTotalPosition']);

// 配置里真正需要用户确认的 [待补充] 项（剔除派生项）。
export function pendingOf(config) {
  return collectPending(config).filter(
    (p) => !DERIVED_RISK_KEYS.some((k) => p.path === `$.risk.${k}`),
  );
}

// 由档位 + 实时权益派生的名义金额上限。
// 权益不可用时返回 null（调用方应据此拒绝下单，而不是用一个假设本金）。
export function deriveRiskCaps(config, equityUsd) {
  const eq = Number(equityUsd);
  const posPct = Number(config?.risk?.positionPct);
  const lev = Number(config?.risk?.leverage);
  const explicitOrder = config?.risk?.maxOrderSize;
  const explicitTotal = config?.risk?.maxTotalPosition;

  const out = { maxOrderSize: null, maxTotalPosition: null, source: 'derived' };

  if (Number.isFinite(explicitOrder)) {
    out.maxOrderSize = Number(explicitOrder);
    out.source = 'explicit';
  }
  if (Number.isFinite(explicitTotal)) {
    out.maxTotalPosition = Number(explicitTotal);
    out.source = 'explicit';
  }

  if (Number.isFinite(eq) && eq > 0 && Number.isFinite(posPct) && Number.isFinite(lev)) {
    const notionalCap = eq * (posPct / 100) * lev;
    if (out.maxOrderSize == null) out.maxOrderSize = notionalCap;
    if (out.maxTotalPosition == null) out.maxTotalPosition = notionalCap * 3;
  }
  return out;
}

// 门禁：返回可否交易 / 可否盯盘 / 全部待补充项 / 阻断原因。
export function preflight(config) {
  const pending = pendingOf(config);
  const { instruments, excluded } = inspectInstruments(config);
  const watchList = watchListOf(config, instruments);
  // 交易目标 = scope.sectors ∪ 盯盘里的 SWAP/FUTURES（用户已确认盯盘合约也能交易）
  const tradeTargets = tradeTargetsOf(config, instruments);
  const blockers = [];
  const confirmedInstIds = new Set(tradeTargets.map((i) => i.instId));

  if (!['demo', 'live'].includes(config.mode)) {
    blockers.push('mode 未确认（需填 "demo" 或 "live"，默认停在模拟盘语义）');
  }
  if (tradeTargets.length === 0) {
    blockers.push(`交易目标为空（scope.sectors 与盯盘货币里都没有 ${scopeAllowedInstTypes(config).join('/')}）→ 零订阅、零下单`);
  }
  if (excluded.length) {
    blockers.push(`交易范围越界：${excluded.length} 个标的类型不在允许范围（${scopeAllowedInstTypes(config).join('/')}），已排除，请清理 scope.sectors`);
  }
  if (config.engine?.enabled !== true) {
    blockers.push('engine.enabled=false（自动买卖总开关关闭）');
  }
  if (config.engine?.dryRun !== false) {
    blockers.push('engine.dryRun=true（演练模式，不会真实下单）');
  }
  // 账户绑定：只认「填了 UID 且被官方 CLI 读回校验通过」。
  {
    const a = config.account || {};
    const uidText = String(a.uid ?? '');
    if (!/^[0-9]{6,32}$/.test(uidText.trim())) {
      blockers.push('账户未绑定 UID（account.uid 待补充或格式不对）');
    } else if (!a.verifiedAt) {
      blockers.push(`账户 UID ${uidText.trim()} 尚未校验（请在设置界面点「绑定并校验」，由官方 CLI 读回比对）`);
    }
  }
  const tradePending = pending.filter((p) =>
    TRADE_PENDING_PREFIXES.some((pre) => p.path === pre || p.path.startsWith(pre + '.'))
  );
  if (tradePending.length) {
    blockers.push(`策略/风控/账户/范围/模式仍有 ${tradePending.length} 项 [待补充]`);
  }

  return {
    canTrade: blockers.length === 0,
    canWatch: watchList.length > 0,
    confirmedInstIds,
    instruments,
    tradeTargets,
    excludedInstruments: excluded,
    watchList,
    watchCount: watchList.length,
    allowedInstTypes: allowedInstTypes(config),
    allowedBotTypes: allowedBotTypes(config),
    pending,
    blockers,
  };
}
