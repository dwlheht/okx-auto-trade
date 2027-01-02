// engine/position_map.js
// 把 OKX `account/positions` 的原始持仓行转换成面板/浮层统一的持仓结构。
// data_refresher（定时写快照）与 ui/server.js（平仓后立即刷新）共用同一映射，
// 避免两处口径漂移：手动仓按 OKX 分仓子仓位（posId）原样显示，不合并。
import { extractNumber } from './util.js';

export function mapExchangePositions(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((p) => p && p.instId && Number(p.pos) > 0)
    .map((p) => {
      const notionalUsd = extractNumber(p.notionalUsd ?? p.notionalVal);
      const avgPx = extractNumber(p.avgPx);
      const markPx = extractNumber(p.markPx);
      const liqPx = extractNumber(p.liqPx);
      const lever = extractNumber(p.lever);
      // 本金 = 各笔开仓名义之和 ÷ 最终杠杆（用户 2026-12-04 要求：
      // 倍数一样直接相加；倍数不一样换算成最终倍数的本金）。
      // notionalUsd 按 markPx 计，avgPx 是加权开仓均价：
      //   开仓名义 = Σ(sz_i × px_i × ctVal) = notionalUsd × avgPx / markPx
      // 再除最终杠杆 lever → 固定本金，不随现价波动（旧的 notionalUsd/lever 会随行情变）。
      const principal = (notionalUsd > 0 && avgPx > 0 && markPx > 0 && lever > 0)
        ? notionalUsd * avgPx / markPx / lever
        : null;
      // OKX App 持仓页显示的「保证金」= 交易所当前占用保证金：
      // 实盘逐仓在 account/positions 里 margin 为空、真实值在 imr（随浮亏变化）；
      // 模拟盘则在 margin（开仓占用保证金）。优先取交易所权威值，取不到才回退本金。
      // 悬浮窗本金列与 App 对账时用该字段，避免「开仓本金」与「当前占用保证金」混淆。
      const imr = extractNumber(p.imr);
      const exchangeMargin = extractNumber(p.margin) > 0 ? extractNumber(p.margin) : imr;
      return {
        exchangeMargin,
        instId: String(p.instId).toUpperCase(),
        posSide: String(p.posSide || ''),
        pos: String(p.pos),
        upl: extractNumber(p.upl),
        avgPx,
        markPx,
        liqPx,
        notionalUsd,
        margin: extractNumber(p.margin),
        // 交易所权威杠杆：倍数优先用它（台账旧条目 margin/notional 都是 0，算不出）。
        lever,
        principal,
        // 分仓合约标识：OKX 分仓模式下每个子仓位有独立 posId/开仓时间，
        // 手动仓按分仓行原样显示（2026-12-17 用户要求：显示分仓合约、不显示合仓数据）。
        posId: (p.posId != null && String(p.posId) !== '') ? String(p.posId) : null,
        cTime: Number(p.cTime) > 0 ? Number(p.cTime) : null,
      };
    });
}
