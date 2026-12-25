// 交易范围扩展（合约网格 / 合约马丁格尔 / 现货网格 / 现货马丁格尔）— 离线单测。
// 覆盖：机器人类型白名单与归一化、八项合计至少一项、隐含 instType、
//       网格/马丁纯函数状态机、position.decide 的 allowAdd 只允许同策略加仓。
import {
  BOT_SCOPE_TYPES, BOT_SCOPE_INST, allowedBotTypes, botInstTypesFor,
  scopeAllowedInstTypes, normalizeBotScopeTypes, normalizeScopeSelection,
} from './config.js';
import {
  BOT_PARAMS, botTypeForInst, botStrategyId, botStateKey, botStatePath,
  gridPlan, martingalePlan,
} from './bot-strategies.js';
import { decide } from './position.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

console.log('[1] 机器人交易范围：四种、可多选、合计至少一项');
{
  ok('BOT_SCOPE_TYPES 恰为四种',
    JSON.stringify(BOT_SCOPE_TYPES) === JSON.stringify(['CONTRACT_GRID', 'CONTRACT_MARTINGALE', 'SPOT_GRID', 'SPOT_MARTINGALE']),
    BOT_SCOPE_TYPES.join(','));
  ok('合约网格 → SWAP', BOT_SCOPE_INST.CONTRACT_GRID === 'SWAP');
  ok('合约马丁 → SWAP', BOT_SCOPE_INST.CONTRACT_MARTINGALE === 'SWAP');
  ok('现货网格 → SPOT', BOT_SCOPE_INST.SPOT_GRID === 'SPOT');
  ok('现货马丁 → SPOT', BOT_SCOPE_INST.SPOT_MARTINGALE === 'SPOT');
  ok('未配置 allowedBotTypes → 空', allowedBotTypes({}).length === 0);
  ok('allowedBotTypes 过滤未知类型',
    JSON.stringify(allowedBotTypes({ scope: { allowedBotTypes: ['SPOT_GRID', 'BAD', 'spot_grid'] } })) === JSON.stringify(['SPOT_GRID']));
  ok('botInstTypesFor 去重',
    JSON.stringify(botInstTypesFor(['CONTRACT_GRID', 'CONTRACT_MARTINGALE', 'SPOT_GRID', 'SPOT_MARTINGALE'])) === JSON.stringify(['SWAP', 'SPOT']));
  ok('scopeAllowedInstTypes = 技术类型 ∪ 机器人隐含类型',
    JSON.stringify(scopeAllowedInstTypes({ scope: { allowedInstTypes: ['FUTURES'], allowedBotTypes: ['SPOT_GRID'] } })) === JSON.stringify(['FUTURES', 'SPOT']));
  ok('显式空技术类型 + 机器人类型 → 只取机器人隐含类型',
    JSON.stringify(scopeAllowedInstTypes({ scope: { allowedInstTypes: [], allowedBotTypes: ['CONTRACT_GRID'] } })) === JSON.stringify(['SWAP']));
  ok('normalizeBotScopeTypes 允许空数组', JSON.stringify(normalizeBotScopeTypes([])) === JSON.stringify([]));
  ok('normalizeBotScopeTypes 去重 + 大写',
    JSON.stringify(normalizeBotScopeTypes(['spot_grid', 'SPOT_GRID'])) === JSON.stringify(['SPOT_GRID']));
  ok('normalizeBotScopeTypes 拒绝未知类型', throws(() => normalizeBotScopeTypes(['FOO'])));
  ok('normalizeBotScopeTypes 非数组抛错', throws(() => normalizeBotScopeTypes('SPOT_GRID')));
  ok('八项合计为空抛错（含「至少」）', throws(() => normalizeScopeSelection([], [])));
  ok('只选机器人类型允许',
    JSON.stringify(normalizeScopeSelection([], ['SPOT_MARTINGALE'])) === JSON.stringify({ types: [], botTypes: ['SPOT_MARTINGALE'] }));
  ok('只选技术类型允许',
    JSON.stringify(normalizeScopeSelection(['SWAP'], [])) === JSON.stringify({ types: ['SWAP'], botTypes: [] }));
  ok('两类同时选保留顺序',
    JSON.stringify(normalizeScopeSelection(['SPOT'], ['CONTRACT_GRID'])) === JSON.stringify({ types: ['SPOT'], botTypes: ['CONTRACT_GRID'] }));
  ok('同一标的按优先级取第一个机器人类型',
    botTypeForInst(['SPOT_GRID', 'CONTRACT_GRID'], 'SWAP') === 'CONTRACT_GRID');
  ok('未勾选的隐含类型返回 null', botTypeForInst(['CONTRACT_GRID'], 'SPOT') === null);
  ok('botStrategyId 形如 bot:CONTRACT_GRID', botStrategyId('CONTRACT_GRID') === 'bot:CONTRACT_GRID');
  ok('botStateKey 大写', botStateKey('SPOT_GRID', 'btc-usdt') === 'SPOT_GRID|BTC-USDT');
  ok('botStatePath 按台账派生', botStatePath({ dataDir: '/tmp/x', mode: 'live' }).includes('bot-state'));
  ok('网格参数内置且现货/合约一致', BOT_PARAMS.CONTRACT_GRID.stepPct === 1 && BOT_PARAMS.SPOT_GRID.stepPct === 1);
}

console.log('[2] 网格纯函数状态机');
{
  const p = BOT_PARAMS.CONTRACT_GRID;
  const st0 = { anchorPx: 100, layers: 0, lastBuyPx: null };
  ok('未跌破锚定价 → hold', gridPlan({ px: 99.5, state: st0, params: p }).action === 'hold');
  const b1 = gridPlan({ px: 99, state: st0, params: p });
  ok('跌破锚定价 1% → buy 第 1 层', b1.action === 'buy' && b1.layer === 1);
  const st1 = { anchorPx: 100, layers: 1, lastBuyPx: 99 };
  ok('价格未涨回 → 不 close', gridPlan({ px: 99.5, state: st1, params: p }).action === 'hold');
  ok('跌到第 2 层价 → buy 第 2 层', (() => { const r = gridPlan({ px: 98, state: st1, params: p }); return r.action === 'buy' && r.layer === 2; })());
  ok('涨回最近买入价上方 1% → close', gridPlan({ px: 99 * 1.01, state: st1, params: p }).action === 'close');
  const stFull = { anchorPx: 100, layers: 5, lastBuyPx: 95 };
  ok('已满 5 层且未止盈 → hold', gridPlan({ px: 94, state: stFull, params: p }).action === 'hold');
  ok('价格无效 → hold', gridPlan({ px: 0, state: st0, params: p }).action === 'hold');
  ok('参数无效 → hold', gridPlan({ px: 99, state: st0, params: { stepPct: 0 } }).action === 'hold');
}

console.log('[3] 马丁格尔纯函数状态机');
{
  const p = BOT_PARAMS.CONTRACT_MARTINGALE;
  ok('空仓 → open 第 1 层', (() => { const r = martingalePlan({ px: 100, state: { layers: 0 }, params: p }); return r.action === 'open' && r.layer === 1; })());
  const st1 = { layers: 1, lastBuyPx: 100, avgPx: 100 };
  ok('跌 1%（未到 2%）→ hold', martingalePlan({ px: 99, state: st1, params: p }).action === 'hold');
  ok('跌 2% → add 第 2 层', (() => { const r = martingalePlan({ px: 98, state: st1, params: p }); return r.action === 'add' && r.layer === 2; })());
  ok('涨到均价上方 3% → close', martingalePlan({ px: 103, state: st1, params: p }).action === 'close');
  const stFull = { layers: 4, lastBuyPx: 90, avgPx: 95 };
  ok('已满 4 层 → 不再加仓（hold）', martingalePlan({ px: 85, state: stFull, params: p }).action === 'hold');
  ok('满层后达到止盈价 → close', martingalePlan({ px: 95 * 1.03, state: stFull, params: p }).action === 'close');
  ok('价格无效 → hold', martingalePlan({ px: -1, state: st1, params: p }).action === 'hold');
}

console.log('[4] position.decide：allowAdd 仅允许同策略加仓');
{
  const sig = { instId: 'BTC-USDT-SWAP', posSide: 'long', strategyId: 'bot:CONTRACT_GRID' };
  const entry = { instId: 'BTC-USDT-SWAP', posSide: 'long', sz: '1', strategyId: 'bot:CONTRACT_GRID' };
  const r0 = decide(sig, [entry], {});
  ok('默认（无 allowAdd）同向仓仍 skip', r0.action === 'skip');
  const r1 = decide(sig, [entry], { allowAdd: true });
  ok('同策略 allowAdd=true → open（允许加仓）', r1.action === 'open' && r1.allowAdd === true);
  const other = { ...entry, strategyId: 'bot:SPOT_GRID' };
  ok('不同策略即使 allowAdd=true 也 skip', decide(sig, [other], { allowAdd: true }).action === 'skip');
  const tech = { ...entry, strategyId: 'multi-factor-trend' };
  ok('技术策略仓 + 机器人信号 → skip', decide(sig, [tech], { allowAdd: true }).action === 'skip');
  ok('无同向仓 → open 且 allowAdd=false', decide(sig, [], { allowAdd: true }).action === 'open' && decide(sig, [], { allowAdd: true }).allowAdd === false);
  ok('posSide 缺失仍 fail-closed skip', decide({ instId: 'BTC-USDT-SWAP' }, [], {}).action === 'skip');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
