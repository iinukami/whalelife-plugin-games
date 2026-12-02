/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Archive } from '../src/archive.mjs';
import { GameAccess } from '../src/access.mjs';
import { Tables } from '../src/table.mjs';
import { fullContextMessages } from '../src/context.mjs';
import { transcribe } from '../src/plugin.mjs';
import { adapter, fixtureInfo } from './fixtures/table-adapter.mjs';

async function fixture(t, writeFullContext) {
  const scratch = resolve(fileURLToPath(new URL('../.artifacts/tests/', import.meta.url)));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'table-'));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), scratch);
    await rm(dir, { recursive: true, force: true });
  });
  const archive = new Archive(dir);
  await archive.open();
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  let fail = false;
  const replies = [];
  const tables = new Tables(archive, {
    async decide(input) {
      replies.push(input);
      if (fail) throw Error('模型暂时无法连接');
      return input.mode === 'turn' ? { action: input.match.view.actions[0].id } : {};
    },
  }, () => assert.fail('关闭感想不应写入记忆'), lifetime.signal, undefined, writeFullContext);
  tables.registerGame(fixtureInfo, adapter, lifetime.signal);
  const id = await tables.start('session-a', fixtureInfo.id, false, {inviteWhale:true});
  const read = () => archive.read('session-a', id);
  const settle = async () => { while (tables.jobs.has(id)) await tables.jobs.get(id); };
  return { archive, tables, replies, id, read, settle, setFail: v => { fail = v; } };
}

test('new tables inherit the last saved reflection choice and existing tables retain theirs', async t => {
  const f = await fixture(t);
  const opened = async () => {
    const archive = new Archive(f.archive.path);
    await archive.open();
    return archive;
  };
  assert.equal(f.archive.settings.contextMode, 'summary');
  for (const [previous, expected] of [[{}, 'summary'], [{keepReflection:true}, 'summary'], [{keepReflection:false}, 'off']]) {
    await writeFile(join(f.archive.path, 'settings.json'), JSON.stringify(previous));
    assert.equal((await opened()).settings.contextMode, expected);
  }
  const update = f.tables.serialize(() => f.archive.configure(false));
  const start = f.tables.start('session-b', fixtureInfo.id, undefined, {inviteWhale:true});
  const [, id] = await Promise.all([update, start]);
  const restored = await opened();
  assert.equal(restored.settings.keepReflection, false);
  assert.equal(restored.settings.contextMode, 'off');
  assert.equal((await restored.read('session-b', id)).keepReflection, false);
  await f.archive.configure('full');
  assert.equal((await opened()).settings.contextMode, 'full');
  const invited = await f.tables.start('session-c', fixtureInfo.id, undefined, {inviteWhale:true});
  const alone = await f.tables.start('session-d', fixtureInfo.id);
  await f.archive.configure('summary');
  assert.equal((await f.tables.replay('session-c', invited)).contextMode, 'full', 'existing games keep their chosen mode');
  assert.equal((await f.tables.replay('session-d', alone)).contextMode, 'off');
  const old = await f.read();
  delete old.contextMode;
  for (const [keepReflection, mode] of [[false, 'off'], [true, 'summary']]) {
    await f.archive.save({ ...old, keepReflection });
    assert.equal((await f.tables.replay('session-a', f.id)).contextMode, mode);
  }
});

test('input scope and retention are independent and stay pinned to each table across reload', async t => {
  const f = await fixture(t);
  assert.equal((await f.read()).inputContextMode, 'full');
  f.tables.whale.tableContextAvailable = true;
  await f.tables.serialize(() => f.archive.configure(undefined, f.tables.requireInputMode('table')));
  await f.tables.serialize(() => f.archive.configure('off'));
  const id = await f.tables.start('invited', fixtureInfo.id, undefined, {inviteWhale:true});
  await f.tables.serialize(() => f.archive.configure('full', 'full'));
  const restored = new Archive(f.archive.path);
  await restored.open();
  assert.deepEqual(restored.settings, {contextMode:'full', keepReflection:true, inputContextMode:'full'});
  const saved = await restored.read('invited', id);
  assert.equal(saved.inputContextMode, 'table');
  assert.equal(saved.contextMode, 'off');
  await f.archive.configure(undefined, 'table');
  await restored.open();
  assert.deepEqual(restored.settings, {contextMode:'full', keepReflection:true, inputContextMode:'table'});
  const old = await f.read();
  delete old.inputContextMode;
  await f.archive.save(old);
  assert.equal((await restored.read('session-a', f.id)).inputContextMode, 'full');
  f.tables.whale.tableContextAvailable = false;
  await assert.rejects(f.tables.start('other',fixtureInfo.id,undefined,{inviteWhale:true}), /仅本桌/);
  assert.equal(f.archive.history('other').length, 0);
  assert.throws(() => f.tables.requireInputMode('bad'), /全量或仅本桌/);
  const solo = await f.tables.start('solo', fixtureInfo.id);
  assert.equal((await restored.read('invited', id)).inputContextMode, 'table');
  assert.equal((await f.archive.read('solo', solo)).inputContextMode, 'table');
});

test('incomplete full-context writes can resume after reload or be stopped to open a new table', async t => {
  const attempts = [];
  const f = await fixture(t, async match => { attempts.push(match.id); throw Error('模拟写入中断'); });
  async function finish(session) {
    const id = await f.tables.start(session, fixtureInfo.id, 'full', {inviteWhale:true, botCount:0});
    for (let i = 0; i < 2; i++) {
      const { version } = await f.tables.replay(session, id);
      await f.tables.human(session, {op:'action', id, version, action:'advance'});
      await f.tables.jobs.get(id);
    }
    const status = await f.tables.status(session);
    assert.equal(status.active.finished, true);
    assert.equal(status.active.reflectionStatus, 'writing');
    assert.match(status.error, /模拟写入中断/);
    await assert.rejects(f.tables.start(session, fixtureInfo.id), /请先完成/);
    return id;
  }
  const resumed = await finish('resumed');
  const stopped = await finish('stopped');
  await f.tables.human('resumed', {op:'chat', id:resumed, requestId:'failed-settlement', text:'还能在桌边聊吗？'});
  await f.tables.jobs.get(resumed);
  const paused = await f.tables.replay('resumed', resumed);
  assert.equal(paused.reflectionStatus, 'writing');
  assert.equal(paused.events.at(-1).phase, 'postgame');
  assert.equal(f.replies.at(-1).mode, 'postgame');
  assert.deepEqual(attempts, [resumed, stopped], 'chat must not retry the interrupted settlement');
  await f.tables.human('stopped', {op:'skipReflection', id:stopped});
  await f.tables.jobs.get(stopped);
  const skipped = await f.tables.replay('stopped', stopped);
  assert.equal(skipped.reflectionStatus, 'stopped');
  assert.equal(skipped.contextMode, 'full');
  assert.equal(skipped.moves.length, 5);
  await f.tables.start('stopped', fixtureInfo.id, 'off', {inviteWhale:false});
  await f.tables.human('stopped', {op:'chat', id:stopped, requestId:'quiet-reply', text:'这盘先聊到这里。'});
  await f.tables.jobs.get(stopped);
  const quiet = await f.tables.replay('stopped', stopped);
  assert.equal(quiet.reflectionStatus, 'stopped');
  assert.equal(quiet.events.length, skipped.events.length + 1);
  assert.equal(quiet.events.at(-1).phase, 'postgame');
  assert.equal(f.replies.at(-1).mode, 'postgame');
  assert.deepEqual(attempts, [resumed, stopped]);

  const reopened = new Archive(f.archive.path);
  await reopened.open();
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const unavailable = () => assert.fail('retrying the write must never run the game or generate a reflection');
  const restored = new Tables(reopened, {decide:unavailable}, unavailable, lifetime.signal, undefined,
    async match => { attempts.push(match.id); });
  await restored.human('resumed', {op:'retry', id:resumed});
  await restored.jobs.get(resumed);
  assert.equal((await restored.replay('resumed', resumed)).reflectionStatus, 'saved');
  assert.deepEqual(attempts, [resumed, stopped, resumed]);
});

test('a saved table from before seat roles keeps the original invited whale and can resume', async t => {
  const f = await fixture(t);
  const saved = await f.read();
  delete saved.roles;
  delete saved.seating;
  for (const player of saved.state.players) delete player.role;
  saved.state.current = 1;
  saved.view = adapter.view(saved.state);
  for (const player of saved.view.players) delete player.role;
  for (const move of saved.moves) for (const player of move.view.players) delete player.role;
  await f.archive.save(saved);
  assert.deepEqual((await f.tables.status('session-a')).active.roles, ['human','whale','bot','bot']);
  await f.tables.human('session-a', {op:'retry',id:f.id});
  await f.settle();
  assert.ok(f.replies.some(call => call.mode === 'turn'));
  const replay = await f.tables.replay('session-a', f.id);
  assert.deepEqual(replay.roles, ['human','whale','bot','bot']);
  assert.equal(replay.view.current,0);
  assert.ok(replay.moves.some(move => move.seat === 1));
});

test('a delayed postgame reply stays at its original table after the next game starts', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 2; i++) {
    const {version} = await f.read();
    await f.tables.human('session-a', {op:'action', id:f.id, version, action:'advance'});
    await f.settle();
  }
  const atFinish = await f.tables.replay('session-a', f.id);
  assert.equal(atFinish.finished,true);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  let calls = 0;
  f.tables.whale.decide = async ({mode, match}) => {
    assert.equal(mode, 'postgame');
    assert.equal(match.id, f.id);
    entered.resolve();
    calls++;
    await release.promise;
    return {say:'原桌答复'};
  };
  const command = {op:'chat', id:f.id, requestId:'same-old-table', text:'旧桌问题'};
  await f.tables.human('session-a', command);
  await Promise.race([entered.promise, f.tables.jobs.get(f.id).then(() => assert.fail('missing postgame task'))]);
  let next;
  try {
    next = await f.tables.start('session-a', fixtureInfo.id, 'off');
    await f.tables.human('session-a', command);
    await assert.rejects(f.tables.human('session-b', command));
  } finally { release.resolve(); }
  await f.settle();
  const original = await f.tables.replay('session-a', f.id);
  assert.deepEqual(original.events.slice(atFinish.events.length).map(e => [e.phase,e.seat,e.text]),
    [['postgame',0,'旧桌问题'],['postgame',1,'原桌答复']]);
  assert.equal(calls,1);
  assert.deepEqual(original.moves,atFinish.moves);
  assert.equal(original.settlementSeq,atFinish.events.at(-1).seq);
  assert.equal(original.version,atFinish.version);
  const active = (await f.tables.status('session-a')).active;
  assert.equal(active.id,next);
  assert.equal(active.events.length,1);
});

test('summary and full retries freeze the same ending before newly persisted postgame messages', async t => {
  const f = await fixture(t);
  const match = await f.read();
  match.state.steps = match.state.players.length * 2;
  match.view = adapter.view(match.state);
  match.finished = true;
  match.endedAt = new Date().toISOString();
  match.settlementSeq = 2;
  match.moves.push({seq:2, round:2, seat:0, action:'结束', view:match.view});
  match.events.push({seq:2, kind:'action', round:2, seat:0, text:'最终决定'},
    {seq:3, kind:'chat', phase:'postgame', round:2, seat:0, text:'晚于结算的提问', requestId:'already-received'});
  match.keepReflection = true;
  // Saved just after a postgame message arrived, before settlement work completed.
  for (const mode of ['summary','full']) {
    const session = 'frozen-' + mode;
    const id = await f.tables.start(session, fixtureInfo.id, mode, {inviteWhale:true});
    await f.archive.save({...match, sessionId:session, id, contextMode:mode, reflectionStatus:'pending'});
    const remember = [];
    f.tables.remember = async (_session, entry) => { remember.push(entry.text); };
    f.tables.writeFullContext = async record => { remember.push(fullContextMessages(record).join('\n')); };
    f.tables.whale.decide = async ({mode:task, match:input}) => {
      if (task === 'postgame') return {say:'另外回复'};
      assert.equal(task,'reflection');
      const text = input.events.map(e => e.text).join('\n');
      return {reflection:text};
    };
    await f.tables.human(session, {op:'retry', id});
    await f.tables.jobs.get(id);
    const after = await f.tables.replay(session,id);
    assert.equal(after.reflectionStatus,'saved');
    assert.equal(after.events.at(-1).text,'另外回复');
    assert.equal(after.events.at(-1).phase,'postgame');
    assert.equal(remember.length,1);
    assert.match(remember[0], /最终决定/);
    assert.doesNotMatch(remember[0], /晚于结算的提问|另外回复/);
  }
});

test('only an explicitly forced sole action without pending conversation can bypass the whale', async t => {
  const f = await fixture(t);
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const cases = [
    {name:'forced', actions:[{id:'a', forced:true}], expectedCalls:0},
    {name:'normal', actions:[{id:'a'}], expectedCalls:1},
    {name:'choice', actions:[{id:'a', forced:true}, {id:'b'}], expectedCalls:1},
    {name:'with-chat', actions:[{id:'a', forced:true}], text:'刚刚收到的真人问题', expectedCalls:1},
  ];
  for (const {name, actions, text, expectedCalls} of cases) {
    let applied = 0;
    const players = text ? [{name:'机器人',role:'bot'}, {name:'鲸鲸',role:'whale'},
      {name:'本机玩家',role:'human'}, {name:'另一位玩家',role:'human'}] : [{name:'玩家',role:'human'}, {name:'鲸鲸',role:'whale'}];
    const direct = {...adapter, newGame: () => false, act: (state, action) => {
      assert.equal(state,false);
      assert.equal(action,'a');
      applied++;
      return {state:true, events:['已走一步']};
    }, view: finished => ({finished,round:1,rounds:1,current:1,actions:finished?[]:actions,players})};
    f.tables.registerGame({id:name, title:'决策夹具'},direct,lifetime.signal);
    const session = 'decision-' + name;
    const id = await f.tables.start(session,name,'off',{inviteWhale:true});
    const before = f.replies.length;
    if (text) await f.tables.human(session,{op:'chat',id,text,requestId:'on-the-turn'});
    else f.tables.kick(session,id);
    await f.tables.jobs.get(id);
    const after = await f.tables.replay(session,id);
    assert.equal(after.finished,true);
    assert.equal(applied,1);
    assert.equal(f.replies.length-before,expectedCalls,name);
    assert.equal(after.moves.at(-1).actionId,'a');
    assert.equal(after.moves.at(-1).automatic,expectedCalls ? undefined : 'forced');
    assert.equal(after.events.at(-1).automatic,after.moves.at(-1).automatic);
    if (text) assert.ok(f.replies.at(-1).match.events.some(e => e.seat === 2 && e.text === text));
  }
});

test('a new fixed-seat legacy game can leave its companion seat under player control', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  f.tables.registerGame({id:'legacy',title:'旧版双人桌'}, {
    newGame: () => false,
    view: finished => ({finished,current:1,round:1,rounds:1,players:[{name:'你'},{name:'鲸鲸'}],
      actions:finished ? [] : [{id:'finish',label:'结束'}]}),
    act: () => ({state:true,events:['结束']}),
    bot: () => assert.fail('the reserved companion seat must be playable without a bot'),
  }, controller.signal);
  const id = await f.tables.start('legacy-session','legacy');
  let match = await f.tables.replay('legacy-session',id);
  assert.deepEqual(match.roles,['human','human']);
  assert.notEqual(match.view.players[1].name,'鲸鲸');
  await f.tables.human('legacy-session',{op:'action',id,version:match.version,action:'finish'});
  await f.tables.jobs.get(id);
  match = await f.tables.replay('legacy-session',id);
  assert.ok(match.finished);
  assert.equal(match.moves.at(-1).seat,1);
  assert.equal(f.replies.length,0);
});

test('per-game frame grants survive reopening and revocation invalidates the active turn', async t => {
  const f = await fixture(t);
  const signal = new AbortController().signal;
  const capability = { id:'visual', required:true };
  const status = {serviceVersion:'1.0.0',mediaPreparation:true,mainModelViewing:true};
  const unexpected = () => assert.fail('status checks and granting do not capture pixels');
  const binding = {signal,service:{status:() => status,offerMedia:unexpected,prepare:unexpected,release:unexpected}};
  const access = new GameAccess(f.archive, () => binding, true);
  const game = {id:'frame-game',title:'测试',capabilities:[capability],signal};
  const other = {...game, id:'other'};
  const games = new Map([[game.id,game],[other.id,other]]);
  await access.set(games, game.id, 'visual', true);
  const restored = new Archive(f.archive.path);
  await restored.open();
  assert.deepEqual([...restored.grants], ['frame-game/visual']);
  await assert.rejects(access.checkRequired(other), /授权/);
  const turn = await access.turn(game, {}, 'session-a', signal);
  games.delete(game.id);
  await access.set(games, game.id, 'visual', false);
  assert.equal(turn.signal.aborted,true);
  await assert.rejects(access.turn(game, {}, 'session-a', signal), /授权/);
  const reopened = new Archive(f.archive.path);
  await reopened.open();
  assert.equal(reopened.grants.size,0);
});

test('concurrent actions resolve once, archive and recovery use the same board version', async t => {
  const f = await fixture(t);
  const match = await f.read();
  const move = { op: 'action', version: match.version, id: match.id, action: match.view.actions[0].id };
  const result = await Promise.allSettled([f.tables.human('session-a', move), f.tables.human('session-a', move)]);
  await f.settle();
  assert.equal(result.filter(entry => entry.status === 'fulfilled').length, 1);
  const replay = await f.tables.replay('session-a', f.id);
  assert.equal(replay.moves.filter(m => m.seat === 0).length, 1);
  assert.ok(!('state' in replay) && !('sessionId' in replay));
  await assert.rejects(f.tables.replay('other-session', f.id));
  const restored = new Archive(f.archive.path);
  await restored.open();
  assert.deepEqual(await restored.read('session-a', f.id), await f.read());
});

test('failed model does not act; resending a chat and retrying preserve one public message', async t => {
  const f = await fixture(t);
  f.setFail(true);
  const chat = { op: 'chat', id: f.id, text: '先让我看看码头。', requestId: 'unique-message' };
  await f.tables.human('session-a', chat);
  await f.settle();
  assert.match((await f.tables.status('session-a')).error, /暂时/);
  assert.equal((await f.read()).seenChat, 0);
  f.setFail(false);
  await f.tables.human('session-a', chat);
  await f.settle();
  const result = await f.read();
  assert.equal(result.events.filter(e => e.kind === 'chat').length, 1);
  assert.equal(result.seenChat, result.events.at(-1).seq);
  await assert.rejects(f.tables.human('session-a', { ...chat, text: '改变原文' }));
});

function audioRequest() {
  const req = Readable.from([Buffer.from([1, 2, 3])]);
  req.headers = { 'content-type': 'audio/webm;codecs=opus' };
  return req;
}
test('hearing binds offered bytes to this session and releases media after success and failure', async () => {
  const { signal } = new AbortController();
  const calls = [];
  let fail = false;
  const service = {
    async offerMedia(input) {
      assert.deepEqual(input, { sessionId: 'current', mime: 'audio/webm', base64: 'AQID' });
      calls.push('offer');
      return { mediaRef: 'short-lived', info: { durationSeconds: 4 } };
    },
    async understand(input) {
      assert.deepEqual(input, { sessionId: 'current', mediaRef: 'short-lived', visual: false,
        audio: ['speech'], fromSeconds: 0, toSeconds: 4 });
      calls.push('understand');
      if (fail) throw Error('听觉不可用');
      return { audio: { tasks: [{ task: 'speech', status: 'completed', evidence: { text: ' 去码头。 ' } }] } };
    },
    async release(input) { assert.equal(input.mediaRef, 'short-lived'); calls.push('release'); },
  };
  assert.deepEqual(await transcribe({ service, signal }, audioRequest(), 'current', signal), { text: '去码头。' });
  fail = true;
  await assert.rejects(transcribe({ service, signal }, audioRequest(), 'current', signal));
  assert.deepEqual(calls, ['offer', 'understand', 'release', 'offer', 'understand', 'release']);
});
