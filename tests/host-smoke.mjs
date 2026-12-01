/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const scratch = resolve(project, '.artifacts', 'tests');
const priorConversation = '日常聊天夹具：昨天在码头捡到了贝壳。';
const playerChat = '本局桌聊夹具：记得那家海风书店。';
const whaleChat = '鲸鲸的桌聊夹具：我去下一条街。';
const reflection = '我记得在码头开店的这晚，掷骰时还一起聊起了海风。' +
  '再走一圈我会多看看别人的位置，留个小点数有时比选大点数更有趣。🐳'.repeat(17);

async function installProgram(target) {
  // The test instance receives only program sources, never the user's local
  // archives, configuration, installed plugins or instance credentials.
  for (const name of ['index.ts', 'plugin.yaml', 'src', 'web', 'sub/whale-bay/index.ts',
    'sub/whale-bay/plugin.yaml', 'sub/whale-bay/plugin.mjs', 'sub/whale-bay/engine.mjs',
    'sub/whale-bay/web/board.js', 'sub/whale-bay/web/board.css']) {
    const installed = join(target, name);
    await mkdir(dirname(installed), { recursive: true });
    await cp(join(project, name), installed, { recursive: true });
  }
}

function reply(text = '', toolCalls = []) {
  return { text, toolCalls, usage: { prompt_tokens: 50, completion_tokens: 12 } };
}

function fixtureModel() {
  let counter = 0;
  const seen = new Set();
  let afterGame;
  let ordinary = true;
  const chat = async request => {
    const messages = request.messages;
    if (ordinary) {
      afterGame = JSON.stringify(messages);
      return reply('收到。');
    }
    assert.ok(JSON.stringify(messages).includes(priorConversation), '鲸鲸在游戏里沿用原聊天历史');
    const last = messages.at(-1);
    if (last.role !== 'tool') {
      return reply('', [{ id: 'mock-game-' + ++counter, name: 'games_table_now', arguments: '{}' }]);
    }
    const result = JSON.parse(last.content);
    assert.equal(result.ok, true, JSON.stringify(result));
    const table = result.result;
    seen.add(table.mode);
    if (table.mode === 'chat') return reply(JSON.stringify({ say: whaleChat }));
    if (table.mode === 'reflection') return reply(JSON.stringify({ reflection }));
    assert.equal(table.mode, 'turn', JSON.stringify(table));
    const action = table.view.actions[0];
    assert.ok(action?.id);
    return reply(JSON.stringify({ action: action.id, say: whaleChat }));
  };
  return { chat, seen, ordinary: value => { ordinary = value; }, lastContext: () => afterGame };
}

async function checkGameAccess({ app, origin, api, request, catalog, post, wait, session }) {
  const lifetime = new AbortController();
  const gameId = 'frame-fixture';
  const service = app.runtime.services.get('games').value;
  const declaration = { id: gameId, title: '画面授权测试',
    seating: {inviteWhale:{default:true}, botCount:{min:0,max:1,defaultWithWhale:1,defaultWithoutWhale:0}}, capabilities: [
    { id: 'visual', required: true }, { id: 'input', required: false },
  ] };
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ/gAAAAASUVORK5CYII=';
  const frame = { mime: 'image/png', base64: png };
  const actions = [];
  const adapter = {
    newGame: () => ({ finished: false }),
    view: state => ({ ...state, current: 2, round: 1, rounds: 1, players: [
      {name:'一号',role:'human'}, {name:'二号',role:'bot'}, {name:'三号',role:'whale'}],
      actions: state.finished ? [] : [{id:'finish', label:'完成'}] }),
    act: (state, id) => { assert.equal(id,'finish'); actions.push('act'); return {state:{finished:true},events:['已完成']}; },
    bot: () => { throw Error('这一局从鲸鲸的回合开始'); },
    getFrame: (view, {signal}) => {
      assert.equal(view.current, 2); signal.throwIfAborted(); actions.push('frame'); return frame;
    },
  };
  const permission = (allowed, capability = 'visual') => ({op:'permission', gameId, capability, allowed});
  const start = {op:'start', gameId, keepReflection:false, seating:{inviteWhale:true,botCount:1}};
  await service.registerGame(declaration,adapter,lifetime.signal);
  try {
    const capabilities = async () => (await catalog()).access.games.find(g => g.id === gameId).capabilities;
    const [visual, input] = await capabilities();
    assert.equal(visual.providerId,'vision');
    assert.equal(visual.granted,false);
    assert.equal(visual.available,false);
    assert.equal(input.providerId,'computer');
    assert.equal(input.available,false);
    assert.equal(input.supported,false);
    assert.equal((await request(api,start)).status,400);
    assert.equal((await request(api,permission(true))).status,400);
    assert.equal((await request(api,permission(true,'input'))).status,400);
    assert.equal((await request(api,{...permission(true),gameId:'whale-bay'})).status,400);
    const unauthenticated = await fetch(origin + api, {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(permission(true))});
    assert.equal(unauthenticated.status,401);
    let backend = 'auxiliary';
    await app.runtime.load('vision', {id:'vision',name:'视听测试',version:'1.0.0',description:'合成画面'}, ctx => {
      ctx.provide('vision', {
        status: () => ({serviceVersion:'1.0.0',mainModelViewing:true,mediaPreparation:true,localVision:{backend}}),
        offerMedia: payload => {
          assert.deepEqual(payload,{sessionId:session,...frame});
          actions.push('offer'); return {mediaRef:'fixture-frame',info:{kind:'image',mime:frame.mime}};
        },
        prepare: media => {
          assert.deepEqual(media,{sessionId:session,mediaRef:'fixture-frame'}); actions.push('prepare');
          return {mediaRef:media.mediaRef,images:[frame]};
        },
        release: media => { assert.equal(media.mediaRef,'fixture-frame'); actions.push('release'); },
      });
    });
    assert.equal((await request(api,permission(true))).status,400,'incompatible provider mode');
    backend = 'main';
    assert.equal((await capabilities())[0].available,true);
    assert.equal((await request(api,start)).status,400,'available providers still need a per-game grant');
    await post(permission(true));
    assert.equal((await capabilities())[0].granted,true);
    app.llm.chat = async ({messages}) => {
      const hasFrame = messages.some(m => Array.isArray(m.content) && m.content.some(p =>
        p.type === 'image_url' && p.image_url.url === 'data:image/png;base64,' + png));
      if (hasFrame) return reply(JSON.stringify({action:'finish'}));
      if (messages.at(-1).role === 'tool') assert.equal(JSON.parse(messages.at(-1).content).result.seat,2);
      const name = messages.at(-1).role === 'tool' ? 'games_view_frame' : 'games_table_now';
      return reply('',[{id:'test-' + name,name,arguments:'{}'}]);
    };
    await post(start);
    await wait(s => !s.busy && s.active?.gameId === gameId && s.active.finished);
    assert.deepEqual(actions,['frame','offer','prepare','release','act']);
    await app.runtime.action('vision','stop');
    assert.equal((await capabilities())[0].available,false);
    assert.equal((await catalog()).access.hearing.available,false);
    assert.equal((await request(api,start)).status,400);
    lifetime.abort();
    await wait(s => s.games.every(g => g.id !== gameId));
    assert.ok((await capabilities())[0].inactive);
    await post(permission(false));
    assert.equal((await catalog()).access.games.length,0);
  } finally { lifetime.abort(); }
}

async function playWithoutWhale({app, gameId, post, read, wait}) {
  let calls = 0;
  const previousChat = app.llm.chat;
  app.llm.chat = () => { calls++; throw Error('此桌没有邀请本地 AI'); };
  try {
    for (const bots of [0, 3]) {
      const command = {op:'start', gameId};
      if (bots) command.seating = {inviteWhale:false, botCount:bots};
      await post(command);
      let match = (await read()).active;
      const roles = ['human', ...Array(bots).fill('bot')];
      assert.deepEqual(match.roles, roles);
      assert.deepEqual(match.view.players.map(player => player.role), roles);
      assert.equal(match.keepReflection,false);
      const message = '没有邀请鲸鲸的桌聊';
      await post({op:'chat',id:match.id,text:message});
      for (let step = 0; ; step++) {
        match = (await wait(snapshot => !snapshot.busy)).active;
        assert.equal(calls, 0);
        if (match.finished) break;
        assert.ok(step < 20, 'the human has at most two decisions each round');
        assert.equal(match.view.current, 0);
        await post({op:'action',id:match.id,version:match.version,action:match.view.actions[0].id});
      }
      assert.equal(match.reflectionStatus,'off');
      assert.equal(match.reflection,undefined);
      const replay = (await read('?id=' + match.id)).match;
      assert.deepEqual(replay.roles, roles);
      assert.equal(replay.view.rankings.length,roles.length);
      assert.deepEqual(replay.events.filter(e => e.kind === 'chat').map(e => [e.seat,e.text]), [[0,message]]);
      assert.deepEqual(new Set(replay.moves.filter(move => move.seat !== null).map(move => move.seat)),
        new Set(roles.keys()));
    }
  } finally { app.llm.chat = previousChat; }
}

test('isolated WhaleLife host plays solo, with bots or with an invited whale, and preserves each roster',
  { timeout: 180_000 }, async t => {
    assert.ok(process.env.WHALELIFE_HOST, 'WHALELIFE_HOST must point to the host source checkout');
    const host = pathToFileURL(resolve(process.env.WHALELIFE_HOST, 'core', 'index.ts'));
    const { boot } = await import(host.href);
    const { extensionPage, pluginKey } = await import(new URL('ui/extensions.js', host));
    await mkdir(scratch, { recursive: true });
    assert.equal(resolve(await realpath(scratch)), scratch);
    const root = await mkdtemp(join(scratch, 'whale-game-host-'));
    let app;
    t.after(async () => {
      try { await app?.close(); }
      finally {
        assert.equal(dirname(resolve(root)), scratch);
        assert.equal(resolve(await realpath(root)), resolve(root));
        assert.equal((await lstat(root)).isSymbolicLink(), false);
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    });
    if (process.env.WHALELIFE_GAME_PACKAGE) {
      const pkg = await readFile(process.env.WHALELIFE_GAME_PACKAGE);
      const sha256 = createHash('sha256').update(pkg).digest('hex');
      const cache = join(root, '.artifacts', 'official-packages');
      await mkdir(cache, { recursive: true });
      await writeFile(join(cache, sha256 + '.wlpkg.gz'), pkg);
      const { installOfficialFiles, inspectOfficialFiles } = await import(new URL('official-package-files.ts', host));
      const spec = { directory: 'plugins/games', sha256 };
      await installOfficialFiles(root, spec);
      assert.equal((await inspectOfficialFiles(root, spec)).state, 'installed');
    } else await installProgram(join(root, 'plugins', 'games'));
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'config.json'), JSON.stringify({
      log: { level: 'warn' }, web: { host: '127.0.0.1', port: 0 },
      providers: [{ id: 'fixture', base_url: 'http://127.0.0.1:1/v1' }],
      models: [{ id: 'chat', provider: 'fixture', model: 'fixture', type: 'chat', enabled: true, context_window: 96000 }],
      model_bindings: { chat: 'chat' }, personas: { test: { name: '鲸鲸', file: 'fixture.md', permission: 'full' } },
      channels: { web: { persona: 'test', permission: 'full' } }, memory: { root: 'memory', budget_tokens: 6000 },
    }));
    app = await boot(root);
    const child = 'games/whale-bay';
    for (const id of ['games', child]) {
      const entry = app.runtime.records.get(id);
      assert.equal(entry?.status, 'active', id + ': ' + entry?.error);
      assert.ok(entry.execution, 'host loaded ' + id + ' into an isolated plugin process');
    }
    assert.equal(app.runtime.services.has('vision'), false);
    const model = fixtureModel();
    app.llm.chat = model.chat;
    const session = await app.sessions.current();
    await app.sessions.chat(session, priorConversation, () => {});
    model.ordinary(false);
    const origin = 'http://127.0.0.1:' + app.web.server.address().port;
    const login = await fetch(origin + '/api/login', { method: 'POST', body: '{}' });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const request = (path, body, pagePath) => fetch(origin + path, {
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: origin,
        ...(pagePath ? { Referer: origin + pagePath } : {}) },
      method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const lobbyPath = '/plugins/games/lobby';
    const gamePath = '/plugins/games/whale-bay/table';
    const api = '/plugins/games/api';
    const catalogPath = '/plugins/games/catalog';
    const catalog = async () => {
      const response = await request(catalogPath, undefined, lobbyPath);
      assert.equal(response.status, 200);
      return response.json();
    };
    const boardAssets = [
      { file: 'board.js', path: '/plugins/games/whale-bay/board.js', mime: /javascript/u },
      { file: 'board.css', path: '/plugins/games/whale-bay/board.css', mime: /text\/css/u },
    ];
    const checkBoardAssets = async () => {
      for (const asset of boardAssets) {
        const response = await request(asset.path);
        assert.equal(response.status, 200, asset.path);
        assert.match(response.headers.get('content-type'), asset.mime);
        const expected = await readFile(join(root, 'plugins/games/sub/whale-bay/web', asset.file));
        assert.ok(expected.length > 0);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected, asset.path);
      }
    };
    const hostStatus = async () => (await request('/api/status')).json();
    const renderOwner = (status, id) => extensionPage({ state: { status, page: pluginKey(id) } }).render();
    const openTab = async (id, expectedPath, entry) => {
      const status = await hostStatus();
      const settings = status.pluginPages.filter(page => page.owner === id && page.settings && page.navigation);
      assert.deepEqual(settings.map(page => page.path), [expectedPath]);
      const workspace = renderOwner(status, id);
      assert.ok(workspace.includes('data-runtime-id="' + id + '"'));
      const frame = workspace.match(/<iframe\b[^>]*\bsrc="([^"]+)"/u);
      assert.equal(frame?.[1], expectedPath, id + ' must open its own default page inside the host console');
      const response = await request(frame[1]);
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes('data-entry="' + entry + '"'));
      if (entry === 'game') assert.ok(html.includes('data-game="whale-bay"'));
      const isLobby = entry === 'lobby';
      if (isLobby) {
        assert.doesNotMatch(html, /\bid="(?:table|board|chat-form|actions)"|\/plugins\/games\/(?:app\.js|whale-bay\/)|鲸湾开店/u,
          'the parent owns its document and never embeds a running table or a particular game');
      }
      for (const [tag, attribute, expected, mime] of [
        ['script', 'src', isLobby ? lobbyPath + '.js' : '/plugins/games/app.js', /javascript/u],
        ['link', 'href', isLobby ? lobbyPath + '.css' : '/plugins/games/style.css', /text\/css/u],
      ]) {
        const assets = [...html.matchAll(new RegExp('<' + tag + '\\b[^>]*\\b' + attribute + '="([^"]+)"', 'gu'))];
        const asset = assets.find(match => match[1] === expected);
        assert.ok(asset, expected + ' must load on ' + expectedPath);
        const served = await request(asset[1]);
        assert.equal(served.status, 200);
        assert.match(served.headers.get('content-type'), mime);
        assert.ok((await served.text()).length > 0);
      }
      return frame[1];
    };
    for (const path of [lobbyPath, lobbyPath + '.js', lobbyPath + '.css', catalogPath, gamePath,
      ...boardAssets.map(asset => asset.path)]) {
      assert.equal((await fetch(origin + path)).status, 401);
    }
    await openTab('games', lobbyPath, 'lobby');
    await openTab(child, gamePath, 'game');
    await checkBoardAssets();
    const legacy = await request('/plugins/games/table');
    assert.equal(legacy.status, 200);
    const read = async (query = '', pagePath) => {
      const response = await request(api + query, undefined, pagePath);
      assert.equal(response.status, 200);
      return response.json();
    };
    const post = async command => {
      const response = await request(api, command);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.ok, true, JSON.stringify(result));
    };
    const wait = async condition => {
      const end = Date.now() + 12_000;
      for (;;) {
        const snapshot = await read();
        if (condition(snapshot)) return snapshot;
        assert.ok(Date.now() < end, 'timed out while waiting: ' +
          JSON.stringify({ error: snapshot.error, busy: snapshot.busy, round: snapshot.active?.view.round }));
        await delay(35);
      }
    };
    const initialTable = await read();
    assert.equal(initialTable.hearing, false, 'the complete game remains available without an audio plugin');
    const bay = initialTable.games.find(g => g.id === 'whale-bay');
    assert.equal(bay?.renderer, boardAssets[0].path, 'the game table receives the registered child renderer');
    assert.equal(bay.seating.botCount.max, 8);
    const listing = { id: bay.id, title: bay.title, category: bay.category };
    assert.deepEqual(await catalog(), { games: [listing], active: null, history: [], settings: { keepReflection: true },
      access: { games: [], hearing: { providerId:'vision', providerName:'视听理解', available:false } } });
    for (const keepReflection of [null, 'false']) {
      const invalid = await request(api, { op: 'start', gameId: bay.id, keepReflection });
      assert.equal(invalid.status, 400);
    }
    for (const seating of [{inviteWhale:'false'}, {inviteWhale:false, botCount:9}]) {
      const invalid = await request(api, {op:'start',gameId:bay.id,seating});
      assert.equal(invalid.status,400);
    }
    assert.equal((await catalog()).active, null);

    const fixture = { id: 'other-game', title: '另一款测试游戏', category: '回合游戏' };
    const controller = new AbortController();
    const unusedAction = () => { throw Error('opening the catalog must not start a game'); };
    try {
      await app.runtime.services.get('games').value.registerGame(fixture,
        { newGame: unusedAction, view: unusedAction, act: unusedAction, bot: unusedAction }, controller.signal);
      assert.deepEqual((await catalog()).games.sort((a, b) => a.id.localeCompare(b.id)), [fixture, listing]);
    } finally {
      controller.abort();
    }
    await app.runtime.action(child, 'stop');
    assert.equal(app.runtime.records.get('games').status, 'active');
    await wait(snapshot => snapshot.games.length === 0);
    assert.deepEqual((await catalog()).games, []);
    const stopped = await hostStatus();
    assert.equal(stopped.pluginPages.some(page => page.owner === child), false);
    assert.doesNotMatch(renderOwner(stopped, child), /<iframe\b/u);
    assert.equal((await request(gamePath)).status, 404);
    for (const asset of boardAssets) assert.equal((await request(asset.path)).status, 404, asset.path);
    await openTab('games', lobbyPath, 'lobby');
    await app.runtime.action(child, 'start');
    await wait(snapshot => snapshot.games.some(g => g.id === 'whale-bay'));
    await openTab(child, gamePath, 'game');
    await checkBoardAssets();

    await playWithoutWhale({app,gameId:bay.id,post,read,wait});
    const play = async (keepReflection, overrides = {}) => {
      await post({ op: 'start', gameId: 'whale-bay', seating:{inviteWhale:true,botCount:2}, ...overrides });
      let board = (await read()).active;
      assert.deepEqual(board.roles, ['human','whale','bot','bot']);
      assert.equal(board.keepReflection, keepReflection);
      if (keepReflection) await post({ op: 'settings', keepReflection: false });
      assert.equal(board.view.players.length, 4);
      assert.equal(board.view.board.length, 16);
      assert.ok(!Object.hasOwn(board, 'state'), 'the UI must never receive the deterministic dice cursor');
      if (!keepReflection) {
        // Start the match on the real host, select the other tab, switch back,
        // then reload the game page. Only the game page requests the live board.
        for (const [owner, path, entry] of [[child, gamePath, 'game'], ['games', lobbyPath, 'lobby'],
          [child, gamePath, 'game'], [child, gamePath, 'game']]) {
          const framePath = await openTab(owner, path, entry);
          if (entry === 'lobby') {
            const menu = await catalog();
            assert.deepEqual(menu.active, { id: board.id, gameId: board.gameId, finished: false });
            assert.equal(menu.history.filter(match => match.id === board.id).length, 1);
            continue;
          }
          const table = await read('', framePath);
          assert.equal(table.active.id, board.id);
          assert.equal(table.active.finished, false);
          assert.equal(table.active.version, board.version);
          assert.deepEqual(table.active.view, board.view);
          assert.equal(table.history.filter(match => match.id === board.id).length, 1);
        }
      }
      await post({ op: 'chat', id: board.id, text: playerChat });
      await wait(s => !s.busy && s.active.events.some(e => e.text?.includes(whaleChat)));
      for (let turns = 0; !board.finished; turns++) {
        assert.ok(turns < 30, 'the human seat should finish in at most twenty decisions');
        board = (await wait(s => !s.busy && (s.active.finished || s.active.view.current === 0))).active;
        if (board.finished) break;
        const action = board.view.actions[0];
        await post({ op: 'action', id: board.id, version: board.version, action: action.id });
      }
      const done = await wait(s => s.active.finished && !s.busy && (!keepReflection || s.active.reflection));
      const menu = await catalog();
      assert.deepEqual(menu.active, { id: board.id, gameId: board.gameId, finished: true });
      assert.ok(menu.history.some(item => item.id === board.id && item.finished));
      assert.ok(!JSON.stringify(menu).includes(playerChat) && !JSON.stringify(menu).includes(whaleChat),
        'the catalog contains only history summaries');
      const replay = (await read('?id=' + board.id, lobbyPath)).match;
      assert.equal(replay.view.round, 10);
      assert.equal(replay.view.rankings.length, 4);
      assert.ok(done.history.some(item => item.id === board.id));
      assert.ok(replay.events.some(e => e.text?.includes(playerChat)));
      assert.ok(replay.events.some(e => e.text?.includes(whaleChat)));
      if (keepReflection) assert.equal(replay.reflection, reflection);
      else assert.ok(!replay.reflection);
      return board.id;
    };
    const first = await play(false, { keepReflection: false });
    const toolResult = await app.tools.call('games_replay', { id: first, round: 1 }, { id: session, permission: 'full' });
    assert.equal(toolResult.ok, true);
    assert.ok(toolResult.result.moves.some(move => move.seat === 1));
    assert.ok(toolResult.result.events.some(event => event.text === playerChat));
    const otherSession = await app.tools.call('games_replay', { id: first, round: 1 }, { id: 'other-fixture', permission: 'full' });
    assert.ok(otherSession.result.error);
    assert.ok(!JSON.stringify(otherSession).includes(playerChat));
    model.ordinary(true);
    await app.sessions.chat(session, '日常谈话接着聊。', () => {});
    const context = model.lastContext();
    assert.ok(context.includes(priorConversation));
    assert.ok(!context.includes(playerChat));
    assert.ok(!context.includes(whaleChat));
    await app.runtime.action('games', 'reload');
    assert.ok((await read('?id=' + first)).match.finished);
    model.ordinary(false);
    await play(true);
    assert.equal((await catalog()).settings.keepReflection, false);
    await app.runtime.events.drain();
    assert.deepEqual([...model.seen].sort(), ['chat', 'reflection', 'turn']);
    const memory = await app.memoryEngine.state(session);
    const notes = memory.records.filter(row => row.origin?.action === '局后感想');
    assert.ok(notes.length > 1);
    const originalText = notes.map(note => note.text.replace(/^（\d+\/\d+）/u, '')).join('');
    assert.equal(originalText, reflection);
    const saved = JSON.stringify(memory);
    assert.ok(!saved.includes(playerChat));
    assert.ok(!saved.includes(whaleChat));
    await checkGameAccess({app,origin,api,request,catalog,post,wait,session});
});
