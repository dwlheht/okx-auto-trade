---
name: okx-auto-trade
description: "Use when the user asks to build, configure, run, or debug OKX auto-trading / market-watch: connect OKX via the official MCP server or okx CLI, auto buy/sell across sectors (板块), watch the market, set alert rules, or inspect the [待补充] preflight gate. Loads the plugin's safety rules and CLI commands."
license: MIT
metadata:
  author: local
  version: "3.2.1"
  agent:
    requires:
      bins: ["okx"]
      install:
        - id: npm
          kind: node
          package: "@okx_ai/okx-trade-cli"
          bins: ["okx"]
          label: "Install okx CLI (npm)"
---

# OKX自动交易

本 skill 说明如何操作 `okx-auto-trade` 插件（插件显示名 **OKX自动交易**）。交易范围与策略以 `config.json` 为准，
**不要凭空假设「所有的板块」的范围、品种、方向或风控参数**。

**版本号规则**（`docs/VERSIONING.md`，单一事实源是 `package.json` 的 `version`）：三段式 `<主>.<次>.<修>`，两个小数点分隔、纯数字、不带 `v` 前缀。**常规发布默认只升末尾修订号**（普通新功能、bug 修复、优化、界面/文案/文档调整都用最后一段）；**里程碑功能升级升中间段**、**大版本更新升第一段**（不兼容变更）仅在用户明确要求时使用。只递增不回退，不用日期当版本。改版本只改 `package.json`，界面页脚/`engine/version.js` 的 `VERSION`/skill 元数据都由它派生；`engine/_test_version.mjs` 会强制校验一致性。

用户已确认的边界（不是 `[待补充]`）：**交易范围八项可配置、全部多选**——技术类型四种：合约 `SWAP`（界面显示「合约 SWAP」）/ 交割 `FUTURES` / 现货 `SPOT` / 期权 `OPTION`（`scope.allowedInstTypes`）；机器人类型四种：合约网格 `CONTRACT_GRID` / 合约马丁格尔 `CONTRACT_MARTINGALE` / 现货网格 `SPOT_GRID` / 现货马丁格尔 `SPOT_MARTINGALE`（`scope.allowedBotTypes`，程序内策略、非交易所机器人，分别作用于 `SWAP`/`SPOT`）。八项合计至少保留一项，其中**合约 `SWAP` 为必选、不能取消勾选**（界面拦截取消，后端 `POST /api/scope/types` 强制保留 `SWAP`）；**期权自 2026-12-02 起可纳入自动买卖，但只做买方**（买入开仓 / 卖出平仓、限价单、不设杠杆；卖方一律拒）。悬浮窗在实盘板块内只读展示全部交易范围。**盯盘货币可自定义增删**，交易目标 = `scope.sectors ∪ 盯盘里类型在交易范围内的`。

## 同步开单（实盘主导 · 模拟盘跟随，验证策略有效性）

设置页「同步开单」卡，一个开关同时写两盘（`POST /api/trade-sync {enabled}`，两盘必须一致才生效），**默认关闭**（关闭时原行为不变）。开启后：实盘（writer）照原策略独立下单，每次成交把成交意图（方向/策略/止损止盈语义）写共享文件 `data/shared/trade-sync-orders.json`；模拟盘（reader）停止自身扫描，只跟随未处理过的实盘订单，同方向同策略同刻开仓。张数按共用 `engine.budgetUsd` 用 `computeSize` 重算（绝不照抄实盘金额），收益率可直接对照两盘曲线验证策略。跟随信号回到 `tradeOnce` 走全部风控/预算/`scope`/冷却/AI 门链路，现货只做多、期权只买方、fail-closed 全保留。以 `clOrdId` 幂等去重，游标 `data/shared/trade-sync-cursor.json`，TTL 默认 60 秒。核心模块：`engine/trade-sync.js`（共享读写/角色/游标）、`engine/trade-sync-signal.js`（跟随信号构建）、`engine/trader.js`（writer 写/reader 消费）；测试 `engine/_test_trade_sync.mjs`、`engine/_test_trade_sync_signal.mjs`。

## 硬规则（先读）

1. 任何 `[待补充:……]` 未确认 ⇒ 不对任何标的真实下单；**交易目标**（`scope.sectors ∪ 盯盘里类型在交易范围内的`）为空 ⇒ 零订阅、零下单。
2. **交易范围硬约束**：技术类型仅限 `SWAP`/`FUTURES`/`SPOT`/`OPTION` 四种（`ALLOWED_INST_TYPES`），且还要在 `scope.allowedInstTypes` 里保留才算数；机器人类型仅限 `CONTRACT_GRID`/`CONTRACT_MARTINGALE`/`SPOT_GRID`/`SPOT_MARTINGALE` 四种（`BOT_SCOPE_TYPES`，`scope.allowedBotTypes`）；越界标的在 `config.js` 被排除、`preflight` 有越界即 `canTrade=false`、`risk.js`/`trader.js` 拒单、`ui/server.js` 写入时 400 拒绝。**期权只做买方**（`placeOrderArgs`/`manualPlaceArgs` 都强制 `side=buy`、限价带 `px`、无 posSide/lever），卖方一律拒。不要试图新增第五种技术类型或第五种机器人类型。
3. **实盘与模拟盘共用一套设置（2026-12-22 用户要求）**：策略、风控、交易范围、关注货币、预算（`engine.budgetUsd`）、只演练（`engine.dryRun`）、允许同币种多空并存（`engine.allowHedge`）、账户 UID 绑定都只有一套，界面自动保存会同步写入 `live` 与 `demo` 两份 profile，**两盘同时生效**；**只有交易循环启停各自独立**，可同时运行、互不影响（`POST /api/loop/start|stop {kind:'trade:live'|'trade:demo'}`）。界面按盘对应：循环 `f_runLive`/`f_runDemo`，共用开关 `f_dryRun`/`f_allowHedge`（`/api/profile/engine {dryRun|allowHedge}`，同时写两盘）、共用预算 `f_budget`（`/api/profile/budget {budgetUsd}`，同时写两盘）、账户绑定「绑定账户」（`/api/account/bind {uid}`，两盘都校验通过才写）。界面不再有「编辑实盘配置 / 编辑模拟盘配置」或「配置编辑对象」卡（`/api/mode/switch` 仅保留兼容）。
    默认运行模式是**模拟盘**（`engine.dryRun=true`），`engine.enabled` 默认 `true`：插件启动即自动开盯盘循环（只读）；`mode` 未填 `demo`/`live` 时仍停在门禁外。自动买卖循环不会随启动自开，需在「实盘设置」页手动开始，或显式设 `engine.autoStartTrade=true` 且门禁全绿 + 已设 `engine.budgetUsd`。
3.1 **程序可支配总金额**（`engine.budgetUsd`）是自动买卖的硬额度：按**保证金占用**累计计，超了就拒单；**没填 ⇒ 自动买卖一律不下单**（fail-closed，`budgetOf()` 返回 `ok:false`，`startLoop('trade')`/`autoStartLoops()` 都拦住）。它**只约束程序自己**：用户手工仓位既不计入额度、也不会被程序平掉或改动。程序委托统一带 `okxa…` 前缀 `clOrdId`，自有仓位记 `data/program_positions.json` 台账（`engine/budget.js`），每轮 `reconcile()` 对账后才算 `currentNotional`——绝不把用户手工仓算进 `maxTotalPosition` 判断。
3.2 **最低可用资金硬规则**（2026-12-22 用户要求）：开新仓前校验 OKX 账户 USDT 可用余额 `availBal`，**不到 100 USDT 或可用余额取不到（null/非数值/负数）→ fail-closed 拒绝开新单**；自动开单与手动开单都适用（现货买入、合约开多/开空、期权买方）。**平仓/减仓不拦**（`reduceOnly` 平仓、现货卖出、手动平仓）。不得通过 `engine.orderGuard.checkAvailableBalance` 等配置开关关闭或放宽；逻辑在 `engine/order-guard.js` 的 `checkMinOpenAvailable` / `MIN_OPEN_AVAILABLE_USD=100`。
4. 风控边界（单笔/总仓位/止损/回撤/频率/熔断）任一为 `[待补充]` ⇒ `riskCheck` fail-closed 拒单。
5. 官方 CLI 的鉴权/签名/限频由 `@okx_ai/okx-trade-cli` 负责，不手写 OKX V5 签名。
6. CLI 子命令用**空格**（`okx market ticker`、`okx swap place`、`okx futures place`），不要改成连字符。
7. **盯盘货币**在系统设置页「关注的交易货币」卡里增删（一格一个货币，点一下即落盘 `POST /api/watch/toggle`；**候选只保留 BTC/ETH 永续两个**，手动添加时类型可选 `SWAP/FUTURES/SPOT/OPTION`）。**盯盘里类型在交易范围内的会一并纳入自动买卖扫描**（`tradeTargetsOf()` = `scope.sectors ∪ 盯盘合约`）；`OPTION` 勾选「交易范围」后参与自动买卖（仅买方限价），另有手动买方按钮。盯盘展示清单 = `watch.symbols ∪ 已确认交易标的`。「保存配置」按钮已移除，所有设置的改动自动保存并即时生效；原始配置入口已移除（避免手改整份 JSON 导致异常）；自动保存不会重写 `watch.symbols`。**系统设置页的「关注的交易货币」卡常显、不折叠**（「交易范围」卡在「实盘设置」页），勾选格是紧凑网格、手动添加行收窄，别把它拉成整行长条。
8. **行情首页**（统一 `GET /api/quotes` 的 `market` 字段，兼容 `GET /api/market` / 设置界面「盯盘看板」）有 **四个页签：永续 / 交割 / 现货 / 期权**，每页为一张合并行情表：主流只显示前 5 个币种，本类型的「我的关注」排在其后（同一 instId 只显示一次），全部带涨跌%（默认 **今日涨跌** `(last-sodUtc8)/sodUtc8`，`sodUtc8` = 北京时间今日 00:00 开盘，**与 OKX App 行情列表一致**；设置页可切 **24h** 口径 `(last-open24h)/open24h`，配置项 `watch.changeBasis`，非法值回落 `today`；纯函数在 `engine/config.js` 的 `changeBasisOf`/`changePct`，界面与悬浮窗共用）。切换页签只改展示、不改配置。**永续页主流候选**固定 10 个不同主流币种（`ui/server.js` 的 `MAINSTREAM_CONTRACT`）：BTC / ETH / SOL / XRP / BNB / DOGE / ADA / LINK / AVAX / TRX；看板默认只显示前 5 个（BTC / ETH / SOL / XRP / BNB），其余关注币排在后面；主流清单只用于展示，绝不写入 `scope.sectors`。**交割页「主流」**不写死合约（到期日会过期）：`futuresMainIds()`（`engine/config.js`）从当前行情里筛 BTC/ETH 币本位交割、排序取前 6，自动跟随实际合约（看板只显示前 5 个）。**期权页不列主流**（同一到期日上百个行权价，没有主流意义），只能在「关注的交易货币」里手动添加完整 instId（如 `ETH-USD-261225-2000-C`）后在本页合并行情表查看（我的关注排在主流之后）；期权显示的是**权利金、以标的币计价**（`0.007` = 0.007 ETH/张，不是 USDT），页签提示会写明。**现货页仅行情**；SPOT 能否交易由「交易范围」卡决定（勾选后只做多、买入按 USDT 金额），不勾选时写进 `scope.sectors` 会被 400 拒绝。**期权行情来源**：OKX 批量 `market tickers` 不含期权，浮层/盯盘对期权走**单标的 `market ticker`** 按需补齐（每轮上限 3~4 个，只在关注里出现期权时才发请求）。类型判定统一走 `engine/config.js` 的 `instTypeOfId()`（期权 `-C/-P` 必须排在交割 `-YYMMDD` 之前，否则会被误判成现货——2026-12-02 浮层期权「无行情」就是这个根因）。表格下方跟一张 **K 线坐标图**（`GET /api/chart?instId=&bar=`，`market candles` 120 根，周期只允许 `15m/1H/4H/1D`）：默认画当前页第一行，点任意一行切过去；图表也只读，不产生信号。
9. **策略只能从策略库选**：`engine/strategies.js` 提供 11 策略 × 3 档位，其中 **9 个启用、2 个停用**（2026-12-25 回溯整改：`bollinger-reversion` 与 `rsi-extreme` 标 `status:'disabled'`，界面策略选择显示「九选一」，`applyPreset` 拒绝新选；老档位 id 自动归并兼容）。启用九策略：`donchian-breakout`（唐奇安突破）/ `ema-trend-pullback`（EMA 趋势回调，激进档 `pullbackRsi=50`）/ `macd-momentum`（MACD 动量 + ADX）/ `dual-ma-cross`（双均线金叉死叉 + ADX 门槛，8/40/adxMin28）/ `volume-breakout`（量能突破，量能是硬条件）/ `keltner-breakout`（肯特纳通道突破 + ADX）/ `multi-factor-trend`（跨类别五因子投票：趋势/动量/量能OBV/波动带宽/反转RSI 各一票，同向票 + 净胜票 + 跨类别数 ≥ crossFamilyMin 三者达标才开仓）/ `volatility-squeeze`（波动率压缩后突破，带宽≤squeezePct）/ `volume-energy`（量比+OBV 斜率共振，急变族）。三档位：`aggressive/balanced/steady`（激进→保守，严格单调收紧；老 id `extreme/growth/plus`→`aggressive`、`even`→`balanced`、`cautious/conservative/ultra`→`steady`）。行情分四态（trend/range/squeeze/volatile，ADX+ATR% 分位判定，`engine/regime.js`）。不要手改 `strategy.rules` 阈值，也不要在未选策略/档位时臆测默认值——未选时 `tradeOnce` 落 `no_strategy` 事件、零信号零下单。
10. **风控由档位给出**：选定档位后风控字段（`positionPct/leverage/stopLossPct/takeProfitPct/partialTakePct/partialTakePct2/partialTakeFrac/slAtrMult/slAtrMaxPct/riskPerTradePct/maxDrawdownPct/maxOrdersPerMinute/circuitBreaker/tdMode`）自动填入，允许手动微调；`circuitBreaker` 必须为 `true` 才允许真实下单。2026-12-25 起三档 `stopLossPct / takeProfitPct / riskPerTradePct` 做梯度：**激进 3.0 / 8.2 / 7%，平衡 3.2 / 8.5 / 6%，稳健 3.3 / 9.0 / 5%**；两段止盈（默认开启：一段 35% 落袋 70%、二段 90% 平余仓）与可选 ATR 止损（`slAtrMult` 默认 0 关闭，`slAtrMaxPct` 只收紧不放宽，3.0/3.2/3.3%）。`maxOrderSize/maxTotalPosition` 留空即由 `positionPct × leverage` 按额度闸 `budgetUsd` 派生（不是账户全部权益）。
11. 点选策略/档位 ≠ 启用：仍需「实盘设置」页清单全绿 + 填好程序可支配总金额，启动交易循环还要二次确认。
12. **账户只填 UID，不填 profile 名**：`account.uid` 填 OKX 账户 UID（6-32 位纯数字），用界面「绑定账户」按钮（`POST /api/account/bind {uid}`，实盘与模拟盘都校验通过才同时写两盘）或 `bind --uid <UID>` 让插件调官方 `okx account config` 读回这把 key 的真实 `uid` 逐字比对。一致才写 `account.uid + verifiedAt` 并回填 `mainUid/perm/label` 与真实权限摘要；不一致拒绝且配置不改。只填未校验 ⇒ `preflight` 阻断、`canTrade=false`。**不要替用户猜 UID，也不要把 UID 当凭据存到别处**。
13. **私有鉴权失败先诊断再动手**（`engine/authfix.js`）：跑 `auth`（只读）拿到分类，不要直接把错误贴给用户。**只有 `50101 API Key 与环境不匹配` 这一类可以自动修**——它只改 `config.mode` 一个字段、改完立刻重发一次 `account balance` 验证，`enabled`/`dryRun` 绝不动。口令错（50105）、IP 白名单（50110）、时钟偏差（50102）、全角字符进不了 header、Key 失效（50111/50113）、权限不足（50114）这些**只能给建议、绝不能替用户改凭据或去 OKX 后台**。自动修要显式 `auth --fix` 或界面按钮，不要偷偷写盘。
14. **悬浮窗从 1.0.0 起是浏览器内浮层**（`client.js` 的 `shell.overlay` 组件 `okx-auto-trade-float`），**不再有桌面窗口 / Python / Windows 守护**，跨平台、远程访问也可用（DSH 最小化/关闭后不显示）。在设置界面 **系统设置 → 外观 → 悬浮窗** 点「开启 / 关闭」控制（服务端 `/api/float/start|stop` 只写 `data/float.on` 标记；前端开关用同源 `postMessage` 瞬时生效）。浮层显示「我的关注」(`config.json` 的 `watch.symbols`) 实时价与涨跌%（红涨绿跌，口径与行情首页一致），**永续 / 交割 / 现货 / 期权四种类型都显示**（期权显示权利金、以标的币计价，币名列缩写为 `ETH-1225-2000C`，悬停显示完整 instId 与说明），**纯只读、不碰密钥、不下单**；持有的币种用**字体颜色**区分（多=橙、空=蓝），按住行可上下拖拽排序（顺序存浏览器 `localStorage`，不写 config），按住标题栏拖动、双击贴回右上。数据源走同源 `/api/state` + 统一 `/api/quotes`（与行情首页、仓位表同一份行情）+ `/api/positions`（服务端有缓存，避免高频轮询阻塞）。不要往浮层里塞任何下单/改配置的逻辑。
15. **设置界面内嵌**：DSH 设置分区里的 OKX 配置入口直接内嵌本机 UI 服务（`http://127.0.0.1:8765`）——配置、盯盘与 K 线图直接展示在 harness 里，不弹独立窗口、不启动独立进程、不需要 Python/WebView2 窗口。`ui/server.js`（`npm run ui` → `http://127.0.0.1:8765`）是零第三方依赖的本地 Web UI 服务，网页方式保留，便于调试。
16. **背景色**：系统设置页「外观」卡可切 **跟随系统 / 亮色 / 暗色**，点一下立即生效并持久化到 `ui_prefs.json`——该文件**与 `config.json` 完全分离**，不参与引擎/风控/preflight、不会被配置自动保存覆盖；「跟随系统」随 Windows 浅色/深色设置实时变化。改主题只走 `POST /api/prefs {theme}`，不要写进 `config.json`。
17. **设置页五项菜单（2026-12-25 用户要求）**：`盯盘看板 / 系统设置 / 风险控制 / 实盘设置 / 事件流水`。**策略选择与风险档位整体在「风险控制」页**（连同风控边界、外部 AI 否决门）；「系统设置」页只放外观、基本、关注的交易货币（原始配置入口已移除）；「实盘设置」页放启用前检查、运行模式、交易范围、仓位显示、同步开单、自动买卖循环。自动保存与反馈在「系统设置」「风险控制」两页同步生效（`onCfgFormEdit` 绑 `tab-system`/`tab-risk`，`showSaveMsg` 双写 `cfgMsg`/`riskMsg`）；静态回归 `engine/_test_ui_tabs.mjs`。2026-12-25 策略/档位回溯报告见 `docs/STRATEGY_REVIEW_2026-12-25.md`。

## 命令

```bash
# 安装官方轮子（[待补充:运行环境] 确认后）
npm install -g @okx_ai/okx-trade-cli
okx config init
# 注：交易/行情全部走官方 CLI，不依赖 MCP server。
# 若还要用官方 MCP 的 170 个工具，另在 DSH 的 MCP 设置页添加 @okx_ai/okx-trade-mcp。

# 账户：只读看这把 key 属谁 / 绑定 UID
node engine/cli.js --config config.json account
node engine/cli.js --config config.json bind --uid <UID>

# 私有鉴权失败：诊断（只读）/ 允许自动修 mode
node engine/cli.js --config config.json auth
node engine/cli.js --config config.json auth --fix

# 门禁 / 自检 / 体检
node engine/cli.js --config config.json status
node engine/cli.js --config config.json doctor

# 策略库：看 7×10 完整参数表 / 命令行点选等价物
node engine/cli.js --config config.json matrix
node engine/cli.js --config config.json preset --strategy <id> --tier <id>

# 单轮 / 常驻
node engine/cli.js --config config.json watch-once
node engine/cli.js --config config.json trade-once
node engine/cli.js --config config.json watch
node engine/cli.js --config config.json trade
```

## 配置要点

- `account.uid`: OKX 账户 UID（6-32 位纯数字）；`account.verifiedAt` 非空才算绑定成功，`mainUid/perm/label/permissions` 由官方 CLI 读回后自动回填。
- `scope.sectors`: `{ "板块名": [ { instId, instType } ] }`，`instType` 接受 `SWAP|FUTURES|SPOT|OPTION`；示例 `BTC-USDT-SWAP`（永续）、`BTC-USD-261127`（交割）、`ETH-USDT`（现货，仅做多）、`ETH-USD-261225-2000-C`（期权，仅买方）。未知类型会被排除/拒写。**设置界面是勾选式**（候选只留 BTC/ETH 永续且默认勾着，其余手动勾或填 instId 添加，`POST /api/scope/toggle` 即时落盘）；与盯盘合约一起为空 ⇒ 零订阅零下单。
- `watch.intervalMs`: 轮询间隔，**默认 1000 ms**，`watch.js`/`trader.js` 都把下限 clamp 在 1000 ms。系统设置页「基本」卡把它和 `mode`/账户 UID/`bar` 压在同一行，窄屏 <1000px 才换行。
- `watch.symbols`: `[{ instId, instType, sector? }]`，用户自定义盯盘货币；`instType` 允许 `SPOT|SWAP|FUTURES|OPTION`。**其中的标的只要类型在 `scope.allowedInstTypes` 内就进交易目标**（含期权买方），**也会出现在浮层与行情页**（期权价格按权利金、标的币计价）。**设置界面也是勾选式**（候选只留 BTC/ETH 永续，`POST /api/watch/toggle` 即时落盘，上限 100）；自动保存不重写这一段。
- `strategy.strategyId` / `strategy.tier`: 策略与档位 id，只能取策略库里的值（`node engine/cli.js matrix` 可查）。`strategy.rules` 字段保留但不再参与判定（旧版手填阈值的遗留）。
- `strategy.bar`: 判定周期，默认 `1H`。判定一律用**已收盘** K 线，缺 60 根以上自动 skip。
- `risk`: 八项数值（由档位自动填入，可微调）；任一为 `[待补充]` 则 fail-closed 拒单。
- `watch.alertRules`: `{ id, field, op, value, cooldownMs, level }`；当前实现 `field=last`，其余字段待 `[待补充:盯盘指标]` 确认后扩展。
- 事件落 `engine.logPath`（默认 `data/events.jsonl`），类型含 `quote / signal / no_strategy / scope_rejected / position_skip / risk_rejected / budget_rejected / order_intent / order_placed / order_tracked / close_intent / position_closed / close_error / alert / account_snapshot / auth_error`。`auth_error` 同一分类 60 秒内只落一次（`noteAuthFailure` 降噪）。

## 策略库 11 策略的信号逻辑（9 启用 + 2 停用；照此判断，不要自行发挥）

- `donchian-breakout` 唐奇安通道突破（海龟）：收盘价 > 之前 `entryN` 根最高价（**不含当前这根**）→ 多；< 之前 `entryN` 根最低价 → 空。出场靠止损/止盈（见下）。适用于单边趋势、趋势启动段。
- `ema-trend-pullback` EMA 趋势 + 回调入场：`EMA(emaFast) > EMA(emaSlow)` 且 收盘价 > `EMA(emaSlow)`，再要求 `RSI ≤ pullbackRsi` → 多；空头完全对称。适用于方向明确的趋势中段，不追冲高。
- `macd-momentum` MACD 动量 + ADX 过滤：`dif > dea` 且 MACD 柱绝对值大于上一根（动量扩张）且 `ADX ≥ adxMin` → 多。`ADX < adxMin` 视为震荡直接不开仓。适用于趋势加速段。
- `bollinger-reversion` 布林带均值回归：收盘价 ≤ 布林下轨（`bbPeriod`/`bbMult`）且 `RSI ≤ rsiOversold` → 多；≥ 上轨且 `RSI ≥ 100 − rsiOversold` → 空。**`ADX ≥ adxMax` 时一律不开仓**（趋势段不做逆势、不接刀）。适用于震荡区间。
- `dual-ma-cross` 双均线交叉：上一根 `EMA(fastN) ≤ EMA(slowN)` 且本根 `>` → 金叉做多；反向为死叉做空；要求 `ADX ≥ adxMin` 压掉区间假交叉。只看相邻两根，不追已走完的行情。
- `volume-breakout` 量能突破：收盘价 > 前 `entryN` 根最高 **且** 成交量 > `volMult × 均量(volPeriod)` → 多；反向做空。**缩量突破一律不做**（量能是硬条件，不是加分项）。
- `keltner-breakout` 肯特纳通道突破：收盘价 > `EMA(kcPeriod) + kcMult × ATR(kcPeriod)` 且 `ADX ≥ adxMin` → 多；跌破下轨 → 空。通道宽随 ATR 自适应，比固定 N 根更早捕捉启动。
- `multi-factor-trend` 多因子趋势组合：三条件**同时成立**才开仓（缺一不可，宁缺毋滥）——(1) 方向：收盘价 > 前 `entryN` 根最高（多）/ < 前 `entryN` 根最低（空），即唐奇安突破方向；(2) 动量：MACD `dif/dea` 方向与开仓方向一致**且** MACD 柱较上一根扩张；(3) 量能：成交量 > `volMult × 均量(volPeriod)`；再加 `ADX ≥ adxMin` 排除纯震荡。专为压掉单指标滞后/假突破的亏损而设计。
- 以上策略的止损距离都是 `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`；张数由 `engine/sizing.js` 取「单笔风险 / 仓位×杠杆 / 硬上限 / 程序可支配总额」四重预算最小值按 `lotSz` 向下取整，不足 `minSz` 不下单。**单笔风险的风险基数 = 程序额度闸 `engine.budgetUsd`，不是账户全部 USDT**（2026-12-03 起）：程序只动用分配给自己的额度，单笔金额受额度约束。

## 行情适配提示（`engine/regime.js`，只提示不干预）

策略卡带「适配 / 不适用 / 中性」徽标：`regimeOf` 按最近 K 线 ADX 判趋势市（≥25）/ 震荡市（≤18）/ 中性，趋势市里趋势类策略（唐奇安 / EMA 回调 / MACD / 双均线 / 量能突破 / 肯特纳）标「适配」、布林带标「不适用」，震荡市相反；`GET /api/regime` 复用 K 线缓存算一次 `regimeSummary`。**不参与下单决策、不做多策略组合**：即使选了「不适用」的策略仍会照常出信号，只是提醒信号质量可能较差。

## 持仓规则（每轮下单前必过，不得绕过）

- **同向不加仓**：该标的已有程序自己开的同方向仓 ⇒ 落 `position_skip`、本轮跳过。
- **反向先平**：出现反向信号 ⇒ 先按 `reduceOnly:true` 市价平掉程序那笔反向仓，本轮不开新仓，下一轮重新评估。
- **只碰自己的仓**：判断只认本地台账 `data/program_positions.json`（每笔带 `okxa…` 前缀 `clOrdId`）。用户手工仓不计入额度、也绝不被平或改动；台账有而交易所无的仓下一轮对账剔除、额度立即释放。


## 自动买卖流程

信号（`engine/strategy.js`，按所选策略在已收盘 K 线上算）→ 扫单层丢弃越界类型 → 风控前置（`engine/risk.js`，fail-closed）→ 门禁（`engine/config.js` preflight）→ 组单（`engine/okx.js` 只路由 swap/futures/spot，不回落其它类型）→ 官方 CLI 下单 → 按 ordId 查单/对账 → 事件落库。撤改单、滑点上限、失败重试次数属 `[待补充:策略规则]` / `[待补充:风控边界]`。

## 官方资料

- MCP/CLI: https://github.com/okx/agent-trade-kit
- Skills: https://github.com/okx/agent-skills
- CLI 参考: agent-trade-kit `docs/cli-reference.md`
