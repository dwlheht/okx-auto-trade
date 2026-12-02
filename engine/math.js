// engine/math.js
// 指标计算：全部由本地从 K 线自行计算，不依赖 CLI 的 --params 细节。
//
// 为什么不用 `okx market indicator`：
//   1) 它的 Donchian 是「含当前这根」的最高/最低，判断「突破前 N 根高点」需要排除当前这根，
//      语义对不上；自己算才能拿到准确口径。
//   2) --params 必须完整传入，不同指标键名/顺序各异，容易安静地算错。
//   3) 自己算可以离线用固定 K 线做单元测试（可验证），而 CLI 只能连网试。
//
// 约定：本文件所有函数接收「时间从旧到新」的数组（ascending）。
// candles 请先用 ascending() 转换（官方返回是最新在前）。

// 官方 candles 是「最新在前」，这里翻转成「旧→新」。
export function ascending(candles) {
  return Array.isArray(candles) ? candles.slice().reverse() : [];
}

// 简单移动平均，返回与输入等长的数组，前 n-1 个为 null。
export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  if (n <= 0) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

// 指数移动平均。首值用前 n 个的简单平均（与多数平台一致），之后递推。
export function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (n <= 0 || values.length < n) return out;
  const k = 2 / (n + 1);
  let seed = 0;
  for (let i = 0; i < n; i += 1) seed += values[i];
  let prev = seed / n;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i += 1) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

// RSI（Wilder 平滑）。返回与 closes 等长数组。
export function rsi(closes, n = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n || n <= 0) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i += 1) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgGain = gain / n;
  let avgLoss = loss / n;
  out[n] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = n + 1; i < closes.length; i += 1) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (n - 1) + g) / n;
    avgLoss = (avgLoss * (n - 1) + l) / n;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

// 真实波幅序列（TR），索引 0 用 high-low。
export function trueRange(candles) {
  const out = [];
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (i === 0) {
      out.push(c.high - c.low);
    } else {
      const pc = candles[i - 1].close;
      out.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
    }
  }
  return out;
}

// ATR（Wilder 平滑）。
export function atr(candles, n = 14) {
  const tr = trueRange(candles);
  const out = new Array(candles.length).fill(null);
  if (candles.length < n || n <= 0) return out;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += tr[i];
  let prev = sum / n;
  out[n - 1] = prev;
  for (let i = n; i < candles.length; i += 1) {
    prev = (prev * (n - 1) + tr[i]) / n;
    out[i] = prev;
  }
  return out;
}

// MACD：{ dif, dea, hist } 三条等长数组。
export function macd(closes, fast = 12, slow = 26, signal = 9) {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const dif = closes.map((_, i) =>
    (emaFast[i] == null || emaSlow[i] == null) ? null : emaFast[i] - emaSlow[i]);

  // dea 要对 dif 的有效段做 EMA
  const start = dif.findIndex((v) => v != null);
  const dea = new Array(closes.length).fill(null);
  const hist = new Array(closes.length).fill(null);
  if (start < 0) return { dif, dea, hist };
  const seg = dif.slice(start);
  const deaSeg = ema(seg, signal);
  for (let i = 0; i < deaSeg.length; i += 1) {
    if (deaSeg[i] == null) continue;
    dea[start + i] = deaSeg[i];
    hist[start + i] = dif[start + i] - deaSeg[i];
  }
  return { dif, dea, hist };
}

// ADX（Wilder 平滑 +DI/-DI/DX）。返回 { adx, diPlus, diMinus }。
export function adx(candles, n = 14) {
  const len = candles.length;
  const adxArr = new Array(len).fill(null);
  const plusArr = new Array(len).fill(null);
  const minusArr = new Array(len).fill(null);
  if (len < n * 2 + 1 || n <= 0) return { adx: adxArr, diPlus: plusArr, diMinus: minusArr };

  const tr = trueRange(candles);
  const plusDM = [0];
  const minusDM = [0];
  for (let i = 1; i < len; i += 1) {
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);
  }

  // 首个平滑值 = 前 n 项和，之后 Wilder 递推
  let smTR = 0; let smP = 0; let smM = 0;
  for (let i = 1; i <= n; i += 1) { smTR += tr[i]; smP += plusDM[i]; smM += minusDM[i]; }

  const dx = [];
  const idx = [];
  for (let i = n; i < len; i += 1) {
    if (i > n) {
      smTR = smTR - smTR / n + tr[i];
      smP = smP - smP / n + plusDM[i];
      smM = smM - smM / n + minusDM[i];
    }
    const pDI = smTR === 0 ? 0 : (100 * smP) / smTR;
    const mDI = smTR === 0 ? 0 : (100 * smM) / smTR;
    plusArr[i] = pDI;
    minusArr[i] = mDI;
    const sum = pDI + mDI;
    dx.push(sum === 0 ? 0 : (100 * Math.abs(pDI - mDI)) / sum);
    idx.push(i);
  }

  // ADX = DX 的 Wilder 平均，需要 n 个 DX 才出第一个值
  if (dx.length < n) return { adx: adxArr, diPlus: plusArr, diMinus: minusArr };
  let sumDx = 0;
  for (let k = 0; k < n; k += 1) sumDx += dx[k];
  let prev = sumDx / n;
  adxArr[idx[n - 1]] = prev;
  for (let k = n; k < dx.length; k += 1) {
    prev = (prev * (n - 1) + dx[k]) / n;
    adxArr[idx[k]] = prev;
  }
  return { adx: adxArr, diPlus: plusArr, diMinus: minusArr };
}

// 唐奇安通道：返回 { upper, lower } —— 每根 K 线「之前 n 根（不含自身）」的最高/最低。
// 这正是突破策略要的口径：本根收盘 > 之前 n 根最高价 => 创新高突破。
export function donchianPrior(candles, n) {
  const len = candles.length;
  const upper = new Array(len).fill(null);
  const lower = new Array(len).fill(null);
  if (n <= 0) return { upper, lower };
  for (let i = n; i < len; i += 1) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - n; j < i; j += 1) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    upper[i] = hi;
    lower[i] = lo;
  }
  return { upper, lower };
}

// 滚动标准差（总体口径，除以 n）。前 n-1 个为 null。
export function stdev(values, n) {
  const out = new Array(values.length).fill(null);
  if (n <= 1) return out;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    sumSq += values[i] * values[i];
    if (i >= n) {
      sum -= values[i - n];
      sumSq -= values[i - n] * values[i - n];
    }
    if (i >= n - 1) {
      const mean = sum / n;
      out[i] = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
    }
  }
  return out;
}

// 布林带：中轨 = SMA，上下轨 = 中轨 ± mult × 标准差。
export function bollinger(closes, n = 20, mult = 2) {
  const middle = sma(closes, n);
  const sd = stdev(closes, n);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i += 1) {
    if (middle[i] == null || sd[i] == null) continue;
    upper[i] = middle[i] + mult * sd[i];
    lower[i] = middle[i] - mult * sd[i];
  }
  return { upper, middle, lower, sd };
}

// 肯特纳通道：中轨 = EMA，上下轨 = 中轨 ± mult × ATR（波动率自适应，和布林带互补）。
export function keltner(candles, closes, n = 20, mult = 2) {
  const basis = ema(closes, n);
  const a = atr(candles, n);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i += 1) {
    if (basis[i] == null || a[i] == null) continue;
    upper[i] = basis[i] + mult * a[i];
    lower[i] = basis[i] - mult * a[i];
  }
  return { upper, middle: basis, lower };
}

// 能量潮 OBV（On-Balance Volume）：价涨加量、价跌减量、平盘不变。
// 返回与 candles 等长的累计序列；只依赖 close/vol，与价格型趋势因子正交。
// 2026-12-02 新增，供 volume-energy 策略判定资金流向。
export function obv(candles) {
  const out = [];
  let acc = 0;
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const vol = Number.isFinite(c?.vol) ? c.vol : 0;
    const prev = i > 0 ? candles[i - 1]?.close : null;
    if (prev != null && c?.close != null) {
      if (c.close > prev) acc += vol;
      else if (c.close < prev) acc -= vol;
    }
    out.push(acc);
  }
  return out;
}

// 取数组最后一个非 null 值。
export function lastNonNull(arr) {
  if (!Array.isArray(arr)) return null;
  for (let i = arr.length - 1; i >= 0; i -= 1) if (arr[i] != null) return arr[i];
  return null;
}

// 取倒数第二个非 null 值（判断动量扩张/收缩用）。
export function prevNonNull(arr) {
  if (!Array.isArray(arr)) return null;
  let seen = 0;
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    if (arr[i] == null) continue;
    seen += 1;
    if (seen === 2) return arr[i];
  }
  return null;
}
