# 写一个 WhaleLife 游戏子插件

用五个文件做一张两人桌。桌上有七颗石子，两席轮流拿一颗或两颗，拿到最后一颗的一方获胜。第二席可以交给同一台电脑前的另一位玩家，也可以在开局时邀请当前会话的 AI 伙伴。[拿石子示例源码](examples/take-stones/)

## 先从大厅开一桌

1. 准备一个单独的 WhaleLife 测试实例，在它的控制台打开「插件商店」，安装并启用「游戏平台」。游戏本身只需要这个父插件和宿主内置的网页服务。两位真人轮流操作即可试规则；想邀请伙伴，再在控制台给当前会话选好人格和支持工具调用的对话模型。[WhaleLife 安装与启动](https://github.com/iinukami/whalelife#手动安装)
2. 下载本仓库源码，把 `examples/take-stones/` **整个目录**复制到测试实例的 `plugins/games/sub/` 下。复制后应当能直接打开 `plugins/games/sub/take-stones/plugin.yaml`。下面是 PowerShell 示例，从本仓库根目录运行，假设测试实例在旁边的 `whalelife-test` 文件夹，且尚未安装拿石子。

   ```powershell
   $testPlugins = '..\whalelife-test\plugins\games\sub'
   New-Item -ItemType Directory -Force -Path $testPlugins | Out-Null
   Copy-Item -LiteralPath '.\examples\take-stones' -Destination $testPlugins -Recurse
   ```

3. 重新启动这个测试实例，让宿主发现新目录。在「插件管理 → 游戏平台」打开子插件「拿石子」。如显示「已停用」，点「启用」。回到「游戏平台 设置」的大厅，找到「拿石子」，点「进入游戏」。
4. 勾选「邀请〈伙伴名〉同桌」，点「开一桌」。棋盘显示「桌上还剩 7 颗石子」。你先手，可以点「拿 1 颗」或「拿 2 颗」。伙伴在她的回合从同一组合法动作里选。也可以留空邀请框，自己依次操作两席。
5. 右侧「本桌聊天」可以发言。剩一颗时应只出现「拿 1 颗」。拿完后看结算上的赢家，再从父插件的「历史对局」打开这局，核对每步是谁拿了几颗。最后在子插件标签点「停用」，回到大厅，「拿石子」的开桌入口会撤下，历史对局仍可查。

## 这五个文件各管什么

| 文件 | 用途 |
| --- | --- |
| [plugin.yaml](examples/take-stones/plugin.yaml) | 声明短 ID、版本和依赖，让宿主发现并加载这个游戏。 |
| [index.ts](examples/take-stones/index.ts) | 向父插件注册规则，挂载共享游戏桌和本游戏的两份显示资源。 |
| [rules.mjs](examples/take-stones/rules.mjs) | 建立席位和初始状态，计算合法动作、执行结果及胜负。改玩法从这里开始。 |
| [board.js](examples/take-stones/board.js) | 把公开盘面画成石子，显示两席姓名和赢家。相同的绘制函数也用于历史盘面。 |
| [board.css](examples/take-stones/board.css) | 控制石子的大小与排列。 |

开发自己的游戏时，将示例目录的内容复制到**自己的独立仓库根目录**。沿用示例源码时，一并复制本仓库的 [LICENSE](LICENSE)、[LICENSE-ADDITIONAL](LICENSE-ADDITIONAL) 和 [NOTICE.md](NOTICE.md)，保留源文件的署名。给新游戏取一个独有的短 ID，以小写字母开头，后面可用小写字母、数字和连字符。改名时一起更新清单 `id`、`index.ts` 的 `id` 和安装目录名称。

拿石子的清单写 `id: take-stones`、`depends: [games, web]`。宿主依据父子目录得到完整运行 ID `games/take-stones`，商店打包和投稿时用这个完整 ID。源代码里用短 ID 向游戏平台注册。

## 规则、盘面和合法动作

适配器只需实现三个方法。大厅、开桌邀请、桌聊、受邀伙伴的回合调度、存档和局后记录都由父插件负责。

| 方法 | 拿石子怎么做 |
| --- | --- |
| `newGame({inviteWhale, personaName})` | 初始有 7 颗，当前行动席为 0。第一席是 `human`。邀请开启时，第二席为 `whale`，名字取开局传来的 `personaName`；留空时，第二席也是 `human`。 |
| `view(state)` | 给出规则、`board.stones`、席位、当前行动席及回合。把当前允许的**所有**选择放进 `actions`。终局返回 `finished: true`、获胜席位、排名和空动作列表。 |
| `act(state, actionId)` | 用当前盘面重算合法动作并核对 ID，扣除石子，按结果换手或结算。返回 `{state, events}`，其中的事件文字会出现在桌聊流水和复盘里。 |

例如，桌上剩两颗时，`take-1` 的后果是剩一颗并换手，`take-2` 的后果是立即获胜。桌面按钮显示各动作的 `label`。伙伴还能从动作的 `remainingAfter` 和 `winsNow` 读到规则算出的后果，自行选择。剩一颗时，`view` 只列出 `take-1`，即使有人提交旧的 `take-2`，`act` 也会拒绝。

拿石子是明牌游戏，两个席位看到同一份公开盘面。开发包含暗牌或随机种子的玩法时，把私有资料留在 `state`，只让允许公开的内容进入 `view`、动作描述和事件文字。这些字段也会交给游戏桌、受邀伙伴及复盘。可选的 `modelView` 接收的是公开盘面副本，可用它精简模型读到的内容。[规则与显示接口](CONTRACT.md#游戏页面与规则适配器)

从游戏平台 0.1.15 起，需要玩家描述具体做法时，可在该动作上声明 `payload: {type:'text', required:true}`。共享桌会提供输入框，玩家和伙伴通过同一个 `act(state, actionId, payload)` 提交。自绘界面也能用 JSON 对象传递开场参数。平台支持同一款游戏同时保留多局进度，把每局续玩所需的信息放在该局的 `state` 里。[行动参数示例](CONTRACT.md#行动参数) · [搁置与恢复](CONTRACT.md#搁置与恢复)

## 注册大厅和游戏桌

宿主调用子插件的 `apply(ctx)`。从 `ctx.get('games')` 获取公开服务，先 `await games.registerGame(info, adapter, ctx.signal)`。注册里的 `seating: {inviteWhale: {default: false}}` 声明开桌时可以邀请，停用子插件时 `ctx.signal` 会让平台撤下该注册。

注册完成后，`await games.getTablePage(id)` 取得共享游戏桌 HTML。用 `ctx.web.page` 把它挂在 `/plugins/games/take-stones/table`，并声明 `{title, settings: true, navigation: true}`。这样大厅的「进入游戏」就有对应的子插件页面可以打开。再将 `renderer` 指向同一路径前缀下的 `board.js`，同时提供 `board.css`。页面路由用 `/plugins/games/<短 ID>/`，磁盘安装路径用 `plugins/games/sub/<短 ID>/`。[完整的注册入口](examples/take-stones/index.ts)

## 独立打包和社区投稿

在自己的公开仓库提交游戏源码。确认根目录有 `plugin.yaml`、`index.ts` 及运行需要的文件，清单版本采用三段数字。打包时使用 WhaleLife **主仓**提供的社区工具。下面的命令使用 Node.js 24 或更新版本，从主仓根目录运行。示例中已提交的游戏仓库名为 `take-stones`，位于主仓隔壁。

```sh
npm ci
node tools/build-community-package.mjs ../take-stones ../release-output --id games/take-stones
```

示例版本 `0.1.0` 会生成 `release-output/games-take-stones-0.1.0.wlpkg.gz`。检查文件清单，在**游戏自己的仓库**发布与清单版本对应的正式 GitHub Release，把这个文件作为附件上传。发行说明写明实测宿主、操作系统、架构、父插件版本，以及工具输出的大小和 SHA-256。

首次投稿在 WhaleLife 主仓提交自己的仓库链接、Release 安装包附件直链和一句话介绍，说明这是 `games` 的独立子插件。维护者试装并收录后，玩家就能在商店单独安装这款游戏。后续版本在自己的仓库发布新附件，再提交新版复审。[首次投稿](https://github.com/iinukami/whalelife/issues/new?template=submit-plugin.yml) · [新版复审](https://github.com/iinukami/whalelife/issues/new?template=review-plugin-update.yml) · [官方打包与审核说明](https://github.com/iinukami/whalelife/blob/main/market/community-packages.md#作者打包)

## 复跑示例的开桌验收

这项测试会创建临时宿主、安装父插件包，再复制示例。它启动浏览器，从大厅点击进入游戏，用模型替身担任受邀伙伴。因此复测无需模型密钥。测试结束后会清理临时实例。[开桌测试代码](tests/take-stones-host.mjs)

在安装了 Chrome 的开发机上，准备好已运行过 `npm ci` 的 WhaleLife 主仓，以及游戏平台 0.1.14 的发行包。下例从**游戏平台源码根目录**运行，宿主源码和下载目录均在其隔壁。若使用其他 Chromium 浏览器，可通过 `WHALELIFE_CHROMIUM` 指向其可执行文件。[游戏平台发行包](https://github.com/iinukami/whalelife-plugin-games/releases)

```powershell
npm install --no-save --package-lock=false playwright-core
$env:WHALELIFE_HOST = (Resolve-Path '..\whalelife').Path
$env:WHALELIFE_GAME_PACKAGE = (Resolve-Path '..\release-output\games-0.1.14.wlpkg.gz').Path
node --test tests/take-stones-host.mjs
```

宿主与父插件均为 0.1.14 时，测试中的玩家依次拿 2、2、1 颗，伙伴两次各拿 1 颗，盘面从 7 经 5、4、2、1 到 0，玩家获胜。测试还核对双方桌聊、感想与复盘，以及停用后大厅撤下游戏入口。
