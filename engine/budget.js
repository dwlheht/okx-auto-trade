// engine/budget.js
// 「程序可支配总金额」与「程序自有仓位台账」。
//
// 两条硬规则：
//   1) 自动买卖最多只能用 engine.budgetUsd 这笔钱（按保证金占用计），超了就不下单。
//   2) 程序只认自己开的仓位。用户手工下的仓，既不计入程序已用金额，
//      也不会让程序因为「账户仓位太满」而误判 —— 更不会去平/撤用户的仓。
//
// 程序自己的仓位靠本地台账记录（data/program_positions.json）：
// 下单成功时记一笔 { instId, posSide, sz, margin, notional, ordId, clOrdId, ts }，
// 每轮用交易所真实持仓对账：仓位没了就把台账条目删掉（额度自动释放）；
// 仓位还在但张数变少（部分平仓）就按比例缩记账本。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_LEDGER = './data/program_positions.json';

function isPendingText(v) {
  return typeof v !== 'string' || v.trim() === '' || v.includes('[待补充');
}

// 解析 engine.budgetUsd。没填 / 非数字 / <= 0 一律视为「未设置」→ 不允许自动买卖。
export function budgetOf(config) {
  const v = config?.engine?.budgetUsd;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return { ok: true, budget: v, reason: null };
  }
  if (typeof v === 'string' && !isPendingText(v)) {
    const n = Number(v.trim());
    if (Number.isFinite(n) && n > 0) return { ok: true, budget: n, reason: null };
  }
  return {
    ok: false,
    budget: null,
    reason: `程序可支配总金额未设置或不是正数（engine.budgetUsd=${JSON.stringify(v ?? null)}）`,
  };
}

// 单笔金额的风险基数：优先用程序额度闸 budgetUsd，而不是账户全部 USDT。
// 程序只应动用分配给自己的额度；账户里其它资金不计入单笔风险。
// budget 缺失时回退账户权益（此时 budget_missing 会让预算闸 fail-closed 拒单，不会真下单）。
// 抽成纯函数便于回归测试（2026-12-03 用户要求：单笔金额按额度闸计算）。
export function sizingEquityOf(budget, accountEquity) {
  const b = Number(budget);
  if (Number.isFinite(b) && b > 0) return b;
  return Number(accountEquity);
}

// 单笔登记前的预算判定：已用保证金 + 本单保证金 不能超过总额。
export function budgetCheck({ budgetUsd, usedMargin, needMargin }) {
  const budget = Number(budgetUsd);
  const used = Number(usedMargin) || 0;
  const need = Math.abs(Number(needMargin) || 0);
  if (!Number.isFinite(budget) || budget <= 0) {
    return { pass: false, reason: '程序可支配总金额未设置（engine.budgetUsd）→ 不允许自动买卖' };
  }
  if (used + need > budget) {
    return {
      pass: false,
      reason: `程序已用保证金 ${used.toFixed(2)} + 本单 ${need.toFixed(2)} 将超过可支配总额 ${budget.toFixed(2)} USDT`,
    };
  }
  return { pass: true, reason: null };
}

export function ledgerPath(config) {
  const p = config?.engine?.programLedger || DEFAULT_LEDGER;
  return resolve(p);
}

export function readLedger(config) {
  const p = ledgerPath(config);
  if (!existsSync(p)) return { entries: [], error: null };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const entries = Array.isArray(raw?.entries) ? raw.entries.filter((e) => e && typeof e === 'object' && e.instId) : [];
    return { entries, error: null };
  } catch (e) {
    // 台账坏了不能当成「程序没有仓位」（那会超预算）→ 交给调用方按失败处理
    return { entries: [], error: `台账读取失败 ${p}: ${e.message}` };
  }
}

export function writeLedger(config, entries) {
  const p = ledgerPath(config);
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${JSON.stringify({ entries }, null, 2)}\n`, 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 程序单标记：clOrdId 以 okxa 开头（makeClOrdId 生成）。仅用于统计「程序开了多少」。
export const PROGRAM_CL_ORD_PREFIX = 'okxa';

// 从成交明细里算出「程序这笔仓现在还剩下多少张」。
// fills 是 okx <swap|futures> fills --instId <id> 的行（字段 clOrdId / side / fillSz / posSide / fillTime）。
//
// 为什么不能只数 clOrdId 带前缀的成交：程序开的仓可能被用户用「手工单」卖掉，
// 那笔平仓单 clOrdId 是纯数字、不带 okxa 前缀，但它减的正是程序的仓。
// 所以判定口径是「从程序开仓时刻起，该合约该方向的净持仓变化」：
//   开仓后买入 +、卖出 -，净额就是程序仓剩余（交易所平仓按 FIFO，净额归零即程序仓已不存在）。
// openedAtMs 允许一点容差：下单到成交有几毫秒到几秒的延迟（实测 entry.ts 比 fillTime 晚 ~120ms）。
// 返回 { net, opened, closed }，net 为净张数（>=0）。
const FILL_TIME_TOLERANCE_MS = 5000;

// 净张数浮点残差阈值：交易所成交张数是小数，开仓/平仓累加后理论归零，
// 但 IEEE754 会残留 ~1e-15 的量级（实测平掉 21.37 张 SOL 空单后 net=7.1e-15）。
// 若不过滤，programExposureFromFills 的 `net > 0` 会把它当成「仍持有程序敞口」→
// fail-closed 每轮补记台账 + 暂停开新仓，永久卡死交易循环。
// 最小合法 lotSz 是 0.01 张，1e-8 比它小 6 个数量级，绝不会误伤真实持仓。
export const NET_EPSILON = 1e-8;

export function netOwnFromFills(fills, posSide, openedAtMs) {
  // OKX fills 默认「从新到旧」返回，但净额计算里的 FIFO 扣减（net -= min(net, sz)）
  // 必须从「从旧到新」算，否则中间的减会被 clamp 截断、残留假的净敞口。
  // （2026-11-30 事故：ETH 程序仓全部平完后，从新到旧算残留 net=0.28 → 被误补记成程序仓。）
  // 原版用简单加减（交换律成立）时顺序无所谓；改成 FIFO 扣减后必须显式排序。
  const rows = Array.isArray(fills)
    ? [...fills].sort((a, b) => (Number(a?.fillTime ?? a?.ts) || 0) - (Number(b?.fillTime ?? b?.ts) || 0))
    : [];
  const want = String(posSide || '').toLowerCase();
  const since = Number(openedAtMs) > 0 ? Number(openedAtMs) - FILL_TIME_TOLERANCE_MS : 0;
  // 多空开仓方向相反：多头开仓=buy、平仓=sell；空头开仓=sell、平仓=buy。
  // 2026-11-26 事故：这里曾写死「buy+ / sell-」的多头口径，空单被算成净额 0 →
  // 台账被 reconcile 误清 → 去重失效 → 重复开仓累积到预算 7 倍。方向必须按 posSide 定。
  const isShort = want === 'short';
  const openSide = isShort ? 'sell' : 'buy';
  const closeSide = isShort ? 'buy' : 'sell';
  let net = 0;
  let opened = 0;
  let closed = 0;
  for (const f of rows) {
    if (!f || typeof f !== 'object') continue;
    // 有 posSide 时严格比对；成交行没带 posSide 就不筛（老接口可能没有）
    if (want && f.posSide && String(f.posSide).toLowerCase() !== want) continue;
    // 只看程序开仓之后的成交（更早的手工仓与这笔程序仓无关）
    const t = Number(f.fillTime ?? f.ts) || 0;
    if (since && t && t < since) continue;
    const sz = Math.abs(Number(f.fillSz) || 0);
    if (!(sz > 0)) continue;
    const side = String(f.side || '').toLowerCase();
    const isProgram = String(f.clOrdId || '').startsWith(PROGRAM_CL_ORD_PREFIX);
    if (side === openSide) {
      // 2026-11-30 事故：手动开仓（clOrdId 空/非 okxa）曾被算进 net，导致
      // programExposureFromFills 把用户手工开的仓误判为程序敞口、补记进台账
      // （真实案例：程序仓 0.26 已被手动平掉，随后手动开 ETH long 1.84，
      //   net 被算成 1.84 → 补记成程序仓 → 悬浮窗/我的仓位混入手动仓）。
      // 程序敞口只统计程序自己的开仓；手动开仓再也不进 net。
      if (isProgram) { net += sz; opened += sz; }
    } else if (side === closeSide) {
      // 平仓（手动或程序挂的 OCO 都算）只减到程序净额为止，不会减成负数。
      // FIFO：平掉的是最早开的程序仓；减完即程序仓不存在，后续手动开仓与程序无关。
      const dec = Math.min(net, sz);
      net -= dec;
      closed += sz;
    }
  }
  // 浮点残差归零：|net| 小于阈值视为已平仓（见 NET_EPSILON 注释）。
  if (Math.abs(net) < NET_EPSILON) net = 0;
  return { net: Math.max(0, net), opened, closed };
}

// 对账：把台账条目和交易所真实持仓行对齐，算出「程序自己还占着多少」。
// positionRows 是 okx account positions 的行（字段 instId / posSide / pos / notionalUsd / margin）。
// fillsByInst 可选：{ 'INSTID': [成交行...] }。给了就用「程序单成交净额」判定程序仓是否还在，
// 避免「台账里那笔早被手工卖掉、实盘只剩用户人工仓」时被 min(台账, 实盘) 误判成程序仓。
// 现货 SPOT 不出现在 account positions 里：第三参 fillsByInst 之外的第四参 spotRows 提供
// 从 account.balance coin 明细构造的 pseudo 持仓行（instId='BTC-USDT', posSide='long', pos=币数量）。
// 不传 spotRows 时，现货台账条目会因「实盘找不到」被 dropped —— 调用方务必传入。
// 新下单宽限期（毫秒）：刚下的单，交易所持仓快照/成交明细往往还没反映出来
// （data_refresher 3~9 秒一轮，fills 还可能有更长的延迟）。
// 这段时间里若把台账条目当成「已平仓」删掉，下一轮 decide() 就看不到仓位 →
// 同一根 K 线会重复开仓（2026-11-29 模拟盘 SOL 两笔 21.25 张即此原因）。
// 宽限期内一律按台账数值占用额度：宁可保守不多下单，也不重复开仓。
export const LEDGER_GRACE_MS = 180000;

export function reconcile(entries, positionRows, fillsByInst, spotRows, opts = {}) {
  const rows = [
    ...(Array.isArray(positionRows) ? positionRows : []),
    ...(Array.isArray(spotRows) ? spotRows : []),
  ];
  const fillsMap = fillsByInst && typeof fillsByInst === 'object' ? fillsByInst : null;
  const graceMs = Number.isFinite(Number(opts.graceMs)) ? Number(opts.graceMs) : LEDGER_GRACE_MS;
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();

  // 这笔台账条目是否还在宽限期内、且成交里看不到它已平仓的信号。
  const stillFresh = (e, fillsFor) => {
    const ts = Date.parse(e.ts) || 0;
    if (!(ts > 0)) return false;
    const age = now - ts;
    if (age < 0 || age >= graceMs) return false;
    // 成交里已经能看到这笔程序单、且净额已归零 → 确实平了，不硬留。
    if (Array.isArray(fillsFor) && e.clOrdId) {
      const seen = fillsFor.some((f) => String(f && f.clOrdId || '') === String(e.clOrdId));
      if (seen) {
        const own = netOwnFromFills(fillsFor, e.posSide, ts);
        if (!(own.net > 0)) return false;
      }
    }
    return true;
  };
  const live = new Map();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const sz = Math.abs(Number(r.pos) || 0);
    if (!(sz > 0)) continue;
    const key = `${r.instId}|${r.posSide || 'net'}`;
    const prev = live.get(key);
    if (prev) prev.sz += sz;
    else {
      live.set(key, {
        sz,
        notionalUsd: Number(r.notionalUsd),
        margin: Number(r.margin),
      });
    }
  }

  const kept = [];
  const dropped = [];
  let margin = 0;
  let notional = 0;

  for (const e of entries) {
    const key = `${e.instId}|${e.posSide || 'net'}`;
    const hit = live.get(key);
    const bookSz = Math.abs(Number(e.sz) || 0);
    const fillsFor = fillsMap ? fillsMap[String(e.instId).toUpperCase()] : null;

    if (!hit) {
      // 刚下单、快照还没反映：保留并按台账数值占额度，避免下一轮重复开仓。
      if (stillFresh(e, fillsFor)) {
        margin += Number(e.margin) || 0;
        notional += Number(e.notional) || 0;
        kept.push({ ...e });
        continue;
      }
      dropped.push(e);
      continue;
    }

    // 有成交明细时，先用「程序单成交净额」判定这笔程序仓是否还真实存在。
    // 实盘同向持仓可能全是用户手工开的（我们那笔早被卖掉），此时只看 hit.sz 会误判。
    let ownSz = Math.min(bookSz, hit.sz);
    if (fillsMap) {
      const fills = fillsFor;
      if (Array.isArray(fills)) {
        const own = netOwnFromFills(fills, e.posSide, Date.parse(e.ts) || 0);
        if (!(own.net > 0)) {
          // 成交还没到（宽限期内且看不到这笔程序单）→ 先按台账占额度
          if (stillFresh(e, fills)) {
            margin += Number(e.margin) || 0;
            notional += Number(e.notional) || 0;
            kept.push({ ...e });
            continue;
          }
          // 2026-12-01 重复开仓事故：fills 是滚动窗口，老仓的开仓成交会被挤出。
          // 此时 netOwnFromFills 因为「看不到程序开仓」算成 net=0，但交易所该方向仍有持仓。
          // 这就是「数据不足」，不是「确实平了」——必须 fail-closed 保留台账，
          // 绝不能 drop（AGENTS.md 3.1：宁可当仓还在，不可当没仓继续开）。
          //
          // 区分「确实平了」vs「数据不足」的依据：
          //   - 确实平了：own.opened > 0 且 own.closed >= own.opened（看到了开仓、也看到了等量平仓）；
          //   - 数据不足：own.opened === 0（压根没看到程序开仓成交）——被窗口挤出/接口缺历史。
          // 只有前者才允许 drop；后者只要交易所仍有持仓就保留。
          if (own.opened === 0 && hit.sz > 0) {
            margin += Number(e.margin) || 0;
            notional += Number(e.notional) || 0;
            kept.push({ ...e });
            continue;
          }
          dropped.push(e);
          continue;
        }
        // 程序净持仓可能比台账小（部分被手工平掉）→ 以两者较小者记账
        ownSz = Math.min(bookSz, own.net, hit.sz);
      }
    }

    if (!(ownSz > 0)) { dropped.push(e); continue; }
    const share = hit.sz > 0 ? ownSz / hit.sz : 0;

    // 交易所给的是整仓值；按张数占比切出属于程序的那一份。
    const ownNotional = Number.isFinite(hit.notionalUsd)
      ? Math.abs(hit.notionalUsd) * share
      : Number(e.notional) || 0;
    const ownMargin = Number.isFinite(hit.margin)
      ? Math.abs(hit.margin) * share
      : Number(e.margin) || 0;

    margin += ownMargin;
    notional += ownNotional;
    kept.push({ ...e, sz: ownSz, margin: ownMargin, notional: ownNotional });
  }

  return { kept, dropped, margin, notional };
}

// 程序下单专用的委托标记：交易所侧能一眼认出「这是自动程序下的」。
export function makeClOrdId(seq = 0) {
  const stamp = Date.now().toString(36);
  const n = String(seq % 1000).padStart(3, '0');
  return `okxa${stamp}${n}`.slice(0, 32);
}

// ---------- 预算硬约束：从交易所成交独立计算程序敞口（不依赖台账）----------
// 2026-11-26 事故教训：台账可能因 bug 失真（空单方向算反 → 被误清），
// 预算闸只信台账就会形同虚设。这里提供「从全市场程序成交算净敞口」的独立口径，
// 与台账对账值取大者，确保任何情况下都不会超预算。
//
// fillsByInst: { INSTID: [成交行...] }，每个标的的 fills（clOrdId/side/fillSz/posSide/fillTime）。
// opts.spotInstIds: Set<INSTID> —— 现货标的集合。现货 fills 没有 posSide，默认按 'long'
//   （现金账户只做多），否则会被误判成 short（openSide=sell）导致程序 buy 开仓漏检敞口。
// knownOpenedAt: { INSTID|posSide: 最早开仓毫秒 }，用于只统计程序开始交易后的成交。
// 返回 { marginUsd, notionalUsd, positions:[{instId,posSide,netSz}] }
// 保证金用「张数 × 每笔名义 / 杠杆」的保守估计：这里只做张数层面的敞口，
// 具体的保证金由调用方用真实持仓的 margin 字段按张数占比切分。
export function programExposureFromFills(fillsByInst, opts = {}) {
  const map = fillsByInst && typeof fillsByInst === 'object' ? fillsByInst : {};
  const spotIds = opts.spotInstIds instanceof Set ? opts.spotInstIds : new Set();
  // 期权同理：自动买卖只做买方（long），而且期权 fills 往往不带 posSide。
  // 若不特殊处理会落到默认 'short' → 拿 sell 当开仓方向 → 永远找不到程序开仓 → 漏检敞口（fail-open）。
  const optIds = opts.optionInstIds instanceof Set ? opts.optionInstIds : new Set();
  const out = { positions: [] };
  for (const [instId, rows] of Object.entries(map)) {
    if (!Array.isArray(rows)) continue;
    const key = String(instId).toUpperCase();
    const isSpot = spotIds.has(key);
    const isOption = optIds.has(key);
    // 按 posSide 分组：现货/期权无 posSide → 统一归到 long（只做多）。
    const sides = new Map();
    for (const f of rows) {
      if (!f || typeof f !== 'object') continue;
      const side = (isSpot || isOption) ? 'long' : String(f.posSide || 'short').toLowerCase();
      if (!sides.has(side)) sides.set(side, []);
      sides.get(side).push(f);
    }
    for (const [posSide, list] of sides) {
      // 只认 clOrdId 带 okxa 的开仓成交；纯手工仓不算程序敞口。
      const openSide = posSide === 'short' ? 'sell' : 'buy';
      const programOpens = list.filter((f) =>
        String(f.clOrdId || '').startsWith(PROGRAM_CL_ORD_PREFIX) &&
        String(f.side || '').toLowerCase() === openSide);
      if (!programOpens.length) continue; // 没有程序开仓 → 不是程序敞口
      const t0 = Math.min(...programOpens.map((f) => Number(f.fillTime ?? f.ts) || 0));
      const r = netOwnFromFills(list, posSide, t0);
      if (r.net > 0) out.positions.push({ instId, posSide, netSz: r.net, openedAtMs: t0 });
    }
  }
  return out;
}

// 2026-12-02 资金事故根因①修复：手动平仓只部分成交时，台账按比例缩减而不是整条删。
// 旧代码「下单成功就整条删」，残留仓位变野仓逃出预算闸 → 重复开仓超预算。
// 返回 { kept, remainSz, fullClose }：kept 是更新后的台账数组。
// entry 为要平的那条；filledSz 为真实成交张数（accFillSz）；allEntries 为完整台账。
export function applyCloseToLedger(allEntries, entry, filledSz) {
  const entries = Array.isArray(allEntries) ? allEntries : [];
  const bookSz = Math.abs(Number(entry?.sz) || 0);
  const filled = Math.abs(Number(filledSz) || 0);
  const remainSz = Math.max(0, bookSz - filled);
  const EPS = 1e-8;
  if (remainSz <= EPS) {
    return { kept: entries.filter((e) => e !== entry), remainSz: 0, fullClose: true };
  }
  const share = bookSz > 0 ? remainSz / bookSz : 0;
  return {
    kept: entries.map((e) => e === entry ? {
      ...e,
      sz: remainSz,
      margin: (Number(e.margin) || 0) * share,
      notional: (Number(e.notional) || 0) * share,
    } : e),
    remainSz,
    fullClose: false,
  };
}

// 2026-12-02 资金事故根因②修复：预算闸的占用下限。
// 台账可能因「手动平仓只部分成交却整条删台账」等 bug 失真（野仓逃出预算闸 →
// 重复开仓超预算 1262/1000）。这里从成交独立算出程序净敞口张数，
// 再用交易所真实持仓的「每保证金/张」折算成美元，得到程序真实占用的保证金。
// 预算闸必须用 max(台账占用, 本函数) 作为已用额度，野仓才能被计入。
// positionRows: 交易所真实持仓行 [{instId,posSide,pos,margin}]；
// exposure: programExposureFromFills 的结果（只认 clOrdId=okxa 的程序开仓净额）。
// opts.spotInstIds / optionInstIds：无 posSide 的品种归到 long。
// 返回 { marginUsd, positions:[{instId,posSide,netSz,perSzMargin,marginUsd}] }。
export function programExposureMargin(exposure, positionRows, opts = {}) {
  const rows = Array.isArray(positionRows) ? positionRows : [];
  const positions = [];
  let marginUsd = 0;
  for (const p of (exposure?.positions || [])) {
    const key = `${String(p.instId).toUpperCase()}|${String(p.posSide || '').toLowerCase()}`;
    const live = rows.find((r) =>
      `${String(r?.instId || '').toUpperCase()}|${String(r?.posSide || '').toLowerCase()}` === key);
    const liveSz = Math.abs(Number(live?.pos) || 0);
    if (!(liveSz > 0)) continue; // 交易所该方向无持仓 → 幽灵敞口，不计占用
    const liveMargin = Math.abs(Number(live?.margin) || 0);
    // 每保证金/张：优先用真实持仓的 margin/pos（权威）；没有才回退 0。
    const perSzMargin = liveMargin > 0 ? liveMargin / liveSz : 0;
    const own = Math.min(Math.abs(Number(p.netSz) || 0), liveSz); // 程序净额不会超过实仓
    const ownMargin = own * perSzMargin;
    marginUsd += ownMargin;
    positions.push({ instId: p.instId, posSide: p.posSide, netSz: own, perSzMargin, marginUsd: ownMargin });
  }
  return { marginUsd, positions };
}

// 补显示（台账漏记、成交确认的敞口）必须有交易所真实持仓支撑：
// 成交缓存滞后约 15s，程序仓被网页手动平掉后缓存里还是旧敞口，
// 若不做实仓交叉验证就会把手动仓/已平仓"复活"成程序仓（2026-12-03「我的仓位又算进手动仓」）。
// 特征：程序成交净额 ≈ 实仓张数才可信；若实仓合并了手动仓（净额 1.13、实仓 1.8），
// 二者明显不等 → 不补显示。容差取 max(0.02 张, 净额×2%)：覆盖取整/浮点误差，
// 远小于最小合法 lot 的合并量，不会放过手动仓。
export function exposureMatchesExchange(netSz, exchangePosSz) {
  const net = Math.abs(Number(netSz) || 0);
  const actual = Math.abs(Number(exchangePosSz) || 0);
  if (!(net > 0) || !(actual > 0)) return { ok: false, reason: '无净额或无实仓' };
  const tol = Math.max(0.02, net * 0.02);
  if (Math.abs(net - actual) <= tol) return { ok: true };
  return { ok: false, reason: `敞口 ${net} 与实仓 ${actual} 不一致（容差 ${tol.toFixed(3)}）` };
}

// 显示层判存活：程序台账里的一笔仓位，是否应该在「我的仓位」显示。
// 与 reconcile 同口径 fail-closed：只有「确实看到程序开仓+等量平仓，且交易所已无持仓」
// 才隐藏；数据不足（成交窗口挤出/认领仓时间口径对不上）时，交易所实仓还在就保留显示。
// 2026-12-01 事故后认领仓：entry.ts 是认领时间，真实开仓时间在 originalTs，
// 用错时间会把原始开仓成交过滤掉 → net=0 → 误判已平仓隐藏真实仓位。
export function programPositionVisible(entry, fills, exchangeHasPos) {
  const e = entry || {};
  const hasExchange = exchangeHasPos === true;
  // 认领仓以交易所实仓为最高权威：还在就显示，不看成交算法。
  if (e.claimed && hasExchange) return true;
  if (Array.isArray(fills)) {
    const openTs = Date.parse(e.originalTs || e.ts) || 0;
    const own = netOwnFromFills(fills, e.posSide, openTs);
    // 确实平了：明确看到程序开仓 + 等量平仓（own.opened>0 且 closed>=opened）→ 隐藏。
    // 2026-12-04 修复：这里原来还要求「交易所也没仓(!hasExchange)」才隐藏，导致
    // 程序仓被平掉后、用户又在同一标的手动新开仓时，旧台账条目被 fail-closed 兜底
    // 「交易所还有仓就显示」误保留 → 「我的仓位」把手动新仓当成程序仓显示。
    // 真实案例：ETH 程序空 1.18 在 14:03 已平，用户 23:14 手动开空 2.77，
    // 系统仍把 1.18 当程序仓显示，手动仓却因 showManualPositions=false 不显示 →
    // 用户看到的「程序仓」其实是手动仓。既然成交已明确证明程序仓平了，就直接隐藏，
    // 交易所里剩下的仓归手动仓口径（manualPositionsOf）处理。
    // 注意：只有 opened>0（确实看到程序开仓成交）才敢这么判；opened===0 是数据不足，
    // 仍走下面的 fail-closed 保留，避免成交窗口挤出时误隐藏真实程序仓。
    if (own.opened > 0 && own.closed >= own.opened) return false;
    // 净额明确 > 0 → 显示。
    if (own.net > 0) return true;
    // net=0 但 opened===0（数据不足）且交易所仍有仓 → fail-closed 显示。
    if (own.opened === 0 && hasExchange) return true;
  }
  // 无成交数据：交易所还有仓就显示；否则只有认领仓/数据不足时保留。
  if (hasExchange) return true;
  if (!Array.isArray(fills) && e.claimed) return true;
  return false;
}

// 手动仓识别（显示用，2026-12-03 用户要求「我的仓位和悬浮窗分仓显示」）：
// 交易所某一 instId|posSide 的合并持仓里，减去「程序自有仓」的部分，剩下的才是手动仓。
// 关键安全原则：宁可少算手动仓，也不能把程序仓误判成手动仓（历史上多次事故都是把
// 手工仓算进程序仓，反过来更危险的是把程序仓标成手动 → 用户以为程序没仓、误判风险）。
//   - programSz：程序台账/敞口确认的张数（显示层已有口径）。
//   - exchangeSz：交易所合并持仓张数。
//   返回手动仓张数 = max(0, exchangeSz - programSz)，容差内视为纯程序仓（不重复计手动）。
export function manualSizeOf(exchangeSz, programSz, tolerance = 0.02) {
  const ex = Math.abs(Number(exchangeSz) || 0);
  const pg = Math.abs(Number(programSz) || 0);
  if (!(ex > 0)) return 0;
  const tol = Math.max(0.02, Math.abs(Number(tolerance) || 0.02));
  const manual = ex - pg;
  if (manual <= tol) return 0;  // 差额在容差内 → 视为纯程序仓，不算手动
  return manual;
}

// 从交易所全仓快照里挑出「手动仓行」：对每个 instId|posSide，
// 用 exchangeSz 与该 key 的程序仓张数比对，超出部分标为手动仓。
// exchangeRows: data_refresher 的 account.positions 行（{instId,posSide,pos,avgPx,upl,margin,notionalUsd,lever}）。
// programMap: { 'INST|side': 程序仓张数 }（由显示层 programPositions 汇总）。
// 返回同样结构的行数组，source 固定 'manual'，pos 为手动部分张数。
export function manualPositionsOf(exchangeRows, programMap) {
  const rows = Array.isArray(exchangeRows) ? exchangeRows : [];
  const map = programMap && typeof programMap === 'object' ? programMap : {};
  const out = [];
  for (const r of rows) {
    if (!r || !r.instId) continue;
    const instId = String(r.instId).toUpperCase();
    const posSide = String(r.posSide || '').toLowerCase();
    const key = `${instId}|${posSide}`;
    const manualSz = manualSizeOf(r.pos, Number(map[key]) || 0);
    if (!(manualSz > 0)) continue;
    out.push({
      instId,
      posSide,
      pos: String(manualSz),
      exchangePos: String(Math.abs(Number(r.pos) || 0)),
      avgPx: r.avgPx ?? null,
      upl: r.upl ?? null,
      margin: r.margin ?? null,
      notionalUsd: r.notionalUsd ?? r.notional ?? null,
      lever: r.lever ?? null,
      source: 'manual',
      recovered: false,
      clOrdId: null,
      ts: null,
    });
  }
  return out;
}

// ---------------- 显示口径开关（config.view） ----------------
// 纯显示层，不参与风控/预算计算（引擎算预算始终走 engine/budget.js 自己的台账口径）。
//   showProgramPositions：显示程序仓（程序下单的仓位）
//   showManualPositions：显示手动仓（网页/手动开的仓）
//   manualCountsAsProgram：手动加仓并入程序仓口径（张数与交易所实仓对得上）
// 缺省口径：显示程序仓、不显示手动仓、手动加仓并入程序仓。
export function viewOptionsOf(config) {
  const v = (config && config.view) || {};
  return {
    showProgram: v.showProgramPositions !== false,
    showManual: v.showManualPositions === true,
    manualAsProgram: v.manualCountsAsProgram !== false,
  };
}

// 手动加仓并入程序仓（manualCountsAsProgram=true 时调用）：
// 同 instId|posSide 下，交易所合并持仓减去台账程序仓的差额 = 手动加仓部分。
// 差额并入程序仓行：pos 取交易所实仓全额，notional/margin/upl 按比例放大，
// 让「程序仓张数」与交易所真实持仓一致（修「我的仓位识别错误」）。
//
// 重要边界：只并入「台账里已有同标的同方向程序仓」的那个仓位的手动加仓部分。
// 台账完全没有该标的 → 那是纯手动仓，不自动变成程序仓（否则「程序仓」名不副实，
// 也会让用户误以为程序在管这个仓）。纯手动仓仍按 showManualPositions 开关单独列。
export function mergeManualIntoProgram(progPositions, manualRows) {
  const mrows = Array.isArray(manualRows) ? manualRows : [];
  const prog = Array.isArray(progPositions) ? progPositions : [];
  if (!mrows.length) return prog.slice();
  const keyOf = (p) => `${String(p?.instId || '').toUpperCase()}|${String(p?.posSide || '').toLowerCase()}`;
  const progKeys = new Set(prog.map(keyOf));
  const byKey = new Map();
  for (const m of mrows) {
    const k = keyOf(m);
    if (!progKeys.has(k)) continue;   // 台账没有该标的 → 纯手动仓，不并入
    byKey.set(k, (byKey.get(k) || 0) + Math.abs(Number(m?.pos) || 0));
  }
  const out = [];
  for (const p of prog) {
    const k = keyOf(p);
    const extra = byKey.get(k) || 0;
    if (!(extra > 0)) { out.push(p); continue; }
    const ex = Number(p.exchangePos);
    const own = Math.abs(Number(p.pos) || 0);
    const hasEx = Number.isFinite(ex) && ex > 0;
    const total = hasEx ? ex : (own + extra);
    // 实仓口径 vs 台账口径：
    //   · 有交易所实仓快照（exchangePos 有效）→ margin/notional/upl 取的就是实仓全额
    //     （ui/server.js 用 best.margin / best.notionalUsd / best.upl），**不能再乘比例**，
    //     否则显示的保证金会翻倍（实测 21.99 被放大成 51.63）。
    //   · 没有实仓快照 → margin/notional/upl 来自台账（只含程序那部分），
    //     才需要按 实仓/台账 的比例放大到全额。
    const scale = !hasEx && own > 0 ? total / own : 1;
    const grow = (val) => {
      if (val == null) return null;
      const n = Number(val);
      if (!Number.isFinite(n) || n === 0) return val;
      return n * scale;
    };
    out.push({
      ...p,
      pos: String(total),
      notional: grow(p.notional),
      margin: grow(p.margin),
      upl: grow(p.upl),
      includesManual: true,
      manualSz: extra,
    });
  }
  return out;
}

// 按显示开关收口：manualAsProgram 时先并入手动加仓再过滤；否则程序仓/手动仓分开给。
// manualAsProgram=true 时，只有「台账已有同标的同方向程序仓」的手动加仓被并入；
// 纯手动仓（台账完全没有该标的）不并入，仍按 showManualPositions 开关决定是否单列。
export function applyViewOptions(config, progPositions, manualPositions) {
  const v = viewOptionsOf(config);
  const prog = Array.isArray(progPositions) ? progPositions : [];
  const man = Array.isArray(manualPositions) ? manualPositions : [];
  if (v.manualAsProgram) {
    const merged = mergeManualIntoProgram(prog, man);
    const progKeys = new Set(merged.map((p) => `${String(p?.instId || '').toUpperCase()}|${String(p?.posSide || '').toLowerCase()}`));
    // 纯手动仓（没有对应程序仓行）单独列出，受 showManual 开关控制。
    const pureManual = man.filter((m) => !progKeys.has(`${String(m?.instId || '').toUpperCase()}|${String(m?.posSide || '').toLowerCase()}`));
    return {
      positions: v.showProgram ? merged : [],
      manual: v.showManual ? pureManual : [],
    };
  }
  return { positions: v.showProgram ? prog : [], manual: v.showManual ? man : [] };
}
