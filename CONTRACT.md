# 游戏平台接口 0.1.16

父插件 ID 为 `games`。子插件放在 `sub/<gameId>/`，在自己的 manifest 里声明 `depends: [games]`，拥有自己的启停生命周期。父插件通过宿主的公开服务接收子插件注册。

```js
await ctx.get('games').registerGame({ id, title }, { newGame, view, act, bot }, ctx.signal)
```

注册随子插件的 signal 失效。所有调用可异步返回，状态、公开盘面及行动参数均可 JSON 序列化。下列字段是第一版桌游适配契约。

## 能力声明与检测

注册描述可以带 `capabilities: [{id: 'visual', required: true}]`。省略时按结构化游戏处理。能力在游戏注册时声明，由父插件负责检查提供方。使用平台接入时，让游戏本身能在提供方缺失时完成注册，这样大厅仍能展示安装提示。每项授权绑定游戏 ID 与能力，初始关闭，用户可在大厅撤销（包括已停用游戏的旧授权）。授权由父插件在本地固定的 `data/permissions.json` 原子保存。

| 能力 | 游戏侧与提供方 |
| --- | --- |
| `visual` | 适配器实现 `getFrame(view, {signal})`，返回该局公开游戏画面 `{mime, base64}`。支持单张 PNG 或 JPEG，原图上限 4 MiB。只在已授权的鲸鲸行动回合取图。父插件把该帧交给官方 vision 服务准备，通过宿主临时多模态工具呈现给当前模型。走必需视觉回合前必须成功读取该帧。 |
| `input` | 声明本地 AI 需要对指定游戏窗口执行输入。当前 computer 0.4.0 尚未发布这个跨插件服务。声明为必需时，玩家仍可自行开局，邀请本地 AI 时会提示缺少接口。 |

取图按当前局的注册实例、宿主会话与回合绑定，支持取消。适配器应只渲染传入的游戏局面；把截图字节放入会存档的 `view`、行动或事件中会破坏这项约定。使用视觉服务前会核对其服务版本与主模型看图模式，本地描述模式暂未开放供游戏调用的文字描述服务。平台的授权作用于经游戏平台发起的调用，视听和电脑插件自身的独立工具仍沿用各自的宿主授权。

大厅使用 `GET /plugins/games/catalog` 的 `access.games` 与 `access.hearing`，结合宿主已安装插件状态提供商店或管理入口。授权变更通过已登录宿主的 `POST /plugins/games/api` 发送 `{op:'permission', gameId, capability, allowed}`。桌聊的录音或上传由玩家主动发起，沿用原听觉服务。

父插件的设置与导航入口是独立的 `/plugins/games/lobby`。大厅通过 `GET /plugins/games/catalog` 读取已启用游戏的名称、分类、当前会话的对局索引和局后上下文设置。点击游戏进入它的宿主标签，点击一条历史记录才读取那一局的详细复盘。

## 局内邀请与席位

自 0.1.12 起，`GET /plugins/games/catalog` 和 `GET /plugins/games/api`（状态）顶层的 `inviteeName` 是当前 Web 会话可邀请的人格显示名，未知时为 `null`。开桌页用这个名字标注邀请，缺失时显示「本地 AI」。开局 POST 仍只传原来的邀请选择和席位配置，由父插件重新读取宿主的当前人格 ID，并从 `ctx.personas.list()` 按该 ID 取得名字。

开启席位配置的游戏在本局邀请 AI 时会收到 `newGame({inviteWhale:true, personaName, ...})`。把 `personaName` 存为规则状态的 AI 席位名，让游戏生成的行动、排行榜和结算原文都使用本局名字。未邀请时省略该字段。新邀请局在 `match.personaName` 保存当时的显示名，旧宿主查不到时保存「本地 AI」。盘面和回放的 AI 席位沿用该名；自绘界面显示对局内容时读本桌的席位，切回开桌页时读最新的 `inviteeName`。旧局保留归档名，同名席位用席位索引区分。桌聊原文按玩家发送的内容保存。

子插件可以使用共享游戏桌，也可以在自己的页面上收集玩家的决定，发送 `POST /plugins/games/api`。开局请求示例：

```js
{ op: 'start', gameId, seating: { inviteWhale: false, botCount: 2 } }
```

每局由玩家在游戏内决定是否邀请本地 AI。省略邀请时按未邀请处理。游戏注册时使用 `seating: {inviteWhale: {default: true}, botCount: {min: 0, max: 8, defaultWithWhale: 2, defaultWithoutWhale: 0}}` 声明可用的开桌参数。布尔默认值描述子游戏自身的传统开局；父插件只凭本局明确的邀请加入鲸鲸。机器人数由游戏决定，固定机器人数的游戏可省略 `botCount` 声明。

声明后父插件向 `newGame({inviteWhale, botCount})` 传递玩家选择，未声明的字段省略。适配器以 `view.players[].role` 返回实际名单，每席为 `human`、`whale` 或 `bot`。至少有一席本地玩家，至多一席本地 AI，席位索引在本局内稳定。父插件复核名单后按角色调度，无机器人席的游戏可以省略 `bot`。共享游戏桌和重开入口都使用这套接口。

未邀请本地 AI 的桌只保存本地对局。受邀时按开局选择的上下文模式结算。旧局按存档恢复实际名单。固定席旧游戏仍使用无参 `newGame()`，未邀请时其预留角色可由本地玩家操作。

## 行动参数

从 0.1.15 起，在 `view(state).actions` 中逐个声明哪些动作接受参数。示例中的观察需要自由文本，开场可以带一个 JSON 对象，等待只用动作 ID。

```js
const actions = [
  { id: 'look', label: '观察', payload: { type: 'text', label: '观察哪里', required: true } },
  { id: 'begin', label: '开场', payload: { type: 'json', placeholder: '{"startRoom":"码头"}' } },
  { id: 'wait', label: '等待' }
]
```

共享桌会显示输入框。自绘页面在同一次 `POST /plugins/games/api` 中提交动作和参数，`id` 为本桌编号，`version` 取自当前盘面。以下是两种独立的请求示例。

```js
{ op: 'action', id, version, action: 'look', payload: '我把灯移近，看看门牌上的 #7。' }
{ op: 'action', id, version, action: 'begin', payload: { startRoom: '码头' } }
```

平台按完整 ID 校验本席当前合法动作，包括 ID 本身含有 `#` 的情况。参数放在同级的 `payload` 字段。省略 `required` 时可省略参数。文字须含非空白字符，保留原文。JSON 须为对象，可以嵌套数组或对象。文本原文或对象经 `JSON.stringify` 后最多 2000 个 Unicode 码点，超限整步退回。未声明参数的动作只接受原来的调用方式。

子游戏通过 `act(state, actionId, payload)` 取得本次输入，按本局规则校验可选房间、道具等具体值。省略参数时仍以两个实参调用。选择动作与正文一起通过校验才会推进盘面。提交的内容会作为公开资料出现在行动事件、快照、复盘和伙伴读到的桌面中。完整上下文按行动保留参数，总结模式沿用局后感想。

伙伴可以返回 `{action, payload, say?, plan?}`，桌聊 `say` 独立处理。含参数声明的盘面向模型列出原始合法动作。即使只有一个带参数的选项，也保留伙伴的输入机会。内置机器人和条件计划可返回动作 ID，或返回 `{action, payload}`。后续行动要通过新盘面的校验。早期事件与近期事件都保留已提交的 `payload`，压缩事件按 `actionEventFields` 表头读取。

## 搁置与恢复

每个主干会话可以保留多份未完成存档，同时只有一局在玩。用 `GET /plugins/games/catalog` 或 `GET /plugins/games/api` 的 `history` 列出本会话各局。每项包含 `id, gameId, title, startedAt, round, version, finished, suspended`，搁置时另有 `suspendedAt`。用 `active` 查当前桌，搁置后为 `null`，结算后可继续查看终盘。按 `id` 区分同一游戏的不同对局。

- 搁置时向 `/plugins/games/api` POST `{op:'suspend', id, version}`。只对未完对局生效，已停用的游戏也可以搁置。平台先保存，再取消该桌待处理的决定。搁置期间可以复盘，行动、聊天和重试需等恢复后再提交。
- 恢复时 POST `{op:'resume', id, version}`。先搁置或完成在玩的桌和待处理的结算。恢复时游戏须已启用，平台复核本局所需的能力，按原有席位、人格和上下文设置继续调度。

两种操作成功都返回 `{ok:true}` 并递增本桌版本。刷新状态后再操作，旧版本提交会被拒绝。搁置与恢复均保留原始局号及开局时间，只有真正结算才处理局后记录。每局需要恢复的数据应放进 `state`，由平台写入本桌存档。

## 结算与原桌聊天

当 `view.finished` 成立，平台以 `settlementSeq` 记下最后一条局内事件的序号，固定终盘、排名、行动记录、棋盘版本及结束时间。旧版已结算存档缺少该字段时，用最后一条非局后事件的序号恢复边界。

自绘聊天框在对局结束后读取 `match.chat?.canSendAfterFinish === true`，成立时继续接受文字和已确认的语音转写。读取 `GET /plugins/games/api?id=<对局编号>` 或发送消息均使用原桌编号。平台把局后桌聊追加为 `kind: 'chat', phase: 'postgame'` 事件。原桌邀请过鲸鲸时，真人发言触发原会话、原桌的 `postgame` 临时任务，只接受 `{say: '…'}` 或 `{}`。即使玩家已开新桌，延迟到达的回复也保存到被提问的桌上。

客户端每次新发言生成一个 `requestId`（1 至 80 位英文字母、数字或连字符），发送 `{op: 'chat', id, text, requestId}`。发送结果不明时，重发相同桌号、编号和原文，平台只保存一条发言。鲸鲸已回应或选择沉默时，重发直接返回成功。鲸鲸正在处理该桌时由现有任务继续。上次发言已入档但处理前中断时，重发同一编号可恢复处理。这些规则同样适用于已开新局后的旧桌。同一编号配不同文字会返回错误。旧客户端仍可省略 `requestId`。

## 带入游戏的上下文

每桌的输入范围由父插件大厅设置。用 `POST /plugins/games/api` 发送 `{op:'settings', inputContextMode:'full'}` 或 `{op:'settings', inputContextMode:'table'}`。单独更改此项时，原有局后保留设置继续生效。开新桌会复制当前值，子游戏的开桌请求只须提供游戏及席位配置。公开对局、回放及大厅设置里均以 `inputContextMode` 返回。缺少该字段的旧桌和旧设置沿用 `full`。

- `full`（全量，默认）沿用宿主为原会话和受邀人格提供的历史、记忆和工具权限。在支持临时资料的宿主上，父插件只在本次游戏任务排除 `games_replay`；本轮没有获准画面时也排除 `games_view_frame`。本人格可用的其他工具照常按宿主权限执行。回到日常会话即可正常复盘。
- `table`（仅本桌）沿用受邀人格、模型与原会话执行队列。从 AI 行动、桌聊、原桌局后聊天到撰写总结，每次临时执行均使用 `context:{mode:'isolated',tools:['games_table_now']}`。本回合已获准取图时才加上 `games_view_frame`。通过本桌工具读取公开规则、局面、桌聊或较早事件。宿主负责在模型的每次请求和工具执行时隔离普通历史、记忆与其他工具。

大厅接口和游戏状态接口均返回 `inputContext.tableAvailable`。不可用时带有 `reason`。能力要求为 `ctx.sessions.isolatedContext === true`，并具备临时执行、临时工具接口。正式宿主 0.1.8 缺少该能力，选择仅本桌会返回错误。曾选仅本桌的存档在缺少此能力的宿主上仍可回看，使用 AI 的任务会暂停。纯本地开桌照常可用。

## 局后上下文

自 0.1.14 起，父插件通过主干的静默回执把结算资料保存为开局主干会话里受邀人格的背景。写入不生成聊天消息，也不请求模型确认。宿主按会话与人格范围、历史设置和上下文容量为日常对话装入资料，绑定同一会话的 QQ 可直接接续，无需关键词召回。每份总结保留 AI 自己写的感想原文，附游戏名、对局编号、结算时间、终局回合、本地存档 `plugins/games/data/matches/<id>.json` 和按编号、回合调用 `games_replay({id, round})` 的方法。

父插件通过 `ctx.sessions.appendContext` 绑定原会话与受邀人格。总结标记为 `author: 'persona'`，完整记录由游戏平台署名。长局按顺序分批，每批使用稳定键，主干原子保存同一批的片段。遇到旧写入中断时，父插件核对原会话里本插件已经交付给该人格的旧片段原文，只续写缺少的部分。

`GET /plugins/games/catalog`、`GET /plugins/games/api` 及其 `?id=<对局编号>` 详情响应的顶层布尔字段 `contextReceipts` 表示宿主支持静默回执。缺少能力时，平台保留本地感想或逐步记录，对局可以正常结算并继续开新桌。此时 `reflectionStatus === 'saved'` 且 `contextReturnPending === true`，可在更新宿主后从原会话显式发送 `{op:'returnContext', id}` 补回该桌。旧版已保存但 `summaryInHistory` 尚未置为 true 的总结也支持补写。原有 `returnSummary` 操作继续适用于总结。补写可安全重试，成功后清除待补写标记，总结另设 `summaryInHistory: true`。打开历史对局只读取存档。

大厅用 `POST /plugins/games/api` 发送 `{op:'settings', contextMode:'summary'}` 修改新局默认值。有效模式为 `summary`（总结，默认并推荐）、`full`（每一步公开记录都带回主干会话）和 `off`（仅存本地）。`start` 可用同名字段指定本局模式。两个操作均兼容旧布尔字段 `keepReflection`，true 对应总结，false 对应仅本地。每次请求只传其中一个字段。

设置和公开对局返回 `contextMode`。旧的 `keepReflection` 标志表示是否开启局后保留。原有对局按存档选择恢复。开局时未邀请本地 AI，实际模式固定为 `off`。完整模式保存对局时间、席位、各步公开盘面、实际选择、公开事件、桌聊原文和结果。会话按宿主的历史策略使用这些记录，存档保留整盘复盘。写入失败可以重试；主动停止分段写入后，状态为 `stopped`，此前写入的部分仍在原会话。

总结与完整写入都使用截至 `settlementSeq` 的记录，包括重试或分段续写时。局后发言随原桌留存在本地复盘里。鲸鲸在原会话调用 `games_replay({})` 可列出对局，传 `{id, round}` 可查看指定回合的盘面快照、实际行动及事件。只传 `id` 默认读当前回合，已结算时读终盘所在回合，其中可包含标有 `postgame` 的局后桌聊。

不限轮对局用 `view.rounds: null` 表示。复盘可查询第 1 回合到存档中 `view.round` 所指的当前或终盘回合，不能查询尚未进行的回合。

## 游戏页面与规则适配器

每款游戏在自己的宿主标签下注册可用页面，路径如 `/plugins/games/whale-bay/table`。注册游戏后，可调用 `games.getTablePage(id)` 取得该游戏专用的桌面 HTML。进入标签时读取当前会话的对局。只有玩家明确点「开一桌」才创建新局。旧版 `/plugins/games/table` 直达链接继续可用。

游戏可在注册描述中提供 `renderer: '/plugins/games/<id>/board.js'`。子插件自行注册并提供该 ES 模块及同目录的 `board.css`，公开导出 `renderBoard({match, board, details})`、`renderPlayers({match, root})`、`renderRanking({match, root})`。父插件提供视图容器、合法动作、公共桌聊和复盘数据。格子、骰子、店铺、游戏内资产及排名的画法由游戏维护；历史记录在子插件离线时仍可通过公共事件查看。随包嵌入的游戏在自己的 `package-files.json` 内列出运行文件，并在自己的 manifest 维护游戏版本。

| 方法 | 结果 |
| --- | --- |
| newGame(seating?) | 创建初始私有规则状态。支持席位配置的游戏接收本局邀请和机器人数，随机性由子插件管理 |
| view(state) | 当前玩家可见的棋盘、玩家、回合、骰子、排名和可用动作的 id 与 label |
| modelView(publicView, {seat, mode, recentActionTexts})（可选） | 接收公开盘面的副本，返回可 JSON 序列化的精简盘面。`mode` 为 `turn`、`chat`、`postgame` 或 `reflection`。`recentActionTexts` 是本次事件窗口里所有行动的原文。子游戏可在显示字段与其中一条完全相同时省去重复文字。旧父插件没有这个字段，适配器应保留原文。 |
| modelActions(publicView, {seat})（可选） | 在鲸鲸实际行动时将本席公开的合法变体关联到基础动作和一个可选参数。返回 `{parameter, variants:[{id,base,value,label}]}`，没有可合并的选项时返回 `null`。 |
| speechTurn(publicView, {seat})（可选） | 本席结果已确定、只等待桌边发言时，返回 `{action, result}`。其他回合返回 `null`。 |
| turnPlanSpec(publicView, {seat})（可选） | 给定鲸鲸行动前的公开局面，返回描述可选后续计划的 JSON 普通对象。当前无法提前判断时返回 `null`。与下一项配套注册。 |
| resolveTurnPlan(beforePublicView, afterPublicView, {seat, action, payload, plan})（可选） | 根据公开局面、已执行的动作和伙伴自定的条件，返回后续动作 ID 或 `{action, payload}`，也可返回 `null` 让伙伴重新判断。 |
| act(state, actionId, payload?) | 验证该状态允许此动作和参数，返回新的 state 和已经发生的 events 字符串列表。 |
| bot(state) | 内置玩家选定的合法动作 ID 或 `{action, payload}`。 |

桌游视图字段为 `board, players, current, round, rounds, finished, dice, actions, rankings`。公开对局的 `roles` 数组按席位列出本局实际操作者。人类动作须携带所见棋盘的 version；父插件复核席位和版本，持久化后才报告成功。程序重启保留骰子、购买选择和已经发生的动作。

子插件可在某个合法动作上设置 `forced: true`，表示规则要求直接执行这一步。只有在鲸鲸的回合、合法动作仅此一个、该动作明确标记、桌上没有待处理的真人发言且游戏未声明任何必需能力时，父插件才跳过本次模型请求，照常调用 `act` 并在行动事件和快照上记录 `automatic: 'forced'`。单选但未标记的确认、可选操作、必需视觉回合等均沿用原有决策流程。

### 给同一步行动附带一个选择

子插件继续在 `view.actions` 提供每个合法 ID 和面向玩家的完整标签。例如，“出航”本身是合法动作时，适配器可以声明以下对应关系。各字段为非空字符串，ID 无命名格式要求。

```js
{
  parameter: '携带物资',
  variants: [
    {id:'trip-17', base:'sail', value:'water', label:'带水'},
    {id:'trip-29', base:'sail', value:'rope', label:'带绳'}
  ]
}
```

同一个值在当前局面须具有同一个含义，每对 `(base,value)` 唯一对应一个原始合法 ID。基础动作须能单独执行。游戏按实际盘面逐一声明允许的组合，可以只归组部分动作。父插件只在编码与说明合计更短时使用简写。未声明、元数据无效、有遗漏风险（例如变体带额外公开价格字段）或盘面已有同名 `actionOptions` 字段时，首读沿用原动作列表。

紧凑首读的 `view.actions` 含基础动作及未归组动作。`view.actionOptions.parameter` 是参数含义，`values` 每行是 `[值,含义]`，`allowed` 每行是 `[基础动作ID,该动作可用的值列表]`。组合的原标签若不等于“基础标签，参数含义”，`details` 会以 `[基础动作ID,值,组合原标签]` 逐字保留它。各路线的可达性、价格和风险由子游戏按当前席位能看到的规则结算结果提供。

模型回复 `{"action":"sail","actionOption":"water"}`，父插件按本轮映射取回 `trip-17`，复核原始合法 ID 后按常规流程提交。`say` 和 `plan` 可在同一回复给出。省略参数可单独出航，旧式回复 `{"action":"trip-17"}` 也可直接选择变体。未列出的组合会被拒绝，回放记录实际提交的 ID。模型调用 `games_table_now({fullView:true})` 可取得逐项列出的完整原始公开盘面。

## 鲸鲸如何读取桌面

### 只需要发言的回合

子游戏可在尚未结束的公开盘面返回唯一合法动作，并在 `speechTurn(view, {seat})` 中声明该 ID 和本席可见的简要结果。例如返回 `{action:'greet', result:{结局:'平局', 名次:[['船长',1],['鲸鲸',1]]}}`。结果接受非空文字、JSON 数组或普通对象。挂钩应只读公开盘面；父插件在核对待执行计划时也可能调用它。

仅在行动席是受邀鲸鲸、人格已绑定、动作未标为 `forced` 且游戏无必需能力时使用专用发言。父插件在原会话调用 `enqueueTransient`，显式传受邀人格，使用 `context:{mode:'isolated', tools:[]}`。不论大厅的带入偏好是哪一档，这一次请求都采用宿主隔离上下文。受保护的 `task.data` 只有以下字段。

| 字段 | 来源 |
| --- | --- |
| 游戏、本席、轮数 | 游戏名称、当前发言席的名字、公开盘面的回合数 |
| 结果 | 子游戏在本次声明中给出的简要结果 |
| 最近桌聊 | 从整桌记录筛出 `kind:'chat'` 后取最后六句，按原顺序写成 `[说话人, 原文]`。重名或缺名时用席位编号区分。尚无发言时为空数组。 |

模型直接返回发言正文。父插件沿用桌聊长度限制（最多 2,000 个 Unicode 码点），复核版本与唯一动作，将发言和该动作放在同一次存档提交中。等待期间有玩家插话，会重新读取桌聊并生成发言。请求失败、空答或文字超长时，对局留在原步等待重试。含必需视觉、声明无效或缺少受保护排队与隔离能力时，按既有回合处理。局后续聊、普通决策与局后感想仍遵循各自原有的上下文设置。

### 正常决定与读桌

支持 `ctx.sessions.currentPersona()` 的宿主在开桌邀请时提供当前 Web 人格 ID。父插件将它保存到本桌，每次桌内任务显式传入 `persona`，由宿主选择该人格的模型与权限。已绑定存档沿用原席位。缺少绑定的旧存档在首次需要鲸鲸时查询并保存，之后即使本次决定失败、主人切换人格或重新打开桌面，重试仍使用原绑定。没有可信查询接口的旧宿主在有效的工具首读后确认身份。纯人类或内置机器人对局无需查询人格。

当 `ctx.sessions.transientTaskData === true` 且已确认受邀人格时，父插件使用 `task.data` 将本次公开资料随首笔请求发送。模型可直接作答，也可再读桌。超过 64 KiB（JSON 的 UTF-8 字节数）或 20 层的资料保留完整，用 `task:{data:null}` 请求鲸鲸以 `games_table_now({})` 首读。跳过必需的首读时，本桌暂停等待重试。旧宿主也通过该工具取得盘面与宿主确认的人格。

有 `modelView` 时，资料包含 `viewIsSummary: true` 和席位名单。父插件从原始公开盘面补入 `current, round, rounds, finished, actions`，结算时还会补入 `rankings`。两档均优先使用精简盘面的 `rules`，省略时取公开盘面的规则。精简盘面应保留选择行动所需的信息，去掉纯展示字段。省略该方法的游戏照常提供原有公开盘面，渲染、复盘和合法动作校验一律使用原始盘面。

`turn`、`chat`、`postgame` 首读最近 16 条公开事件，窗口之前尚待处理的真人发言另列在 `unansweredChat`。存在更早事件时响应带 `beforeSeq`，将该值原样传给 `games_table_now({beforeSeq})` 即可读取上一页。要看本次任务的完整公开盘面，传 `{fullView: true}`。每次请求只传其中一个参数。`reflection` 首读即获得从开局到结算的完整公开事件。临时工具仅对当前任务绑定的会话与人格开放。

近期事件采用简写时，首读包顶层会有 `actionEventFields`。按顺序读取 `events`；数组行的 `kind` 为 `action`，各值按本包表头对应到原字段，省略的尾列表示字段缺失。例如表头为 `["seq","at","round","seat","text","automatic","planFromSeq"]` 时，计划行动的最后两项分别是 `"plan"` 和首次选择的序号。对象行按原字段读取。真人和鲸鲸的发言始终使用对象，保留席位、时间和原文。`unansweredChat`、早期分页、结算感想的完整事件、前台聊天和本地复盘仍使用原格式。

对局 ID 与开局会话绑定。父插件传给鲸鲸的局面只包含公开信息；子插件私有随机种子及其他会话的存档不对模型开放。本地存档保留连续的感想原文与完整复盘。

父插件可选绑定官方 `vision` 服务，核对 `audiovisualApiVersion`、使用本局会话的 `offerMedia → understand(speech) → release`。转写只返回给发起人供其确认。缺少此服务时可照常进行文字游戏。

## 游戏重做和新增游戏的决策约定

1. 普通决定的首笔请求应提供实际人格、本轮规则、足以比较所有合法动作的信息和待回应的玩家发言。固定说明排在变化数据之前。保留按需读取早期事件、完整盘面与获准画面的入口。游戏改版时核对影响选择的价格、风险、胜负条件等是否仍可见。
2. 规则规定的唯一动作可显式标记为 `forced`。存在选择时由鲸鲸决定。能提前判断一次后续选择的游戏可以公布条件计划格式，鲸鲸自主返回 `{action, say?, plan?}`。游戏负责检查鲸鲸给的条件和新局面的风险。遇到新选项、隐藏结果未明、条件未满足或无法解释的计划时，返回 `null`。放弃计划后把完整的当前选项交还给鲸鲸。
3. 一份计划只覆盖已选动作之后紧接的一个动作。计划从模型回复起有效 30 秒。平台核对同桌、同一回合、同席、棋盘版本、玩家新发言和所需能力。允许额外回合的游戏可在公开盘面给出稳定的 `turnId`，更换时计划失效。两个计划接口只读公开参数。计划说明最多 16 KiB，鲸鲸返回的计划最多 4 KiB，均按 JSON 的 UTF-8 字节数计算。计划超限时，合规的第一步仍可提交。子游戏使用 `act` 提交动作，每步分别执行规则、保存盘面和写回放。命中计划的后一步标为 `automatic:'plan'`，`planFromSeq` 指向第一步的公开行动事件。待执行计划只存在于本次任务内存中。重载后从最后成功保存的盘面重新判断。
4. 用隔离宿主和模型替身记录实际发出的模型请求数、输入大小及可见选项。分别验收普通选择、计划命中、条件失效、玩家插话、主动补读和必需视觉。对照选择结果和公开回放，并检查普通会话历史里是否出现临时资料。测试结果注明宿主能力、场景和计量单位；真实账单需以实际供应商返回的用量核对。
