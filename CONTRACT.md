# 游戏平台接口 0.1.8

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

子插件可以使用共享游戏桌，也可以在自己的页面上收集玩家的决定，发送 `POST /plugins/games/api`。开局请求示例：

```js
{ op: 'start', gameId, seating: { inviteWhale: false, botCount: 2 } }
```

每局由玩家在游戏内决定是否邀请本地 AI。省略邀请时按未邀请处理。游戏注册时使用 `seating: {inviteWhale: {default: true}, botCount: {min: 0, max: 8, defaultWithWhale: 2, defaultWithoutWhale: 0}}` 声明可用的开桌参数。布尔默认值描述子游戏自身的传统开局；父插件只凭本局明确的邀请加入鲸鲸。机器人数由游戏决定，固定机器人数的游戏可省略 `botCount` 声明。

声明后父插件向 `newGame({inviteWhale, botCount})` 传递玩家选择，未声明的字段省略。适配器以 `view.players[].role` 返回实际名单，每席为 `human`、`whale` 或 `bot`。至少有一席本地玩家，至多一席本地 AI，席位索引在本局内稳定。父插件复核名单后按角色调度，无机器人席的游戏可以省略 `bot`。共享游戏桌和重开入口都使用这套接口。

未邀请本地 AI 的桌只保存本地对局。受邀时按开局选择的上下文模式结算。旧局按存档恢复实际名单。固定席旧游戏仍使用无参 `newGame()`，未邀请时其预留角色可由本地玩家操作。

## 结算与原桌聊天

当 `view.finished` 成立，平台以 `settlementSeq` 记下最后一条局内事件的序号，固定终盘、排名、行动记录、棋盘版本及结束时间。旧版已结算存档缺少该字段时，用最后一条非局后事件的序号恢复边界。

自绘聊天框在对局结束后读取 `match.chat?.canSendAfterFinish === true`，成立时继续接受文字和已确认的语音转写。读取 `GET /plugins/games/api?id=<对局编号>` 或发送消息均使用原桌编号。平台把局后桌聊追加为 `kind: 'chat', phase: 'postgame'` 事件。原桌邀请过鲸鲸时，真人发言触发原会话、原桌的 `postgame` 临时任务，只接受 `{say: '…'}` 或 `{}`。即使玩家已开新桌，延迟到达的回复也保存到被提问的桌上。

客户端每次新发言生成一个 `requestId`（1 至 80 位英文字母、数字或连字符），发送 `{op: 'chat', id, text, requestId}`。发送结果不明时，重发相同桌号、编号和原文，平台只保存一条发言。鲸鲸已回应或选择沉默时，重发直接返回成功。鲸鲸正在处理该桌时由现有任务继续。上次发言已入档但处理前中断时，重发同一编号可恢复处理。这些规则同样适用于已开新局后的旧桌。同一编号配不同文字会返回错误。旧客户端仍可省略 `requestId`。

## 带入游戏的上下文

每桌的输入范围由父插件大厅设置。用 `POST /plugins/games/api` 发送 `{op:'settings', inputContextMode:'full'}` 或 `{op:'settings', inputContextMode:'table'}`。单独更改此项时，原有局后保留设置继续生效。开新桌会复制当前值，子游戏的开桌请求只须提供游戏及席位配置。公开对局、回放及大厅设置里均以 `inputContextMode` 返回。缺少该字段的旧桌和旧设置沿用 `full`。

- `full`（全量，默认）沿用宿主正常为原会话和受邀人格提供的上下文。
- `table`（仅本桌）沿用受邀人格、模型与原会话执行队列。从 AI 行动、桌聊、原桌局后聊天到撰写总结，每次临时执行均使用 `context:{mode:'isolated',tools:['games_table_now']}`。本回合已获准取图时才加上 `games_view_frame`。通过本桌工具读取公开规则、局面、桌聊或较早事件。宿主负责在模型的每次请求和工具执行时隔离普通历史、记忆与其他工具。

大厅接口和游戏状态接口均返回 `inputContext.tableAvailable`。不可用时带有 `reason`。能力要求为 `ctx.sessions.isolatedContext === true`，并具备临时执行、临时工具接口。正式宿主 0.1.8 缺少该能力，选择仅本桌会返回错误。曾选仅本桌的存档在缺少此能力的宿主上仍可回看，使用 AI 的任务会暂停。纯本地开桌照常可用。

## 局后上下文

大厅用 `POST /plugins/games/api` 发送 `{op:'settings', contextMode:'summary'}` 修改新局默认值。有效模式为 `summary`（总结，默认并推荐）、`full`（将整局公开记录写入原会话历史）和 `off`（仅存本地）。`start` 可用同名字段指定本局模式。两个操作均兼容旧布尔字段 `keepReflection`，true 对应总结，false 对应仅本地。每次请求只传其中一个字段。

设置和公开对局返回 `contextMode`。旧的 `keepReflection` 标志表示是否开启局后保留。原有对局按存档选择恢复。开局时未邀请本地 AI，实际模式固定为 `off`。完整模式保存对局时间、席位、各步公开盘面、实际选择、公开事件、桌聊原文和结果。会话按宿主的历史策略使用这些记录，存档保留整盘复盘。写入失败可以重试；主动停止分段写入后，状态为 `stopped`，此前写入的部分仍在原会话。

总结与完整写入都使用截至 `settlementSeq` 的记录，包括重试或分段续写时。局后发言随原桌留存在本地复盘里。鲸鲸在原会话调用 `games_replay({})` 可列出对局，传 `{id, round}` 可查看指定回合的盘面快照、实际行动及事件。只传 `id` 默认读当前回合，已结算时读终盘所在回合，其中可包含标有 `postgame` 的局后桌聊。

## 游戏页面与规则适配器

每款游戏在自己的宿主标签下注册可用页面，路径如 `/plugins/games/whale-bay/table`。注册游戏后，可调用 `games.getTablePage(id)` 取得该游戏专用的桌面 HTML。进入标签时读取当前会话的对局。只有玩家明确点「开一桌」才创建新局。旧版 `/plugins/games/table` 直达链接继续可用。

游戏可在注册描述中提供 `renderer: '/plugins/games/<id>/board.js'`。子插件自行注册并提供该 ES 模块及同目录的 `board.css`，公开导出 `renderBoard({match, board, details})`、`renderPlayers({match, root})`、`renderRanking({match, root})`。父插件提供视图容器、合法动作、公共桌聊和复盘数据。格子、骰子、店铺、游戏内资产及排名的画法由游戏维护；历史记录在子插件离线时仍可通过公共事件查看。随包嵌入的游戏在自己的 `package-files.json` 内列出运行文件，并在自己的 manifest 维护游戏版本。

| 方法 | 结果 |
| --- | --- |
| newGame(seating?) | 创建初始私有规则状态。支持席位配置的游戏接收本局邀请和机器人数，随机性由子插件管理 |
| view(state) | 当前玩家可见的棋盘、玩家、回合、骰子、排名和可用动作的 id 与 label |
| modelView(publicView, {seat, mode})（可选） | 接收公开盘面的副本，返回可 JSON 序列化的普通对象，作为鲸鲸首次读桌的精简盘面。`seat` 为鲸鲸的席位索引，`mode` 为 `turn`、`chat`、`postgame` 或 `reflection` |
| act(state, actionId) | 新的 state 和已经发生的 events 字符串列表。验证该状态确实允许此动作 |
| bot(state) | 当前内置玩家选定的合法动作 id |

桌游视图字段为 `board, players, current, round, rounds, finished, dice, actions, rankings`。公开对局的 `roles` 数组按席位列出本局实际操作者。人类动作须携带所见棋盘的 version；父插件复核席位和版本，持久化后才报告成功。程序重启保留骰子、购买选择和已经发生的动作。

子插件可在某个合法动作上设置 `forced: true`，表示规则要求直接执行这一步。只有在鲸鲸的回合、合法动作仅此一个、该动作明确标记、桌上没有待处理的真人发言且游戏未声明任何必需能力时，父插件才跳过本次模型请求，照常调用 `act` 并在行动事件和快照上记录 `automatic: 'forced'`。单选但未标记的确认、可选操作、必需视觉回合等均沿用原有决策流程。

## 鲸鲸如何读取桌面

鲸鲸的临时任务以 `games_table_now({})` 首读本桌。有 `modelView` 时返回 `viewIsSummary: true` 和席位名单，父插件从原始公开盘面补入 `current, round, rounds, finished, actions`，结算时还会补入 `rankings`。精简盘面应保留选择行动所需的信息，去掉纯展示字段。省略该方法的游戏照常提供原有公开盘面，渲染、复盘和合法动作校验一律使用原始盘面。

`turn`、`chat`、`postgame` 首读最近 16 条公开事件，窗口之前尚待处理的真人发言另列在 `unansweredChat`。存在更早事件时响应带 `beforeSeq`，将该值原样传给 `games_table_now({beforeSeq})` 即可读取上一页。要看本次任务的完整公开盘面，传 `{fullView: true}`。每次请求只传其中一个参数。`reflection` 首读即获得从开局到结算的完整公开事件。临时工具仅对当前任务绑定的会话与人格开放。

对局 ID 与开局会话绑定。父插件传给鲸鲸的局面只包含公开信息；子插件私有随机种子及其他会话的存档不对模型开放。已选择保留的感想通过幂等的宿主经历接口写回；宿主单条经历上限 500 个 Unicode 码点，较长感想分段保存，本地保留连续原文。

父插件可选绑定官方 `vision` 服务，核对 `audiovisualApiVersion`、使用本局会话的 `offerMedia → understand(speech) → release`。转写只返回给发起人供其确认。缺少此服务时可照常进行文字游戏。
