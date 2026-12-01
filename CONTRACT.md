# 游戏平台接口 0.1.3

父插件 ID 为 `games`。子插件放在 `sub/<gameId>/`，在自己的 manifest 里声明 `depends: [games]`，拥有自己的启停生命周期。父插件通过宿主的公开服务接收子插件注册。

```js
await ctx.get('games').registerGame({ id, title }, { newGame, view, act, bot }, ctx.signal)
```

注册随子插件的 signal 失效。所有调用可异步返回，状态、公开盘面及行动参数均可 JSON 序列化。下列字段是第一版桌游适配契约。

父插件的设置与导航入口是独立的 `/plugins/games/lobby`。大厅通过 `GET /plugins/games/catalog` 读取已启用游戏的名称、分类、当前会话的对局索引和感想设置。点击游戏进入它的宿主标签，点击一条历史记录才读取那一局的详细复盘。

开局请求 `{op: 'start', gameId}` 在实际建局时采用平台的感想设置，初始为开启。传入布尔值 `keepReflection` 可单独指定这一局。已有对局按开局时保存的选择结算。

每款游戏在自己的宿主标签下注册可用页面，路径如 `/plugins/games/whale-bay/table`。注册游戏后，可调用 `games.getTablePage(id)` 取得该游戏专用的桌面 HTML。进入标签时读取当前会话的对局。只有玩家明确点「开一桌」才创建新局。旧版 `/plugins/games/table` 直达链接继续可用。

游戏可在注册描述中提供 `renderer: '/plugins/games/<id>/board.js'`。子插件自行注册并提供该 ES 模块及同目录的 `board.css`，公开导出 `renderBoard({match, board, details})`、`renderPlayers({match, root})`、`renderRanking({match, root})`。父插件提供视图容器、合法动作、公共桌聊和复盘数据。格子、骰子、店铺、游戏内资产及排名的画法由游戏维护；历史记录在子插件离线时仍可通过公共事件查看。随包嵌入的游戏在自己的 `package-files.json` 内列出运行文件，并在自己的 manifest 维护游戏版本。

| 方法 | 结果 |
| --- | --- |
| newGame() | 初始私有规则状态，随机性由子插件管理 |
| view(state) | 当前玩家可见的棋盘、玩家、回合、骰子、排名和可用动作的 id 与 label |
| act(state, actionId) | 新的 state 和已经发生的 events 字符串列表。验证该状态确实允许此动作 |
| bot(state) | 当前内置玩家选定的合法动作 id |

桌游视图字段为 `board, players, current, round, rounds, finished, dice, actions, rankings`。第 0 席为本地玩家，第 1 席为当前会话的鲸鲸，第 2、3 席为内置玩家。人类动作须携带所见棋盘的 version；父插件复核席位和版本，持久化后才报告成功。程序重启保留骰子、购买选择和已经发生的动作。

对局 ID 与开局会话绑定。父插件传给鲸鲸的局面只包含公开信息；子插件私有随机种子及其他会话的存档不对模型开放。已选择保留的感想通过幂等的宿主经历接口写回；宿主单条经历上限 500 个 Unicode 码点，较长感想分段保存，本地保留连续原文。

父插件可选绑定官方 `vision` 服务，核对 `audiovisualApiVersion`、使用本局会话的 `offerMedia → understand(speech) → release`。转写只返回给发起人供其确认。缺少此服务时可照常进行文字游戏。
