# OKX自动交易

> 版本号规则见 `docs/VERSIONING.md`：三段式 `<主>.<次>.<修>`，**常规发布默认只升末尾修订号（patch），里程碑功能升级升中间段、大版本更新升第一段仅在明确要求时使用**；单一事实源是 `package.json` 的 `version`。

基于 OKX 官方开源方案接入，不重写 OKX V5 签名：

- [okx/agent-trade-kit](https://github.com/okx/agent-trade-kit) → 官方 MCP server（`@okx_ai/okx-trade-mcp`）+ CLI（`@okx_ai/okx-trade-cli`），已封装鉴权/签名/限频与现货、永续、交割、期权、网格/DCA 机器人等 170 个工具。
- [okx/agent-skills](https://github.com/okx/agent-skills) → 官方 agent skills（market / trade / portfolio / bot / earn / smartmoney / sentiment），本插件把对应的 skill 一并放进 `skills/` 供 DSH 装载。

## 功能预览

![悬浮窗：关注行情实时价与涨跌，浏览器内浮层](preview/preview-09.png)

![盯盘看板首页：关注标的实时行情与K线图](preview/preview-03.png)

![我的仓位：实时持仓，每秒刷新](preview/preview-04.png)

![系统设置：外观、基本](preview/preview-05.png)

![系统设置：关注的交易货币；风险控制：策略选择](preview/preview-06.png)

![风险控制：风险档位、风控边界](preview/preview-07.png)

![风险控制：外部 AI 否决门](preview/preview-08.png)

![实盘设置：运行模式](preview/preview-01.png)

![事件流水：日志](preview/preview-02.png)

官方提供的是「按需调用的工具」，没有常驻循环。本插件补三块它缺的：

- **盯盘**：按配置间隔轮询 ticker / K 线 / 账户持仓，按告警规则分级告警，事件落 `data/events.jsonl` 可回放。**轮询间隔默认 1000 ms**（`config.json` 的 `watch.intervalMs`）；刷新间隔默认 3000 ms（`watch.refreshMs`，看板/悬浮窗/ticker 缓存共用，下限 2000 ms）。**关注货币是勾选式的**：系统设置页「关注的交易货币」卡是唯一入口（一格一个标的，点选即落盘到 `watch.symbols`，也可手动添加完整 instId）；勾进来的标的只要类型在 `scope.allowedInstTypes` 内就一并纳入自动买卖扫描（SPOT 只做多、OPTION 仅买方限价）。
- **自动买卖**：遍历已确认「板块 ↔ 标的」生成信号 → 风控前置 → 官方 CLI 下单 → 查单/对账。**交易范围是勾选式的**：设置页「实盘设置 → 交易范围」卡提供技术类型 `SWAP`（合约/永续）/`FUTURES`（交割）/`SPOT`（现货）/`OPTION`（期权）与机器人类型 `CONTRACT_GRID`（合约网格）/`CONTRACT_MARTINGALE`（合约马丁格尔）/`SPOT_GRID`（现货网格）/`SPOT_MARTINGALE`（现货马丁格尔）共八个勾选，全部多选、勾完即落盘（`scope.allowedInstTypes` + `scope.allowedBotTypes`）；其中合约 `SWAP` 为**必选、不能取消勾选**（界面拦截 + 后端强制保留），其余七项可自由开关；SPOT 只做多、OPTION 仅买方限价。交易标的在「系统设置 → 关注的交易货币」卡勾选（一格一个标的，默认勾 `BTC-USDT-SWAP`/`ETH-USDT-SWAP`，其余手动勾或手填 instId 添加）；全部取消即零订阅零下单。
- **设置界面（内嵌）**：DSH 的插件设置分区里，OKX 入口直接内嵌本机 UI 服务（`http://127.0.0.1:8765`）——配置、盯盘与 K 线图直接显示在 harness 里，不弹独立窗口、不启动独立进程、无需 Python/WebView2 窗口。`ui/server.js`（`npm run ui` → `http://127.0.0.1:8765`）是零第三方依赖的本地 Web UI 服务，网页方式仍保留，便于调试。设置页菜单为「盯盘看板 / 系统设置 / 风险控制 / 实盘设置 / 事件流水」五项，**策略选择与风险档位整体位于「风险控制」页**。系统设置页「外观」卡可切 **跟随系统 / 亮色 / 暗色**，点一下立即生效并持久化到 `ui_prefs.json`（与 `config.json` 完全分离，不参与引擎/风控/preflight），「跟随系统」随 Windows 浅色/深色设置实时变化。改主题只走 `POST /api/prefs {theme}`，不要写进 `config.json`。「系统设置」与「风险控制」两页已没有「保存配置」按钮：所有设置改动会自动保存（700ms 防抖）并即时生效；风险控制页「外部 AI 否决门」卡底部有「测试连通性」按钮（发一次极小请求，不写判定缓存、不发交易事件、不影响门控）。
- **悬浮窗（浏览器内浮层，1.0.0 起）**（`client.js` 注册到 `shell.overlay` 的 `okx-auto-trade-float`）：不再有桌面窗口 / Python / Windows 守护，跨平台、远程访问也可用（DSH 最小化/关闭后不显示）。设置界面 **系统设置 → 外观 → 悬浮窗** 点「开启 / 关闭」控制——服务端 `/api/float/start|stop` 只写 `data/float.on` 标记，前端用同源 `postMessage` 瞬时生效。显示「我的关注」（`config.json` 的 `watch.symbols`）实时价与涨跌%（红涨绿跌，口径与行情首页一致），**纯只读、不碰密钥、不下单**；持有的币种用**字体颜色**区分（多=橙 `#f0a020`、空=蓝 `#4a9eff`）；按住行可上下拖拽排序（顺序存浏览器 `localStorage`，不写 `config.json`、不影响盯盘与交易目标），按住标题栏拖动、双击贴回右上、点 `×` 关闭。数据源走同源 `/api/state`（开关）+ `/api/quotes`（关注行情）+ `/api/positions`（持仓），均复用服务端缓存，避免高频同步 CLI 轮询阻塞事件循环。字体沿用微软雅黑，数值用等宽表格数字对齐。
- **账户绑定（填 UID）**：「系统设置 → 基本」卡只填 OKX 账户 UID，不再要求填 `config.toml` 的 profile 名。点「绑定账户」后（实盘、模拟盘都校验通过才同时写入）插件调官方 `okx account config` 读回这把 API Key 的真实 `uid` 逐字比对：一致才写盘并回填 `mainUid/perm/label` 与真实权限摘要；不一致返回 400 且配置不改；只填未校验时 `preflight` 加阻断、`canTrade=false`。CLI 等价命令 `bind --uid <UID>`，只读查看用 `account`。
- **策略库 11 策略 × 3 档位（9 启用 + 2 停用）**（`engine/strategies.js` 单一数据源，界面点选、CLI `matrix`/`preset` 共用；参数对照见 `node engine/cli.js matrix`；2026-12-01 由 10 档精简，老档位 id 自动归并兼容）：
  - `donchian-breakout` 唐奇安通道突破（海龟）— 单边趋势/趋势启动段；已收盘收盘价突破前 `entryN` 根通道（不含当前根）开仓。
  - `ema-trend-pullback` EMA 趋势 + 回调入场 — 趋势中段；EMA 双线定方向 + RSI 限制回调位置，不追冲高。
  - `macd-momentum` MACD 动量 + ADX 过滤 — 趋势加速段；`ADX < adxMin` 视为震荡直接不开仓。
  - `bollinger-reversion` 布林带均值回归 — 震荡区间；触下轨 + RSI 超卖做多、触上轨 + RSI 超买做空；`ADX >= adxMax` 说明已进趋势，直接不做逆势（不接刀）。
  - `dual-ma-cross` 双均线交叉 — 趋势启动第一根；上一根快线 ≤ 慢线、本根上穿即金叉做多（反向死叉做空），`ADX >= adxMin` 压掉区间假交叉。
  - `volume-breakout` 量能突破 — 放量突破；收盘破前 `entryN` 根极值 **且** 成交量 > `volMult` × 均量才开仓，缩量突破一律不做。
  - `keltner-breakout` 肯特纳通道突破 — 波动扩张；收盘破 `EMA(kcPeriod) ± kcMult × ATR(kcPeriod)` 且 `ADX >= adxMin`，通道随 ATR 自适应，比固定 N 根更早捕捉启动。
  - `multi-factor-trend` 跨类别五因子投票 — 趋势/动量/量能OBV/波动带宽/反转RSI 各一票，同向票数 + 净胜票 + 跨类别数 ≥ `crossFamilyMin` 三者达标才开仓（2026-12-02 由四同源趋势因子重构）。
  - `volatility-squeeze` 波动率压缩突破 — 带宽 `(上轨−下轨)/中轨` ≤ `squeezePct` 后突破唐奇安通道，专抓横盘蓄势启动段。
  - `volume-energy` 量能能量突破 — 量比 ≥ `volRatio` 且 OBV 斜率共振，量在价先，适配急涨急跌。
  - `rsi-extreme` RSI 极端反转 — RSI 超买超卖拐头且 `ADX ≤ adxMax`，只在无趋势区间做反转。
  - 三档位 `aggressive/balanced/steady`（激进→保守）同时决定策略参数与八项风控（仓位/杠杆/止损/止盈/单笔风险/回撤上限/频率/熔断），严格单调收紧，选中即自动填入，仍可手动微调。老 id `extreme/growth/plus`→`aggressive`、`even`→`balanced`、`cautious/conservative/ultra`→`steady` 自动归并，老配置文件无需手改（`normalizeTierId`）。
  - 仓位张数由 `engine/sizing.js` 取「单笔风险 / 仓位×杠杆 / 硬上限 / 程序可支配总额」四重预算最小值，按真实 `totalEq` 换算，不足最小张数不下单。
  - 未选策略或档位 ⇒ `tradeOnce` 落 `no_strategy` 事件、零信号零下单（不猜默认策略）；风控任一 `[待补充]` 仍 fail-closed。
  - 2026-12-25 近 25 天 5 标的 + BTC 210 天长样本的 11 策略 × 3 档位有效性/合理性回溯见 [docs/STRATEGY_REVIEW_2026-12-25.md](./STRATEGY_REVIEW_2026-12-25.md)。
- **行情适配提示（`engine/regime.js`）**：界面策略卡带「适配 / 不适用 / 中性」徽标——`regimeOf` 按最近 K 线 **ADX + ATR% 相对分位**判四态：趋势市（ADX≥25）/ 震荡市（ADX≤18 且 ATR% 居中）/ 低波动蓄势（ATR% ≤25 分位）/ 高波动急变（ATR% ≥75 分位）/ 中性（18~25）。`strategyFit` 给趋势类策略在趋势市标「适配」、布林带与 RSI 反转在震荡市标「适配」、波动压缩在蓄势态适配、量能能量在急变态适配；蓄势态下趋势突破标中性（等扩张）。`GET /api/regime` 复用 K 线缓存算一次 `regimeSummary`。默认徽标只提示、不干预下单；如需按行情硬过滤，可在 `config.json` 的 `strategy` 段设 `regimeFilter: true`（默认 `false`，不擅自开启）——开启后信号生成阶段若 `strategyFit` 判为 `poor`（如震荡市里跑趋势策略）直接落 `regime_filtered` 事件并跳过本轮信号；ADX 数据不足（`!ok`）与中性一律放行（fail-open，行情择时非资金安全红线）。**这层不做策略组合**：多策略数组 + 信号冲突消解 + 仓位分配会放大真钱下单风险。另有 `adaptive: true` 开关（默认 `false`）可在四态行情池内自动切换策略（2026-12-02 由趋势/震荡二池扩为四池），同样需用户显式开启。
- **持仓规则 同向不加仓 / 反向先平 / 只碰自己的仓**（`engine/position.js` + `engine/trader.js`）：每轮下单前对每个信号先查本地台账 `data/program_positions.json`——① 已有同方向程序仓 ⇒ 落 `position_skip` 事件、本轮跳过（修掉了早先「信号还在就每秒重复加仓」的问题）；② 有反方向程序仓 ⇒ 先按 `reduceOnly:true` 市价平掉那笔、落 `close_intent`/`position_closed`，本轮不再开新仓（等下一轮重新评估，避免同一秒来回打）；③ 台账里没有 ⇒ 正常开仓。台账只记程序自己的单（每笔带 `okxa…` 前缀 `clOrdId`），**用户手工开的仓既不计入额度、也绝不会被平掉或改动**；台账有、交易所没有的仓在下一轮对账时剔除、额度立即释放。`placeOrderArgs` 只在平仓时加 `--reduceOnly`，交易所层面也堵死「减仓变反向开仓」。
- **私有鉴权失败的自动解决方案**（`engine/authfix.js`）：私有接口失败时先分类（十个分类，每个带原因/建议/可执行动作），能安全修的当场修——只自动修 `50101 API Key 与环境不匹配`，判据是本地 `config.toml` 的 `demo` 标志（只读 `demo/site/default_profile`，凭据永不进返回值），修完只改 `config.mode` 一个字段并立刻重发一次 `account balance` 验证，`enabled`/`dryRun` 不动。口令错、IP 白名单、时钟偏差、全角字符等其余九类只给建议不改配置。入口：CLI `auth` / `auth --fix`、接口 `POST /api/auth/diagnose|fix`（界面「链路体检」红卡已在 1.2.0 移除，失败时看顶部状态条「鉴权」pill）；循环里用 `noteAuthFailure()` 落 `auth_error` 事件且同分类 60 秒只落一次。

## 安全边界（默认全关）

- 「所有的板块」的具体范围、交易品种与策略规则、账户权限、风控边界、实盘/模拟盘、插件目标平台和运行环境等未给出信息，统一用 `[待补充:……]` 标出；未确认前**不假设、不缩小、不扩展**交易范围。
- **交易范围（已确认项，非待补充）**：技术类型四种（`SWAP`/`FUTURES`/`SPOT`/`OPTION`）与机器人类型四种（`CONTRACT_GRID`/`CONTRACT_MARTINGALE`/`SPOT_GRID`/`SPOT_MARTINGALE`）都可在「实盘设置 → 交易范围」卡勾选，全部多选、合计至少一项，其中合约 `SWAP` 强制必选不可取消；不在 `scope.allowedInstTypes` 内的技术类型一律排除，写入界面会被 400 拒绝，且 `preflight` 有越界项即 `canTrade=false`。SPOT 只做多、OPTION 仅买方限价。机器人类型是程序内策略（网格/马丁），与现有策略走同一条下单链路。
- **盯盘货币（已确认项）**：`watch.symbols` 用户可自定义增删（系统设置页勾选格，点一下即落盘；也可手动填 instId），候选只留 BTC/ETH 两个。盯盘展示清单 = `watch.symbols ∪ 已确认交易标的`。**交易目标 = `scope.sectors ∪ 盯盘里类型属于 `scope.allowedInstTypes` 的`**（用户已确认盯盘合约也能交易；SPOT 只做多、OPTION 仅买方限价）。
- 交易目标为空（`scope.sectors` 与盯盘货币里都没有类型属于 `scope.allowedInstTypes` 的标的）⇒ 遍历集合为空 ⇒ 零订阅、零展示、零下单。
- 风控边界仍含 `[待补充]` ⇒ `riskCheck` fail-closed，一律拒单。
- 默认运行模式是**模拟盘**（`engine.dryRun=true`）：只记录「下单意图」，绝不真实下单。`engine.enabled` 默认 `true` —— 插件启动即自动开启盯盘循环（只读）；自动买卖循环仍需在「实盘设置」页手动开始，或显式设 `engine.autoStartTrade=true` 且门禁全绿 + 已设 `engine.budgetUsd`。
- 转实盘：在设置页「实盘设置 → 运行模式」勾选实盘「启动 / 停止交易循环」（实盘与模拟盘共用一套设置，配置修改自动保存），补齐全部 `[待补充]`，并在「实盘设置 → 自动买卖循环」填好共用预算（`engine.budgetUsd`）；「只演练（不真下单）」共用开关设在运行模式卡。
- **程序可支配总金额 / 仓位隔离**：`engine.budgetUsd` 按保证金占用计额度，自动程序累计占用不得超；未填 ⇒ 自动买卖一律不下单（fail-closed）。程序下单都带 `okxa…` 前缀 `clOrdId`，自有仓位记在 `data/program_positions.json` 台账（`engine/budget.js` 的 `readLedger/writeLedger/reconcile`），每轮与交易所持仓对账后只统计程序自己的名义/保证金 —— 用户手工仓位既不计入额度、也不会被程序平掉或改动。

## 安装与运行（[待补充:运行环境] 确认后执行）

装到另一台机器的完整步骤见 `INSTALL.md`。

```bash
npm install -g @okx_ai/okx-trade-cli
okx config init                       # 凭据只写本机 ~/.okx/config.toml
cd okx-auto-trade
cp config.example.json config.json    # 填 [待补充]；scope.sectors 与 watch.symbols 建议在界面勾选（默认已勾 BTC/ETH 永续）
node engine/cli.js account            # 只读：这把 API Key 属于哪个账户
node engine/cli.js bind --uid <UID>   # 绑定账户：官方 CLI 读回真实 uid 比对，一致才写盘
node engine/cli.js status             # 看门禁与待补充清单
node engine/cli.js matrix             # 打印 11 策略 × 3 档位完整参数表（9 启用 + 2 停用）
node engine/cli.js preset --strategy ema-trend-pullback --tier balanced  # 等价于界面点选
node engine/cli.js doctor             # 验证官方 CLI + 只读行情
node engine/cli.js watch-once         # 盯盘单轮
node engine/cli.js trade-once         # 扫描单轮（不会真实下单）
node engine/cli.js watch              # 常驻盯盘
node engine/cli.js trade             # 常驻自动买卖
```

DSH 插件安装：**Plugins → Add plugin** 选本目录（或在 profile 里 `install_bundle`）。`cordis.patch.yml` 只注册本插件自己的宿主入口；行情与下单全部走官方 CLI，不依赖 MCP server，因此在没有装 `dsh-mcp-client` 的客户端上也能正常安装。若还想用官方 MCP 的 170 个工具，请在 DSH 的 MCP 设置页单独添加 `@okx_ai/okx-trade-mcp`。

## 未确认项

用 `node engine/cli.js status` 打印全部 `[待补充]` 清单；任何一项没填，自动买卖门禁都不会放行。

> 详情与命令以官方仓库当前文档为准：[agent-trade-kit](https://github.com/okx/agent-trade-kit) · [agent-skills](https://github.com/okx/agent-skills)。
