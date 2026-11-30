// 循环状态的纯函数部分：进程存活判断、状态文件解析、启动对账的决策。
// 之所以单独抽出来，是为了能离线测试「面板重启后该恢复哪些、该杀哪些」这套逻辑——
// 放在 ui/server.js 里就只能靠真起进程来验，而这里错了会直接导致「无人监管地自动下单」。
import { readdirSync, readFileSync } from 'node:fs';

const SLOTS = Object.freeze(['watch', 'trade:live', 'trade:demo']);

// pid 是否还活着（EPERM 说明进程在、只是不归我们管，同样算活）。
export function pidAlive(pid, kill = process.kill) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { kill(n, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

// 解析 data/loops.json 的文本；坏文件/空/非对象一律当空，绝不让界面起不来。
export function parseLoopState(text) {
  if (typeof text !== 'string') return {};
  const raw = text.replace(/^\uFEFF/, '').trim();
  if (!raw) return {};
  try {
    const d = JSON.parse(raw);
    if (!d || typeof d !== 'object' || Array.isArray(d)) return {};
    const out = {};
    for (const [slot, rec] of Object.entries(d)) {
      if (!SLOTS.includes(slot)) continue;
      if (!rec || typeof rec !== 'object') continue;
      const pid = Number(rec.pid);
      // pid 可以为 null/0（已停止但意图仍要保留），这类记录保留 desired 但不参与存活判断
      const hasPid = Number.isFinite(pid) && pid > 0;
      if (!hasPid && rec.desired !== true) continue;
      out[slot] = {
        pid: hasPid ? pid : null,
        startedAt: typeof rec.startedAt === 'string' ? rec.startedAt : '',
        cfgFile: typeof rec.cfgFile === 'string' ? rec.cfgFile : '',
        // desired = 用户「勾选过、希望它跑」的意图。与 pid 分开存：
        // 面板重启会杀掉子进程（pid 失效），但用户勾过的意图必须留着，否则每次重启
        // 勾选框都会自己消失 —— 那正是用户反复遇到的「重启后勾选没了」。
        desired: rec.desired === true,
      };
    }
    return out;
  } catch { return {}; }
}

// 启动对账：把状态分成「还活着、可恢复」与「已失效、该清理」。
export function reconcileDecision(state, isAlive = pidAlive) {
  const keep = {};
  const dropped = [];
  for (const [slot, rec] of Object.entries(state || {})) {
    if (rec && isAlive(rec.pid)) keep[slot] = rec;
    else dropped.push(slot);
  }
  return { keep, dropped };
}

// 找出没有登记过的交易进程（无人监管 → 必须终止）。
export function orphanTradePids(tradePids, state) {
  const known = new Set(Object.values(state || {}).map((r) => Number(r.pid)));
  return (tradePids || []).map(Number).filter((p) => Number.isFinite(p) && p > 0 && !known.has(p));
}

// 扫描 /proc 里所有 engine/cli.js trade 进程（含不是本面板拉起的孤儿）。
export function findTradeProcesses(procRoot = '/proc', selfPid = process.pid) {
  const out = [];
  try {
    for (const d of readdirSync(procRoot)) {
      if (!/^\d+$/.test(d)) continue;
      const pid = Number(d);
      if (pid === selfPid) continue;
      let cmd = '';
      try { cmd = readFileSync(`${procRoot}/${d}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { continue; }
      if (cmd.includes('engine/cli.js trade')) out.push(pid);
    }
  } catch { /* 非 Linux 或 /proc 不可读 */ }
  return out;
}
