# 运行期安全内核（系统性防事故方案）

> 背景：2026-11-26 超预算 7 倍、2026-12-01 重复开仓两次事故暴露出同一类根因——
> **异常只在单点记录、不升级；数据单一来源、fail-open；进程退出后静默恢复。**
> 本方案不再"出现问题解决就算完事"，而是在关键节点设置防线，
> 出现异常立即止损（停止下单），把资金损失风险掐断在扩大之前。

## 设计原则

1. **宁可漏单，不可超预算 / 不可重复下单 / 不可带病运行。** 一切不确定都 fail-closed。
2. **异常要升级**：单点拒单/错误不是终点，按轮累计，达阈值自动熔断停循环。
3. **熔断要粘住**：熔断标记落盘，面板重启也不自动恢复，必须人工排查解除。
4. **交叉验证**：资金相关判断不依赖单一数据源，台账与独立成交敞口互校。
5. **双盘隔离**：实盘 / 模拟盘的安全状态、熔断标记各自独立，互不误伤。

## 六道防线（按资金流顺序）

| # | 节点 | 机制 | 实现 |
|---|---|---|---|
| 0 | 启动自检 | 读熔断标记，未解除则拒绝自动恢复交易循环 | `ui/server.js` `reconcileLoopsOnBoot` / `/api/loop/start` |
| 1 | 下单前·金额 | 预算闸 + 账户可用余额 + 台账/独立敞口交叉校验，任一不过拒单 | `engine/budget.js` `budgetCheck`、`engine/order-guard.js`、`engine/trader.js` 一致性校验 |
| 2 | 下单前·重复 | 同币同向冷却 3 分钟 + 紧邻查挂单 + 查最近程序开仓成交 | `engine/order-guard.js` 三道防线 |
| 3 | 下单前·策略 | 策略与行情不匹配（fit=poor）拒开仓，中性/诊断不可用放行 | `engine/strategy.js` `regimeFilter`（默认开） |
| 4 | 按轮·熔断 | 下单错误 3 次 / 循环异常 3 次 / 任一 critical 事件 → 熔断（拒单是正常拒绝，不触发熔断） | `engine/safety.js` `decideTick` |
| 5 | 熔断后·粘住 | CLI 停本盘循环（退出码 42）+ 落标记 + 告警；面板重启不恢复 | `engine/trader.js` `tradeLoop`、`engine/safety.js` 标记文件 |

## 关键节点细节

### 节点① 下单总金额检查
- `budgetCheck` 基于"程序真实占用的全部保证金"（台账 + 独立敞口），不是只信台账。
- `checkAvailableBalance` 本单保证金不得超过交易所实际可用 USDT，**与预算闸取更严**。
- 台账占用 vs 独立成交敞口偏差 > `exposureTolerancePct`（默认 20%）→ 记 critical。
  - 关键保守设计：独立敞口算不出（fills 历史被挤出，历史事故场景）时**只记 warning 不升级 critical**，
    避免把正常认领的仓误熔断。

### 节点② 自动循环异常熔断
- `tradeOnce` 直接抛异常（CLI 崩溃、配置解析异常）时，`tradeLoop` 的 catch 分支补记一次"循环异常"到安全状态。
- 连续 3 次 → 熔断 + 落标记 + 告警 + `process.exitCode=42` + 停定时器。
- **绝不无限重试**：连续崩溃是系统故障信号，必须人工介入。

### 节点③ 策略匹配错误
- `regimeFilter: true`（默认开）：策略与行情明确不相容（趋势市跑震荡策略，或反之）时拒单，
  落 `regime_filtered` 事件。
- fail-open：诊断不可用、中性行情均放行（策略择时不是资金安全红线，各策略自带 adxMin 把关）。

### 节点④⑤ 熔断状态机
- 下单 / 循环错误累计：`errorTrip=3` 熔断（只有真正成功下单 `placed>0` 才清零累计）。
- critical 事件（台账错误、金额超限、敞口不符、余额防线、安全熔断本身）：**立即熔断**。
- **拒单不触发熔断**：持仓冷却、预算用满、AI 否决、风控不过都是设计内的正常拒绝，
  每轮持续拒是预期行为；若计入会让正常持仓/配置运行几轮就误熔断（新方案自身不能引入这种问题）。
- 熔断标记文件：`data/safety-trip-<profile>.json`（`/api/state` 的 `safety` 字段可读）。
- 状态文件：`data/safety-state-<profile>.json`（连续拒单/错误计数）。

## 熔断后如何恢复（人工流程）

1. 看板顶部出现红色胶囊「安全熔断 实盘/模拟盘 · 点此解除」，或 `alert` 事件里有 `safety_trip`。
2. **人工排查根因**：查 `/api/events` 里 `safety_trip` 前后事件、`exposure_mismatch`、`trade_loop_error` 等。
3. 确认无异常后，点红色胶囊（或 `POST /api/safety/resume {mode:'live'|'demo', confirm:true}`）解除标记。
4. 重新启动交易循环（`POST /api/loop/start`）——解除熔断**不会**自动拉起循环，避免带病自启。

## 配置

`engine.safety`（默认全开，见 `engine/config.js`）：

```json
{
  "enabled": true,
  "rejectWarn": 3,
  "rejectTrip": 6,
  "errorTrip": 3,
  "exposureTolerancePct": 20
}
```

## 测试

- `engine/_test_safety.mjs`：55 项（配置归一化、严重级别分类、金额/一致性/策略适配校验、
  熔断状态机、状态文件持久化与 profile 隔离、循环异常不误清拒单回归）。
- `engine/_test_order_guard.mjs`：35 项（三道防重复下单）。
- 全量 `npm test`：18 个测试脚本含上述两项，全绿。
