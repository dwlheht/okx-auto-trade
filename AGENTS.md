# AGENTS.md — OKX自动交易 插件工程规则

本文件是**强制规则**，在本工程内工作的任何 agent 都必须遵守。

## 1. 插件名称

插件对外显示名一律是 **OKX自动交易**（无空格）。

- `package.json` 的 `name` 保持 `@local/okx-auto-trade` **不变** —— 改名会破坏已安装 bundle 的 `link:` 链接与 `cordis.patch.yml` 里的 `id`。
- 用户可见处（设置页标题、页脚、locale 的 `meta.title`、悬浮窗标题、文档标题、CLI 横幅）都用「OKX自动交易」。
- 内部注释里描述功能时可以说「自动买卖」，但**产品名**不能写成「OKX 自动买卖与盯盘」这类旧名。

## 2. 版本号规则

版本号一律 **三段式 `<主版本>.<次版本>.<修订号>`**，用**两个小数点**分隔，只允许纯数字：

```
1.4.2
```

| 改动性质 | 改哪一段 | 例子 |
|---|---|---|
| **大版本更新** | 第一段 | `1.4.2` → `2.0.0`（不兼容/架构级变更，次版本、修订号归零，须用户明确要求） |
| **里程碑功能升级** | 中间段 | `1.4.2` → `1.5.0`（修订号归零，仅用户明确要求升中间号时使用） |
| **常规发布（默认）** | 最后一段 | `1.4.2` → `1.4.3`（普通新功能、bug 修复、优化、界面/文案/文档调整，一律默认只递增末尾修订号） |

补充约束：

- 不写 `v` 前缀、不写四段、不写 `-beta`/`+build` 后缀、不用日期当版本号。
- 只递增、不回退；同一版本号不得重复发布不同内容。
- **日常发布一律默认只升末尾修订号（patch）**；不得自行把包含新功能的更新升为中间段（minor）。只有用户明确要求升中间段或第一段时才升 minor/major。
- 历史已发布版本号不追溯修改；新规则从下一次发布起生效（当前 `2.21.0` 的下一次常规发布为 `2.21.1`）。

### 单一事实源

唯一权威是 `package.json` 的 `version`。**其它任何地方不得手写版本号**：

- 代码：`import { VERSION } from './engine/version.js'`
- 界面：`GET /api/state` 返回 `version`，页脚 `#verLbl` 显示 `v<版本>`
- skill：`skills/okx-auto-trade/SKILL.md` 的 `metadata.version` 必须与 `package.json` 一致
- 打包文件名：`okx-auto-trade-<版本>.zip`

### 发版动作（打包/发布必须先经用户明确同意）

> **强制规则（用户 2026-12-17 要求）：未经用户明确同意，不得生成任何新的安装包，也不得发布。**
> 改代码、改文档、跑测试不受影响；但版本号定版、执行 `scripts/pack.sh` 生成新 zip、打 tag、push、创建 GitHub Release、更新插件市场索引等动作，必须先向用户说明版本号与改动并取得明确同意。未经同意时，不得自动打包或自动发布。

用户明确同意后，按以下顺序执行：

1. 按上表决定 `major` / `minor` / `patch`，用 `bumpVersion()` 算出新版本（不要手敲，避免进位算错）；常规发布用 `patch`。
2. 改 `package.json` 的 `version`。
3. 同步 `skills/okx-auto-trade/SKILL.md` 的 `metadata.version`。
4. 跑 `npm test` —— `engine/_test_version.mjs` 会校验格式合法、代码与 `package.json` 一致、skill 与 `package.json` 一致。
5. 重新打包：必须显式设置 `OKX_PACK_APPROVED=1` 运行 `scripts/pack.sh <上一版zip> <新版本号>`（脚本无此确认会直接拒绝执行）。

完整说明见 [docs/VERSIONING.md](docs/VERSIONING.md)。

## 3. 交易安全边界（不得放宽）

- **最低可用资金硬规则（2026-12-22 用户要求，不得放宽）**：开新仓前必须校验 OKX 账户 USDT 可用余额 `availBal`；**可用资金不到 100 USDT，或可用余额取不到（null/非数值/负数），一律 fail-closed 拒绝开新单**。自动开单（`engine/trader.js`）与手动开单（`ui/server.js` `manualOrder`）都要过这道闸（`engine/order-guard.js` 的 `checkMinOpenAvailable` / `MIN_OPEN_AVAILABLE_USD=100`）。**平仓/减仓不受此限**：`reduceOnly` 平仓、现货卖出、程序代平手动仓等减仓操作不拦。不得通过 `engine.orderGuard.checkAvailableBalance` 等任何配置开关关闭或放宽本规则。
- 可交易类型四种：`SWAP`（永续）、`FUTURES`（交割）、`SPOT`（现货）、`OPTION`（期权）。
  - `SPOT` 限制：**只做多、不加杠杆（不调 leverage）、`tdMode=cash`、不传 `posSide`/`reduceOnly`**；`sell` 信号一律跳过。
    - 现货**买入必须按 USDT 金额下单**（`--sz <金额> --tgtCcy quote_ccy`）：统一账户用币数量即使金额远超最小额也报 `51020`（2026-12-02 demo 实测）。卖出按币数量，平仓用真实余额币数。
  - **`OPTION` 限制（2026-12-02 用户明确授权纳入自动买卖，仍然只做买方）**：
    - 自动与手动都**只允许买方**：开仓 `side=buy`，平仓 `side=sell` + `reduceOnly`。卖方风险无限，一律拒（`placeOrderArgs`/`manualPlaceArgs` 都会抛错）。
    - **只能限价单**：`ordType=limit` 且必须带 `px`（期权不支持市价，实测 `50016 instId and ordType don't match`）。权利金按标的币计价，`px` 用当前 ticker 的 `last`。
    - `tdMode` 只认 `isolated`/`cross`（**不能 `cash`**，`max-size` 实测 `51000`）；无 `posSide`、无 `--lever`（`setLeverage` 必须跳过期权）。
    - 持仓在 `option positions`（不在 `account.positions`）：`optionPositionsOf()` 按标的 `uly` 拉取后与合约持仓合并，对账/敞口/平仓复用同一套逻辑。
    - 张数**不套 `computeSize`**：期权是反向合约（权利金以标的币计），用 `computeOptionSize`（每张权利金 USDT = `premiumPx × ctVal × 标的价`）。
    - 不挂交易所侧 TP/SL（语义不同、流动性差），由程序侧按权利金价格平仓；平仓必须带 `opts.px`，取不到就拒绝平仓（绝不猜价）。
    - 合约来源只认用户**手动加到 `watch.symbols`** 的期权，程序不自动挑合约。
    - 实际下单还受 OKX 侧「需先在网页/App 期权链点击激活」门槛（实测 `51198`），插件原样提示，不得伪造成功。
  - `config.js` 的 `ALLOWED_INST_TYPES = ['SWAP','FUTURES','SPOT','OPTION']`，`MANUAL_INST_TYPES` 与之相同；往 `ALLOWED_INST_TYPES` 里加其它类型必须被拒。
  - 自动买卖还要在 `scope.allowedInstTypes` 里保留该类型才算数（设置页「交易范围」卡，`POST /api/scope/types`，四种类型都可勾选）；至少保留一种，否则零目标。
- `tradeTargets` 为空 ⇒ 零订阅、零下单。
- 风控任一项非数值 ⇒ `riskCheck` fail-closed 拒单。
- 凭据只在 `~/.okx/config.toml`，`config.json` 永不存 `api_key`/`secret_key`/`passphrase`。
- `ui/server.js` 只监听 `127.0.0.1`。
- **程序可代平手动仓（2026-12-04 用户明确授权，限「我的仓位」手动平仓按钮）**：
  - 只平「手动差额张数」= 交易所真实持仓 − 程序台账仓（`manualSizeOf` 口径），**绝不能动程序自己的仓**；差额在容差内视为纯程序仓，拒平。
  - 必须 `reduceOnly` 市价单（只减仓、绝不反手开新仓）；现货按币数量、张数按 lotSz 对齐。期权手动仓本期不开放（持仓口径不同），fail-closed 拒绝并引导到 OKX 网页/App 自行平仓。
  - 平手动仓**不写程序台账**（手动仓本就不在台账里），但必须回查真实成交张数确认，发 `position_closed` 事件留痕。
  - 走 preflight 门禁 + `confirm=true` + `x-okx-ui` 同源保护；张数/方向取不到一律 fail-closed 拒绝。
  - 自动买卖循环**永远**不会调这个入口——它只由用户点「我的仓位」的平仓按钮触发。
- 改版本号、改文案都不许顺手改这些边界。

### 3.0 实盘 / 模拟盘共用一套设置（2026-12-22 用户要求，取代“两盘独立配置”）

- 实盘与模拟盘**共用一套设置**：策略、风控、交易范围、关注货币、预算（`engine.budgetUsd`）、只演练（`engine.dryRun`）、允许同币种多空并存（`engine.allowHedge`）、账户 UID 绑定都只有一份，任何表单保存同时写入 `live` 与 `demo` 两份 profile（`syncSharedProfiles`），两盘同时生效；不得再出现只改某一盘配置的保存/切换入口。
- **只有交易循环启停各自独立**：实盘可单独启动/停止，模拟盘可单独启动/停止，可同时运行，互不影响（进程、台账、日志、只读快照仍按盘分开）。
- 界面对应：循环 `POST /api/loop/start|stop {kind:'trade:live'|'trade:demo'}`（`f_runLive`/`f_runDemo`）；共用开关 `POST /api/profile/engine {dryRun|allowHedge}`（`f_dryRun`/`f_allowHedge`，同时写两盘）；共用预算 `POST /api/profile/budget {budgetUsd}`（`f_budget`，同时写两盘）；账户绑定 `POST /api/account/bind {uid}` → 界面「绑定账户」，实盘与模拟盘都校验通过才同时写入。界面无「编辑实盘配置 / 编辑模拟盘配置」及「配置编辑对象」卡（`/api/mode/switch` 仅保留兼容）。

### 3.1 资金上限硬约束（2026-11-26 事故后新增，不得放宽）

**任何情况下，程序占用的总保证金都不允许超出 `engine.budgetUsd`。这是硬上限，不是软提示。**

- 预算闸 `budgetCheck` 必须基于「程序真实占用的全部保证金」，而不是只信台账。台账可能因为 bug 失真（历史事故：`netOwnFromFills` 空单方向算反 → 空单被误判为已平 → 台账被清空 → 预算闸以为没占用 → 重复开仓累积到预算的 7 倍）。
- 对账/去重逻辑必须**同时正确处理多头和空单**：多头开仓=buy、平仓=sell；空单开仓=sell、平仓=buy。方向算反会让程序仓被误清、去重失效。
- 任何"判仓是否还在"的逻辑，遇到不确定（成交缺失、方向无法判定、台账与实盘对不上）必须 **fail-closed**：宁可当作"仓还在、不再开新仓"，绝不当作"没仓、可以继续开"。
- 单笔下单前必须过预算闸；不过就拒单并发 `order_error`/alert，**绝不允许"先开再说"**。
- **单笔金额的风险基数 = 程序额度闸 `engine.budgetUsd`，不是账户全部 USDT**（2026-12-03 用户要求）：`sizingEquityOf(budget, accountEquity)` 优先取 budget。原口径用账户全部 USDT（demo 实测 4980）算单笔风险，9% 一笔就吃掉 737 保证金、两笔顶满 1000 额度；改后按额度闸算，单笔受额度约束。三档 `riskPerTradePct` 统一 6%。budget 缺失时回退账户权益，但 `budget_missing` 会让预算闸 fail-closed 拒单，不会真下单。
- 这条规则优先级高于"不错过信号"——宁可漏单，不可超预算。

### 3.2 安装包归档（长期约定）

- **生成新安装包前必须先取得用户明确同意**（见第 2 节「发版动作」）；未经同意不得打包或发布。
- `/vol4/1000/下载/okx-auto-trade-<版本>.zip` 逐版留档，**发新版只新增、绝不删除旧包**（用户明确要求，便于回滚与对比）。
- 打包时必须排除 `data/`、`config.json`、`config.profiles.json`、`*.toml`；打包后必须跑一次凭据指纹扫描（api_key / secret_key / passphrase 及其片段）确认为空。
- **打包统一走 `OKX_PACK_APPROVED=1 scripts/pack.sh <上一版zip> <新版本号>`**（`OKX_PACK_APPROVED=1` 只表示已获得用户同意），不要手搓 zip：它会按 git 追踪文件生成清单（新增文件不会漏）、校验 `README.md` 结构完整（含作者声明与全部必需章节）、并把它原样作为包内 `README.md`。

### 3.3 README 单文件（用户 2026-12-02 要求，取代原「双版本」）

- **只有一份 `README.md`**：入库、进 zip、作为 GitHub 仓库首页展示，三者是同一个文件。
- 内容 = 原「完整版」全文：作者声明、快速上手、官方仓库、**策略库与风险档位（11 策略原理 + 11×3 参数对照表；9 启用 + 2 停用）**、
  行情适配、持仓规则、安全边界、目录、FAQ 等全都在里面，**不再裁剪**。
- 历史（已废弃）：2026-11-30 曾引入 `README.full.md`（完整版源文件，不入库）+ 缺省版 `README.md`（裁掉策略原理），
  打包时另存 `okx-auto-trade-README-full-<版本>.md` 留档。用户 2026-12-02 要求合并为单一 README，
  因此 `README.full.md` 已删除、留档不再生成、`.gitignore` 里保留忽略以防本地残留。
- 改文档 → **直接改 `README.md`**（现在它就是源文件，不再是生成物）。
- **参数对照表不要手改**：它由 `engine/strategies.js` 的 `STRATEGIES` 生成，
  改策略参数后跑 `node scripts/readme-variants.mjs --gen-params` 重新生成；
  `engine/_test_readme.mjs` 会逐参数核对 README 与代码是否一致，不一致就测试失败。
- **作者声明必须每次更新都带上**：`README.md` 开头 20 行内必须有
  「我不是程序员，不会编程，全部用的免费大模型写的」与「随缘更新，随缘更新，随缘更新」，
  `AUTHOR_NOTICE_MARKERS` 逐条断言，漏掉则 `npm test` 失败、发不了版。
- 改了必需章节标题 → 同步 `scripts/readme-variants.mjs` 的 `REQUIRED_SECTIONS`，否则测试失败（故意如此）。
