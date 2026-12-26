// engine/_test_strategy.mjs —— 策略库/指标/仓位/风控 离线单测（用完可删）
import assert from 'node:assert/strict';
import { TIERS, TIER_IDS, STRATEGIES, riskPreset, matrix, preview, selected, normalizeTierId, tierById } from './strategies.js';
import { ascending, sma, ema, rsi, atr, macd, adx, donchianPrior } from './math.js';
import { computeSize } from './sizing.js';
import { parseCandles, roundToTick, roundToLot, primaryValue, parseIndicator } from './indicators.js';
import { riskCheck, pendingRiskFields, REQUIRED_RISK_KEYS } from './risk.js';
import { defaultConfig, deriveRiskCaps, pendingOf } from './config.js';
import { equityOfWith, isMissingInstrumentError, resetMissingInstrumentCache } from './strategy.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}

console.log('\n[1] 策略库结构');
t('3 个档位，顺序由激进到保守', () => {
  assert.deepEqual(TIER_IDS, ['aggressive', 'balanced', 'steady']);
  assert.equal(TIERS.length, 3);
});
t('11 个策略，每个策略 3 档参数齐全', () => {
  assert.equal(STRATEGIES.length, 11);
  for (const s of STRATEGIES) {
    assert.equal(Object.keys(s.tiers).length, 3, `${s.id} 档位数`);
    for (const tid of TIER_IDS) {
      assert.ok(s.tiers[tid], `${s.id} 缺档位 ${tid}`);
      for (const [k, v] of Object.entries(s.tiers[tid])) {
        assert.equal(typeof v, 'number', `${s.id}.${tid}.${k} 不是数值`);
      }
    }
  }
});
t('策略 id 唯一，且都注册了评估器', () => {
  const ids = STRATEGIES.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, '策略 id 有重复');
  assert.deepEqual(ids, [
    'donchian-breakout', 'ema-trend-pullback', 'macd-momentum', 'bollinger-reversion',
    'dual-ma-cross', 'volume-breakout', 'keltner-breakout',
    'volatility-squeeze', 'volume-energy', 'rsi-extreme', 'multi-factor-trend',
  ]);
});
t('11 个策略 × 3 档 = 33 行 matrix 且含风控字段', () => {
  const m = matrix();
  assert.equal(m.length, 33);
  for (const r of m) {
    assert.ok(Number.isFinite(r.positionPct), 'positionPct');
    assert.ok(Number.isFinite(r.leverage), 'leverage');
    assert.ok(Number.isFinite(r.riskPerTradePct), 'riskPerTradePct');
  }
});
t('riskPreset 三档梯度（2026-12-25 回溯整改：仓位/杠杆/单笔风险递减，止损/止盈递增）', () => {
  const ps = TIER_IDS.map((t) => riskPreset(t));
  for (let i = 1; i < ps.length; i++) {
    assert.ok(ps[i].positionPct < ps[i - 1].positionPct, `positionPct 档位 ${i} 未收紧`);
    assert.ok(ps[i].leverage < ps[i - 1].leverage, `leverage 档位 ${i} 未收紧`);
    assert.ok(ps[i].riskPerTradePct < ps[i - 1].riskPerTradePct, `riskPerTradePct 档位 ${i} 应严格递减`);
    assert.ok(ps[i].stopLossPct > ps[i - 1].stopLossPct, `stopLossPct 档位 ${i} 应严格递增（越保守止损越紧）`);
    assert.ok(ps[i].takeProfitPct > ps[i - 1].takeProfitPct, `takeProfitPct 档位 ${i} 应严格递增`);
  }
  // 单笔风险上限不超过 7%（2026-12-03 起由 9/6/3 → 统一 6%，2026-12-25 温和梯度 7/6/5）
  assert.ok(ps[0].riskPerTradePct <= 7, '激进档单笔风险不得超过 7%');
  for (const p of ps) {
    const rr = p.takeProfitPct / p.stopLossPct;
    assert.ok(rr >= 2.5 && rr <= 2.9, `盈亏比应在 2.5~2.9，实际 ${rr.toFixed(2)}`);
    // ATR 止损只收紧不放宽：slAtrMaxPct 不得超过本档固定止损，防止 computeSize 风险基数失真
    assert.ok(p.slAtrMult >= 0, 'slAtrMult 不得为负');
    assert.ok(p.slAtrMinPct > 0 && p.slAtrMaxPct <= p.stopLossPct,
      'slAtrMaxPct 必须 ≤ 本档 stopLossPct（ATR 只收紧不放宽）');
  }
  assert.equal(ps[0].circuitBreaker, true);
});
t('2026-12-25 回溯停用两个均值回归策略：保留定义、标记 disabled', () => {
  const off = STRATEGIES.filter((s) => s.status === 'disabled').map((s) => s.id);
  assert.deepEqual(off, ['bollinger-reversion', 'rsi-extreme']);
  assert.equal(STRATEGIES.length, 11, '停用不等于删除，仍保持 11 策略');
});
t('riskPreset 两段止盈：越保守触发越早、第一段统一平 70%', () => {
  const ps = TIER_IDS.map((t) => riskPreset(t));
  for (let i = 1; i < ps.length; i++) {
    // 越保守（i 越大）→ 两段触发越早（百分比越小）。
    assert.ok(ps[i].partialTakePct < ps[i - 1].partialTakePct, `partialTakePct 档位 ${i} 应递减（越保守越早）`);
    assert.ok(ps[i].partialTakePct2 < ps[i - 1].partialTakePct2, `partialTakePct2 档位 ${i} 应递减（越保守越早）`);
  }
  for (const p of ps) {
    // 第一段必须早于第二段、第二段必须早于最终止盈，否则永远等不到触发。
    assert.ok(p.partialTakePct > 0 && p.partialTakePct < p.partialTakePct2,
      'partialTakePct 必须落在 (0, partialTakePct2)');
    assert.ok(p.partialTakePct2 > 0 && p.partialTakePct2 < p.takeProfitPct,
      'partialTakePct2 必须落在 (0, takeProfitPct)');
    // 第一段统一平 70%（2026-12-20 用户要求），第二段固定全平。
    assert.equal(p.partialTakeFrac, 0.70, 'partialTakeFrac 三档统一 0.70');
    // 保证金层面的止损不能爆仓：SL% × 杠杆 < 100%。
    assert.ok(p.stopLossPct * p.leverage < 100, `${JSON.stringify(p)} 单次止损不会吃掉全部保证金`);
    // 2026-12-01 封顶 20x：逐仓爆仓距离 = 100/杠杆 - 维持保证金率(1%) 必须大于止损线，
    // 否则止损单尚未触发就先被强平。20x 时爆仓距离 4.0% > SL 3.2%，留 0.8% 插针余量。
    assert.ok((100 / p.leverage - 1) > p.stopLossPct,
      `${JSON.stringify(p)} 爆仓距离必须大于止损线，止损要先于强平触发`);
  }
});
t('selected 未选/选了无效档位都返回 null（不猜默认）', () => {
  const c = defaultConfig();
  assert.equal(selected(c), null);
  c.strategy.strategyId = 'macd-momentum';
  assert.equal(selected(c), null); // tier 仍是 [待补充]
  c.strategy.tier = 'balanced';
  const s = selected(c);
  assert.equal(s.strategy.id, 'macd-momentum');
  assert.equal(s.tier, 'balanced');
  assert.equal(s.params.adxMin, 22);
});

console.log('\n[2] 指标数学（用可手算的序列）');
t('sma 正确（等长数组，前 n-1 为 null）', () => {
  const s = sma([1, 2, 3, 4, 5], 5);
  assert.equal(s.length, 5);
  assert.equal(s[3], null);
  assert.equal(s[4], 3);
  assert.ok(sma([1, 2, 3], 5).every((v) => v === null));
});
t('ema 收敛到常数序列', () => {
  const e = ema(Array(50).fill(10), 10);
  assert.ok(Math.abs(e[49] - 10) < 1e-9);
});
t('rsi 全涨序列接近 100，全跌接近 0', () => {
  const up = Array.from({ length: 40 }, (_, i) => 100 + i);
  const dn = Array.from({ length: 40 }, (_, i) => 100 - i);
  assert.ok(rsi(up, 14).at(-1) > 99);
  assert.ok(rsi(dn, 14).at(-1) < 1);
});
t('atr 恒定振幅时等于振幅', () => {
  const cs = Array.from({ length: 30 }, (_, i) => ({
    open: 100, high: 101, low: 99, close: 100,
  }));
  const a = atr(cs, 14).at(-1);
  assert.ok(Math.abs(a - 2) < 1e-9, `atr=${a}`);
});
t('donchianPrior 不含当前根（关键口径）', () => {
  const cs = [
    { high: 10, low: 9 }, { high: 11, low: 10 }, { high: 12, low: 11 },
    { high: 99, low: 98 }, // 当前根，不应进入通道
  ];
  const d = donchianPrior(cs, 3);
  const i = cs.length - 1;
  assert.equal(d.upper[i], 12, `upper=${d.upper[i]}`);
  assert.equal(d.lower[i], 9, `lower=${d.lower[i]}`);
});
t('macd/adx 在合成数据上不抛且长度对齐', () => {
  const closes = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 5) * 5);
  const m = macd(closes);
  assert.equal(m.dif.length, closes.length);
  const cs = closes.map((c) => ({ open: c, high: c + 1, low: c - 1, close: c }));
  const a = adx(cs, 14);
  assert.equal(a.adx.length, cs.length);
  assert.ok(a.adx.filter((v) => v != null).length > 0);
});
t('ascending 翻转「最新在前」', () => {
  const out = ascending([{ ts: 3 }, { ts: 2 }, { ts: 1 }]);
  assert.deepEqual(out.map((x) => x.ts), [1, 2, 3]);
});

console.log('\n[3] 指标解析层（修 extractNumber 抽时间戳的 bug）');
t('primaryValue 对 RSI 单键取值，不会拿到 ts', () => {
  const raw = [{ data: [{ instId: 'BTC-USDT-SWAP', timeframes: { '1H': { indicators: { RSI: [{ ts: '1794751200000', values: { '14': '45.24' } }] } } } }], mode: 'demo', timestamp: 1794751200000 }];
  const p = parseIndicator(raw, '1H');
  assert.equal(p.ok, true, p.error);
  assert.equal(p.primary, 45.24);
  assert.equal(p.values['14'], 45.24); // values 已转成数值，不是字符串
  assert.notEqual(p.primary, 1794751200000); // 关键：绝不能再抽到 ts
});
t('primaryValue 对 BB 取 middle', () => {
  assert.equal(primaryValue('BB', { upper: 66229.5, middle: 64649.4, lower: 63069.3 }), 64649.4);
});
t('primaryValue 对 MACD 取 dif', () => {
  assert.equal(primaryValue('MACD', { dif: -282.3, dea: -494.0, macd: 423.4 }), -282.3);
});
t('parseCandles 最新在前 + confirmed 解析', () => {
  const raw = [
    ['1794751200000', '100', '110', '90', '105', '10', '1', '1000', '0'],
    ['1794747600000', '95', '105', '94', '100', '9', '1', '900', '1'],
  ];
  const cs = parseCandles(raw);
  assert.equal(cs.length, 2);
  assert.equal(cs[0].ts, 1794751200000);
  assert.equal(cs[0].confirmed, false);
  assert.equal(cs[1].confirmed, true);
});
t('roundToLot 向下取整，不足最小张数返回 null', () => {
  assert.equal(roundToLot(0.037, 0.01, 0.01), 0.03);
  assert.equal(roundToLot(0.004, 0.01, 0.01), null);
});
t('roundToTick 对齐最小变动价位', () => {
  assert.equal(roundToTick(100.06, 0.1), 100.1);
});

console.log('\n[4] 仓位换算（按真实权益，不假设本金）');
t('小权益 + 最小张数 -> 明确拒绝并给中文原因', () => {
  const r = computeSize({
    equityUsd: 4.45, price: 65000, ctVal: 0.01,
    positionPct: 20, leverage: 10, riskPerTradePct: 1.5, stopLossPct: 3,
    lotSz: 0.01, minSz: 0.01,
  });
  assert.equal(r.sz, null);
  assert.ok(r.reasons.length > 0);
  assert.ok(/最小张数/.test(r.reasons.join(' ')) || /不足/.test(r.reasons.join(' ')));
});
t('大权益下三重预算取最小，且不超过单笔上限', () => {
  const r = computeSize({
    equityUsd: 10000, price: 65000, ctVal: 0.01,
    positionPct: 20, leverage: 10, riskPerTradePct: 1.5, stopLossPct: 3,
    maxOrderSize: 5000, lotSz: 0.01, minSz: 0.01,
  });
  assert.ok(r.sz > 0, 'sz 应大于 0');
  assert.ok(r.notional <= 5000 + 650, `notional=${r.notional} 超上限`);
  assert.equal(r.sz % 0.01 < 1e-9, true);
});
t('风险预算约束生效（止损越宽张数越少）', () => {
  const base = { equityUsd: 10000, price: 100, ctVal: 1, positionPct: 100, leverage: 1, riskPerTradePct: 2, lotSz: 1, minSz: 1, maxOrderSize: 1e9, maxTotalPosition: 1e9 };
  const tight = computeSize({ ...base, stopLossPct: 1 });
  const wide = computeSize({ ...base, stopLossPct: 10 });
  assert.ok(tight.sz > wide.sz, `tight=${tight.sz} wide=${wide.sz}`);
});

console.log('\n[5] 风控（fail-closed）');
const cfg = defaultConfig();
t('默认配置：8 个风控字段全部待确认 -> 拒单', () => {
  assert.deepEqual(pendingRiskFields(cfg).sort(), [...REQUIRED_RISK_KEYS].sort());
  const r = riskCheck(cfg, { instId: 'BTC-USDT-SWAP', instType: 'SWAP', notional: 10 }, {
    confirmedInstIds: new Set(['BTC-USDT-SWAP']),
  });
  assert.equal(r.pass, false);
  assert.ok(r.reasons.some((x) => /positionPct/.test(x)));
});
t('填好档位预设 -> 通过（权益够时）', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.risk = riskPreset('balanced');
  const caps = deriveRiskCaps(c, 10000);
  // 单笔上限 = 权益 × positionPct% × leverage。跟着预设走，改档位不必改测试。
  assert.equal(caps.maxOrderSize, 10000 * (c.risk.positionPct / 100) * c.risk.leverage);
  const r = riskCheck(c, { instId: 'BTC-USDT-SWAP', instType: 'SWAP', notional: 100 }, {
    confirmedInstIds: new Set(['BTC-USDT-SWAP']),
    maxOrderSize: caps.maxOrderSize,
    maxTotalPosition: caps.maxTotalPosition,
    currentNotional: 0,
  });
  assert.equal(r.pass, true, r.reasons.join('; '));
});
t('仅 SWAP/SPOT 在交易范围内；OPTION/FUTURES/未知类型被范围限制拒', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.risk = riskPreset('balanced');
  // 2026-12-26 用户要求移除期权与交割：两者都必须被范围限制拒绝
  const opt = riskCheck(c, { instId: 'ETH-USD-261225-2000-C', instType: 'OPTION', notional: 1 }, {
    confirmedInstIds: new Set(['ETH-USD-261225-2000-C']), maxOrderSize: 1e9, maxTotalPosition: 1e9, currentNotional: 0,
  });
  assert.ok(opt.reasons.some((x) => /交易范围限制/.test(x)), 'OPTION 应被范围限制拒绝');
  const fut = riskCheck(c, { instId: 'BTC-USD-261225', instType: 'FUTURES', notional: 1 }, {
    confirmedInstIds: new Set(['BTC-USD-261225']), maxOrderSize: 1e9, maxTotalPosition: 1e9, currentNotional: 0,
  });
  assert.ok(fut.reasons.some((x) => /交易范围限制/.test(x)), 'FUTURES 应被范围限制拒绝');
  // SPOT 已按用户要求纳入（范围不再拒；可能因其它风控项拒，但不该是"交易范围限制"）
  const spot = riskCheck(c, { instId: 'BTC-USDT', instType: 'SPOT', notional: 1 }, {
    confirmedInstIds: new Set(['BTC-USDT']), maxOrderSize: 1e9, maxTotalPosition: 1e9, currentNotional: 0,
  });
  assert.ok(!spot.reasons.some((x) => /交易范围限制/.test(x)), 'SPOT 不应被范围限制拒绝');
  // 未知类型必须被范围限制拒
  const bad = riskCheck(c, { instId: 'BTC-USDT-BOGUS', instType: 'BOGUS', notional: 1 }, {
    confirmedInstIds: new Set(['BTC-USDT-BOGUS']), maxOrderSize: 1e9, maxTotalPosition: 1e9, currentNotional: 0,
  });
  assert.equal(bad.pass, false);
  assert.ok(bad.reasons.some((x) => /交易范围限制/.test(x)), '未知类型未被拒');
});
t('circuitBreaker=false 拒单', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.risk = { ...riskPreset('balanced'), circuitBreaker: false };
  const r = riskCheck(c, { instId: 'BTC-USDT-SWAP', instType: 'SWAP', notional: 1 }, {
    confirmedInstIds: new Set(['BTC-USDT-SWAP']), maxOrderSize: 1e9, maxTotalPosition: 1e9, currentNotional: 0,
  });
  assert.equal(r.pass, false);
  assert.ok(r.reasons.some((x) => /circuitBreaker/.test(x)));
});
t('超单笔上限拒单', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.risk = riskPreset('balanced');
  const r = riskCheck(c, { instId: 'BTC-USDT-SWAP', instType: 'SWAP', notional: 99999 }, {
    confirmedInstIds: new Set(['BTC-USDT-SWAP']), maxOrderSize: 1000, maxTotalPosition: 1e9, currentNotional: 0,
  });
  assert.equal(r.pass, false);
  assert.ok(r.reasons.some((x) => /超过上限/.test(x)));
});
t('总仓位上限含当前敞口', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.risk = riskPreset('balanced');
  const r = riskCheck(c, { instId: 'BTC-USDT-SWAP', instType: 'SWAP', notional: 500 }, {
    confirmedInstIds: new Set(['BTC-USDT-SWAP']), maxOrderSize: 1e9, maxTotalPosition: 1000, currentNotional: 800,
  });
  assert.equal(r.pass, false);
  assert.ok(r.reasons.some((x) => /总名义/.test(x)));
});

console.log('\n[6] 配置派生与待确认项');
t('派生项不算 [待补充]', () => {
  const paths = pendingOf(cfg).map((p) => p.path);
  assert.ok(!paths.includes('$.risk.maxOrderSize'));
  assert.ok(!paths.includes('$.risk.maxTotalPosition'));
  assert.ok(paths.includes('$.strategy.strategyId'));
  assert.ok(paths.includes('$.strategy.tier'));
});
t('填了策略+档位后，交易类待确认只剩 mode/account/scope', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.strategy.strategyId = 'donchian-breakout';
  c.strategy.tier = 'balanced';
  c.risk = riskPreset('balanced');
  const paths = pendingOf(c).map((p) => p.path);
  assert.ok(!paths.some((p) => p.startsWith('$.strategy')));
  assert.ok(!paths.some((p) => p.startsWith('$.risk')));
});
t('权益不可用时 deriveRiskCaps 不给上限（拒绝而非猜测）', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.risk = riskPreset('balanced');
  const caps = deriveRiskCaps(c, null);
  assert.equal(caps.maxOrderSize, null);
  assert.equal(caps.maxTotalPosition, null);
});

console.log('\n[7] 权益基数（equityOf）');
t('优先用 USDT 明细余额，而不是含币本位折算的 totalEq', () => {
  // 模拟 OKX 沙盒：USDT 5000 + OKB 100 枚（按市价折算约 69000），totalEq 被撑到 74054
  const row = {
    totalEq: '74054.92',
    details: [
      { ccy: 'BTC', eq: '1' },
      { ccy: 'OKB', eq: '100' },
      { ccy: 'USDT', eq: '5000', availBal: '5000' },
      { ccy: 'ETH', eq: '1' },
    ],
  };
  const eq = equityOfWith(row);
  assert.equal(eq.ok, true);
  assert.equal(eq.equity, 5000, '权益必须取 USDT 明细');
  assert.equal(eq.basis, 'usdt-detail');
});
t('details 里没有 USDT 明细时退回 totalEq', () => {
  const row = { totalEq: '1234.5', details: [{ ccy: 'BTC', eq: '1' }] };
  const eq = equityOfWith(row);
  assert.equal(eq.ok, true);
  assert.equal(eq.equity, 1234.5);
  assert.equal(eq.basis, 'totalEq');
});
t('USDT 明细为 0 时退回 totalEq（不因余额为零卡死）', () => {
  const row = { totalEq: '999', details: [{ ccy: 'USDT', eq: '0' }] };
  const eq = equityOfWith(row);
  assert.equal(eq.ok, true);
  assert.equal(eq.equity, 999);
  assert.equal(eq.basis, 'totalEq');
});
t('既无 USDT 明细又无 totalEq 时报权益不可用', () => {
  const eq = equityOfWith({ details: [{ ccy: 'BTC', eq: '1' }] });
  assert.equal(eq.ok, false);
  assert.ok(eq.error);
});

console.log('\n[8] 标的不存在错误识别（手动添加防护的运行时降级）');
t('识别 OKX 51001 / Instrument ID 不存在', () => {
  assert.equal(isMissingInstrumentError('exit 1: Error: Instrument ID, Instrument ID code, or Spread ID doesn\'t exist. Code: 51001'), true);
  assert.equal(isMissingInstrumentError('Code: 51001'), true);
});
t('网络故障/限频不算「标的不存在」', () => {
  assert.equal(isMissingInstrumentError('ECONNRESET'), false);
  assert.equal(isMissingInstrumentError('exit 1: 429 too many requests'), false);
  assert.equal(isMissingInstrumentError(''), false);
  assert.equal(isMissingInstrumentError(null), false);
});
t('去重缓存可重置', () => {
  resetMissingInstrumentCache(); // 不应抛错
});

console.log('\n[9] 多因子投票制参数结构（替代旧四重硬 AND）');
{
  const mft = STRATEGIES.find((s) => s.id === 'multi-factor-trend');
  t('多因子策略存在', () => assert.ok(mft));
  t('每档都有 voteThreshold/voteMinNet', () => {
    for (const [id, tier] of Object.entries(mft.tiers)) {
      assert.equal(tier.voteThreshold, 2, `${id} voteThreshold`);
      assert.ok(tier.voteMinNet >= 1, `${id} voteMinNet`);
    }
  });
  t('balanced = 2 票同向、净胜 1', () => {
    assert.equal(mft.tiers.balanced.voteThreshold, 2);
    assert.equal(mft.tiers.balanced.voteMinNet, 1);
    assert.equal(mft.tiers.balanced.adxMin, 26);
  });
  t('三档 adxMin 严格递增且落在甜点区 23~28（消除弱趋势假信号）', () => {
    const vals = TIER_IDS.map((id) => mft.tiers[id].adxMin);
    assert.deepEqual(vals, [23, 26, 28]);
    for (let i = 1; i < vals.length; i++) assert.ok(vals[i] > vals[i-1], `adxMin 档位 ${i} 应递增`);
  });
  t('老档位 id 归一化：extreme/growth/plus→aggressive，even→balanced，cautious/conservative/ultra→steady', () => {
    assert.equal(normalizeTierId('extreme'), 'aggressive');
    assert.equal(normalizeTierId('growth'), 'aggressive');
    assert.equal(normalizeTierId('plus'), 'aggressive');
    assert.equal(normalizeTierId('even'), 'balanced');
    assert.equal(normalizeTierId('cautious'), 'steady');
    assert.equal(normalizeTierId('conservative'), 'steady');
    assert.equal(normalizeTierId('ultra'), 'steady');
    assert.equal(normalizeTierId('aggressive'), 'aggressive');
    assert.equal(normalizeTierId('unknown-id'), 'unknown-id'); // 未知原样返回，交由调用方 fail-closed
    // 归一化后 riskPreset / tierById / selected 都能正确解析老档位
    assert.equal(riskPreset('cautious').leverage, riskPreset('steady').leverage);
    assert.equal(tierById('growth').name, '激进');
    const c = defaultConfig();
    c.strategy.strategyId = 'macd-momentum';
    c.strategy.tier = 'conservative';
    assert.equal(selected(c).tier, 'steady');
  });
  t('跨类别投票参数齐全（趋势/动量/量能/波动/反转）', () => {
    const p = mft.tiers.balanced;
    assert.ok(p.voteDonchianN >= 10, 'donchian 回看');
    assert.ok(p.crossFamilyMin >= 2, '至少 2 个不同类别同向');
    assert.ok(p.macdFast < p.macdSlow && p.macdSignal > 0, 'MACD');
    assert.ok(p.obvSlopeN > 0 && p.obvEps > 0, 'OBV 量能');
    assert.ok(p.bbPeriod > 0 && p.squeezePct > 0, '布林带宽压缩');
    assert.ok(p.rsiPeriod > 0 && p.rsiOversold > 0 && p.adxMaxForReversion > 0, 'RSI 反转');
  });
  t('indicators 声明含五类投票所需指标', () => {
    for (const k of ['donchian', 'macd', 'adx', 'rsi', 'obv', 'volume', 'bollinger']) {
      assert.ok(mft.indicators.includes(k), `缺 ${k}`);
    }
  });
}


// [8] ATR 归一化止损：默认关闭，开启后由 engine/strategy.js 按 k×ATR% 现算
console.log('[8] ATR 归一化止损（slAtrMult）');
{
  const r = defaultConfig().risk;
  const clamp = (k, atrPct, lo = 1.0, hi = 8.0) => Math.min(hi, Math.max(lo, k * atrPct));
  t('默认必须关闭（保持固定百分比行为）', () => assert.equal(r.slAtrMult, 0));
  t('ATR 止损下限默认 1%', () => assert.equal(r.slAtrMinPct, 1.0));
  t('ATR 止损上限默认 8%', () => assert.equal(r.slAtrMaxPct, 8.0));
  t('ATR 模式下 stopLossPct/takeProfitPct 仍是盈亏比基准', () =>
    assert.ok(r.stopLossPct != null && r.takeProfitPct != null));
  t('BTC 量级 ATR 0.22% × 10 → 2.2%', () => assert.equal(clamp(10, 0.22).toFixed(2), '2.20'));
  t('DOGE 量级 ATR 0.36% × 10 → 3.6%', () => assert.equal(clamp(10, 0.36).toFixed(2), '3.60'));
  t('极低波动被下限夹住', () => assert.equal(clamp(10, 0.05), 1.0));
  t('极高波动被上限夹住', () => assert.equal(clamp(10, 2.0), 8.0));
}

// [9] 仓位约束为 null / 空串时不得被当成「上限 0」（否则所有信号都被跳过）
console.log('[9] computeSize 的 null 上限处理');
{
  const base = {
    equityUsd: 100, price: 60000, ctVal: 0.01, positionPct: 40, leverage: 15,
    riskPerTradePct: 1.5, stopLossPct: 3.2, lotSz: 0.01, minSz: 0.01, currentNotional: 0,
  };
  t('maxOrderSize=null 时按单笔风险给张数', () => {
    const r = computeSize({ ...base, maxOrderSize: null, maxTotalPosition: null });
    assert.ok(r.sz > 0, `应给出正张数，实际 ${r.sz}`);
    assert.equal(r.binding, 'riskPerTrade');
  });
  t('maxOrderSize=undefined 时同样正常', () => {
    const r = computeSize({ ...base, maxOrderSize: undefined, maxTotalPosition: undefined });
    assert.ok(r.sz > 0);
  });
  t('maxOrderSize="" 时同样正常', () => {
    const r = computeSize({ ...base, maxOrderSize: '', maxTotalPosition: '' });
    assert.ok(r.sz > 0);
  });
  t('显式 maxOrderSize=30 时被它约束（小于单笔风险额度）', () => {
    const r = computeSize({ ...base, maxOrderSize: 30, maxTotalPosition: null });
    assert.equal(r.binding, 'maxOrderSize');
    assert.ok(r.notional <= 30 + 1e-9, `名义 ${r.notional} 应 <= 30`);
  });
}


console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
