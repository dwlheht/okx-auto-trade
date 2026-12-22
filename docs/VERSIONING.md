# 版本号规则（OKX自动交易）

插件正式名称：**OKX自动交易**（包名 `@local/okx-auto-trade` 保持不变，改名会破坏已安装的 bundle 链接）。

## 安装包归档规则（长期约定）

**所有历史安装包一律保留，不许删除。** `/vol4/1000/下载/okx-auto-trade-<版本>.zip` 是逐版留档，发新版时只新增、不清理旧包 —— 用户需要回滚或对比任一历史版本时直接可取。

## 新安装包生成授权（强制，用户 2026-12-17 要求）

**未经用户明确同意，不得生成新的安装包，也不得发布。** 改代码、改文档和跑测试可以先做；但版本号定版、运行 `scripts/pack.sh` 生成新 zip、打 tag、push、创建 GitHub Release、更新插件市场索引等动作，必须先向用户说明并取得明确同意。同意后打包须显式设置 `OKX_PACK_APPROVED=1`，否则脚本直接拒绝执行。

## 格式

版本号一律 **三段式，用两个小数点分隔**，只允许纯数字：

```
<主版本>.<次版本>.<修订号>      例：1.4.2
```

- 不写 `v` 前缀，不写四段，不写 `-beta`/`+build` 后缀，不用日期当版本号。
- 只递增、不回退；同一版本号不得重复发布不同内容。
- 校验正则：`^\d+\.\d+\.\d+$`（`engine/version.js` 的 `isVersion()`，带前导零与越界拦截）。

## 什么时候改哪一段

| 改动性质 | 改哪一段 | 例子 | 说明 |
|---|---|---|---|
| **大版本更新** | 第一段 `x` | `1.4.2` → `2.0.0` | 不兼容变更：包名/入口/导出契约变更、配置结构不兼容、交易语义变更、架构级重构。**次版本与修订号归零**。 |
| **功能更新** | 第二段 `y` | `1.4.2` → `1.5.0` | 新增能力且向后兼容：新策略/指标/板块、新界面区块、新接口、新告警规则。**修订号归零**。 |
| **bug 修复** | 第三段 `z` | `1.4.2` → `1.4.3` | 只修缺陷，不新增功能、不改行为契约（错算、崩溃、文案错、口径错、布局错位等）。 |

一次提交里既有功能又有修复 ⇒ 按**最高等级**取段（有功能就是次版本，有不兼容就是主版本）。

## 单一事实源

唯一权威是 `package.json` 的 `version`。其它位置**不得手写版本号**：

- 代码内：`import { VERSION } from './engine/version.js'`（它读 `package.json`，模块加载时读一次）。
- 界面：`GET /api/state` 返回 `version` 字段，页脚 `#verLbl` 显示 `v<版本>`；改版本只需改 `package.json`。
- CLI / skill 元数据：`skills/okx-auto-trade/SKILL.md` 的 `metadata.version` 必须与 `package.json` 一致，测试会强制校验。
- 打包文件名：`okx-auto-trade-<版本>.zip`。

## 发版动作清单

> 以下动作必须先取得用户的明确同意，才可执行定版、打包与发布；未获同意只能改代码/文档和跑测试。

1. 按上表决定 `major` / `minor` / `patch`，用 `bumpVersion()` 算出新版本（不要手敲，避免算错进位）。
2. 改 `package.json` 的 `version`。
3. 同步 `skills/okx-auto-trade/SKILL.md` 的 `metadata.version`。
4. 跑 `npm test`——其中 `engine/_test_version.mjs` 会校验：格式合法、`package.json` 与代码一致、`SKILL.md` 与 `package.json` 一致。
5. 重新打包（文件名带新版本号）：`OKX_PACK_APPROVED=1 scripts/pack.sh <上一版zip> <新版本号>`；归档到 `/vol4/1000/下载/` 并上传 GitHub Release。

## 自动化

`engine/version.js` 提供：

- `isVersion(v)` 严格校验；`parseVersion(v)` / `formatVersion(obj)` 互转；
- `bumpVersion(v, 'major'|'minor'|'patch')` 按上表递增（主版本进位时次/修归零）；
- `readVersion()` / `VERSION` 从 `package.json` 读，非法或读不到时回落 `0.0.0`（界面不会因此打不开）。

## 历史

| 版本 | 日期 | 内容 |
|---|---|---|
| 2.20.0 | 2026-12-22 | **功能更新：多源数据回退 + 行情首页主流/关注双表 + 悬浮窗播报优化**（用户 12-22 要求）：①**悬浮窗播报多源回退与健壮性**：`ui/feed_refresher.js` 重构为多源采集——OKX 公开接口为主，超时/出错/限频触发 60s 熔断后自动切换 CoinGlass（多空比、资金费率、主动买卖量、清算、价格 K 线）与 Binance（`data-api.binance.vision` 现货 K 线/主动买卖量）；新闻抓取 CoinTelegraph 中英文 RSS 合并去重；每个请求独立超时、逐项失败保留上一轮缓存，输出 `sources`/`meta`/`errors` 并在悬浮窗标注来源（OKX 不标注，Binance/CoinGlass/多源标注）；**仓位与交易数据始终只读取 OKX 快照，绝不由第三方提供**；②`engine/float_feed.js` 新增 Binance/CoinGlass 解析与新闻合并，`engine/_test_float_feed.mjs` 扩至 68 项（含熔断、多源解析、仓位只读 OKX 断言）；③悬浮窗滚动播报条目分隔符加宽为 `◆`、滚动时长上限提升至 120s、两个板块都隐藏后占位提示 5 秒自动消失；④**行情首页恢复「主流 + 我的关注 · 本类型」双表**（四页签共用；主流只读，关注清单来自「配置 → 关注的交易货币」；坐标图两表合并、默认优先主流第一行）；⑤README 增加功能预览截图（9 张）与仓库根 `screenshots.json`（8 张）供插件市场说明与列表卡片展示，并同步多源与双表说明；`SKILL.md` 同步版本。纯显示/行情/文档改动，交易安全边界、风控闸、预算与下单逻辑不动 |
| 2.19.0 | 2026-12-22 | **功能更新：悬浮窗滚动播报 + 折叠自由拖动 + 行情首页只看关注**（用户 12-22 要求）：①**悬浮窗折叠与自由拖动**：点控制栏「显示行情」可隐藏悬浮窗，最小化后只保留「显示行情」单手按钮，再次点击展开；折叠态按住按钮可自由拖到页面任意位置（移动超过 4px 抑制点击误触），展开态按住标题栏拖动；实盘/模拟盘切换改为单字「实」/「虚」右移；标题栏文字字号行高统一（11px/16px）；②**时间后的滚动播报区**：北京时间后新增滚动区（14px/20px 粗体纯白、不透明），默认显示加密货币即时大新闻；设置面板「配置 → 外观 → 滚动内容」可自定义勾选并在悬浮窗轮流滚动：即时大新闻、24H 多空比、当前开仓币种资金费率（多币种依次显示并标注币种）、主动买卖量、周线/日线/4H/1H 线、清算地图（可多选，不选则不显示）；新增 `engine/float_feed.js` 纯函数（选项校验、RSS/K线/多空比/主动买卖量/资金费率/清算解析）、`ui/feed_refresher.js` 独立子进程每 15s 拉取写 `data/float_feed.json`、`GET /api/float-feed`，`ui_prefs` 增加 `floatFeed`（默认 `['news']`），`ui/index.html` 外观卡新增滚动内容多选，`client.js` 增加多源文本拼接与 `okx-feed-mq` 动画；新增 `engine/_test_float_feed.mjs` 51 项并接入 npm test；③**行情首页只看我的关注**：看板行情表直接展示「配置 → 关注的交易货币」清单，不再展示固定主流清单（四页签共用，无关注时显示空态，期权保留专门提示）；④**策略档位风控联动**：`ui/server.js` `strategyCatalog()` 补齐 `partialTakePct`/`partialTakePct2`/`partialTakeFrac`/`circuitBreaker` 字段，选档位时风控边界参数完整带入。纯显示/设置/行情改动，交易安全边界、风控闸、预算与下单逻辑不动 |
| 2.18.0 | 2026-12-21 | **功能更新：两段式部分止盈 + 强制止损闸 + 悬浮窗显示优化**（用户 12-20/12-21 要求）：①**两段式部分止盈**（12-20 要求「第一止盈平 70%」）：`engine/partial.js` 新增 `partialStageOf()` 阶段推进（0→1→2，兼容旧台账 `partialDone=true` 视为 stage 1）、`partialTakeOf()` 新增 `pct2`、`partialTakePlan()` 按阶段返回 `stage/final`（第一段平 `partialTakeFrac`，默认 0.70；第二段平剩余全部）；`engine/trader.js` `checkPartialTakes` 按阶段推进并写 `partialStage`，第二段直接用台账张数全平（不按 lotSz 向下取整避免碎仓）；`engine/strategies.js` 三档触发点按 210 天 15m BTC 回测网格重定（aggressive 5.0/7.0、balanced 4.5/6.5、steady 4.0/6.0，第一段统一 70%）；`engine/config.js` 默认 `partialTakeFrac` 0.5→0.70、新增 `partialTakePct2`；`engine/strategy.js`、`engine/trade-sync-signal.js` 透传 `partialPct2`；设置页风控边界新增「二段止盈触发 %」输入。②**强制止损闸**（12-21 要求「绝不裸仓」）：新增 `engine/stop-loss-guard.js` 的 `stopLossGuard(signal, config)`，SWAP/FUTURES/SPOT 开仓必须有合法止损位（有限正数且在开仓价正确一侧），期权买方豁免；`engine/trader.js` 在下单前 fail-closed 拒单并发 `stop_loss_blocked` 事件；新增 `engine/_test_stop_loss_guard.mjs`（21 项）并加入 npm test。③**悬浮窗显示优化**（12-21 要求）：未持仓的币不显示；币名颜色多=红/空=绿；币名后来源标签「程序/手动」取代分仓 #ID；列宽 `144px 56px 48px 38px 62px 44px`、表头文字居中、2~5 列左移、第 6 列多移；窄屏等比缩放适配（`FLOAT_DESIGN_W=427`、`uiScale=(vpW-16)/427` 下限 0.58，390 视口缩放 0.81→0.876）；实盘/模拟盘文字左移、删除右边空白。④**文档与工具**：`AGENTS.md`/`docs/VERSIONING.md`/`scripts/pack.sh` 增加「生成安装包/发布前必须取得用户明确同意」门禁（`OKX_PACK_APPROVED=1`）；README 参数表重新生成；新增回测扫描工具 `engine/scan-partial.mjs` 与 `scripts/fetch-candles.mjs` |
| 2.17.0 | 2026-12-17 | **功能更新：手动仓改为按 OKX 分仓合约逐条显示（不再显示合仓差额数据）**（用户 12-17 要求「修改规则，手动仓显示分仓合约，不显示合仓数据」）：①`ui/data_refresher.js` 持仓快照保留 `posId` 与 `cTime`；②`engine/budget.js` 的 `manualPositionsOf(exchangeRows, programClaimed)` 改为按 posId 排除程序仓占用的分仓行后，把交易所每条独立分仓行原样输出（各自张数、开仓价、本金、浮盈、强平价、开仓时间），不再用「交易所合并持仓 − 程序仓」算合仓差额；无 posId 的合仓行不显示为手动仓（宁可少显示不误标）；`manualSizeOf` 平仓安全口径不变；③`ui/server.js` `programPositions` 选仓时按 `posId` 记录程序占用（同张数时优先未占用分仓），`manualOf` 改为把程序占用 posId 集合传给新口径；④悬浮窗 `client.js` 与「我的仓位」`ui/index.html` 手动仓行显示 `#分仓短号`（悬停看完整 posId/开仓时间），行 key/data-posid 带 posId 防同合约多分仓冲突；⑤测试 `engine/_test_budget.mjs` 更新为分仓口径回归（多分仓各自成行、程序占用排除、无 posId fail-closed）。纯显示口径，交易安全边界/风控/预算/手动平仓差额逻辑不动 |
| 2.16.0 | 2026-12-15 | **功能更新：悬浮窗收紧 + 「本金」「强平」列 + README 策略参数表列宽固定**（用户 12-15 要求）：①悬浮窗宽度 470→433px 贴合表格内容（列宽 386 + gap 25 + padding 20 + 边框 2），删掉浮盈列右侧多余空白、标题栏右侧总盈亏随之左移；②「我的仓位」与悬浮窗的「保证金」列改名为**本金**——口径为各笔开仓名义之和 ÷ 最终杠杆（`ui/data_refresher.js` 按 `notionalUsd×avgPx/markPx/lever` 算固定本金，不随现价波动，旧数据回退 `notional/lever`、`margin` 兜底）；③新增**强平价**列取自交易所实仓快照 `liqPx`（`ui/data_refresher.js`、`ui/server.js`、`engine/budget.js` 手动仓透传），不自己猜；④README 前 10 张策略参数表由 Markdown 改为 HTML `<table>` + `<colgroup>` 固定列宽（参数列 40%、三档各 20%），参数名一排显示，同步 `scripts/readme-variants.mjs` 与 `engine/_test_readme.mjs`。纯显示层，安全边界/风控/预算口径不动 |
| 2.15.0 | 2026-12-04 | **功能更新：程序可代平手动仓 + 盯盘首页表格整理 + 仓位显示逻辑修复**（用户 12-04 多轮要求）：①**代平手动仓**（用户明确授权「修改 agent.md 允许程序平手动仓」）：`AGENTS.md` 新增带约束的授权条款；`ui/server.js` 新增 `/api/position/manual-close` 接口——只平「手动差额张数」（实时 `account.positions` 真实持仓 − 程序台账仓，走 `manualSizeOf` 口径，容差内视为纯程序仓拒平，绝不误平程序仓），`reduceOnly` 市价单只减不反手、张数按 lotSz 向下取整，复用 `closePlan`、走 preflight 门禁 + `confirm=true` + `x-okx-ui` 同源保护，回查真实成交张数确认并发 `position_closed` 留痕，不写台账不动预算；期权手动仓本期不开放（持仓口径不同，fail-closed 引导到 OKX 网页/App）。`ui/index.html` 手动仓操作列由「手动」文字改为红色「平仓」按钮 + `closeManualPosition()` 二次确认。新增 `engine/_test_close_manual.mjs` 13 项安全回归并加入测试链。②**删「手动加仓并进程序仓」逻辑**：`engine/budget.js` 删 `mergeManualIntoProgram`/`manualAsProgram`，程序仓/手动仓彻底分开互不合并；`engine/config.js` 删 `manualCountsAsProgram` 字段；「仓位显示」卡三个复选框改只留「显示程序仓/显示手动仓」两个，勾选即时生效（新增 `/api/view-options` 专用接口，不用点保存）；`ui/index.html` 删「含手加」橙标。③**修复只有手动仓时不显示**：`loadPositions` 原先在程序仓为空时提前 return，漏渲染手动仓，改为两类仓都空才显示空。④**盯盘首页表格**：悬浮窗拖动改用 window 级监听（不再依赖 `setPointerCapture`，整块留窗口内）；「交易范围/仓位显示」两卡挪到实盘页；期权提示改「权利金以标的币计价」；删行情手动刷新按钮；切换按钮「永续」改「合约」；表格 padding 加大、第二列统一 82px 居中、表头居中；README 两个官方仓库表格第一列加宽。全量 `npm test` 通过（新增 26 项回归） |
| 2.14.3 | 2026-12-04 | **bug 修复：「我的仓位」把已平的手动仓当程序仓显示**（用户 2026-12-04 反馈「手动仓和程序仓要分开，当前只有手动仓 BTC/ETH，没勾选显示手动仓却显示了」）：根因——ETH-USDT-SWAP short 程序空 1.18 张（clOrdId `okxamx75bidb000`）早在 12-03 14:03 就被平掉（成交明细 `buy short 1.18`，`netOwnFromFills` 算出 `opened=1.18 / closed=1.18 / net=0`），但 `programPositionVisible` 的 fail-closed 兜底「交易所还有仓就显示」因为用户 23:14 又手动新开了 ETH short 2.77 而把这笔旧台账条目误保留为程序仓——用户没勾选「显示手动仓」，于是看到的「程序仓」实际是手动仓。修复：`engine/budget.js:programPositionVisible` 把隐藏条件从「`own.opened>0 && closed>=opened && !hasExchange`」收紧为「`own.opened>0 && closed>=opened`」——只要成交明确证明程序仓已平就隐藏，不再要求交易所无仓；`opened===0`（成交窗口挤出、数据不足）仍走 fail-closed 保留，避免误隐藏真实程序仓。交易所里剩下的仓由 `manualPositionsOf` 归到手动仓口径，按 `showManualPositions` 开关显示。新增 `engine/_test_position_visible.mjs` [2b] 回归（程序仓已平 + 用户手动新开同标的仓 → 隐藏），7 项可见性测试全过、全量 `npm test` 通过。安全边界不动（纯显示层，风控/预算闸口径不变） |
| 2.14.2 | 2026-12-03 | **「我的仓位」识别错误修复 + 仓位显示开关**（用户 m35405，方案经用户确认：保留程序仓、只修识别错误、默认不显示手动仓但给开关）：①根因——实盘 ETH-USDT-SWAP short 交易所实仓 **2.77** 张 = 程序开 1.18（clOrdId `okxamx75bidb000`）+ 用户网页手动加 1.59（clOrdId 为空 = 手动单），2.14.1 把差额拆成独立「手动仓」行，导致程序仓张数与交易所实仓对不上，用户看到的是「识别错误」。修复：新增纯函数 `mergeManualIntoProgram(progPositions, manualRows)`（`engine/budget.js`）——同 `instId|posSide` 下把手动差额并入程序仓行，`pos` 取交易所实仓全额、`notional/margin/upl` 按 `scale = 实仓/台账` 比例放大，并标 `includesManual:true / manualSz`；**边界**：只并入「台账已有同标的同方向程序仓」的差额，台账完全没有的纯手动仓不自动变成程序仓（否则「程序仓」名不副实），仍按开关单列。②新增 `config.view` 显示口径段（`engine/config.js`）：`showProgramPositions`（默认 true）/ `showManualPositions`（默认 false）/ `manualCountsAsProgram`（默认 true），由 `viewOptionsOf` + `applyViewOptions` 统一收口，`ui/server.js` 的 `programPositions` 与 `/api/my-positions`、`/api/positions/dual` 全部经 `applyView` 过滤。③设置页新增「仓位显示」卡（三个复选框 + 说明），回显与自动保存均已接上；「我的仓位」表格（`ui/index.html`）手动仓加蓝色「手动」tag 且操作列只显示「手动」不给平仓按钮（程序不代管手动仓），程序仓含手动加仓时标橙色「含手加」tag。④悬浮窗（`client.js`）不再清空 manual 桶，改为遵守后端开关：勾选显示手动仓时浮层才渲染「手动仓」子区块，头部「总盈亏」改为程序仓+手动仓合计。⑤**安全边界不动**：`view.*` 只改界面显示口径，引擎预算闸仍走 `engine/budget.js` 自己的台账 + `programExposureFromFills` 口径，绝不因显示开关放宽额度。新增 `engine/_test_view.mjs` 17 项，全量 904 项测试通过 |
| 2.14.1 | 2026-12-03 | **手动仓彻底不显示 + 悬浮窗删「程序仓」小标题行**（用户 m32601/m35319）：①「我的仓位」表格（`ui/index.html`）删掉「手动仓 · 实盘 / 手动仓 · 模拟盘」两个分组与 `manualList`/`isManual` 渲染分支，操作列统一为「平仓」按钮（程序仓与 ⚠补记的程序仓都可平）；②悬浮窗（`client.js`）删掉每盘下的「程序仓 · N」子区块小标题行（`subHead` 函数整体移除）与「手动仓」子区块，头部「总盈亏」改为只统计程序仓未实现盈亏；`dualPos` 的 manual 桶恒置空、不再渲染。手动仓仍保留在**后端**（`engine/budget.js` 的 `manualPositionsOf`）供风控与额度核对，只是不再显示。安全边界不动 |
| 2.14.0 | 2026-12-03 | **分仓显示 + 手动挂单同币种同方向暂停自动开单**（用户 m32449）：①「我的仓位」与悬浮窗均按「实盘/模拟盘」×「程序仓/手动仓」两维分块显示——后端 `/api/my-positions` 与 `/api/positions/dual` 增 `manual` 数组，纯函数 `manualPositionsOf(exchangeRows, programMap)` 用交易所全仓快照减程序仓净额识别手动仓（`manualSizeOf` 容差 0.02，宁可少算也不把程序仓标手动）；手动仓操作列只显示「手动」不提供平仓按钮（程序不代管）。悬浮窗每板块内两个子区块各带笔数与该类总盈亏，总盈亏改为程序+手动合计。②自动下单前 `checkRecentActivity` 的挂单检查由「同 instId 一刀切」改为**按方向精确匹配**：开多(buy)只拦同向 buy/long 挂单，开空(sell)只拦同向 sell/short 挂单，反方向放行；方向全缺时 fail-closed 保守拦；其他币种不受影响（本就按 instId 查）。新增 `_test_order_guard.mjs` 8 项、`_test_budget.mjs` 13 项，全量 1054 项通过。交易安全边界不变 |
| 2.13.1 | 2026-12-03 | **我的仓位混入手动仓修复 + 同步开单卡位置调整**（用户 m32448）：①根因——`programPositions` 的「补显示」分支（台账漏记、成交确认敞口）从滞后约 15s 的成交缓存算净额，程序仓被网页手动平掉后缓存仍是旧敞口，且**不做实仓交叉验证**（`best=null` 也补显示），就把手动仓/已平仓"复活"成程序仓（实测 ETH short 程序净额 1.13、实仓混入手动 1.8 被补显示）。修复：新增纯函数 `exposureMatchesExchange(netSz, exchangePosSz)`（容差 max(0.02, 净额×2%)），补显示前必须确认交易所实仓张数≈程序成交净额，不一致/实仓缺失/为 0 一律不补；引擎侧与浮层同源守门。新增 `_test_budget.mjs` 章节[12] 10 项（含事故案例 1.13 vs 1.8 拒、平仓后实仓 0 拒），全量绿。②同步开单设置卡从「配置」tab 挪到「实盘」tab 的「运行模式」卡下方。安全边界不动 |
| 2.13.0 | 2026-12-03 | **同步开单（实盘主导·模拟盘跟随，验证策略有效性，用户 m31930）**：此前两盘策略/自适应决策虽共享，但下单由各自独立循环触发、时刻错开，模拟盘开 BTC 多实盘常不跟。新增同步开单功能（默认关闭，关闭时原行为不变）：设置页一个开关同时写两盘 engine.tradeSync.enabled（`POST /api/trade-sync`），实盘=writer 每笔真实成交后把成交意图（方向/策略/止损止盈语义/clOrdId）写共享文件 `data/shared/trade-sync-orders.json`；模拟盘=reader 停止自身策略扫描，只消费未跟随过的实盘订单同步跟随开仓。核心是**张数按跟随盘自己的预算用 computeSize 重算**（实盘 100 vs 模拟盘 1000 → 约 10 倍缩放），绝不照抄实盘金额，两盘都不超各自额度闸；跟随信号回到 tradeOnce 走全部风控/预算/scope/冷却/AI 门/现货只做多/期权只买方/fail-closed 链路，不绕过任何安全边界。以 clOrdId 幂等去重、游标 `data/shared/trade-sync-cursor.json`、TTL 默认 60 秒。新增 engine/trade-sync.js、trade-sync-signal.js 两模块与 _test_trade_sync.mjs(35项)、_test_trade_sync_signal.mjs(15项) 共 50 项测试接入 test 链，全量绿。README/SKILL 同步文档。安全边界不动 |
| 2.12.11 | 2026-12-03 | **平仓显示即时收敛优化（用户 m31603/m31660）**：手动平仓后「我的仓位」与悬浮窗要等约 3~15 秒才消失。根因是全平后台账条目已同步删除，主循环本不显示，真正让它"复活"的是 `programPositions` 补显示分支——从滞后约 15 秒的成交缓存（`data_refresher.js` 每 5 轮拉一次 fills）用 `programExposureFromFills` 把刚平仓重新补显示。①方案 B（后端）：新增纯函数模块 `engine/close_converge.js`（`markClosedNow`/`isRecentlyClosed`，TTL 30s，内存态不落盘、不参与风控预算），`closeMyPosition` 只在真实成交确认全平(`remainSz===0`)时记录补丁；`programPositions` 补显示分支在 TTL 内跳过该 key，到期自动失效让正常数据链接管，只作用于补显示分支、不影响重新开仓。②方案 A（前端）：`closePosition` 成功后若全平立即乐观隐藏该行（按 data-inst/data-posside/data-mode 精确定位）+ 从 PROG_POS 移除，`await loadPositions()` 保留作最终对账。部分成交(`remainSz>0`)不记录补丁、不隐藏——真实仓位继续显示。新增 `_test_close_converge.mjs` 13 项，接入 test 链，全量测试绿。安全边界不动 |
| 2.12.10 | 2026-12-03 | **资金计算 bug 修复 + 三档单笔风险统一 6%**（用户 m31357/m31428）：①根因——单笔金额的风险基数原用账户全部 USDT（demo 实测 4980），按 9% 单笔风险一笔就吃掉 737 保证金、两笔顶满 1000 额度闸，用户指出「单笔下单金额应该按额度闸计算才对」。修复：新增 `sizingEquityOf(budget, accountEquity)`（budget 优先、缺失回退账户权益），`trader.js` 策略扫描改用额度闸 `budgetUsd` 当风险基数（demo 1000 → 单笔保证金约 99，旧口径 737），预算闸仍 fail-closed。②三档 `riskPerTradePct` 由 9/6/3 统一为 **6/6/6**，放宽 `_test_strategy.mjs` 单调断言为「不递增且等于 6」。README 横表 8 处激进/稳健列、仓位怎么算章节、SKILL.md、AGENTS.md 3.1 同步；新增 `_test_budget.mjs` 章节[11] 10 项（风险基数选择 + 端到端单笔保证金）。全量测试绿（预算 132 项）。安全红线收紧未放宽 |
| 2.12.9 | 2026-12-03 | 界面显示优化（用户 m31193）：①「我的仓位」表删掉「盘别」列，改用币种颜色区分盘别（实盘红 #f6465d / 模拟盘蓝 #4a9eff，title 仍注明盘别），表由 9 列减为 8 列。②悬浮窗两盘「总盈亏」固定 132px 宽、内部左对齐，位数不同时上下数字仍对齐。③悬浮窗控制栏「显示行情」后加北京时间（`BeijingClock` 独立组件每秒刷新、不触发整浮层重渲染）。全量测试绿，安全边界不动 |
| 2.12.8 | 2026-12-03 | 时间与盯盘表格优化（用户 m31012）：①日志落库 `ts` 与盯盘行情 `ts`、循环 `startedAt` 全改北京时间（新增 `beijingISO()`，带 +08:00 偏移、Date.parse 仍可解析、字符串排序不变）；前端事件流水/盯盘时间戳统一按北京时间显示，兼容历史 UTC 日志。②事件/盯盘时间戳去掉「更新」两字。③去掉永续页「永续合约 · 只读」文案。④盯盘行情表（永续/现货/交割/期权共用）加 `mkt-table` 紧凑布局：按内容宽度靠左、列间距收紧、右侧留 56px 空白列方便后续加列。新增 `engine/_test_beijing_time.mjs` 7 项，全量测试绿。安全边界不动 |
| 2.12.7 | 2026-12-03 | **资金安全修复（严重，用户 m30781 模拟盘开仓重复、占用超 1000）**。复盘确认两 bug 叠加：①手动平仓 `closeMyPosition` 市价单可能只部分成交，但旧代码只要下单成功就把台账那条整条删除 → 残留野仓（本次 BTC 平 12.35/14.56、剩 2.21 张；ETH 残留约 22 张）逃出预算闸；②预算闸 `ownMargin` 只认台账 reconcile 值，野仓不计 → 台账 999.92 刚好卡在预算线下放行，真实占用已 1259.89（超 26%）。修复：①新增 `applyCloseToLedger(allEntries,entry,filledSz)` 纯函数——回查 `accFillSz` 真实成交张数，部分成交只按比例缩减台账（sz/margin/notional 等比缩小、留剩余占额度），全部成交才删条目；`closeMyPosition` 改用之。②新增 `programExposureMargin(exposure,positionRows)`——用 `programExposureFromFills` 的程序净敞口张数配交易所真实持仓每保证金额独立算占用，`trader.js` 预算闸 `ownMargin = max(rec.margin, exposureFloor)`，野仓强制计入。新增 23 项回归测试（_test_budget.mjs 章节[9][10]，全量 122 项预算测试绿）。事故现场备份 /tmp/fund_incident_20261202_235535。处置：先停模拟盘循环止血、野仓按真实持仓补记台账（demo 两条 → sz 25.23/54.22、占用 1259.89，不平仓）、代码修复发版。实盘当前占用 43.75 < 预算 80 未超限，但同机制隐患已一并修复。README 安全边界同步。安全红线收紧未放宽 |
| 2.12.6 | 2026-12-02 | 悬浮窗总盈亏对齐（用户 m30703）：用户反馈 2.12.5 的等宽占位补丁仍未对齐，改为直接删掉实盘头部的 × 关闭按钮与模拟盘的隐形占位元素，两盘头部右侧结构完全对称（都只有「总盈亏」），DOM 实测两盘总盈亏右边界均为 1253px、完全对齐。关闭浮层仍可用设置页开关。仅 client.js 改动 |
| 2.12.5 | 2026-12-02 | 悬浮窗两盘「总盈亏」对齐修复（用户 m30597）：根因是头部用 `justify-content: space-between`，实盘块右侧有 20px 的 × 按钮、模拟盘块没有，导致模拟盘「总盈亏」贴到最右、比实盘靠右 28px。给模拟盘块尾部补一个 20×20 的隐形占位，两盘「总盈亏」右边界实测均为 1225px、完全对齐。仅 client.js 一处改动，交易/风控/配置不动 |
| 2.12.4 | 2026-12-02 | 盯盘/仓位/悬浮窗表格优化（用户 m30413）：①删除盯盘看板重复的「我的关注·本类型」表格，关注统一在「配置→关注的交易货币」卡管理（带实时价格），盯盘页只留主流清单；期权页空态提示改引到悬浮窗/坐标图；②修倍数显示不出来的根因——`programPositions` 原先只读台账 `notional/margin`（历史 recovered 条目全是 0），现优先取交易所实仓快照的 `notionalUsd/margin/lever`（data_refresher 补拉 `lever` 字段）；③「我的仓位」表拆为 9 列（盘别/标的/方向/倍数/保证金/开仓价/最新价/浮盈/操作），倍数与保证金独立列、值取交易所实仓；④悬浮窗加「保证金」列（6 列：标的/开仓/最新/涨跌/保证金/浮盈），窗口 394→470px、列宽与间距重排、加对齐表头。同步 README 三处。安全红线不动 |
| 2.12.3 | 2026-12-02 | 交易范围卡布局 + 两盘一致性 + 插件市场说明更新（用户 m30271）：①设置页「交易范围」四勾选框顺序改为「永续/现货/交割/期权」（现货与交割互换，与盯盘四页签一致），并用 `.scope-type-grid` 排成 2 列 × 2 行，卡片不再拉成长条；②统一实盘与模拟盘的 `scope.allowedInstTypes`——原先 demo 只有 `[SWAP]`、live 是 `[SWAP,FUTURES,OPTION]`，现两盘（含 config.json/config.profiles.json/data/run/{live,demo}.json 四处）均为 `[SWAP,FUTURES,OPTION]`；两盘 `strategy` 经逐字段比对完全一致（multi-factor-trend/aggressive/15m）；③更新插件市场文字说明（docs/index.json 顶层+插件描述、locale/{zh,en}.json、package.json），删掉过时的「期权不进自动策略」「只读悬浮窗」表述，改为四类均可勾选自动买卖、悬浮窗支持四类。安全红线不动 |
| 2.12.2 | 2026-12-02 | 盯盘看板按钮顺序与提示调整 + 策略顺序统一（用户 m30185）：①行情首页四页签由「永续/交割/现货/期权」改为「永续/现货/交割/期权」（现货与交割互换），点哪个按钮就显示哪个的内容（data-k 随按钮走）；②删掉现货/交割页签提示里的「只读/不下单」字样——现货提示由「现货 · 只读，不下单」改为「现货」，交割由「交割期货（币本位）· 只读」改为「交割期货（币本位）」；③让上一次 README 调整真正生效到界面：`engine/strategies.js` 的 `STRATEGIES` 数组把 `multi-factor-trend` 从第 8 位挪到第 11 位（与 README 介绍区/参数表顺序一致），同步 `_test_strategy.mjs` 顺序断言，跑 `--gen-params` 确认 README 参数表与数组顺序一致（diff 为空）。策略顺序现在是：唐奇安/EMA/MACD/布林/双均线/量能突破/肯特纳/波动率压缩/量能能量/RSI/多因子。全量 npm test 27 组全绿。安全红线不动 |
| 2.12.1 | 2026-12-02 | README 11 策略表格排序调整：把「多因子趋势组合 `multi-factor-trend`」从介绍区第 8 位与参数对照表第 8 位挪到第 11 位，前 10 个策略表格宽度/行数对齐（多因子参数表 20 行，明显长于其它 4~8 行的短表，排在末尾视觉更整齐）。仅调整 README.md 两处顺序（介绍区编号 1~11 与参数对照表顺序），参数值不变，`engine/_test_readme.mjs` 逐参数校验仍全绿。纯文档改动，代码/策略/风控/交易行为不变。安全红线不动 |
| 2.12.0 | 2026-12-02 | **期权纳入自动买卖（仅买方）**：`ALLOWED_INST_TYPES` 增至四类型（SWAP/FUTURES/SPOT/OPTION），设置页「交易范围」卡新增期权勾选框。期权自动/手动都只允许买方（开仓 buy、平仓 sell+reduceOnly，卖方一律拒），只支持限价单且必须带 px（期权不支持市价，实测 50016），tdMode 仅 isolated/cross（不能 cash），无 posSide/无杠杆（跳过 setLeverage）。持仓走 `option positions`（按 uly）与合约持仓合并对账；张数用新增 `computeOptionSize`（权利金 USDT = premiumPx×ctVal×标的价）而非 computeSize。不挂交易所侧 TP/SL，由程序按权利金价格平仓；合约来源只认手动关注。|
| 2.11.0 | 2026-12-02 | **盯盘看板四类型分页 + 浮层支持期权/交割**（用户 m29372：「设置页的盯盘面板需要改动以适应新的四大交易板块，悬浮窗是否支持显示期权、交割、期货」）。行情首页由「合约 / 现货」两页签改为 **永续 / 交割 / 现货 / 期权 四页签**，每页「主流」+「★ 我的关注 · 本类型」：永续主流固定 10 币；交割主流不写死到期日，`futuresMainIds()` 从当前行情筛 BTC/ETH 币本位交割取前 6；期权不列主流（同日上百行权价），只能手动添加 instId 后在看板查看，价格口径为**权利金、以标的币计价**。修复浮层/盯盘期权「无行情」根因：`ws_price.js` 把 `-C/-P` 结尾判成 SPOT → 抽出 `engine/config.js:instTypeOfId()` 统一判定（期权必须排在交割 `-YYMMDD` 之前），`data_refresher.js` 补缺失标的单 `market ticker`（上限 4 个/轮），`ws_price.js` Pilot 对期权按单标的拉（上限 3 个，避免每 5 秒拉 1 MB 全量）。浮层币名列对期权缩写为 `ETH-1225-2000C`（116px 放不下完整 instId），悬停显示完整合约与权利金说明。新增 `engine/_test_inst_type.mjs` 8 项（`instTypeOfId` 四类型、`futuresMainIds` 过滤/去重/限流）。README「行情首页」章节与悬浮窗四条重写，SKILL.md 第 8/14/82/84 条同步。 |
| 2.10.0 | 2026-12-02 | **交易范围四类型可配置 + 现货自动买卖开放 + 期权手动买方**（用户 m27913：「明确设置页的交易范围，永续、交割、现货、期权。同时测试交割、现货、期权的交易模式运行是否顺畅、最后重新修改说明文件」）：①新增 `MANUAL_INST_TYPES = [...ALLOWED_INST_TYPES,'OPTION']` 与 `isManualInstType()`，自动路径 `ALLOWED_INST_TYPES` 仍不含期权；②新增 `normalizeScopeTypes()`（config.js）统一校验类型数组，服务端 `POST /api/scope/types` 改写 `scope.allowedInstTypes`（设置页「交易范围」卡三勾选框，勾完即时生效，至少保留一种，拒绝 OPTION/空数组）；③**修复现货买入真 bug**：统一账户现货市价买入必须 `--tgtCcy quote_ccy` 按 USDT 金额下单（用币数量即使金额远超最小额也报 `51020`，demo 实测），`placeOrderArgs`/`manualPlaceArgs`/trader 下单/`manualOrder` 全链路支持 `szQuote`；卖出仍按币数量；④现货平仓改用 `spotPositionsOf` 的真实余额币数（台账 sz 是估算，避免残留 dust）；现货买入台账 sz 用订单 `accFillSz` 实际成交币数；⑤期权手动买方链路：`manualTradeModule`/`manualPlaceArgs`/`trade.placeManual`（唯一期权入口），只允许 buy、限价单（期权不支持市价，实测 `50016`）、`tdMode=isolated/cross`、无 posSide/lever/TP-SL、不写台账；实际下单受 OKX「需先在网页期权链激活」门槛（实测 `51198`），插件原样提示；⑥界面：「交易范围」卡 + 交易范围说明（四类型表格）、期权行「买入」按钮与限价输入框、现货买入单位改 USDT；⑦测试：新增 `engine/_test_scope_types.mjs` 40 项（类型白名单/期权买卖方/现货金额单/组单参数），全量 npm test 全绿；⑧实测：交割市价单成交+平仓、现货买入 10 USDT→0.005993 ETH 成交+卖出平仓、期权买方被 51198 拦截（组单正确）；⑨文档：README/ SKILL.md / AGENTS.md 同步交易范围边界。安全红线：自动仍只 SWAP/FUTURES/SPOT、期权卖方绝不开放、卖方风险无限 |
| 2.9.7 | 2026-12-02 | **README 合并为单文件**（用户要求「把 README.full.md 合并进安装包里的 README.md，重复内容删掉，以后不再生成 README.full.md」）：①`README.full.md`（590 行完整版源文件）与 `README.md`（398 行缺省版生成物）合并为唯一一份 `README.md`（727 行），入库、进 zip、GitHub 首页三者同一文件，策略原理/参数对照表全部公开不再裁剪——已验证两版是纯包含关系，被裁 193 行与缺省版重复长行 0 处；②补齐原本**缺失的参数对照表**：`### 11 策略 × 3 档位 完整参数对照表` 章节此前只有标题和一句说明、表体从未存在，本次由 `engine/strategies.js` 的 `STRATEGIES` 自动生成 11 张子表；③`scripts/readme-variants.mjs` 从「生成双版本」改为「单文件校验 + 参数表生成」，导出 `README_FILE`/`AUTHOR_NOTICE_MARKERS`/`REQUIRED_SECTIONS`/`checkReadme()`/`buildParamTables()`，新增 `--gen-params` 由代码重新生成参数表；④`scripts/pack.sh` 不再生成 `okx-auto-trade-README-full-<版本>.md` 留档、不再做缺省版裁剪自检，改为校验 README 结构完整后原样进包；⑤`engine/_test_readme.mjs` 重写为 7 项单文件断言（含「参数表与 STRATEGIES 逐参数一致」与「不残留 README.full.md 字样」）；⑥`AGENTS.md` 3.3 重写为「README 单文件」并同步 3.2 的 pack.sh 描述；⑦`.gitignore` 保留忽略 `README.full.md`/`README.slim.md` 以防本地残留；⑧**README 目录树补齐**——原树严重过时，`engine/` 下漏列 39 个文件，现列全 28 个模块 + 测试文件，末行改为「29 个测试文件，共 669 项断言」。纯文档与工具链改动，代码/策略/风控/交易行为不变。安全红线不动 |
| 2.9.6 | 2026-12-02 | README 开头新增作者声明（用户要求，**每次更新都要带上**）：`README.full.md` 顶部加醒目声明块——「我不是程序员，不会编程，全部用的免费大模型写的」+「随缘更新，随缘更新，随缘更新！」，用 `<div align=\"center\">` 居中、`#`/`###` 标题层级放大，GitHub 首页与包内 README 均可见；缺省版 `README.md` 经 `scripts/readme-variants.mjs` 自动继承。新增 `AUTHOR_NOTICE_MARKERS` 常量与 `_test_readme.mjs` 断言（逐条检查两个文件都含声明片段且位于前 20 行内），漏掉即测试失败，防止后续更新静默丢失。纯文档与测试改动，代码/策略/风控行为不变。另：撤销 `engine/config.js` 里未使用的 `MANUAL_INST_TYPES`（曾含 OPTION）常量，恢复「OPTION 只读」红线；该常量全仓无引用、不影响任何交易行为。安全红线不动 |
| 2.9.5 | 2026-12-02 | README 排版优化：把「依据的两个官方仓库」表格「用途」列的长串工具名用 `<br>` 折成多行，避免该列过宽、改善 GitHub 首页与包内 README 的显示。源文件 `README.full.md` 改动后经 `scripts/readme-variants.mjs` 重新生成缺省版 `README.md`。纯文档排版，代码/策略/风控行为不变。安全红线不动 |
| 2.9.4 | 2026-12-02 | 修复「事件流水日志停止更新」：①根因一——事件面板过去读单文件 `data/events.jsonl`，而实盘/模拟盘两交易循环实际各写 `data/events-<profile>.jsonl`，面板一直显示旧内容、看不到真实成交；改为**双盘合并**（`tailEvents` 读两盘日志、按 ts 倒序、每条标注 live/demo 盘别），抽纯函数 `engine/event_merge.js:mergeEventsByTime` 便于单测；②根因二——2.8.8 起事件只记三类白名单，无成交/错误时日志静止属正常但用户误以为程序停摆；新增**低频心跳** `heartbeat` 事件（`engine.heartbeatMs` 默认 300000ms、0 关闭，交易循环每轮检查到期即 emit），前端标绿显示「运行心跳」，既证明循环存活又不产生高频噪声。前端事件页标题改「实盘 + 模拟盘合并（按时间倒序）」，加盘别色标（橙=实盘/蓝=模拟盘）。新增 `engine/_test_event_merge.mjs` 10 项、event_log 心跳 3 项。安全红线不动 |
| 2.9.3 | 2026-12-02 | 收尾修正：①配置页「策略选择」提示文案残留的「八选一」改为「十一选一」（策略库实为 11 个，2.9.0 扩容后此界面提示漏改）；②本文件「历史」表格此前新旧混杂（前段升序、后段倒序），按语义版本号统一重排为严格倒序（2.9.2→0.1.0，97 条）；③修复 2.9.2 安装包内 `docs/index.json` 落后三个版本（仅到 2.8.14）的问题——根因是索引校准提交晚于打包，本次重打包把完整版本链带进包。纯文案/文档整理，策略行为、风控边界、交易逻辑均不变。安全红线不动 |
| 2.9.2 | 2026-12-02 | 收尾清理：把 2.9.0 策略库扩容后残留的「八选一/8 选 1/八种策略」旧文案统一改为「十一选一/11 选 1/十一种策略」，涉及 `ui/server.js`（策略选择提示）、`engine/cli.js`、`engine/config.js`（模板注释）、`skills/okx-auto-trade/SKILL.md`（章节标题）、`INSTALL.md`、`README.full.md`、`config.example.json`（下拉列表补齐 3 个新策略 id）。纯文案/注释更正，代码逻辑、策略行为、风控边界、版本号以外的功能均不变。安全红线不动 |
| 2.9.1 | 2026-12-02 | 修复 2.9.0 文档笔误：`rsi-extreme` 策略的 ADX 上限参数名应为 `adxMax`（与 `engine/strategies.js` 定义一致），3 处文档（SKILL.md / DETAIL.md / VERSIONING.md 的 2.9.0 条目）误写成多因子反转票的 `adxMaxForReversion`，仅文案更正，代码/策略/风控行为不变。安全红线不动 |
| 2.9.0 | 2026-12-02 | **策略库扩容 + 多因子跨类别重构 + 行情四态 + 盈亏可观测**（用户诉求「多因子用着不行、策略种类偏少」）：①策略库 8→**11 策略**，新增 `volatility-squeeze`（布林带宽≤squeezePct 压缩后突破唐奇安）/ `volume-energy`（量比+OBV 斜率共振）/ `rsi-extreme`（RSI 极端拐头且 ADX≤adxMax）；②`multi-factor-trend` 由 4 个同源趋势因子投票重构为**跨类别五因子投票**（趋势 Donchian / 动量 MACD / 量能 OBV / 波动带宽 / 反转 RSI），新增 `crossFamilyMin=2` 要求同向票来自 ≥2 个不同类别——历史实盘 4435 条多因子信号 100% 单边票、因子同源退化是根因；③`engine/regime.js` 行情由 trend/range 二态扩为**四态**（trend/ranging/squeeze/volatile），ADX + ATR% 近 100 根相对分位（≤25 分位蓄势、≥75 分位急变，跨度<10% 不细分防浮点误判），`STRATEGY_REGIME` 扩到 11 策略、`REGIME_TO_FAMILY` 映射四态，adaptive 池由 2 池扩为 4 池；④`engine/math.js` 新增 `obv()` 能量潮；⑤新增离线回测基座 `engine/backtest.mjs`（walk-forward 逐根回放、SL/TP 模拟、按策略/ADX 桶/投票数分组统计胜率/收益/回撤/期望值，支持 `--synthetic`/`--candles`，合成行情冒烟全绿，仅相对比较不代表真实收益）；⑥盈亏可观测：`order_placed`/台账补记 `openPx`/`strategyId`/`tier`，`position_closed`（自动+手动平仓）补 `pnlPct`/`openPx`/`closePx`/`pnlBasis`（标注「估算，不含手续费」，无价则不编造）。同步 4 配置文案 8→11 策略（备份 `.bak-20261202-013203`）、SKILL.md、DETAIL.md、README.full.md 全章节、缺省版 README 重新生成，README 锚点三处一致。全量测试绿、回测冒烟绿。安全红线不动 |
| 2.8.14 | 2026-12-02 | **配置即时生效**：改风控数值/周期/策略档位等输入框后自动保存并即时生效，无需点「保存配置」。四层配置链路（主 config.json → config.profiles.json → data/run/{live,demo}.json 运行副本 → 交易循环内存）此前只在重启时串通：交易循环 `tradeLoop`/`watchLoop` 启动时 `loadConfig` 读一次永不重读，且保存只写前两层不重建运行副本 → 改了数字新开单仍用旧值。本次三处改造：①循环每轮开头 `reloadLoopConfig()` 重读运行副本，锁定 `programLedger`/`logPath` 路径防漂移（漂移会丢熔断状态/台账致重复开仓），`maxOrdersPerMinute` 变了重建限流器，`safetyConfigOf` 每轮重算，`setInterval` 改 `setTimeout` 递归使 `intervalMs` 改动即时生效；②后端 `saveConfig` 统一收口重建双盘运行副本（`refreshRunConfigs`，`buildRunConfig` 改原子写 temp+rename 防半写），`setProfileBudget` 无论循环是否运行都重建；③前端给所有风险字段/K线周期/间隔/AI 字段/策略档位绑 change 自动提交（700ms 防抖），自动保存前先取服务端最新 config 作 base 并跳过 UID 与 raw 框，避免覆盖刚勾选的范围/关注或半截 UID。安全边界不放宽：findSecretKeys、scope 越界、熔断独立文件、fail-closed、SPOT 只做多均保持。新增 `_test_reload.mjs` 15 项，全量测试绿 |
| 2.8.13 | 2026-12-01 | 三档 `riskPerTradePct` 单笔风险% 由 3/1.5/1 改为 **9/6/3**（激进/平衡/稳健，仍严格递减）。改 engine/strategies.js 的 RISK_PRESETS + README.full.md 八张对照表；`_test_eval.mjs` 的「买不起最小张数」测试改为显式设 `riskPerTradePct=0.1`（不再依赖档位默认值，避免测试意图漂移）；同步实盘 config.json + config.profiles.json 两盘为 9%（原 3/1.5），重启后 buildRunConfig 重建 live.json 生效。另：实盘 leverage 15→19（配置/主config/profiles.live 原被设成15，与激进档预设19不符，用户要求改回19），重启后 live.json leverage=19 生效；demo 保持14不动。注：`maxOrderSize`/`maxTotalPosition` 的中文占位符字符串是 config.js 默认模板，Number()=NaN 被 deriveRiskCaps 判定为留空自动派生，无害 |
| 2.8.12 | 2026-12-01 | 悬浮窗改为纯看盘工具：①顶部加「显示行情」控制栏，实盘/模拟盘各一个显示开关（◉显示/○隐藏），只控制该盘行情板块在浮层里显不显示，偏好存 localStorage 持久化，**完全不碰后台交易循环/配置**；②×「隐藏浮层」改为只隐藏显示（`hiddenByMe` 会话标记阻止轮询拉回，不调 `/api/float/stop`），不动 float.on/float.off 标记、不写任何设置，刷新页面浮层照常出现。移除之前误加的真正启停交易循环逻辑（toggleLoop/loop API/confirm）。端到端验证：隐藏模拟盘板块后后端 demo 交易循环照常运行、2 个交易进程都在；隐藏浮层等 9 秒（超轮询周期）不回来、后端双盘不变 |
| 2.8.11 | 2026-12-01 | 修复「保存配置报 `凭据不能写进 config.json：ai.apiKey`」。根因：`findSecretKeys` 一刀切把外部 AI 否决门服务的 key（`ai.apiKey` 驼峰）当成 OKX 交易凭据（`api_key`/`secret_key`/`passphrase` 下划线）拦截，但 `ai.apiKey` 按设计（engine/config.js:253「仅存本地 config.json」）是允许存本地的、界面也有专门输入框。修复：ui/server.js 与 engine/profiles.js 的 `findSecretKeys` 同步豁免 `ai.apiKey` 路径（含 config.json 的 `$.ai.apiKey` 与 profile 的 `$.live/.demo.ai.apiKey`），其他位置的 apiKey/所有 OKX 凭据照旧拦截。engine/_test_profiles.mjs 补 5 项（ai.apiKey 有值放行、非 ai 路径 apiKey 仍拦、live profile 内可写）。端到端验证：带 ai.apiKey 保存 HTTP 200，OKX api_key 仍 HTTP 400 |
| 2.8.10 | 2026-12-01 | 基本配置区再调整：UID 输入框 120→200px、绑定按钮加宽到 88px（`.uid-bind-group .w-btn .btn{min-width:88px}`），第一排只放 UID+绑定；间隔 ms / 刷新 ms / K 线周期挪到第二排（`.params-row{margin-top:10px}`）。浏览器实测 420px 窄屏下 UID 框 200px、按钮 88px 同行间隔 8px、参数字段在第二排 |
| 2.8.9 | 2026-12-01 | 修复「绑定按钮没紧跟 UID 输入框」：根因是 `@media(max-width:1000px){.basic-row .w-btn{flex:1 1 100%}}` 在窄屏/侧边栏下让按钮独占一行换行。改为把 UID 输入框+按钮包进 `.uid-bind-group`（inline-flex，flex:0 0 auto），不再参与外层 flex-wrap 拆分；删掉媒体查询里的 w-btn 换行规则。浏览器实测：1280px 与 420px 窄屏下输入框与按钮均同一行、间距 8px |
| 2.8.8 | 2026-12-01 | ① 界面：设置页 UID 输入框 172→120px、「绑定并校验」按钮文字精简为「绑定」、提示文案同步；② 事件日志白名单：`engine/events.js` 的 `emit()` 只落三类——真实成交（order_placed/position_closed/partial_taken/manual_order_placed）、重大安全（safety_trip/ledger_gap_detected/exposure_mismatch/budget_missing 等）、程序错误（order_error/ledger_error/auth_error/trade_loop_error 等）；每轮 tick、行情快照、信号、意图/拒单/skip 等高频噪声不落盘（日志从每分钟上千条降到只留关键事件）。`shouldLog()`/`LOGGABLE_EVENTS` 可测；熔断计数读内存 stats、对账读台账 JSON 均不依赖事件文件，过滤不影响交易安全。`config.engine.logAllEvents=true` 供测试/调试全量落盘。新增 `_test_event_log.mjs` 37 项；`_test_eval.mjs` 的信号去重测试显式开 logAllEvents 保留原断言语义 |
| 2.8.7 | 2026-12-01 | 设置页账户绑定状态简化：`loadAccountStatus()` 由铺开「已绑定账户 UID · API Key 权限 read_only/trade · 无提现划转 · IP 白名单 · 主账户 · 校验时间」长串改为只显示「✓ 绑定校验成功」；失败态精简为「✗ 绑定校验失败：UID 与当前 API Key 不匹配 / 读不到账户信息（原因）」，未绑定态「未绑定（填 UID 再点绑定并校验）」。纯前端文案改动，浏览器侧源码软链即时生效、刷新页面即可看到 |
| 2.8.6 | 2026-12-01 | 统一四处行情采集（看盘页/悬浮窗/实盘交易/虚拟盘交易）：根因是 `engine/okx.js` 的 `globalArgs()` 给**所有**命令（含无需鉴权的公开行情 ticker/tickers/candles/instruments）都加 `--demo`，OKX 沙盒（x-simulated-trading:1）不提供 OKB-USDT-SWAP 等合约 → 同一合约「实盘有价、沙盒无行情」，四处数据不一致。给 `okx()` 加 `publicData` 通道，公开行情只拼 `--json`、剥离 `--demo/--profile`，四处共用同一套 OKX 公开行情源（实测 demo/live 配置都返回 561 币、OKB 价一致）；账户/持仓/下单私有命令仍走 globalArgs 保留 live/demo 隔离。新增 `market.instrumentsEnv()` 环境版专供下单能力校验；`assertInstrumentExists` 加 `envOnly` 参数：盯盘关注（只看行情）用公开通道校验"合约真实存在"、允许 OKB，交易范围（会下单）用环境版拦截沙盒不支持的合约。抽出 `buildArgv()` 纯函数 + 新增 `_test_public_market.mjs` 16 项回归（公开通道无 demo/profile、私有命令环境隔离、live/demo 公开参数一致）。全量测试绿 |
| 2.8.5 | 2026-12-01 | 插件市场搜索关键词：`docs/index.json` 的 `plugins[0].metadata` 新增 `keywords` 数组（中文 `加密货币`/`加密货币交易`/`数字货币`/`虚拟货币`/`量化交易`/`合约交易`/`永续合约`，英文 `cryptocurrency`/`crypto`/`crypto trading`/`digital currency`/`quantitative trading`），并在中英文 `description` 末尾各补一句「面向加密货币市场 / For cryptocurrency markets」。此前该字段缺失（`dsh-plugin-market-index` 里 `keywords` 是可选字段，缺失不报错），插件只能靠 name/title/taxonomy 命中，搜「加密货币」类词一条都搜不到。市场搜索是 MiniSearch，`keywords` 权重 2（次于 name/title 的 3），CJK 按重叠双字切词，故中文词无需分词即可命中。已用官方 `parseMarketIndex` 校验通过，并用与 `dsh-plugin-market/lib/index.js:837-856` 逐字一致的 `searchTerms()` 复现搜索，22 个查询全部命中。仅元数据改动，不改任何交易行为 |
| 2.8.4 | 2026-12-01 | bug 修复：一致性校验误熔断 —— fills 滚动窗口挤出老仓开仓成交，独立敞口只看到新单(3.74)漏算两笔老仓(10.24)，偏差63.5%被判 critical 熔断。抽出 classifyExposureCoverage() 纯函数（full/ghost 可信、partial 只覆盖部分降级 warning 不熔断），trader.js 一致性校验接入覆盖率判定；加 _test_exposure_coverage.mjs 5 项回归。全量测试绿 |
| 2.8.3 | 2026-12-01 | bug 修复：手动添加期货标的不生效——placeholder 写死已到期合约 BTC-USD-261127，用户照抄被 assertInstrumentExists 拒绝；改为当前环境实时候选下拉（datalist）+ 新增 /api/available-instruments（5分钟缓存、过滤非 live），修正 placeholder 与提示文案。加 _test_available_instruments.mjs 5 项回归。全量测试绿 |
| 2.8.2 | 2026-12-01 | bug 修复：「我的仓位」不显示实盘认领仓 —— 显示层 programPositions 用 entry.ts（认领时间）算成交净额，原始开仓被时间过滤 → net=0 → 误判已平仓隐藏；交易所实仓明明还持有。抽出 programPositionVisible() 纯函数（fail-closed：有实仓就显示，只有确实看到开仓+等量平仓且交易所无仓才隐藏），ui/server.js 与测试共用；加 _test_position_visible.mjs 6 项回归。全量测试绿 |
| 2.8.1 | 2026-12-01 | bug 修复：2.8.0 安全内核 `tradeOnce` 的 TDZ 崩溃 —— `const sf = safetyConfigOf(config)` 初始化在 407 行，但 350 行的一致性校验就用到 `sf`，导致 `ReferenceError: Cannot access 'sf' before initialization`；讽刺的是熔断机制如实触发（3 次循环异常→熔断停循环），证明内核生效但根因在初始化顺序。把 sf/safetyTrip/safetyState/criticals 整块前移到 `tradeOnce` 开头；又发现熔断检查块访问 `summary` 早于其定义（第二个 TDZ），一并移到 summary 之后。清除误熔断标记。全量测试绿 |
| 2.8.0 | 2026-12-01 | 运行期安全内核（系统性防事故方案，用户要求）：针对历史超预算 7 倍 / 重复开仓事故暴露的「异常只单点记录不升级、数据单一来源 fail-open、进程退出静默恢复」三类根因，新增 `engine/safety.js` —— 按轮聚合异常、达阈值自动熔断停循环 + 落标记，重启面板不自动恢复，必须人工排查解除。熔断依据：下单/循环错误累计 3 次、任一 critical 事件（台账错误/金额超限/敞口不符/余额防线）；**拒单不触发熔断**（持仓冷却/预算用满/AI 否决/风控不过都是设计内正常拒绝，计入会导致正常持仓误熔断）。关键保守设计：台账 vs 独立成交敞口偏差超 20% 记 critical，但独立敞口算不出时（fills 历史被挤出）只记 warning 不升级，避免误熔断正常认领仓。新增熔断标记 `data/safety-trip-<profile>.json`（按盘隔离）、状态 `data/safety-state-<profile>.json`；`tradeLoop` catch 分支补记「循环异常」防无限重试；面板 `/api/state` 的 `safety` 字段 + 红色告警胶囊 + `/api/safety/status|resume` 人工解除端点；启动自检 `/api/loop/start` 与自动恢复均检查熔断标记。新增 `engine/_test_safety.mjs` 55 项（含循环异常不误清拒单回归）；配置 `engine.safety` 默认全开；文档 `docs/SAFETY.md`。全量测试绿 |
| 2.7.0 | 2026-12-01 | 防重复下单三道防线（`engine/order-guard.js`，用户要求）：①同币同向开仓冷却 3 分钟（持久状态 `order-cooldown-*.json`，按 profile 隔离、原子写、重启仍生效）；②下单前紧邻查该币未完成普通委托（`trade.orders --instId`）与最近程序开仓成交（clOrdId 前缀 okxa），有则跳过；③本单保证金同时校验账户实际可用 USDT（复 equityOf 的 balance details.availBal），与预算闸取更严。全部 fail-closed：查不到/算不出/接口异常一律拒单。插在 AI 门之后、杠杆设置之前（被拒不产生交易所副作用），下单成功后登记冷却、轮末统一落盘。新增 `engine/_test_order_guard.mjs` 35 项；配置 `engine.orderGuard.{cooldownMs,checkOpenOrders,checkRecentFills,checkAvailableBalance}` 默认全开，同步 config.example.json/profiles/当前 config。全量 714 项测试绿 |
| 2.6.1 | 2026-12-01 | bug 修复：实盘重复开仓事故 —— `reconcile()` 在 fills 滚动窗口把老仓开仓成交挤出时（`netOwnFromFills` 的 `opened=0`）误判「已平」drop 台账，导致 `decide()` 看不到仓又开一笔（ETH 0.3+0.33 / BTC 0.08+0.09 翻倍）。改为 fail-closed：`opened===0` 但交易所该方向仍有持仓时保留台账，只有看到开仓+等量平仓才 drop；`trade.fills` 加 `--archive` 拉长历史（swap/futures）让开仓成交不再被挤出。补 5 项事故回归测试；同步「关注的交易货币」标题去掉动态提示文字 |
| 2.6.0 | 2026-12-01 | 跨盘共享自适应决策（`engine/adaptive-share.js`）：live 每轮把每标的的自适应择时结果写 `data/shared/adaptive-decisions.json`（临时文件 + rename 原子替换），demo 每轮读取并跟随，解决两个循环各自拉 K 线时点不同、在 ADX≈25 临界点把两盘切到不同策略的问题。开关 `config.strategy.adaptiveShared`（默认 `false`，需显式开启）；读取失败/超过 60 秒过期/数据异常一律 fail-safe 回退本地自适应自算并落 `adaptive_share_fallback` 事件。该模块只读写一个 JSON 文件，不下单、不改台账、不碰资金安全红线，只影响信号生成阶段选用哪个策略。补 `engine/_test_adaptive_share.mjs` 与 eval 回归（writer/reader 角色、过期降级、原子写入） |
| 2.5.0 | 2026-12-01 | 风险档位由 10 档精简为 3 档（`aggressive/balanced/steady`，激进→稳健）：十档在实盘使用中粒度冗余、相邻档差异小于滑点噪声，保留三个锚点并沿用原值（用户实盘 `tier=aggressive` 零风险）；老档位 id 经 `normalizeTierId` 兼容映射 —— `extreme/growth/plus`→`aggressive`、`even`→`balanced`、`cautious/conservative/ultra`→`steady`，老配置文件无需手改。同时新增行情硬过滤 `config.strategy.regimeFilter`（默认 `false`，不擅自开启）：开启后信号生成阶段若 `strategyFit` 判为 `poor`（如震荡市跑趋势策略）直接落 `regime_filtered` 事件并跳过本轮，ADX 数据不足与中性一律放行（fail-open，行情择时非资金安全红线）。同步 `config.example.json`、`docs/DETAIL.md`、README 章节锚点与 `scripts/readme-variants.mjs`。注：该版本首次打包（10:14）早于 `engine/adaptive-share.js` 落盘（10:44），包内 `engine/` 缺 2 个文件、`strategy.js` 引用会 `ERR_MODULE_NOT_FOUND`，**该包作废未发布**，改以 2.6.0 重新打包对外 |
| 2.4.0 | 2026-12-01 | 实时行情主备双通道自动切换：`ui/ws_price.js` 主通道直连公开 WebSocket（`wss://ws.okx.com` 的 tickers 毫秒推送，免登录），备通道用官方 CLI Pilot 拉 `market.tickers`；WS 连不上/连续出错/15s 无数据自动降级 Pilot，Pilot 模式每 60s 后台重试 WS、恢复后自动切回并停掉轮询。两通道写同一份快照、面板主进程无感知。新增 `engine/_test_ws_price.mjs` 三场景回归（WS 一直失败降级、WS 正常不降级、恢复后自动切回）|
| 2.3.1 | 2026-12-01 | 十档杠杆封顶 20x：风险预算绑定下收益与杠杆无关（8~30x 扫净收益完全相同），30x 逐仓爆仓距离 2.33% < 3.2% 止损线会先强平；改为 20/19/18/17/16/15/14/13/11/10x，止损保持 3.2%（爆仓距离 4.0% > 止损，留 0.8% 余量）；补「爆仓距离必须大于止损」断言；同步 8 张策略档位表杠杆列 |
| 2.3.0 | 2026-12-01 | 多因子投票制十档 ADX 门槛整体上移到甜点区 22→31：210 天 BTC/ETH 回测证明弱趋势区（ADX<22）方向正确率仅 39%、止损笔数近 2 倍，反向做更亏（−39.6%）说明是假信号而非方向反了；提高门槛后两币与五币十档全部正收益（激进档 +10.4→+82.3）。同步重写 README 多因子节为投票制描述、更新档位对照表；补「十档 adxMin 严格递增」断言 |
| 2.2.9 | 2026-11-30 | 修复手动仓混入程序仓：根因是 `netOwnFromFills` 把手动开仓（clOrdId 非 okxa）也算进程序净敞口，且从新到旧的 fills 顺序让 FIFO 扣减残留假净额 0.28 → 误补记为程序仓；改为只统计程序开仓 + 按 fillTime 升序排序后再 FIFO 扣减；补 6 项回归测试，清扫 live 台账里的错误 ETH 条目 |
| 2.2.8 | 2026-11-30 | README 双版本定案：完整版改为本地不入库的源文件 `README.full.md`（gitignore），仓库根 `README.md` 直接就是缺省版 —— 这样 GitHub 仓库首页展示的也是缺省版；`scripts/readme-variants.mjs` 改为由完整版生成缺省版并加生成物提示头，`scripts/pack.sh` 打包前校验缺省版（必须已裁策略原理、必须保留「## 风控与安全边界」）；补 `engine/_test_readme.mjs` 两条断言：仓库根 README 必须是缺省版、且与完整版裁剪结果一致；修复因删节产生的断链引用（`config.example.json`、`docs/DETAIL.md` 改指 CLI `matrix`，`INSTALL.md` 目录说明改为「缺省版」） |
| 2.2.7 | 2026-11-30 | README 双版本：新增 `scripts/readme-variants.mjs` 与 `scripts/pack.sh` —— 完整版 README 留档到下载目录，缺省版（去掉「策略库与风险档位」原理介绍、保留安全边界）作为包内 README.md；新增 `engine/_test_readme.mjs` 锁住裁剪锚点 |
| 2.2.6 | 2026-11-30 | 修「重启循环后勾选框自动取消」的竞态：stopLoop 发 SIGTERM 后旧进程可能延迟数秒退出，其 exit 回调会把刚启动的新进程 pid 清成 null，界面显示未运行而进程实际在跑。现在 exit/error 回调先校验「当前槽位记录的还是不是我」再清理，旧进程退出被忽略并记日志 |
| 2.2.5 | 2026-11-30 | 文档整合：`readme.txt` 内容并入 README.md 并删除该文件（快速上手五步 + 常见问题表 + 悬浮窗用法统一到一节，消除两处版本变更记录重复）；修复本文件版本历史表格损坏（多条记录挤进同一行、`\|\|` 连写、2.1.0/2.1.2/2.2.1/2.2.4 记录错位），重建为 67 条完整记录；测试项数说明更新为实际 646 项 |
| 2.2.4 | 2026-11-30 | 「关注的交易货币」标题实时标注当前编辑盘与两盘标的数，避免切模式时误以为设定被改 |
| 2.2.3 | 2026-11-30 | 勾选状态持久化：`data/loops.json` 记录 desired（用户意图），重启后自动恢复上次勾选的实盘/模拟盘循环 |
| 2.2.2 | 2026-11-30 | 修「未勾选却在自动下单」：循环 pid 落盘 `data/loops.json`，重启后按 pid 恢复状态；未登记的孤儿交易进程启动时一律终止 |
| 2.2.1 | 2026-11-30 | 修 `maxOrderSize`/`maxTotalPosition` 留空被当成上限 0（导致全部信号算出 0 张、静默停止交易）；空值现视为不限 |
| 2.2.0 | 2026-11-30 | 新增 `slAtrMult`：止损按 k×ATR% 归一化（默认 0 关闭），止盈/部分止盈同比缩放并夹在 1%~8%；样本外净收益 6.6→35.9、PF 1.06→1.84 |
| 2.1.2 | 2026-11-30 | 修平仓 51121（张数带浮点尾巴）：`closePlan` 先按 1e-8 归一，设置页平仓再按 `lotSz` 向下对齐，不足 `minSz` 明确报错 |
| 2.1.1 | 2026-11-30 | 主流合约表补齐 SWAP 行情（BNB/ADA/LINK/AVAX 原恒为空），十币全部有价；行情表移除操作列与买/卖按钮，回归只读 |
| 2.1.0 | 2026-11-30 | 风险档位重构：十档止损/止盈统一为 SL 3.2% / TP 8.5%（网格扫描证明有效区间与档位无关），档位差异改由仓位/杠杆/单笔风险/部分止盈节奏体现；十档收益全部转正 |
| 2.0.8 | 2026-11-30 | 文档同步：按 2.0.7 实际界面重写四份文档（AGENTS/INSTALL/README/readme.txt） |
| 2.0.7 | 2026-11-30 | 设置页 iframe 改 flex 铺满面板高度，消除下半部空白；面板页补 `min-height:100vh` |
| 2.0.6 | 2026-11-30 | 面板常驻循环加 `--quiet`，不再打印启动横幅；历史安装包改为只增不删 |
| 2.0.5 | 2026-11-30 | 运行模式迁至实盘页并成为唯一启停入口；恢复只演练/允许对冲开关；悬浮窗按运行状态只显示在跑的盘 |
| 2.0.4 | 2026-11-30 | 运行模式卡片去掉说明文字；修复勾选框不随 loops 刷新；状态胶囊直接显示在跑哪个盘 |
| 2.0.3 | 2026-11-30 | 修复运行模式与实际状态不匹配：启停循环后自动对齐当前生效盘；`/api/state` 新增 `running` 字段 |
| 2.0.2 | 2026-11-30 | 修复悬浮窗开仓价小数位：按量级固定位数（≥10 两位、≥0.01 四位、更小六位） |
| 2.0.1 | 2026-11-30 | 「我的仓位」去掉「张数」列，倍数并入方向列；主流行情表紧凑化；新增窄容器（<700px）自适应 |
| 2.0.0 | | 大版本更新：十档风控重新设计（增部分止盈参数，构成入场/资金/出场三层）；新增 `engine.allowHedge` 允许同币种多空并存；悬浮窗改一行=一笔仓；修复幽灵敞口与补记来源标记 |
| 1.9.0 | | 功能更新：新增部分止盈（浮盈达 `partialTakePct` 时 reduceOnly 平掉 `partialTakeFrac`，每条仓只做一次）；出厂预设触发 3.5%/平掉 50% |
| 1.8.5 | | bug 修复：浮窗恢复关注币列表全量显示（有仓用方向色，无仓白色「—」；头部总盈亏只统计程序仓） |
| 1.8.4 | | bug 修复：浮窗只显示程序仓（新增 `source` 字段划分 program/manual），人工仓不再出现 |
| 1.8.3 | | bug 修复：浮层改为两个板块上下排列；修复模拟盘重复开仓（新增 3 分钟新下单宽限期） |
| 1.8.2 | | bug 修复：悬浮窗同时显示实盘/模拟盘持仓（文字标题区分）；设置页勾选修复（点文字不再误切换） |
| 1.8.1 | | 风控优化：优化前 4 档止损/止盈，盈亏比统一到 3.0；前 5 档回测合计 934→1067（+14%） |
| 1.8.0 | | 功能更新：多因子策略改为多策略投票制（4 个子策略投票，同向≥2 且净胜≥1 才开仓）；回撤从 31.5% 降至 17.1% |
| 1.7.0 | | 功能更新：实盘/模拟盘预算分别设置（两个独立输入框）；新增 `POST /api/profile/budget` 与 `setProfileBudgetValue` |
| 1.6.3 | | bug 修复：手动添加标的环境校验 + 运行时对 51001 降级（只首次告警，避免刷屏） |
| 1.6.2 | | bug 修复：配置统一为 5 币（BTC/ETH/SOL/DOGE/OKB 永续）；修正 live/demo 配置漂移 |
| 1.6.1 | | bug 修复：手动买卖 API 数量校验（拒绝负数/零，不再用 Math.abs） |
| 1.6.0 | | 功能更新：现货 SPOT 纳入自动买卖（只做多、不加杠杆、现金账户）；行情表加手动买/卖按钮 |
| 1.5.20 | | 功能优化：设置页「我的仓位」每秒刷新、过滤假仓、每行加「平仓」按钮 |
| 1.5.19 | | bug 修复：修复浮点残差导致台账误判死锁（`NET_EPSILON=1e-8`）；修复 watch 被 spawn 成 trade 的混淆 |
| 1.5.18 | | 功能更新：实盘/模拟盘双盘并行；运行模式改为勾选框；台账/日志按 profile 分文件 |
| 1.5.17 | | bug 修复：修复「实盘那份配置读不到实盘密钥」——`--profile` 与 `--demo` 必须配套，现按 `config.mode` 自动配好 |
| 1.5.16 | | bug 修复：修正 1.5.15 的 dryRun 语义错误（demo 不再强制只演练）；`mode` 与 `dryRun` 各归其位 |
| 1.5.15 | | 功能更新：实盘/模拟盘配置分开保存（新增 `config.profiles.json`）；修复空 `ai.apiKey` 被当凭据拦截 |
| 1.5.14 | | 功能更新：多因子策略参数按长历史实测重新标定；风控预设十档止盈止损放宽（平衡档 SL3/TP9）；首次把手续费计入回测 |
| 1.5.13 | | bug 修复：删掉浮层提示语里的「盈亏=未实现」冗余说明 |
| 1.5.12 | | bug 修复：浮层头部新增总盈亏显示 |
| 1.5.11 | | bug 修复：悬浮窗第 1/2 列空白收窄（币名列固定 116px），窗口 430→394 |
| 1.5.10 | | bug 修复：悬浮窗去掉方向列文字，方向改由币名字色表达；数值列固定列宽重新对齐 |
| 1.5.9 | | 功能更新：外部 AI 否决门（开仓前大模型风控官审查，只有一票否决权，默认关闭） |
| 1.5.8 | | 功能更新：多时间框架共振（HTF 趋势过滤），反趋势信号被拒 |
| 1.5.7 | | 功能更新：多因子组合策略 + 市场状态自动切换（ADX 判趋势/震荡，带粘性锁定） |
| 1.5.6 | | bug 修复：取消关注后删除占位（只渲染已关注列表） |
| 1.5.5 | | bug 修复：修新加关注币悬浮窗时有时无（清理残留进程 + 动态补订阅） |
| 1.5.4 | | bug 修复：面板服务随 DSH 启动自动拉起（`ensureUiServer()`） |
| 1.5.3 | | bug 修复：盯盘看板与悬浮窗价格刷频一致（改为独立每秒刷新） |
| 1.5.2 | | bug 修复：悬浮窗刷新 <3 秒；主进程改零 spawnSync，子进程拉快照 + OKX WebSocket 实时行情 |
| 1.5.1 | | **严重事故修复**：空单方向算反导致重复开仓超预算（SOL 空单累积 17.87 张，超预算约 7 倍）；`netOwnFromFills` 按 posSide 定开平方向；新增独立敞口核对，台账漏记即 fail-closed；AGENTS.md 新增 3.1 资金上限硬约束 |
| 1.5.0 | | 功能更新：修正十档止盈/止损方向（杠杆越高百分比越小、快进快出）；十档盈亏比统一≈2 |
| 1.4.0 | | 功能更新：十档风险杠杆重排（25/20/18/16/15/14/13/11/10/8）；已开仓位不改倍数，只对后续新开仓生效 |
| 1.3.0 | | 功能更新：止损改为按「止损 %」从开仓价计算；改风控止盈止损后自动同步到已有仓位挂单（`algo amend`）；修 `roundToTick` 浮点尾巴 |
| 1.2.0 | | 功能更新：删掉盯盘看板的「链路体检」板块；顶部状态条六个 pill 保留，CLI `auth` / `auth --fix` 仍可用 |
| 1.1.0 | | 功能更新：修复「我的仓位」误显示人工单（改按成交明细核对）；风险档位按钮加止盈%显示 |
| 1.0.0 | | 大版本更新：同源反向代理 `/api/okx`；悬浮窗零依赖重写为浏览器内浮层；多级缓存 + 节流根治「服务未连接」；杠杆随档位自动设置；保证金模式可配 `tdMode` |
| 0.9.0 | | 功能更新：策略行情适配提示（ADX 判趋势/震荡打「适配/不适用」徽标，只提示不改下单） |
| 0.8.0 | | 功能更新：同向信号不再重复加仓；反向信号先用 reduceOnly 平掉程序自己的仓（只认本地台账，用户手工仓永不触碰） |
| 0.7.0 | | 功能更新：配置页加悬浮窗开/关按钮 |
| 0.6.1 | | 优化：设置面板去掉悬浮窗说明行及两个未用组件 |
| 0.6.0 | | 功能更新：新增 `watch.refreshMs` 作为界面/K线/缓存/悬浮窗共用刷新间隔；配置页加「刷新 ms」输入 |
| 0.5.0 | | 功能更新：删「启用实盘自动买卖」板块；新增程序可支配总金额 `budgetUsd` + 预算台账（只统计程序自有仓，手工仓不干预） |
| 0.4.0 | | 功能更新：盯盘循环改插件启动即自动运行；运行模式改模拟盘/实盘两按钮；新增 `engine.autoStartTrade` 可选配置 |
| 0.3.1 | | bug 修复：修止损止盈 -1 市价参数歧义导致委托被 CLI 拒收；修带 BOM 的 UTF-8 配置解析失败；新增组单参数测试 |
| 0.3.0 | | 功能更新：策略库 3→7、风险档位 5→10（7×10=70 组参数）；新增 stdev/bollinger/keltner 指标 |
| 0.2.1 | | 优化：设置面板文案瘦身，说明并入标题提示 |
| 0.2.0 | | 功能更新：插件更名「OKX自动交易」；建立版本号规则与单一事实源；界面页脚显示版本 |
| 0.1.0 | | 初版：设置界面 + 盯盘循环 + 按板块自动扫单引擎 + 桌面悬浮窗 + DSH 设置内嵌 |