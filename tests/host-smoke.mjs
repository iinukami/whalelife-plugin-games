/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixtureInfo } from './fixtures/table-adapter.mjs';
import { checkSharedComposer } from './fixtures/shared-composer.mjs';
import { assertIsolatedRequest, checkSupportedInputMode, contextMarkers } from './fixtures/input-context.mjs';
import { checkExpectedContextReceipts, checkExpectedTaskData, firstTable, receiptParts } from './fixtures/model-table.mjs';
import { checkDecisionWire } from './fixtures/decision-wire.mjs';
import { checkCompactInput } from './fixtures/compact-input.mjs';
import { checkSpeechTurn } from './fixtures/speech-turn.mjs';
import { installParentPackage } from './fixtures/parent-package.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const scratch = resolve(project, '.artifacts', 'tests');
const {priorConversation, priorFact, priorLocalFact, basePersona} = contextMarkers;
const localName = '海盐泡泡';
const otherName = '棉花浪花';
const playerChat = '本局桌聊夹具：记得那家海风书店。';
const whaleChat = '鲸鲸的桌聊夹具：我去下一条街。';
const afterChat = '局后问题夹具：刚才为什么那样选？';
const afterReply = '局后回答夹具：我看中了后面那一步。';
const reflection = '我记得在码头开店的这晚，掷骰时还一起聊起了海风。' +
  '再走一圈我会多看看别人的位置，留个小点数有时比选大点数更有趣。🐳'.repeat(17);

async function installProgram(target) {
  // The test instance receives only program sources, never the user's local
  // archives, configuration, installed plugins or instance credentials.
  for (const name of ['index.ts', 'plugin.yaml', 'src', 'web']) {
    const installed = join(target, name);
    await mkdir(dirname(installed), { recursive: true });
    await cp(join(project, name), installed, { recursive: true });
  }
}

// Install only into the disposable test host. The production package can contain zero games.
async function installFixture(parent) {
  const dir = join(parent, 'sub', fixtureInfo.id);
  await mkdir(dir, { recursive: true });
  await cp(new URL('./fixtures/table-adapter.mjs', import.meta.url), join(dir, 'adapter.mjs'));
  await writeFile(join(dir, 'plugin.yaml'), [
    'id: test-table', 'name: 对局测试夹具', 'version: 1.0.0', 'apiVersion: "1.0.0"',
    'description: Offline protocol fixture', 'depends: [games]', '',
  ].join('\n'));
  await writeFile(join(dir, 'index.ts'), `import {adapter, fixtureInfo} from './adapter.mjs';
export async function apply(ctx) {
  const games = ctx.get('games');
  ctx.provide('test-table-host-capabilities', { taskData:ctx.sessions.transientTaskData === true,
    contextReceipts:typeof ctx.sessions.appendContext === 'function',
    currentPersona:typeof ctx.sessions.currentPersona === 'function' });
  ctx.tools.registerTransient({name:'fixture_local_weather',description:'Read the synthetic local weather.',danger:'safe',
    schema:{type:'object',properties:{},additionalProperties:false},
    run:() => ({content:{forecast:'晴天夹具'},receipt:null})});
  await games.registerGame(fixtureInfo, adapter, ctx.signal);
  const html = await games.getTablePage(fixtureInfo.id);
  ctx.web.page('/plugins/games/test-table/table', (_req, res) => res.end(html),
    {title: fixtureInfo.title, settings: true, navigation: true});
}`);
}

function reply(text = '', toolCalls = []) {
  return { text, toolCalls, usage: { prompt_tokens: 50, completion_tokens: 12 } };
}

function fixtureModel() {
  let counter = 0;
  const seen = new Set();
  const fullModesWithTableChat = new Set();
  let afterGame;
  let postgameReplies = 0;
  let ordinary = true;
  const chat = async request => {
    const messages = request.messages;
    if (ordinary) {
      afterGame = JSON.stringify(messages);
      return reply('收到。');
    }
    const actualPrompt = JSON.stringify(messages);
    for (const marker of [priorConversation, priorFact, priorLocalFact, basePersona]) {
      assert.ok(actualPrompt.includes(marker), 'full game input omitted a seeded host context marker');
    }
    const table = firstTable(request);
    if (!table) {
      return reply('', [{ id: 'mock-game-' + ++counter, name: 'games_table_now', arguments: '{}' }]);
    }
    seen.add(table.mode);
    if (table.game === fixtureInfo.title) {
      assert.deepEqual(table.view.fixturePerspective, {player:table.seats[1].name, mode:table.mode});
      assert.equal(Object.hasOwn(table.view, 'board'), false);
      if (table.events.some(e => e.text === playerChat)) fullModesWithTableChat.add(table.mode);
    }
    if (table.mode === 'postgame') {
      assert.ok(table.events.some(e => e.phase === 'postgame' && e.text === afterChat));
      postgameReplies++;
      return reply(JSON.stringify({say:afterReply}));
    }
    if (table.mode === 'chat') return reply(JSON.stringify({ say: whaleChat }));
    if (table.mode === 'reflection') return reply(JSON.stringify({ reflection }));
    assert.equal(table.mode, 'turn', JSON.stringify(table));
    const action = table.view.actions[0];
    assert.ok(action?.id);
    return reply(JSON.stringify({ action: action.id, say: whaleChat }));
  };
  return { chat, seen, fullModesWithTableChat, ordinary: value => { ordinary = value; }, lastContext: () => afterGame,
    postgameReplies: () => postgameReplies };
}

async function checkPostgame({id, post, wait, read, request, api, model}) {
  const before = (await read('?id=' + id)).match;
  assert.equal((await read()).active.chat.canSendAfterFinish, true);
  assert.equal(before.settlementSeq, before.events.at(-1).seq);
  assert.equal((await request(api, {op:'action', id, version:before.version, action:'advance'})).status,400);
  const priorCalls = model.postgameReplies();
  const command = {op:'chat', id, requestId:'after-the-bell', text:afterChat};
  await post(command);
  await post(command);
  await wait(s => !s.busy && !s.error && s.active.events.some(e => e.phase === 'postgame' && e.text === afterReply));
  assert.equal((await request(api, {...command, text:'修改同一个编号'})).status, 400);
  await post(command);
  await wait(s => !s.busy);
  assert.equal(model.postgameReplies(), priorCalls + 1);
  const replay = (await read('?id=' + id)).match;
  assert.deepEqual(replay.events.filter(e => e.phase === 'postgame').map(e => [e.kind,e.seat,e.text]),
    [['chat',0,afterChat],['chat',1,afterReply]]);
  for (const field of ['id','view','version','moves','settlementSeq','endedAt','reflection','reflectionStatus','contextMode']) {
    assert.deepEqual(replay[field], before[field], 'postgame chat changed ' + field);
  }
  return command;
}

async function checkUnavailableTableMode({app, root, request, api, catalog, read, post, wait}) {
  const {active} = await read();
  assert.ok(active.finished);
  const data = join(root, 'plugins/games/data');
  const gameFile = join(data,'matches',active.id + '.json');
  const settingsFile = join(data,'settings.json');
  // Simulate returning to this host with a table/default saved under a capable host.
  await app.runtime.action('games','stop');
  const saved = JSON.parse(await readFile(gameFile,'utf8'));
  await writeFile(gameFile,JSON.stringify({...saved, inputContextMode:'table'}));
  const settings = JSON.parse(await readFile(settingsFile,'utf8'));
  await writeFile(settingsFile,JSON.stringify({...settings, inputContextMode:'table'}));
  let calls = 0;
  app.llm.chat = async () => { calls++; throw Error('模型输入隔离失败'); };
  await app.runtime.action('games','start');
  assert.equal((await read()).active.inputContextMode,'table');
  assert.equal((await catalog()).settings.inputContextMode,'table');
  await post({op:'settings',contextMode:'summary'});
  assert.equal((await catalog()).settings.inputContextMode,'table');
  const start = {op:'start',gameId:fixtureInfo.id,seating:{inviteWhale:true,botCount:0}};
  assert.equal((await request(api,start)).status,400,'an invited whale needs an isolated host execution');
  assert.equal((await read()).active.id,active.id);
  await post({op:'chat',id:active.id,text:'仅本桌旧局的局后提问',requestId:'scope-guard'});
  const paused = await wait(state => state.active.id === active.id && !state.busy && state.error);
  assert.equal(paused.active.events.at(-1).text,'仅本桌旧局的局后提问');
  assert.equal(paused.active.inputContextMode,'table');
  assert.equal(calls,0,'unavailable isolation never sends a fallback full-context request');
  await post({...start,seating:{inviteWhale:false,botCount:0}});
  const solo = (await read()).active;
  assert.equal(solo.inputContextMode,'table');
  assert.deepEqual(solo.roles,['human']);
  await post({op:'settings',inputContextMode:'full'});
  await app.runtime.action('games','reload');
  assert.equal((await catalog()).settings.inputContextMode,'full');
  assert.equal((await read()).active.inputContextMode,'table','input choice is immutable after opening');
  assert.equal((await read('?id=' + active.id)).match.inputContextMode,'table');
  assert.equal(calls,0);
}

async function checkGameAccess({ app, origin, api, request, catalog, post, wait, read, cookie, oldId, session, prepared }) {
  const lifetime = new AbortController();
  const previousModel = app.llm.chat;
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
      actions: state.finished ? [] : [{id:'finish', label:'完成', forced:true}] }),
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
    assert.equal((await request(api,{...permission(true),gameId:fixtureInfo.id})).status,400);
    const unauthenticated = await fetch(origin + api, {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(permission(true))});
    assert.equal(unauthenticated.status,401);
    let backend = 'auxiliary';
    const hearing = [];
    await app.runtime.load('vision', {id:'vision',name:'视听测试',version:'1.0.0',description:'合成画面'}, ctx => {
      ctx.provide('vision', {
        audiovisualApiVersion:'1.0.0',
        status: () => ({serviceVersion:'1.0.0',mainModelViewing:true,mediaPreparation:true,localVision:{backend}}),
        offerMedia: payload => {
          if (payload.mime === 'audio/wav') {
            assert.deepEqual(payload, {sessionId:session, mime:'audio/wav', base64:'AQID'});
            hearing.push('offer');
            return {mediaRef:'fixture-audio',info:{durationSeconds:2}};
          }
          assert.deepEqual(payload,{sessionId:session,...frame});
          actions.push('offer'); return {mediaRef:'fixture-frame',info:{kind:'image',mime:frame.mime}};
        },
        prepare: media => {
          assert.deepEqual(media,{sessionId:session,mediaRef:'fixture-frame'}); actions.push('prepare');
          return {mediaRef:media.mediaRef,images:[frame]};
        },
        understand: media => {
          assert.deepEqual(media, {sessionId:session, mediaRef:'fixture-audio', visual:false,
            audio:['speech'], fromSeconds:0, toSeconds:2});
          hearing.push('transcribe');
          return {audio:{tasks:[{task:'speech',status:'completed',evidence:{text:afterChat}}]}};
        },
        release: media => {
          if (media.mediaRef === 'fixture-audio') hearing.push('release');
          else { assert.equal(media.mediaRef,'fixture-frame'); actions.push('release'); }
        },
      });
    });
    assert.equal((await request(api,permission(true))).status,400,'incompatible provider mode');
    backend = 'main';
    assert.equal((await capabilities())[0].available,true);
    assert.equal((await request(api,start)).status,400,'available providers still need a per-game grant');
    await post(permission(true));
    assert.equal((await capabilities())[0].granted,true);
    const oldBefore = (await read('?id=' + oldId)).match;
    assert.notEqual((await read()).active.id, oldId);
    assert.equal((await read()).hearing, true);
    const transcribe = id => fetch(origin + '/plugins/games/hearing?id=' + id, {method:'POST',
      headers:{Cookie:cookie, Origin:origin, 'Content-Type':'audio/wav'}, body:Buffer.from([1,2,3])});
    assert.equal((await transcribe('unknown-table')).status, 400);
    const transcript = await transcribe(oldId);
    assert.equal(transcript.status,200);
    assert.deepEqual(await transcript.json(),{text:afterChat});
    assert.deepEqual(hearing,['offer','transcribe','release']);
    assert.deepEqual((await read('?id=' + oldId)).match, oldBefore, 'transcription is a draft until sent');
    const isolated = (await catalog()).inputContext.tableAvailable;
    if (isolated) {
      await post({op:'settings',inputContextMode:'table'});
      const optional = {...declaration,id:'optional-frame-fixture',capabilities:[{id:'visual',required:false}]};
      await service.registerGame(optional,{...adapter, view: state => ({...adapter.view(state),
        actions:state.finished ? [] : [{id:'finish',label:'完成'}]})},lifetime.signal);
      app.llm.chat = async request => {
        assertIsolatedRequest(request,['games_table_now']);
        if (firstTable(request)) return reply('{"action":"finish"}');
        return reply('',[{id:'optional-table',name:'games_table_now',arguments:'{}'}]);
      };
      await post({...start,gameId:optional.id});
      await wait(s => !s.busy && s.active.gameId === optional.id && s.active.finished);
      assert.deepEqual(actions.splice(0),['act'],'another game’s visual grant did not expose this frame');
    }
    let frameRequests = 0;
    let omitRequiredFrame = true;
    app.llm.chat = async request => {
      frameRequests++;
      if (isolated) assertIsolatedRequest(request, ['games_table_now','games_view_frame']);
      const {messages} = request;
      const hasFrame = messages.some(m => Array.isArray(m.content) && m.content.some(p =>
        p.type === 'image_url' && p.image_url.url === 'data:image/png;base64,' + png));
      if (hasFrame) return reply(JSON.stringify({action:'finish'}));
      const table = firstTable(request);
      if (table) assert.equal(table.seat,2);
      if (table && omitRequiredFrame) return reply('{"action":"finish"}');
      const name = table ? 'games_view_frame' : 'games_table_now';
      return reply('',[{id:'test-' + name,name,arguments:'{}'}]);
    };
    await post(start);
    const paused = await wait(s => !s.busy && s.error);
    assert.ok(!paused.active.finished);
    assert.deepEqual(actions, []);
    assert.equal(frameRequests,prepared ? 1 : 2,'a legal-looking answer without required pixels was rejected');
    frameRequests = 0;
    omitRequiredFrame = false;
    await post({op:'retry',id:paused.active.id});
    await wait(s => !s.busy && s.active?.gameId === gameId && s.active.finished);
    assert.deepEqual(actions,['frame','offer','prepare','release','act']);
    assert.equal(frameRequests,prepared ? 2 : 3,'required pixels must be requested and read by the model');
    await app.runtime.action('vision','stop');
    assert.equal((await capabilities())[0].available,false);
    assert.equal((await catalog()).access.hearing.available,false);
    assert.equal((await request(api,start)).status,400);
    lifetime.abort();
    await wait(s => s.games.every(g => g.id !== gameId));
    assert.ok((await capabilities())[0].inactive);
    await post(permission(false));
    assert.equal((await catalog()).access.games.length,0);
    if (isolated) await post({op:'settings',inputContextMode:'full'});
  } finally { app.llm.chat = previousModel; lifetime.abort(); }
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
      assert.equal(match.personaName,undefined);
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
      assert.equal(match.chat.canSendAfterFinish,true);
      await post({op:'chat', id:match.id, requestId:'solo-postgame', text:'我的独桌局后留言'});
      const settled = (await wait(snapshot => !snapshot.busy)).active;
      assert.equal(settled.events.at(-1).phase,'postgame');
      assert.equal(settled.events.at(-1).seat,0);
      assert.equal(calls,0);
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
    if (process.env.WHALELIFE_GAME_PACKAGE) await installParentPackage(root,host);
    else await installProgram(join(root, 'plugins', 'games'));
    await installFixture(join(root, 'plugins', 'games'));
    await mkdir(join(root, 'config'));
    await writeFile(join(root,'fixture.md'),basePersona);
    await writeFile(join(root, 'config', 'config.json'), JSON.stringify({
      log: { level: 'warn' }, web: { host: '127.0.0.1', port: 0 },
      providers: [{ id: 'fixture', base_url: 'http://127.0.0.1:1/v1' }],
      models: [{ id: 'chat', provider: 'fixture', model: 'fixture', type: 'chat', enabled: true, context_window: 96000 }],
      model_bindings: { chat: 'chat' }, personas: {
        tide: { name:otherName, file:'fixture.md', permission:'full' },
        test: { name:localName, file:'fixture.md', permission:'full' },
      },
      channels: { web: { persona: 'test', permission: 'full' } }, memory: { root: 'memory' },
    }));
    app = await boot(root);
    const child = 'games/' + fixtureInfo.id;
    for (const id of ['games', child]) {
      const entry = app.runtime.records.get(id);
      assert.equal(entry?.status, 'active', id + ': ' + entry?.error);
      assert.ok(entry.execution, 'host loaded ' + id + ' into an isolated plugin process');
    }
    assert.equal(app.runtime.services.has('vision'), false);
    const model = fixtureModel();
    const {taskData:prepared,currentPersona,contextReceipts} = app.runtime.records.get(child).local.get('test-table-host-capabilities');
    checkExpectedTaskData(prepared);
    const inviteeName = currentPersona ? localName : null;
    const seatName = inviteeName ?? '本地 AI';
    app.llm.chat = model.chat;
    const session = await app.sessions.current();
    await app.memory.addFact(priorFact);
    await app.memoryEngine.saveLocalFacts(session,priorLocalFact);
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
    const gamePath = '/plugins/games/' + fixtureInfo.id + '/table';
    const api = '/plugins/games/api';
    const catalogPath = '/plugins/games/catalog';
    const catalog = async () => {
      const response = await request(catalogPath, undefined, lobbyPath);
      assert.equal(response.status, 200);
      return response.json();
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
      if (entry === 'game') assert.ok(html.includes('data-game="' + fixtureInfo.id + '"'));
      const isLobby = entry === 'lobby';
      if (isLobby) {
        assert.doesNotMatch(html, /\bid="(?:table|board|chat-form|actions)"|\/plugins\/games\/(?:app\.js|test-table\/)/u,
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
    for (const path of [lobbyPath, lobbyPath + '.js', lobbyPath + '.css', catalogPath, gamePath]) {
      assert.equal((await fetch(origin + path)).status, 401);
    }
    await openTab('games', lobbyPath, 'lobby');
    await openTab(child, gamePath, 'game');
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
    assert.equal(initialTable.inviteeName,inviteeName);
    assert.equal(initialTable.hearing, false, 'the complete game remains available without an audio plugin');
    const game = initialTable.games.find(g => g.id === fixtureInfo.id);
    assert.deepEqual(game.seating, fixtureInfo.seating);
    const listing = { id: game.id, title: game.title, category: game.category };
    const initial = await catalog();
    checkExpectedContextReceipts(contextReceipts);
    assert.equal(initial.contextReceipts,contextReceipts);
    assert.equal(initialTable.contextReceipts,contextReceipts);
    const isolated = initial.inputContext.tableAvailable;
    assert.equal(typeof isolated,'boolean');
    if (process.env.WHALELIFE_EXPECT_TABLE_CONTEXT !== undefined) {
      assert.equal(isolated,process.env.WHALELIFE_EXPECT_TABLE_CONTEXT === 'true','unexpected host isolation capability');
    }
    if (!isolated) assert.ok(initial.inputContext.reason?.trim());
    assert.deepEqual(initialTable.inputContext,initial.inputContext);
    assert.deepEqual(initial, { games: [listing], active: null, history: [], inputContext: initial.inputContext, inviteeName, contextReceipts,
      settings: { keepReflection: true, contextMode: 'summary', inputContextMode:'full' },
      access: { games: [], hearing: { providerId:'vision', providerName:'视听理解', available:false } } });
    for (const inputContextMode of isolated ? [null,'recent'] : [null,'recent','table']) {
      assert.equal((await request(api,{op:'settings',inputContextMode})).status,400);
    }
    assert.equal((await request(api,{op:'start',gameId:game.id,inputContextMode:'full'})).status,400,
      'input defaults belong to the parent lobby');
    await post({op:'settings',contextMode:'off'});
    await post({op:'settings',inputContextMode:'full'});
    await app.runtime.action('games','reload');
    assert.deepEqual((await catalog()).settings,{keepReflection:false,contextMode:'off',inputContextMode:'full'});
    await post({op:'settings',contextMode:'summary'});
    for (const keepReflection of [null, 'false']) {
      const invalid = await request(api, { op: 'start', gameId: game.id, keepReflection });
      assert.equal(invalid.status, 400);
    }
    for (const invalid of [{contextMode:'all'}, {contextMode:null}, {contextMode:'full', keepReflection:false}]) {
      assert.equal((await request(api, {op:'settings', ...invalid})).status, 400);
      assert.equal((await request(api, {op:'start', gameId:game.id, ...invalid})).status, 400);
    }
    for (const seating of [{inviteWhale:'false'}, {inviteWhale:false, botCount:9}]) {
      const invalid = await request(api, {op:'start',gameId:game.id,seating});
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
    await openTab('games', lobbyPath, 'lobby');
    await app.runtime.action(child, 'start');
    await wait(snapshot => snapshot.games.some(g => g.id === fixtureInfo.id));
    await openTab(child, gamePath, 'game');

    await post({op:'settings', contextMode:'full'});
    await playWithoutWhale({app,gameId:game.id,post,read,wait});
    await post({op:'settings', contextMode:'summary'});
    const play = async (keepReflection, overrides = {}) => {
      await post({ op: 'start', gameId: game.id, seating:{inviteWhale:true,botCount:2}, ...overrides });
      let board = (await read()).active;
      assert.deepEqual(board.roles, ['human','whale','bot','bot']);
      assert.equal(board.inputContextMode,'full');
      assert.equal(board.keepReflection, keepReflection);
      if (keepReflection) await post({ op: 'settings', keepReflection: false });
      assert.equal(board.view.players.length, 4);
      assert.equal(board.personaName,seatName);
      assert.deepEqual(board.view.players.map(p => p.name),['测试席1',seatName,'测试席3','测试席4']);
      assert.deepEqual(board.view.board, ['公开盘面步骤0']);
      assert.ok(!Object.hasOwn(board, 'state'), 'the UI must never receive the private adapter state');
      if (!keepReflection) {
        // Start the match on the real host, select the other tab, switch back,
        // then reload the game page. Only the game page requests the live board.
        for (const [owner, path, entry] of [[child, gamePath, 'game'], ['games', lobbyPath, 'lobby'],
          [child, gamePath, 'game'], [child, gamePath, 'game']]) {
          const framePath = await openTab(owner, path, entry);
          if (entry === 'lobby') {
            const menu = await catalog();
            assert.deepEqual(menu.active, { id: board.id, gameId: board.gameId, finished: false, version: board.version });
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
      assert.deepEqual(menu.active, { id: board.id, gameId: board.gameId, finished: true, version: done.active.version });
      assert.ok(menu.history.some(item => item.id === board.id && item.finished));
      assert.ok(!JSON.stringify(menu).includes(playerChat) && !JSON.stringify(menu).includes(whaleChat),
        'the catalog contains only history summaries');
      const replay = (await read('?id=' + board.id, lobbyPath)).match;
      assert.equal(replay.view.round, 2);
      assert.equal(replay.view.rankings.length, 4);
      assert.equal(replay.personaName,seatName);
      assert.ok(replay.moves.every(move => move.view.players[1].name === seatName));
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
    await app.runtime.action('games', 'stop');
    // Recreate the previous release's completed-file shape inside this disposable host.
    const archivePath = join(root, 'plugins/games/data/matches', first + '.json');
    const currentSave = JSON.parse(await readFile(archivePath, 'utf8'));
    const oldFields = ['id','sessionId','gameId','title','startedAt','endedAt','state','view','roles','legacyLocalControl',
      'version','events','moves','contextMode','keepReflection','reflectionStatus','seenChat','finished','personaId'];
    const archivedName = '早期对局里的席位名';
    currentSave.view.players[1].name = archivedName;
    for (const move of currentSave.moves) {
      delete move.actionId;
      move.view.players[1].name = archivedName;
    }
    await writeFile(archivePath, JSON.stringify(Object.fromEntries(oldFields.filter(k => k in currentSave).map(k => [k,currentSave[k]]))));
    await app.runtime.action('games','start');
    model.ordinary(false);
    const oldTable = (await read('?id=' + first)).match;
    assert.equal(oldTable.inputContextMode,'full','pre-setting tables inherit full');
    assert.equal(oldTable.view.players[1].name,archivedName);
    assert.ok(oldTable.moves.every(move => move.view.players[1].name === archivedName));
    const postgameApi = {post, wait, read, request, api, model};
    const delivered = await checkPostgame({...postgameApi, id:first});
    await checkSharedComposer(await (await request(gamePath)).text(),
      await (await request('/plugins/games/app.js')).text(), await read());
    const priorCalls = model.postgameReplies();
    await app.runtime.action('games','reload');
    await post(delivered);
    await wait(s => !s.busy);
    assert.equal(model.postgameReplies(),priorCalls);
    const summary = await play(true);
    await checkPostgame({...postgameApi, id:summary});
    const summaryState = (await read('?id=' + summary)).match;
    assert.equal(summaryState.contextReturnPending === true,!contextReceipts);
    assert.equal(summaryState.summaryInHistory === true,contextReceipts);
    const conversation = (await app.memory.readSession(session)).filter(row => row.type === 'message');
    assert.ok(conversation.every(row => !row.text?.includes(reflection)));
    const replaySummary = (id,round) => app.tools.call('games_replay',{id:summary,round},{id,permission:'full'});
    const rememberedRound = await replaySummary(session,1);
    assert.equal(rememberedRound.result.id,summary);
    assert.equal(rememberedRound.result.round,1);
    assert.ok(rememberedRound.result.moves.length);
    assert.ok(rememberedRound.result.moves.every(move => move.round === 1));
    assert.ok((await replaySummary(session,100)).result.error);
    assert.ok((await replaySummary('other-fixture',1)).result.error);
    assert.equal((await catalog()).settings.keepReflection, false);
    await app.runtime.events.drain();
    assert.deepEqual([...model.seen].sort(), ['chat', 'postgame', 'reflection', 'turn']);
    assert.deepEqual([...model.fullModesWithTableChat].sort(), ['chat','postgame','reflection','turn']);
    const memory = await app.memoryEngine.state(session);
    const notes = memory.records.filter(row => row.origin?.action === '局后感想');
    assert.equal(notes.length,0,'a receipt must not also create a retrievable experience');
    const saved = JSON.stringify(memory);
    assert.ok(!saved.includes(playerChat));
    assert.ok(!saved.includes(whaleChat));
    assert.ok(!saved.includes(afterChat) && !saved.includes(afterReply));

    // Recreate a completed pre-upgrade summary: its episode exists but ordinary history has no copy.
    const matches = join(root,'plugins/games/data/matches');
    const oldSummary = JSON.parse(await readFile(join(matches,summary + '.json'),'utf8'));
    oldSummary.id = randomUUID();
    oldSummary.startedAt = '2025-01-01T08:00:00.000Z';
    oldSummary.endedAt = '2025-01-01T09:00:00.000Z';
    oldSummary.reflection = '旧桌感想：还记得朋友一直陪我等船。';
    delete oldSummary.summaryInHistory;
    delete oldSummary.contextReturnPending;
    await app.memoryEngine.experience(session,'games',{event_id:'game-' + oldSummary.id + '-1',outcome:'succeeded',
      text:oldSummary.reflection,occurred_at:oldSummary.endedAt,origin:{plugin:'games',platform:'游戏平台',action:'局后感想'}});
    await app.runtime.action('games','stop');
    await writeFile(join(matches,oldSummary.id + '.json'),JSON.stringify(oldSummary));
    await app.runtime.action('games','start');
    const restore = {op:'returnSummary',id:oldSummary.id};
    if (contextReceipts) {
      await Promise.all([post(restore),post(restore)]);
      await post(restore);
      assert.equal((await read('?id=' + oldSummary.id)).match.summaryInHistory,true);
    } else {
      assert.equal((await request(api,restore)).status,400);
      assert.ok(!(await read('?id=' + oldSummary.id)).match.summaryInHistory);
    }
    assert.equal((await app.memoryEngine.state(session)).records.filter(row => row.text === oldSummary.reflection).length,1);
    // Use the installed parent HTTP routes. Observe the prompt sent by the host on an
    // unrelated ordinary chat, without invoking the replay tool or searching episodes.
    const startMarker = '桌聊首条-白云电台';
    const endMarker = '桌聊末条-晚风合影';
    const other = await app.sessions.create('另一张桌的会话');
    const fullTexts = [];
    app.llm.chat = async request => {
      const latest = request.messages.at(-1);
      if (latest.role === 'tool' || firstTable(request) || String(latest.content).includes('这是游戏平台发起的一次临时任务')) {
        return model.chat(request);
      }
      fullTexts.push(request.messages);
      return reply('收到。');
    };
    await post({op:'settings', contextMode:'full'});
    await post({op:'start', gameId:game.id, seating:{inviteWhale:true, botCount:0}});
    const fullId = (await read()).active.id;
    await post({op:'chat', id:fullId, text:startMarker});
    await wait(s => !s.busy && s.active.events.some(e => e.text === whaleChat));
    // The chat text alone exceeds one host receipt part, even counting Unicode code points.
    const longChats = Array.from({length:25}, (_, i) => '夹具长消息' + i + ' ' + '记录🐳'.repeat(450));
    for (const text of longChats) {
      await post({op:'chat', id:fullId, text});
      await wait(s => !s.busy);
    }
    async function advanceRound() {
      const before = (await read()).active;
      await post({op:'action', id:fullId, version:before.version, action:before.view.actions[0].id});
      return wait(s => !s.busy && (s.active.finished || s.active.view.current === 0));
    }
    await advanceRound();
    await post({op:'chat', id:fullId, text:endMarker});
    await wait(s => !s.busy);
    await post({op:'settings', contextMode:'off'});
    const full = (await advanceRound()).active;
    assert.equal(full.contextMode, 'full');
    assert.equal(full.reflectionStatus, 'saved');
    assert.equal(full.contextReturnPending === true,!contextReceipts);
    assert.equal(fullTexts.length,0,'writing the full table must not open a model turn');
    const archive = (await read('?id=' + fullId)).match;
    assert.equal(archive.moves.length, 5);
    await checkPostgame({...postgameApi, id:fullId});
    await app.runtime.action('games','reload');
    const {settings,memberships} = await app.memoryEngine.state(session);
    await app.memoryEngine.settings(session,{...settings,enabled:false,recall_tokens:0},memberships);
    await app.sessions.chat(session, '接着聊今天的安排吧。', () => {});
    const nextContext = fullTexts.at(-1).map(message => typeof message.content === 'string'
      ? message.content : JSON.stringify(message.content)).join('\n');
    const parts = receiptParts(fullTexts.at(-1)).filter(part => part.origin.action === '完整对局');
    if (contextReceipts) {
      assert.ok(parts.length > 1);
      for (const [index,part] of parts.entries()) {
        assert.equal(part.part_index,index);
        assert.equal(part.part_count,parts.length);
        assert.deepEqual(part.author,{type:'plugin',id:'games'});
      }
      const text = parts.map(part => part.text.slice(part.text.indexOf('\n')+1)).join('');
      for (const line of longChats) assert.ok(text.includes(line),'a long chat was corrupted at a receipt part boundary');
    } else assert.equal(parts.length,0);
    assert.equal(nextContext.split(reflection).length-1,contextReceipts ? 1 : 0);
    assert.equal(nextContext.split(oldSummary.reflection).length-1,contextReceipts ? 1 : 0);
    for (const marker of [startMarker, endMarker, whaleChat, ...archive.moves.map(move => move.view.board[0]),
      ...archive.events.filter(e => e.kind === 'action').map(e => e.text)]) {
      assert.equal(nextContext.includes(marker),contextReceipts,'incorrect ordinary visibility for: ' + marker);
    }
    for (let i = 0; i < longChats.length; i++) assert.equal(nextContext.includes('夹具长消息' + i + ' '),contextReceipts);
    if (contextReceipts) assert.ok(nextContext.indexOf(startMarker) < nextContext.indexOf(endMarker));
    const messages = (await app.memory.readSession(session)).filter(row => row.type === 'message');
    for (const row of messages) assert.ok(![startMarker,endMarker,reflection,oldSummary.reflection].some(text => row.text?.includes(text)));
    assert.ok(!nextContext.includes('仅适配器可见的夹具种子'));
    assert.ok(!nextContext.includes('没有邀请鲸鲸的桌聊'));
    assert.ok(!nextContext.includes(afterChat) && !nextContext.includes(afterReply));
    await app.sessions.chat(other, '接着聊今天的安排吧。', () => {});
    const otherContext = JSON.stringify(fullTexts.at(-1));
    assert.ok(!otherContext.includes(startMarker) && !otherContext.includes(endMarker));
    assert.ok(!otherContext.includes(reflection));
    if (isolated) await checkSupportedInputMode({app,catalog,read,post,wait,session,oldId:first,game,seatName,reply,contextReceipts,priorReceipt:startMarker});
    await checkGameAccess({app,origin,api,request,catalog,post,wait,session,read,cookie,oldId:first,prepared});
    // These capacity and tool-scope probes need their original seeded conversation and
    // a fresh model budget, independent of the long full-game transcript just tested.
    const decisionSession = await app.sessions.current({create:true});
    try {
      await app.memoryEngine.saveLocalFacts(decisionSession,priorLocalFact);
      await app.sessions.chat(decisionSession,priorConversation,() => {});
      await checkDecisionWire({app,post,read,wait,isolated,prepared,reply,firstTable,session:decisionSession,t});
      await checkCompactInput({app,post,read,wait,isolated,reply});
      await checkSpeechTurn({app,post,read,wait,session:decisionSession,isolated,prepared,seatName,reply,contextReceipts});
      if (!isolated) await checkUnavailableTableMode({app,root,request,api,catalog,read,post,wait});
    } finally { await app.sessions.current({id:session}); }
    if (currentPersona) {
      app.config.channels.web.persona = 'tide';
      assert.equal((await read()).inviteeName,otherName);
      assert.equal((await catalog()).inviteeName,otherName);
      assert.equal((await read('?id=' + summary)).match.view.players[1].name,localName);
      await post({op:'start',gameId:game.id,contextMode:'off',seating:{inviteWhale:true,botCount:0}});
      const otherTable = (await read()).active;
      assert.equal(otherTable.personaName,otherName);
      assert.equal(otherTable.view.players[1].name,otherName);
      app.config.channels.web.persona = 'test';
      const current = await read();
      assert.equal(current.inviteeName,localName);
      assert.equal(current.active.view.players[1].name,otherName);
    }
});
