// engine/_test_partial.mjs
// 两段式部分止盈纯函数测试（engine/partial.js）。
// 覆盖：开关解析、比例兜底、第二段阈值解析、浮盈计算、张数一致性、方向一致性、
//       阶段推进（0→1→2）、旧台账 partialDone 兼容、第二段全平、默认 70%。
import {
  partialTakeOf, profitPctOf, partialTakePlan, partialStageOf, DEFAULT_PARTIAL_FRAC,
} from './partial.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' | ' + JSON.stringify(extra) : ''}`); }
};

// [1] partialTakeOf：开关、比例兜底、第二段阈值
{
  const off = partialTakeOf({});
  ok('[1] 缺省关闭', off.enabled === false && off.pct === 0);
  const zero = partialTakeOf({ partialTakePct: 0 });
  ok('[1] pct=0 关闭', zero.enabled === false && zero.pct === 0);
  const neg = partialTakeOf({ partialTakePct: -3 });
  ok('[1] pct 负数关闭', neg.enabled === false);
  const nan = partialTakeOf({ partialTakePct: 'abc' });
  ok('[1] pct 非数字关闭', nan.enabled === false);
  const on = partialTakeOf({ partialTakePct: 3.5 });
  ok('[1] pct=3.5 开启', on.enabled === true && on.pct === 3.5);
  ok('[1] 缺省比例 0.70', on.frac === DEFAULT_PARTIAL_FRAC && on.frac === 0.70);
  const frac = partialTakeOf({ partialTakePct: 3.5, partialTakeFrac: 0.3 });
  ok('[1] 显式比例生效', frac.frac === 0.3);
  // 比例越界一律兜底，绝不能因为写错就把仓全平
  for (const bad of [0, 1, 2, -1, 'x', null]) {
    ok(`[1] 比例越界兜底 ${JSON.stringify(bad)}`,
      partialTakeOf({ partialTakePct: 3.5, partialTakeFrac: bad }).frac === DEFAULT_PARTIAL_FRAC);
  }
  // 第二段阈值：必须 > 第一段，否则视为未配置（退化为单段）
  ok('[1] pct2 缺省=0', partialTakeOf({ partialTakePct: 3.5 }).pct2 === 0);
  ok('[1] pct2 合法', partialTakeOf({ partialTakePct: 3.5, partialTakePct2: 5 }).pct2 === 5);
  ok('[1] pct2 <= pct 视为关闭', partialTakeOf({ partialTakePct: 3.5, partialTakePct2: 3.5 }).pct2 === 0);
  ok('[1] pct2 非法视为关闭', partialTakeOf({ partialTakePct: 3.5, partialTakePct2: 'x' }).pct2 === 0);
}

// [2] profitPctOf：多空方向
{
  ok('[2] 多单涨 10% → +10', Math.abs(profitPctOf('long', 100, 110) - 10) < 1e-9);
  ok('[2] 多单跌 10% → -10', Math.abs(profitPctOf('long', 100, 90) + 10) < 1e-9);
  ok('[2] 空单跌 10% → +10', Math.abs(profitPctOf('short', 100, 90) - 10) < 1e-9);
  ok('[2] 空单涨 10% → -10', Math.abs(profitPctOf('short', 100, 110) + 10) < 1e-9);
  ok('[2] 方向缺失 → null', profitPctOf('', 100, 110) === null);
  ok('[2] 均价缺失 → null', profitPctOf('long', 0, 110) === null);
  ok('[2] 标记价缺失 → null', profitPctOf('long', 100, null) === null);
}

// 构造一条标准台账（第一段未做）
const mkEntry = (o = {}) => ({
  instId: 'SOL-USDT-SWAP', instType: 'SWAP', posSide: 'long', sz: 21.25,
  margin: 99.96, notional: 1499.4, tdMode: 'isolated', ...o,
});
const mkRow = (o = {}) => ({ instId: 'SOL-USDT-SWAP', posSide: 'long', pos: 21.25, avgPx: 70, markPx: 72.45, ...o });

// [3] 第一段正常触发（+3.5%，平 50%）
{
  const p = partialTakePlan({ entry: mkEntry(), row: mkRow(), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[3] 第一段触发', p.ok === true && p.stage === 1 && p.final === false);
  ok('[3] 减仓张数 = 台账 × 0.5', Math.abs(p.sz - 10.625) < 1e-9);
  ok('[3] 浮盈百分比正确', Math.abs(p.profitPct - 3.5) < 1e-9);
  ok('[3] 回传均价与标记价', p.avgPx === 70 && p.markPx === 72.45);
}

// [4] 第一段未达阈值不触发
{
  const p = partialTakePlan({ entry: mkEntry(), row: mkRow({ markPx: 71 }), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[4] 浮盈 1.43% 未达 3.5% → 不触发', p.ok === false && /未达/.test(p.reason));
  ok('[4] 给出当前浮盈', Math.abs(p.profitPct - (1 / 70 * 100)) < 1e-9);
}

// [5] 阶段推进：stage=1 走第二段，全平
{
  const e = mkEntry({ partialStage: 1, partialPct: 3.5, sz: 10.625 });
  const p = partialTakePlan({ entry: e, row: mkRow({ markPx: 75, pos: 10.625 }), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[5] 第二段触发', p.ok === true && p.stage === 2 && p.final === true);
  ok('[5] 第二段全平（sz = 台账剩余）', Math.abs(p.sz - 10.625) < 1e-9);
  ok('[5] 第二段用 pct2 触发（+7.14%）', Math.abs(p.profitPct - ((75 - 70) / 70 * 100)) < 1e-9);
  // 第二段未达 pct2 不触发（浮盈 4.28% < 5%）
  const p2 = partialTakePlan({ entry: e, row: mkRow({ markPx: 73, pos: 10.625 }), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[5] 第二段未达 pct2 → 不触发', p2.ok === false && /未达/.test(p2.reason));
  // 第二段未配置 pct2 → 不触发（退化为单段，剩余交 TP/SL）
  const p3 = partialTakePlan({ entry: e, row: mkRow({ markPx: 75, pos: 10.625 }), pct: 3.5, pct2: 0, frac: 0.5 });
  ok('[5] 第二段未配置 → 不触发', p3.ok === false && /未开启第二段/.test(p3.reason));
}

// [6] 两段都完成（stage=2）→ 跳过；旧 partialDone 兼容
{
  const p = partialTakePlan({ entry: mkEntry({ partialStage: 2 }), row: mkRow(), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[6] stage=2 → 跳过', p.ok === false && /均已完成/.test(p.reason));
  ok('[6] stageOf: 缺省=0', partialStageOf(mkEntry()) === 0);
  ok('[6] stageOf: partialDone=true → 1（兼容旧台账）', partialStageOf(mkEntry({ partialDone: true })) === 1);
  ok('[6] stageOf: partialStage=1 优先', partialStageOf(mkEntry({ partialStage: 1, partialDone: false })) === 1);
  ok('[6] stageOf: 非法值 → 0', partialStageOf(mkEntry({ partialStage: 9 })) === 0);
  // 旧台账 partialDone=true 无 partialStage → 视为第二段（浮盈需达 pct2=5%，markPx=75 时 +7.14%）
  const old = partialTakePlan({ entry: mkEntry({ partialDone: true }), row: mkRow({ markPx: 75 }), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[6] 旧台账走第二段', old.ok === true && old.stage === 2 && old.final === true);
}

// [7] 张数不一致（疑似叠加人工仓）→ 跳过
{
  const p = partialTakePlan({ entry: mkEntry(), row: mkRow({ pos: 42.5 }), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[7] 张数不一致 → 跳过', p.ok === false && /张数不一致/.test(p.reason));
  const p2 = partialTakePlan({ entry: mkEntry(), row: mkRow({ pos: 21.250001 }), pct: 3.5, pct2: 5, frac: 0.5 });
  ok('[7] 极小误差内视为一致', p2.ok === true);
}

// [8] 方向/存在性/参数非法
{
  ok('[8] 方向不一致 → 跳过',
    partialTakePlan({ entry: mkEntry(), row: mkRow({ posSide: 'short' }), pct: 3.5, pct2: 5, frac: 0.5 }).ok === false);
  ok('[8] 无持仓行 → 跳过',
    partialTakePlan({ entry: mkEntry(), row: null, pct: 3.5, pct2: 5, frac: 0.5 }).ok === false);
  ok('[8] pct<=0 → 跳过',
    partialTakePlan({ entry: mkEntry(), row: mkRow(), pct: 0, pct2: 5, frac: 0.5 }).ok === false);
  ok('[8] 第一段 frac 越界 → 跳过',
    partialTakePlan({ entry: mkEntry(), row: mkRow(), pct: 3.5, pct2: 5, frac: 1 }).ok === false);
  ok('[8] 台账 sz=0 → 跳过',
    partialTakePlan({ entry: mkEntry({ sz: 0 }), row: mkRow({ pos: 0 }), pct: 3.5, pct2: 5, frac: 0.5 }).ok === false);
}

// [9] 空单：价格下跌触发两段
{
  const p = partialTakePlan({
    entry: mkEntry({ posSide: 'short', sz: 0.66 }),
    row: mkRow({ posSide: 'short', pos: 0.66, avgPx: 100, markPx: 95 }),
    pct: 3.5, pct2: 5, frac: 0.5,
  });
  ok('[9] 空单跌 5% 触发第一段', p.ok === true && p.stage === 1 && Math.abs(p.sz - 0.33) < 1e-9);
  ok('[9] 空单浮盈为正', Math.abs(p.profitPct - 5) < 1e-9);
  const p2 = partialTakePlan({
    entry: mkEntry({ posSide: 'short', sz: 0.33, partialStage: 1 }),
    row: mkRow({ posSide: 'short', pos: 0.33, avgPx: 100, markPx: 90 }),
    pct: 3.5, pct2: 5, frac: 0.5,
  });
  ok('[9] 空单跌 10% 第二段全平', p2.ok === true && p2.final === true && Math.abs(p2.sz - 0.33) < 1e-9);
}

// [10] 现货：posSide 恒为 long，同样适用
{
  const p = partialTakePlan({
    entry: mkEntry({ instType: 'SPOT', instId: 'BTC-USDT', posSide: 'long', sz: 0.01 }),
    row: { instId: 'BTC-USDT', posSide: 'long', pos: 0.01, avgPx: 60000, markPx: 62100 },
    pct: 3.5, pct2: 5, frac: 0.5,
  });
  ok('[10] 现货 +3.5% 触发', p.ok === true && Math.abs(p.sz - 0.005) < 1e-12);
}

console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);
