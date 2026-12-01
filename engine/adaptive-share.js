// engine/adaptive-share.js
// 跨进程共享的「自适应策略决策」：live 每轮写入，demo 每轮跟随，
// 使两个交易循环在运行时选用同一策略，避免各自拉 K 线的时点差异
// 在行情临界点（ADX≈25）把两盘切到不同策略上。
//
// 边界（严格遵守）：
//   - 本模块只做「读/写一个 JSON 文件」，不下单、不改台账、不碰资金安全红线。
//   - 只影响信号生成阶段用哪个策略（策略择时），不覆盖风控/预算/仓位。
//   - 跟随者读不到 / 过期 / 数据异常时 fail-safe：各自回退本地 adaptive 自算。
//   - 写入用「临时文件 + rename」原子替换，避免跟随者读到半截 JSON。
//   - 默认关闭（config.strategy.adaptiveShared !== true 时 shareRole 返回 off）。

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// 缺省共享文件路径（相对插件根目录，与 config.engine.logPath 同口径）
export const SHARE_PATH = './data/shared/adaptive-decisions.json';
// 决策有效期：超过此时长视为过期（live 每 3 秒写一次，60 秒足够宽容）
export const SHARE_STALE_MS = 60_000;

// 角色判定：只有 live 写、demo 跟随；其它（测试/无 profile）不参与。
export function shareRole(config) {
  if (config?.profile === 'live') return 'writer';
  if (config?.profile === 'demo') return 'reader';
  return 'off';
}

function sharePath(config) {
  return config?.strategy?.adaptiveSharedPath || SHARE_PATH;
}

// 读共享决策。返回：
//   { ok:true, decisions:{ instId:{ chosenId,regime,adx,at } }, updatedAt, ageMs, writer }
//   { ok:false, reason }
export function readSharedDecisions(config, now = Date.now()) {
  const path = sharePath(config);
  try {
    if (!existsSync(path)) return { ok: false, reason: '共享决策文件不存在' };
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const updatedAt = Date.parse(raw?.updatedAt);
    if (!Number.isFinite(updatedAt)) return { ok: false, reason: 'updatedAt 无效' };
    const ageMs = now - updatedAt;
    if (ageMs > SHARE_STALE_MS) {
      return { ok: false, reason: `决策过期（${Math.round(ageMs / 1000)}s）`, ageMs };
    }
    if (raw.writer !== 'live') {
      return { ok: false, reason: `决策来源非 live（${raw.writer}）`, ageMs };
    }
    const decisions = raw.decisions && typeof raw.decisions === 'object' && !Array.isArray(raw.decisions)
      ? raw.decisions : {};
    return { ok: true, decisions, updatedAt, ageMs, writer: raw.writer };
  } catch (e) {
    return { ok: false, reason: `读取失败：${e?.message || e}` };
  }
}

// 写共享决策（原子替换）。decisions 形如 { instId:{ chosenId,regime,adx,at } }。
export function writeSharedDecisions(config, decisions, now = Date.now()) {
  const path = sharePath(config);
  const payload = {
    updatedAt: new Date(now).toISOString(),
    writer: config?.profile || 'live',
    decisions,
  };
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + '.tmp';
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, path);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `写入失败：${e?.message || e}` };
  }
}

// 从一次读取结果里取某标的的强制决策（供跟随者使用）。
// 返回 { chosenId, regime, adx } 或 null（→ 跟随者回退自算）。
export function forcedDecisionOf(sharedRead, instId) {
  if (!sharedRead?.ok) return null;
  const d = sharedRead.decisions?.[instId];
  if (!d || typeof d.chosenId !== 'string' || !d.chosenId) return null;
  return { chosenId: d.chosenId, regime: d.regime, adx: d.adx };
}

// 兼容旧名：只取策略 id。
export function forcedStrategyOf(sharedRead, instId) {
  return forcedDecisionOf(sharedRead, instId)?.chosenId || null;
}
