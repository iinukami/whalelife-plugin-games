# 游戏平台接口 0.1.0

父插件 ID 为 `games`。子插件放在 `sub/<gameId>/`，在自己的 manifest 里声明 `depends: [games]`，拥有自己的启停生命周期。父插件通过宿主的公开服务接收子插件注册。

```js
await ctx.get('games').registerGame({ id, title }, { newGame, view, act, bot }, ctx.signal)
```

注册随子插件的 signal 失效。所有调用可异步返回，状态、公开盘面及行动参数均可 JSON 序列化。下列字段是第一版桌游适配契约。

| 方法 | 结果 |
| --- | --- |
| newGame() | 初始私有规则状态，随机性由子插件管理 |
| view(state) | 当前玩家可见的棋盘、玩家、回合、骰子、排名和可用动作的 id 与 label |
| act(state, actionId) | 新的 state 和已经发生的 events 字符串列表。验证该状态确实允许此动作 |
| bot(state) | 当前内置玩家选定的合法动作 id |

桌游视图字段为 `board, players, current, round, rounds, finished, dice, actions, rankings`。第 0 席为本地玩家，第 1 席为当前会话的鲸鲸，第 2、3 席为内置玩家。人类动作须携带所见棋盘的 version；父插件复核席位和版本，持久化后才报告成功。程序重启保留骰子、购买选择和已经发生的动作。

对局 ID 与开局会话绑定。父插件传给鲸鲸的局面只包含公开信息；子插件私有随机种子及其他会话的存档不对模型开放。已选择保留的感想通过幂等的宿主经历接口写回；宿主单条经历上限 500 个 Unicode 码点，较长感想分段保存，本地保留连续原文。

父插件可选绑定官方 `vision` 服务，核对 `audiovisualApiVersion`、使用本局会话的 `offerMedia → understand(speech) → release`。转写只返回给发起人供其确认。缺少此服务时可照常进行文字游戏。
