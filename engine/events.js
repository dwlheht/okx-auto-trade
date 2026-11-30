// engine/events.js
// 事件落库（JSONL 追加）+ 告警分发。用于盯盘/信号/委托/成交/拒单回放与对账。
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function emit(config, type, payload = {}) {
  const rec = { ts: new Date().toISOString(), type, ...payload };
  const p = resolve(config.engine?.logPath || './data/events.jsonl');
  try {
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    console.error(`[events] 落库失败: ${e.message}`);
  }
  return rec;
}

// 告警通道：console / webhook。通道取值本应来自 [待补充:告警通道]；
// 未确认时默认只走 console（绝不擅自外发）。
export function alert(config, level, message, extra = {}) {
  const rec = emit(config, 'alert', { level, message, ...extra });
  const ch = String(config.watch?.channels || '');
  const line = `[${level.toUpperCase()}] ${new Date(rec.ts).toLocaleString()} ${message}`;
  if (level === 'critical' || level === 'warn') console.error(line);
  else console.log(line);

  const url = config.watch?.webhookUrl;
  if (ch.toLowerCase().includes('webhook') && url && !String(url).includes('[待补充')) {
    // 非阻塞外发；失败只记事件，不影响盯盘主循环。
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rec),
    }).catch((e) => emit(config, 'alert_delivery_failed', { error: String(e) }));
  }
  return rec;
}
