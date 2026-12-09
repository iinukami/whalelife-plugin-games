/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { firstTable } from './fixtures/model-table.mjs';
import { installParentPackage } from './fixtures/parent-package.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const scratch = resolve(project, '.artifacts/tests');
const child = 'games/take-stones';
const lobbyPath = '/plugins/games/lobby';
const gamePath = '/plugins/' + child + '/table';
const persona = '浪花';
const humanChat = '这一盘我们轮流拿石子。';
const fishChat = '好，我会看清桌上的数量。';
const reflection = '我们轮流从七颗里拿石子，我拿了两次，最后一颗由对手拿走。';

test('从主干大厅打开作者示例，邀请伙伴、轮流拿石子、复盘并停用', {timeout:120_000}, async t => {
  assert.ok(process.env.WHALELIFE_HOST && process.env.WHALELIFE_GAME_PACKAGE,
    '请设置 WHALELIFE_HOST 和 WHALELIFE_GAME_PACKAGE。');
  const {chromium} = createRequire(import.meta.url)('playwright-core');
  const host = pathToFileURL(resolve(process.env.WHALELIFE_HOST, 'core/index.ts'));
  const {boot} = await import(host);
  await mkdir(scratch, {recursive:true});
  const root = await mkdtemp(join(scratch, 'take-stones-'));
  let app, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await app?.close(); }
      finally {
        assert.equal(dirname(resolve(root)), scratch);
        assert.equal(resolve(await realpath(root)), resolve(root));
        assert.equal((await lstat(root)).isSymbolicLink(), false);
        await rm(root, {recursive:true, force:true, maxRetries:3, retryDelay:100});
      }
    }
  });

  await installParentPackage(root, host);
  const target = join(root, 'plugins/games/sub/take-stones');
  await assert.rejects(lstat(target), {code:'ENOENT'});
  await cp(join(project, 'examples/take-stones'), target, {recursive:true, force:false, errorOnExist:true});
  await mkdir(join(root, 'config'), {recursive:true});
  await writeFile(join(root, 'persona.md'), '你叫浪花，喜欢和玩家玩桌游。');
  await writeFile(join(root, 'config/plugins.json'), JSON.stringify({version:1, disabled:[child]}));
  await writeFile(join(root, 'config/config.json'), JSON.stringify({
    log:{level:'warn'}, web:{host:'127.0.0.1', port:0},
    providers:[{id:'fixture', base_url:'http://127.0.0.1:1/v1'}],
    models:[{id:'chat', type:'chat', provider:'fixture', model:'fixture', enabled:true, context_window:64000}],
    model_bindings:{chat:'chat'}, personas:{fish:{name:persona, file:'persona.md', permission:'full'}},
    channels:{web:{persona:'fish',permission:'full'}}, memory:{root:'memory'},
  }));
  app = await boot(root);
  const seen = [];
  let lookups = 0;
  app.llm.chat = async request => {
    const table = firstTable(request);
    if (!table) return {text:'', toolCalls:[{id:'read-' + ++lookups, name:'games_table_now', arguments:'{}'}]};
    assert.equal(table.game, '拿石子');
    assert.equal(table.seat, 1);
    seen.push(table.mode);
    let answer;
    if (table.mode === 'turn') {
      const stones = table.view.board.stones;
      assert.deepEqual(table.view.actions.map(({id,remainingAfter,winsNow}) => [id,remainingAfter,winsNow]),
        [['take-1',stones-1,false],['take-2',stones-2,stones === 2]]);
      answer = {action:'take-1'};
    } else if (table.mode === 'chat') answer = {say:fishChat};
    else {
      assert.equal(table.mode, 'reflection');
      answer = {reflection};
    }
    return {text:JSON.stringify(answer), toolCalls:[]};
  };

  const origin = 'http://127.0.0.1:' + app.web.server.address().port;
  browser = await chromium.launch(process.env.WHALELIFE_CHROMIUM
    ? {executablePath:process.env.WHALELIFE_CHROMIUM} : {channel:'chrome'});
  const context = await browser.newContext({baseURL:origin, locale:'zh-CN'});
  const login = await context.request.post('/api/login', {data:{}});
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const api = async path => {
    const response = await context.request.get(path);
    assert.equal(response.status(), 200, path);
    return response.json();
  };
  const getLobby = () => page.frameLocator(`iframe[src="${lobbyPath}"]`);
  const table = page.frameLocator(`iframe[src="${gamePath}"]`);
  const childRoute = '/#plugin:' + encodeURIComponent(child);

  await page.goto('/#plugin:games');
  await getLobby().locator('#no-games').waitFor();
  await page.goto(childRoute);
  await page.getByRole('button',{name:'启用',exact:true}).click();
  await table.getByRole('button',{name:/开一桌/}).waitFor();
  await page.goto('/#plugin:games');
  await getLobby().getByRole('link',{name:'进入游戏 · 拿石子'}).click();
  const invite = table.getByRole('checkbox',{name:'邀请' + persona + '同桌'});
  assert.equal(await invite.isChecked(), false);
  await invite.check();
  await table.getByRole('button',{name:/开一桌/}).click();
  await table.getByText('桌上还剩 7 颗石子',{exact:true}).waitFor();
  await table.locator('#chat-input').fill(humanChat);
  await table.getByRole('button',{name:'发送',exact:true}).click();
  await table.locator('#chat-stream').getByText(fishChat,{exact:true}).waitFor();
  for (const [stones, amount] of [[7,2],[4,2],[1,1]]) {
    await table.getByText('桌上还剩 ' + stones + ' 颗石子',{exact:true}).waitFor();
    if (stones === 1) assert.equal(await table.getByRole('button',{name:'拿 2 颗',exact:true}).count(), 0);
    await table.getByRole('button',{name:'拿 ' + amount + ' 颗',exact:true}).click();
  }
  await table.locator('#settlement').getByText(/拿到最后一颗.*获胜/).waitFor();
  await table.locator('#settlement').getByText(reflection,{exact:true}).waitFor();
  const {active,contextReceipts} = await api('/plugins/games/api');
  await table.locator('#settlement').getByText(contextReceipts ? '已带回开局时的主干会话。' : /已存于本地/).waitFor();
  const {match} = await api('/plugins/games/api?id=' + active.id);
  assert.equal(match.finished,true);
  assert.deepEqual(match.roles,['human','whale']);
  assert.equal(match.view.players[1].name,persona);
  assert.equal(match.view.winner,0);
  assert.equal(match.reflection,reflection);
  assert.equal(match.reflectionStatus,'saved');
  assert.equal(match.summaryInHistory === true,contextReceipts);
  assert.deepEqual(match.moves.map(move => move.view.board.stones),[7,5,4,2,1,0]);
  assert.deepEqual(match.moves.slice(1).map(move => move.seat),[0,1,0,1,0]);
  assert.deepEqual(match.moves.slice(1).map(move => move.actionId),['take-2','take-1','take-2','take-1','take-1']);
  assert.deepEqual(match.events.filter(event => event.kind === 'chat').map(event => event.text),[humanChat,fishChat]);
  assert.deepEqual(seen,['chat','turn','turn','reflection']);
  const disk = JSON.parse(await readFile(join(root,'plugins/games/data/matches',match.id + '.json'),'utf8'));
  assert.equal(disk.view.winner,match.view.winner);
  assert.equal(disk.reflection,reflection);

  await page.goto('/#plugin:games');
  await getLobby().getByRole('link',{name:'历史对局',exact:true}).click();
  await getLobby().getByRole('link',{name:'查看记录 · 拿石子'}).click();
  const replay = getLobby().locator('#replay');
  await replay.getByText(reflection,{exact:true}).waitFor();
  await replay.locator('.timeline').getByText(humanChat,{exact:true}).waitFor();
  await page.goto(childRoute);
  await page.getByRole('button',{name:'停用',exact:true}).click();
  await page.getByRole('button',{name:'启用',exact:true}).waitFor();
  await page.goto('/#plugin:games');
  await getLobby().locator('#no-games').waitFor();
  assert.deepEqual((await api('/plugins/games/catalog')).games,[]);
  assert.equal((await context.request.get(gamePath)).status(),404);
  assert.ok(!(await api('/api/status')).pluginPages.some(item => item.owner === child));
  assert.equal((await api('/plugins/games/api?id=' + match.id)).match.finished,true);
  t.diagnostic('真实浏览器走完 7 → 5 → 4 → 2 → 1 → 0，核对局后感想、复盘及停用后的大厅入口。');
});
