/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkExpectedContextReceipts, checkExpectedTaskData, firstTable, receiptParts } from './fixtures/model-table.mjs';
import { checkInvitedPersona, invitedMarker, observerMarker } from './fixtures/persona-route.mjs';
import { installParentPackage } from './fixtures/parent-package.mjs';

const scratch = resolve(fileURLToPath(new URL('../.artifacts/tests/', import.meta.url)));
const daily = '试验日常标记-冬青茶';
const otherDaily = '另一会话标记-茉莉冰';
const privateMarkers = ['棋盘棋子标记-雪樱', '玩家桌聊标记-雪靴', '鲸鲸桌聊标记-雪景'];
const reflection = '我记得那天我们赢得了一枚萤石徽章，收桌时觉得很开心。';

function assertPrivate(text) {
  for (const marker of privateMarkers) assert.ok(!text.includes(marker), 'unexpected private table data');
}

// Expose only the production bridge and public memory APIs, under the same isolated plugin identity.
// The node test drives the production table scheduler directly to observe paused and resumed turns.
const probe = `import { createWhale } from './src/whale.mjs';
import { createSummaryWriter } from './src/context.mjs';
export function apply(ctx) {
  const whale = createWhale(ctx);
  ctx.provide('retention-probe', {
    taskData: ctx.sessions.transientTaskData === true,
    contextReceipts: typeof ctx.sessions.appendContext === 'function',
    invitedPersona: () => whale.invitedPersona(),
    decide: input => whale.decide(input),
    writeSummary: createSummaryWriter(ctx),
    recall: (id, query) => ctx.memory.search(id, query),
  });
}`;

function modelResponse(text, toolCalls = []) {
  return { text, toolCalls, usage: { prompt_tokens: 30, completion_tokens: 10 } };
}

test('offline host isolates game turns and carries an opted-in reflection into an unrelated QQ follow-up in the opening session',
  { timeout: 60_000 }, async t => {
    assert.ok(process.env.WHALELIFE_HOST, 'Set WHALELIFE_HOST to a host source checkout and use Node 24.');
    const host = pathToFileURL(resolve(process.env.WHALELIFE_HOST, 'core/index.ts'));
    const { boot } = await import(host);
    await mkdir(scratch, { recursive: true });
    assert.equal(resolve(await realpath(scratch)), scratch);
    const root = await mkdtemp(join(scratch, 'whale-game-retention-'));
    const stop = new AbortController();
    let app;
    t.after(async () => {
      stop.abort();
      try { await app?.close(); }
      finally {
        assert.equal(dirname(resolve(root)), scratch);
        assert.equal(resolve(await realpath(root)), resolve(root));
        assert.equal((await lstat(root)).isSymbolicLink(), false);
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    });
    const plugin = join(root, 'plugins/games');
    if (process.env.WHALELIFE_GAME_PACKAGE) await installParentPackage(root,host);
    else await cp(new URL('../src/', import.meta.url), join(plugin,'src'), {recursive:true});
    const {Archive} = await import(pathToFileURL(join(plugin,'src/archive.mjs')));
    const {Tables} = await import(pathToFileURL(join(plugin,'src/table.mjs')));
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'invited.md'), invitedMarker);
    await writeFile(join(root, 'observer.md'), observerMarker);
    await writeFile(join(plugin, 'index.ts'), probe);
    await writeFile(join(plugin, 'plugin.yaml'), 'id: games\nname: Retention probe\nversion: 1.0.0\ndescription: Offline contract fixture\napiVersion: "1"\n');
    await writeFile(join(root, 'config/config.json'), JSON.stringify({
      log: { level: 'error' }, web: { host: '127.0.0.1', port: 0 },
      providers: [{ id: 'fixture', base_url: 'http://127.0.0.1:1/v1' }],
      models: [{ id: 'chat', provider: 'fixture', model: 'test', type: 'chat', enabled: true, context_window: 64000 }],
      model_bindings: { chat: 'chat' }, personas: {
        observer: { name: '旁观夹具', file: 'observer.md', permission: 'off' },
        local: { name: '鲸鲸', file: 'invited.md', permission: 'ask' },
      },
      channels: { web: { persona: 'local', permission: 'ask' } }, memory: { root: 'memory' },
    }));
    app = await boot(root);
    const api = app.runtime.services.get('retention-probe').value;
    const prepared = api.taskData;
    checkExpectedTaskData(prepared);
    const contextReceipts = api.contextReceipts;
    checkExpectedContextReceipts(contextReceipts);
    const session = await app.sessions.current();
    const other = await app.sessions.create('未参赛会话');
    const archive = new Archive(join(plugin, 'data'));
    await archive.open();
    let modelCalls = 0, saves = 0;
    const conversation = async () => (await app.memory.readSession(session,100)).filter(row =>
      row.type === 'message' && (row.role === 'user' || row.role === 'assistant'));
    async function writeSummary(match) {
      const before = await conversation();
      const calls = modelCalls;
      const result = await api.writeSummary(match);
      assert.equal(modelCalls,calls,'saving must not call a model');
      assert.deepEqual(await conversation(),before,'saving must not append any user or assistant message');
      saves++;
      return result;
    }
    const tables = new Tables(archive, { decide: input => api.decide(input), invitedPersona: () => api.invitedPersona() },
      writeSummary, stop.signal);
    tables.registerGame({ id: 'retention', title: '记忆测试局' }, {
      newGame: () => 0,
      act: state => ({ state: state + 1, events: [] }),
      bot: () => { throw Error('test fixture has no bot turn'); },
      view: state => ({ current: state, finished: state === 2, round: 1, rounds: 1, players:[{name:'玩家'},{name:'鲸鲸'}],
        board: [privateMarkers[0]], actions: [{ id: 'step', label: '走一步' }] }),
    }, stop.signal);

    let ordinary = true, failure = '', lastOrdinary = '', lastReceipts = [], reflections = 0, genuineReads = 0;
    app.llm.chat = async request => {
      modelCalls++;
      const messages = JSON.stringify(request.messages);
      if (ordinary) {
        lastReceipts = receiptParts(request.messages);
        lastOrdinary = request.messages.map(message => typeof message.content === 'string'
          ? message.content : JSON.stringify(message.content)).join('\n');
        return modelResponse('日常回复。');
      }
      assert.ok(messages.includes(daily));
      assert.ok(!messages.includes(otherDaily));
      const table = firstTable(request);
      if (!table) {
        assertPrivate(messages);
        if (failure === 'skip-tool') return modelResponse('{}');
        return modelResponse('', [{ id: 'read-table', name: 'games_table_now', arguments: '{}' }]);
      }
      assert.ok(JSON.stringify(table).includes(privateMarkers[0]));
      assert.ok(table.events.some(event => event.text === privateMarkers[1]));
      genuineReads++;
      if (failure === 'bad-json') return modelResponse(privateMarkers[2]);
      if (table.mode === 'chat') return modelResponse(JSON.stringify({ say: privateMarkers[2] }));
      if (table.mode === 'turn') return modelResponse('{"action":"step"}');
      assert.equal(table.mode, 'reflection');
      reflections++;
      return modelResponse(JSON.stringify({ reflection }));
    };
    await app.sessions.chat(session, daily, () => {});
    await app.sessions.chat(other, otherDaily, () => {});
    ordinary = false;

    async function play(keepReflection) {
      const id = await tables.start(session, 'retention', keepReflection, {inviteWhale:true});
      if (!keepReflection) failure = prepared ? 'bad-json' : 'skip-tool';
      await tables.human(session, { id, op: 'chat', text: privateMarkers[1] });
      await tables.jobs.get(id);
      if (!keepReflection) {
        if (!prepared) {
          assert.match((await tables.status(session)).error, /未读取/);
          assert.equal(genuineReads, 0);
          failure = 'bad-json';
          await tables.human(session, { id, op: 'retry' });
          await tables.jobs.get(id);
        }
        assert.match((await tables.status(session)).error, /JSON/);
        failure = '';
        await tables.human(session, { id, op: 'retry' });
        await tables.jobs.get(id);
      }
      let view = await tables.replay(session, id);
      assert.equal(view.events.filter(e => e.seat === 1 && e.text === privateMarkers[2]).length, 1);
      assert.equal((await archive.read(session,id)).personaId,'local','the first valid response pins the real host persona');
      await tables.human(session, { id, op: 'action', version: view.version, action: 'step' });
      await tables.jobs.get(id);
      view = await tables.replay(session, id);
      assert.equal(view.finished, true);
      assert.equal(view.reflectionStatus, keepReflection ? 'saved' : 'off');
      assert.equal(view.reflection, keepReflection ? reflection : undefined);
      await app.runtime.events.drain();
      return id;
    }

    const offId = await play(false);
    assert.equal(reflections, 0);
    assert.equal(saves,0,'off mode must not call the receipt writer');
    ordinary = true;
    await app.sessions.chat(session, '继续我们日常的话题。', () => {});
    assert.ok(lastOrdinary.includes(daily));
    assertPrivate(lastOrdinary);
    assertPrivate(JSON.stringify(await app.memory.readSession(session)));
    if (prepared) {
      const history = await app.memory.readSession(session);
      assert.ok(!history.some(row => row.role === 'assistant' && row.text === '{"action":"step"}'),
        'a no-tool technical decision appeared in ordinary chat history');
    }
    assertPrivate(JSON.stringify(await app.memoryEngine.state(session)));
    assert.ok(!(await api.recall(session, '萤石徽章')).items.some(item => item.text.includes('萤石徽章')));
    ordinary = false;
    const gameId = await play(true);
    assert.equal(reflections, 1);
    assert.equal(saves,1);
    const summary = await tables.replay(session,gameId);
    assert.equal(summary.summaryInHistory === true,contextReceipts);
    assert.equal(summary.contextReturnPending === true,!contextReceipts);
    const notes = (await app.memoryEngine.state(session)).records.filter(row =>
      row.kind === 'experience' && row.origin?.plugin === 'games' && row.text?.includes(reflection));
    assert.equal(notes.length,0);
    assert.ok(!(await api.recall(other, '萤石徽章')).items.some(item => item.text === reflection));
    // Recover from a shutdown after the host wrote the summary but before the table saved its receipt.
    const pending = await archive.read(session, gameId);
    pending.reflectionStatus = 'writing';
    delete pending.summaryInHistory;
    delete pending.contextReturnPending;
    await archive.save(pending);
    await tables.human(session, {id:gameId, op:'retry'});
    await tables.jobs.get(gameId);
    const resumed = await tables.replay(session,gameId);
    assert.equal(resumed.reflectionStatus,'saved');
    assert.equal(resumed.summaryInHistory === true,contextReceipts);
    assert.equal(resumed.contextReturnPending === true,!contextReceipts);
    assert.equal(reflections,1,'retry must reuse the archived reflection');
    assert.equal(saves,2,'the retry crossed the real host writer twice');
    assert.ok((await conversation()).every(row => !row.text?.includes(reflection)));

    ordinary = true;
    const deliveries = [];
    const qq = app.channels.register({id:'qq', name:'QQ', account:'fixture', persona:'local',
      async send(message) { deliveries.push(message.sessionId); }}, 'qq');
    t.after(() => qq.dispose());
    for (const [peer,id] of [['participant',session], ['observer',other]]) {
      await qq.bind(peer,id);
      const {settings,memberships} = await app.memoryEngine.state(id);
      await app.memoryEngine.settings(id, {...settings,enabled:false,recall_tokens:0}, memberships);
    }
    const followUp = '那你呢？';
    const receive = peer => qq.receive({peer, sender:peer, messageId:'follow-up', text:followUp});
    const received = await receive('participant');
    assert.equal(received.status,'sent',received.error);
    assert.equal(received.sessionId,session);
    assert.ok(lastOrdinary.includes(followUp));
    assert.equal(lastOrdinary.split(reflection).length-1,contextReceipts ? 1 : 0,
      'only a capable host returns one complete reflection to the first QQ prompt without recall');
    assert.ok(!lastOrdinary.includes(offId),'QQ did not receive a record for the table that opted out');
    const replayPath = 'plugins/games/data/matches/' + gameId + '.json';
    const replayCall = 'games_replay(' + JSON.stringify({id:gameId,round:1}) + ')';
    assert.equal(lastReceipts.length,contextReceipts ? 1 : 0);
    if (contextReceipts) {
      assert.deepEqual(lastReceipts[0].author,{type:'persona',id:'local',name:'鲸鲸'});
      assert.equal(lastReceipts[0].origin.plugin,'games');
      assert.ok(lastReceipts[0].text.includes(reflection));
    }
    for (const marker of [replayPath, '记忆测试局', '终局回合：1', replayCall]) {
      assert.equal(lastReceipts.some(part => part.text.includes(marker)),contextReceipts,'incorrect QQ receipt for ' + marker);
    }
    const savedGame = JSON.parse(await readFile(join(root,replayPath), 'utf8'));
    assert.equal(savedGame.id,gameId);
    assert.ok(savedGame.moves.some(move => move.round === 1 && move.actionId === 'step'));
    assertPrivate(lastOrdinary);
    assert.equal((await receive('observer')).status,'sent');
    assert.deepEqual(deliveries,[session,other]);
    assert.ok(lastOrdinary.includes(otherDaily));
    assert.ok(!lastOrdinary.includes(daily));
    assert.ok(!lastOrdinary.includes(reflection));
    if (contextReceipts) {
      const {policy} = await app.sessions.contextStatus(session);
      await app.sessions.updateContext(session,{...policy,history_scope:'persona'});
      const otherPersona = app.channels.register({id:'qq',name:'QQ',account:'guest',persona:'observer',
        async send() {}},'qq');
      t.after(() => otherPersona.dispose());
      await otherPersona.bind('participant',session);
      const received = await otherPersona.receive({peer:'participant',sender:'participant',messageId:'other-persona',text:followUp});
      assert.equal(received.status,'sent',received.error);
      assert.ok(lastOrdinary.includes(observerMarker));
      assert.ok(!lastOrdinary.includes(reflection) && !lastOrdinary.includes(replayPath),
        'the persona-scoped history revealed another participant’s receipt');
      await app.sessions.updateContext(session,policy);
    }
    await checkInvitedPersona({app, api, archive, tables, signal:stop.signal, prepared, reply:modelResponse, t});
    assertPrivate(lastOrdinary);
  });
