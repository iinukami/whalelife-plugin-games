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
import { createWhale } from '../src/whale.mjs';
import { fullContextText } from '../src/context.mjs';
import { replayRound, transcribe } from '../src/plugin.mjs';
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

test('unlimited replay uses the saved round as its upper bound and keeps each round separate', () => {
  const match = {
    id: 'survival', title: '生存赛', startedAt: '2026-12-26T12:00:00Z',
    view: { round: 2, rounds: null },
    moves: [{ round: 1, action: '走一步' }, { round: 2, action: '收桌' }],
    events: [{ round: 1, text: '去市场' }, { round: 2, phase: 'postgame', text: '下次见' }],
  };
  const current = replayRound(match);
  assert.equal(current.round, 2);
  assert.deepEqual(current.moves, [match.moves[1]]);
  assert.deepEqual(current.events, [match.events[1]]);
  const first = replayRound(match, 1);
  assert.equal(first.round, 1);
  assert.deepEqual(first.moves, [match.moves[0]]);
  assert.deepEqual(first.events, [match.events[0]]);
  for (const round of [0, -1, 1.5, '1', 3]) assert.throws(() => replayRound(match, round), /回合无效/);

  const limited = { ...match, view: { round: 2, rounds: 18 } };
  assert.deepEqual(replayRound(limited), current);
  assert.deepEqual(replayRound(limited, 1), first);
  assert.throws(() => replayRound(limited, 19), /回合无效/);
});

test('payload stays separate from the exact action ID, survives replay and occurs once in full context', async t => {
  const { tables, archive } = await fixture(t);
  const calls = [];
  const actions = [
    { id: 'look', label: '观察', payload: { type: 'text', required: true } },
    { id: 'look#2', label: '普通动作' },
    { id: 'begin', label: '开场', payload: { type: 'json' } },
  ];
  tables.registerGame({ ...fixtureInfo, id: 'input' }, {
    ...adapter,
    view(state) {
      const view = adapter.view(state);
      return { ...view, actions: view.finished ? [] : actions };
    },
    act(state, id, payload) {
      calls.push([id, structuredClone(payload)]);
      if (id === 'begin') payload.nested[0] = 'adapter edit';
      return adapter.act(state, 'advance');
    },
  }, tables.signal);
  const id = await tables.start('input-test', 'input');
  const act = (action, payload, version = 1) => tables.human('input-test', { op: 'action', id, version, action, payload });
  for (const [action, payload] of [
    ['look#hello'], ['look'], ['look', '  '], ['look', {}], ['look', '鲸'.repeat(2001)],
    ['look#2', 'hello'], ['begin', []], ['begin', null], ['begin', { x: 'a'.repeat(2000) }],
  ]) await assert.rejects(act(action, payload));
  assert.equal(calls.length, 0);
  const text = '看看 #2 ' + '🐳'.repeat(1994);
  const input = { startRoom: '灯塔', nested: ['北面', 2] };
  await act('look', text);
  await assert.rejects(act('begin', input), /更新/);
  await act('begin', input, 2);
  await tables.jobs.get(id);
  assert.deepEqual(calls, [['look', text], ['begin', input]]);
  const match = await archive.read('input-test', id);
  assert.ok(match.finished);
  assert.deepEqual(match.moves.slice(1).map(m => [m.actionId, m.payload]), calls);
  const replay = await tables.replay('input-test', id);
  assert.deepEqual(replay.events.slice(1).map(event => event.payload), [text, input]);
  assert.equal(fullContextText(match).split('灯塔').length, 2);
  assert.equal(fullContextText(match).split(text).length, 2);
});

test('multiple suspended tables survive restart and can only be resumed by their session, one at a time', async t => {
  const { tables, archive } = await fixture(t);
  const session = 'saved';
  const first = await tables.start(session, fixtureInfo.id);
  await tables.human(session, { op:'action', id:first, version:1, action:'advance' });
  await tables.jobs.get(first);
  const before = await archive.read(session, first);
  delete before.activation; // Old saves identify the current table by their opening time.
  await archive.save(before);
  await assert.rejects(tables.human(session, { op:'suspend', id:first, version:1 }), /更新/);
  await tables.human(session, { op:'suspend', id:first, version:2 });
  assert.equal((await tables.status(session)).active, null);
  for (const op of ['chat', 'retry', 'action']) {
    await assert.rejects(tables.human(session, { op, id:first, version:3, text:'暂停中', action:'advance' }), /搁置/);
  }
  const second = await tables.start(session, fixtureInfo.id);
  const resumeFirst = { op:'resume', id:first, version:3 };
  await assert.rejects(tables.human(session, resumeFirst), /先完成/);
  await tables.human(session, { op:'suspend', id:second, version:1 });
  const reopened = new Archive(archive.path);
  await reopened.open();
  const restored = new Tables(reopened, tables.whale, undefined, tables.signal);
  const menu = restored.catalog(session);
  assert.equal(menu.active, null);
  assert.deepEqual(menu.history.map(item => [item.id, item.suspended, item.version]), [[second,true,2],[first,true,3]]);
  await assert.rejects(restored.human('other', resumeFirst), /当前会话/);
  await assert.rejects(restored.human(session, resumeFirst), /未启用/);
  restored.registerGame(fixtureInfo, adapter, tables.signal);
  const results = await Promise.allSettled([restored.human(session, resumeFirst),
    restored.human(session, { op:'resume', id:second, version:2 })]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled','rejected']);
  await restored.jobs.get(first);
  const current = await reopened.read(session, first);
  for (const field of ['state','view','roles','moves','events','startedAt','contextMode']) assert.deepEqual(current[field], before[field]);
  assert.equal(restored.catalog(session).active.id, first);
  assert.equal(current.version, 4);
  await assert.rejects(restored.human(session, { op:'action', id:first, action:'advance', version:2 }), /更新/);
  await restored.human(session, { op:'action', id:first, action:'advance', version:4 });
  await restored.jobs.get(first);
  await assert.rejects(restored.human(session, { op:'suspend', id:first, version:5 }), /结算/);
  await restored.human(session, { op:'resume', id:second, version:2 });
  await restored.jobs.get(second);
  assert.equal((await restored.status(session)).active.id, second);
  assert.equal((await reopened.read(session, second)).moves.length, 1);
});

test('a forced label cannot bypass user input, and planned and bot moves validate their own payloads', async t => {
  const { tables } = await fixture(t);
  const players = ['whale','bot','human'].map(role => ({role, name:role}));
  const actions = [
    {id:'look', label:'观察', forced:true, payload:{type:'text', required:true}},
    {id:'step', label:'移动', payload:{type:'json', required:true}},
    {id:'reply', label:'应答', payload:{type:'text', required:true}},
  ];
  const received = [];
  tables.registerGame({id:'choices',title:'多席参数测试'}, {
    newGame: () => 0,
    view: step => ({players, current:step === 2 ? 1 : 0, round:1, rounds:1, finished:step === 3,
      actions:step < 3 ? [actions[step]] : []}),
    act(step, action, payload) {
      received.push([action, payload]);
      return {state:step + 1, events:[]};
    },
    turnPlanSpec: () => ({room:'可达的房间'}),
    resolveTurnPlan(_before, _after, first) {
      assert.equal(first.payload,'检查门牌');
      return {action:'step', payload:{room:first.plan.room}};
    },
    bot: () => ({action:'reply', payload:'门开了'}),
  }, tables.signal);
  tables.whale.decide = async () => ({action:'look', payload:'检查门牌', plan:{room:'一楼'}});
  const id = await tables.start('choices', 'choices', 'off', {inviteWhale:true});
  tables.kick('choices', id);
  await tables.jobs.get(id);
  const result = await tables.replay('choices', id);
  assert.deepEqual(received, [['look','检查门牌'],['step',{room:'一楼'}],['reply','门开了']]);
  assert.equal(result.moves[2].automatic, 'plan');
  assert.deepEqual(result.moves.slice(1).map(move => [move.actionId, move.payload]), received);
});

test('suspension cancels an AI turn, discards its late reply and only settles the resumed table once', async t => {
  const { tables, archive } = await fixture(t);
  const session = 'held-turn';
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const writes = [];
  let turns = 0;
  tables.whale.invitedPersona = async () => 'original';
  tables.whale.decide = async input => {
    if (input.mode === 'reflection') return { reflection:'结算感想' };
    if (++turns === 1) {
      started.resolve(input.signal);
      return pending.promise;
    }
    return { action:'advance', say:'恢复后的答复' };
  };
  tables.writeSummary = async match => { writes.push(match.id); };
  const id = await tables.start(session, fixtureInfo.id, 'summary', {inviteWhale:true,botCount:0});
  await tables.human(session, { op:'action', id, version:1, action:'advance' });
  const original = tables.jobs.get(id);
  const signal = await started.promise;
  await tables.human(session, { op:'suspend', id, version:2 });
  assert.ok(signal.aborted);
  const paused = await archive.read(session, id);
  assert.equal(paused.finished, false);
  assert.equal(paused.endedAt, undefined);
  assert.equal(paused.moves.length, 2);
  assert.equal(writes.length, 0);
  tables.whale.invitedPersona = async () => 'another';
  await tables.human(session, { op:'resume', id, version:3 });
  pending.resolve({ action:'advance', say:'迟到的答复' });
  await original;
  await tables.jobs.get(id);
  const active = await archive.read(session, id);
  assert.equal(active.personaId, 'original');
  assert.equal(active.moves.length, 3);
  assert.deepEqual(active.events.filter(e => e.kind === 'chat').map(e => e.text), ['恢复后的答复']);
  assert.equal(writes.length, 0);
  await tables.human(session, { op:'action', id, version:active.version, action:'advance' });
  await tables.jobs.get(id);
  assert.deepEqual(writes, [id]);
});

test('persona names come from the exact host ID even when names coincide', async () => {
  const personas = [{id:'first', name:'白露'}, {id:'First', name:'另一个名字'}, {id:'third', name:'白露'}];
  const whale = createWhale({
    sessions:{currentPersona:async () => 'first', current:async () => 'active-session'},
    personas:{list:async () => personas},
  });
  assert.equal(await whale.invitedPersona('active-session'), 'first');
  await assert.rejects(whale.invitedPersona('stale-session'));
  assert.equal(await whale.personaName('first'), '白露');
  assert.equal(await whale.personaName('First'), '另一个名字');
  assert.equal(await whale.personaName('third'), '白露');
  for (const missing of ['白露', 'other', undefined]) assert.equal(await whale.personaName(missing), null);
  assert.equal(await createWhale({}).personaName('first'), null);
});

test('invited names are pinned across moves and reloads while new tables use the new selection', async t => {
  const f = await fixture(t);
  const scope = new AbortController();
  t.after(() => scope.abort());
  let activeId = 'first', activeSession = 'spring';
  const profiles = [{id:'other', name:'秋实'}, {id:'first', name:'林溪🌊'}];
  const host = createWhale({
    sessions:{currentPersona:async () => activeId, current:async () => activeSession},
    personas:{list:async () => profiles},
  });
  const whale = {invitedPersona:host.invitedPersona, personaName:host.personaName, decide:f.tables.whale.decide};
  f.tables.whale = whale;
  const options = [];
  const original = '鲸鲸是本店招牌的名字。';
  const info = {...fixtureInfo, id:'named-table'};
  const rules = {...adapter,
    newGame(seating) {
      options.push({...seating});
      const state = adapter.newGame(seating);
      state.players[0].name = '林溪🌊';
      return state;
    },
    act(state, action) {
      const result = adapter.act(state, action);
      return {...result, events:[original]};
    },
  };
  f.tables.registerGame(info, rules, scope.signal);
  const seating = {inviteWhale:true, botCount:0};
  const id = await f.tables.start('spring', info.id, 'off', seating);
  assert.deepEqual(options[0], {...seating, personaName:'林溪🌊'});
  const initial = await f.archive.read('spring', id);
  assert.equal(initial.personaId, 'first');
  assert.equal(initial.personaName, '林溪🌊');
  assert.deepEqual(initial.view.players.map(p => [p.role,p.name]), [['human','林溪🌊'],['whale','林溪🌊']]);

  profiles[1].name = '新鱼名';
  activeId = 'other';
  activeSession = 'autumn';
  const next = await f.tables.start('autumn', info.id, 'off', seating);
  assert.equal(options[1].personaName, '秋实');
  assert.equal((await f.tables.replay('autumn', next)).personaName, '秋实');
  const archive = new Archive(f.archive.path);
  await archive.open();
  const reopened = new Tables(archive, whale, () => assert.fail('未开启感想'), scope.signal);
  reopened.registerGame(info, rules, scope.signal);
  await reopened.human('spring', {op:'action', id, version:initial.version, action:'advance'});
  await reopened.jobs.get(id);
  const replay = await reopened.replay('spring', id);
  assert.equal(replay.personaName, '林溪🌊');
  assert.equal(replay.moves.length, 3);
  assert.equal(replay.view.players[1].name, '林溪🌊');
  assert.ok(replay.moves.every(move => move.view.players[1].name === '林溪🌊'));
  assert.deepEqual(replay.events.filter(e => e.kind === 'action').map(e => e.text), [original,original]);
  assert.equal(f.replies.at(-1).match.personaId, 'first');
  assert.equal(f.replies.at(-1).match.view.players[1].name, '林溪🌊');
  await reopened.human('spring', {op:'action', id, version:replay.version, action:'advance'});
  await reopened.jobs.get(id);
  const final = await reopened.replay('spring', id);
  assert.deepEqual(final.view.rankings.map(row => [row.seat,row.name]), [[0,'林溪🌊'],[1,'林溪🌊']]);
});

test('unavailable persona names use a neutral name only at an invited seat, and clients cannot supply names', async t => {
  const f = await fixture(t);
  const options = [];
  const info = {...fixtureInfo, id:'fallback-table'};
  const rules = {...adapter, newGame(seating) { options.push({...seating}); return adapter.newGame(seating); }};
  const scope = new AbortController();
  t.after(() => scope.abort());
  f.tables.registerGame(info, rules, scope.signal);
  let selections = 0;
  Object.assign(f.tables.whale, {
    invitedPersona:async () => { selections++; return 'profile-id'; },
    personaName:async () => null,
  });
  await assert.rejects(f.tables.start('spoof', info.id, 'off', {inviteWhale:true, personaName:'自报昵称'}));
  assert.deepEqual(f.archive.history('spoof'), []);
  const uninvited = await f.tables.start('solo-bots', info.id, 'off', {inviteWhale:false, botCount:1});
  assert.equal(selections, 0);
  assert.deepEqual(options[0], {inviteWhale:false, botCount:1});
  const solo = await f.tables.replay('solo-bots', uninvited);
  assert.ok(!Object.hasOwn(solo, 'personaName'));
  assert.equal(solo.view.players[1].name, '测试席2');
  const invited = await f.tables.start('legacy-host', info.id, 'off', {inviteWhale:true, botCount:0});
  assert.equal(options[1].personaName, '本地 AI');
  const saved = await f.tables.replay('legacy-host', invited);
  assert.equal(saved.personaName, '本地 AI');
  assert.equal(saved.view.players[1].name, '本地 AI');
});

test('a table saved before persona names keeps its recorded names when resumed', async t => {
  const f = await fixture(t);
  const old = await f.read();
  delete old.personaName;
  old.personaId = 'original-id';
  old.state.players[1].name = old.view.players[1].name = '旧桌鱼名';
  for (const move of old.moves) move.view.players[1].name = '旧桌鱼名';
  await f.archive.save(old);
  f.tables.whale.invitedPersona = async () => 'new-id';
  f.tables.whale.personaName = async () => '现在的鱼名';
  await f.tables.human('session-a', {op:'action', id:f.id, version:old.version, action:'advance'});
  await f.settle();
  const replay = await f.tables.replay('session-a', f.id);
  assert.equal(replay.view.players[1].name, '旧桌鱼名');
  assert.ok(replay.moves.length > 1);
  assert.ok(replay.moves.every(move => move.view.players[1].name === '旧桌鱼名'));
});

test('an old table without a pinned persona waits if the host has switched sessions', async t => {
  const f = await fixture(t);
  const old = await f.read();
  delete old.personaName;
  delete old.personaId;
  await f.archive.save(old);
  f.tables.whale.invitedPersona = createWhale({sessions:{
    currentPersona:async () => 'other-persona', current:async () => 'other-session',
  }}).invitedPersona;
  await f.tables.human('session-a', {op:'action', id:f.id, version:old.version, action:'advance'});
  await f.settle();
  assert.match((await f.tables.status('session-a')).error, /会话已切换/);
  assert.equal((await f.read()).personaId, undefined);
  assert.equal(f.replies.length, 0);
});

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
  assert.equal(old.contextReceiptVersion,1);
  assert.equal(Object.hasOwn(await f.tables.replay('session-a',f.id),'contextReceiptVersion'),false);
  delete old.contextMode;
  delete old.contextReceiptVersion;
  for (const [keepReflection, mode] of [[false, 'off'], [true, 'summary']]) {
    await f.archive.save({ ...old, keepReflection });
    assert.equal((await f.tables.replay('session-a', f.id)).contextMode, mode);
    assert.equal((await f.read()).contextReceiptVersion,undefined);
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
    f.tables.writeSummary = async record => { remember.push(record.reflection); };
    f.tables.writeFullContext = async record => { remember.push(fullContextText(record)); };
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
    assert.equal(after.summaryInHistory,mode === 'summary' ? true : undefined);
    assert.equal(after.events.at(-1).text,'另外回复');
    assert.equal(after.events.at(-1).phase,'postgame');
    assert.equal(remember.length,1);
    assert.match(remember[0], /最终决定/);
    assert.doesNotMatch(remember[0], /晚于结算的提问|另外回复/);
  }
});

test('an old saved reflection is brought back once on request while a new table and old-table chat can proceed', async t => {
  const f = await fixture(t);
  const old = {...await f.read(),finished:true,keepReflection:true,contextMode:'summary',reflectionStatus:'saved',
    reflection:'旧桌留下的原文。',settlementSeq:1,endedAt:new Date().toISOString()};
  await f.archive.save(old);
  const command = {op:'returnSummary',id:f.id};
  const seen = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(release.resolve);
  f.tables.writeSummary = async match => {
    seen.push([match.sessionId,match.id,match.reflection]);
    entered.resolve();
    await release.promise;
  };
  assert.equal((await f.tables.status('session-a')).error,undefined);
  assert.equal((await f.tables.replay('session-a',f.id)).summaryInHistory,undefined);
  assert.equal(seen.length,0,'reading an old table must not write to conversation history');
  await assert.rejects(f.tables.human('other-session',command),/当前会话/);
  const first = f.tables.human('session-a',command);
  await Promise.race([entered.promise,first.then(() => assert.fail('writer did not start'))]);
  const second = f.tables.human('session-a',command);
  try {
    const newId = await f.tables.start('session-a',fixtureInfo.id,'off');
    assert.notEqual(newId,f.id);
    await f.tables.human('session-a',{op:'chat',id:f.id,requestId:'old-table-chat',text:'原桌的新留言'});
    await f.settle();
  } finally { release.resolve(); }
  await Promise.all([first,second]);
  const restored = await f.read();
  assert.equal(restored.reflectionStatus,'saved');
  assert.equal(restored.summaryInHistory,true);
  assert.equal(restored.events.at(-1).text,'原桌的新留言');
  await f.tables.human('session-a',command);
  assert.deepEqual(seen,[['session-a',f.id,old.reflection]]);
  assert.ok(!f.replies.some(call => call.mode === 'reflection'));
});

test('an unsuccessful old-summary return can be retried; other retention modes and uninvited tables cannot use it', async t => {
  const f = await fixture(t);
  const old = {...await f.read(),finished:true,keepReflection:true,contextMode:'summary',reflectionStatus:'saved',
    reflection:'只写这句话。',settlementSeq:1};
  const command = {op:'returnSummary',id:f.id};
  let writes = 0;
  f.tables.writeSummary = async () => { if (++writes === 1) throw Error('写入暂时不可用'); };
  for (const overrides of [{contextMode:'off'},{contextMode:'full'},{reflectionStatus:'pending'},
      {roles:['human','bot']},{finished:false},{reflection:' '},{keepReflection:false}]) {
    await f.archive.save({...old,...overrides});
    await assert.rejects(f.tables.human('session-a',command),/感想/);
  }
  await f.archive.save(old);
  assert.equal(writes,0);
  await assert.rejects(f.tables.human('session-a',command),/写入暂时不可用/);
  const failed = await f.read();
  assert.equal(failed.summaryInHistory,undefined);
  assert.equal(failed.reflectionStatus,'saved');
  assert.equal((await f.tables.status('session-a')).error,undefined);
  await f.tables.human('session-a',command);
  assert.equal((await f.read()).summaryInHistory,true);
  assert.equal(writes,2);
});

test('an older host finishes both modes locally; either can be returned to the opening session after upgrade', async t => {
  const f = await fixture(t);
  const archived = { ...await f.read(), finished:true, keepReflection:true, settlementSeq:1,
    inputContextMode:'table', personaId:'invited-at-opening' };
  const reopened = new Archive(f.archive.path);
  const received = [];
  const accept = async match => {
    received.push([match.sessionId, match.personaId, match.id, match.contextMode]);
    return true;
  };
  const noNewModel = () => assert.fail('returning an existing record must not start a model turn');
  const upgraded = new Tables(reopened, {decide:noNewModel}, accept, new AbortController().signal, undefined, accept);
  for (const mode of ['summary','full']) {
    const session = 'receipt-' + mode;
    const id = await f.tables.start(session, fixtureInfo.id, mode, {inviteWhale:true});
    const summary = mode === 'summary';
    await f.archive.save({ ...archived, sessionId:session, id, contextMode:mode,
      ...(summary ? {reflection:'原作者已经写好的感想。', reflectionStatus:'writing'} : {reflectionStatus:'pending'}) });
    f.tables.writeSummary = f.tables.writeFullContext = () => false;
    await f.tables.human(session,{op:'retry',id});
    await f.tables.jobs.get(id);
    const saved = await f.tables.replay(session,id);
    assert.equal(saved.reflectionStatus,'saved');
    assert.equal(saved.contextReturnPending,true);
    assert.equal(saved.summaryInHistory,undefined);
    if (summary) assert.equal(saved.reflection,'原作者已经写好的感想。');
    await f.tables.start(session,fixtureInfo.id,'off');
    await assert.rejects(f.tables.human(session,{op:'returnContext',id}),/已保存在本地/);
    assert.equal(f.replies.length,0);
    await reopened.open();
    await assert.rejects(upgraded.human('other',{op:'returnContext',id}),/当前会话/);
    if (!summary) await assert.rejects(upgraded.human(session,{op:'returnSummary',id}),/感想/);
    await Promise.all([1,2].map(() => upgraded.human(session,{op:'returnContext',id})));
    const returned = await upgraded.replay(session,id);
    assert.equal(returned.contextReturnPending,undefined);
    assert.equal(returned.summaryInHistory,summary ? true : undefined);
    assert.deepEqual(returned.moves,saved.moves);
    await upgraded.human(session,{op:'returnContext',id});
    assert.deepEqual(received.filter(call => call[2] === id),[[session,archived.personaId,id,mode]]);
  }
});

test('a failed new summary keeps the same reflection for retry and allows stopping an interrupted write', async t => {
  const f = await fixture(t);
  const match = {...await f.read(),finished:true,keepReflection:true,contextMode:'summary',reflectionStatus:'writing',
    reflection:'已经生成的感想。',settlementSeq:1};
  await f.archive.save(match);
  const calls = [];
  f.tables.writeSummary = async table => { calls.push(table.reflection); throw Error('历史暂不可写'); };
  const retry = async () => { await f.tables.human('session-a',{op:'retry',id:f.id}); await f.settle(); };
  await retry();
  const failed = await f.tables.status('session-a');
  assert.equal(failed.active.summaryInHistory,undefined);
  assert.equal(failed.active.reflectionStatus,'writing');
  assert.match(failed.error,/历史暂不可写/);
  f.tables.writeSummary = async table => { calls.push(table.reflection); };
  await retry();
  assert.equal((await f.read()).summaryInHistory,true);
  await f.archive.save(match);
  await f.tables.human('session-a',{op:'skipReflection',id:f.id});
  await f.settle();
  assert.equal((await f.read()).reflectionStatus,'stopped');
  await f.tables.start('session-a',fixtureInfo.id,'off');
  assert.deepEqual(calls,[match.reflection,match.reflection]);
  assert.equal(f.replies.length,0);
});

test('only an explicitly forced sole action without pending conversation can bypass the whale', async t => {
  const f = await fixture(t);
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const cases = [
    {name:'forced', actions:[{id:'a', forced:true}], expectedCalls:0},
    {name:'old-metadata', actions:[{id:'a', forced:true, payload:{required:true, legacy:1}}], expectedCalls:0},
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

// A small public game with a single final move. Only its declaration supplies the result.
async function speechTable(t, options = {}) {
  const f = await fixture(t);
  const scope = new AbortController();
  t.after(() => scope.abort());
  const calls = [], applied = [], hookViews = [];
  const sole = [{id:'close',label:'收桌'}];
  const rules = {
    newGame: () => ({finished:false,secret:'private'}),
    view: ({finished}) => ({finished, round:3, rounds:3, current:1,
      players:[{name:'玩家'},{name:'鲸鲸'}], actions:finished ? [] : options.actions ?? sole}),
    speechTurn: (view, {seat}) => {
      hookViews.push({view,seat});
      if (options.declaration) return options.declaration(view,seat);
      return {action:'close', result:'平局'};
    },
    modelView: () => { calls.push('modelView'); return {}; },
    act: (_state, action) => { applied.push(action); return {state:{finished:true},events:['对局结束']}; },
    getFrame() {},
  };
  if (options.legacyGame) delete rules.speechTurn;
  const capabilities = options.frame ? [{id:'visual',required:true}] : [];
  if (options.frame) f.tables.access = {
    checkRequired:async () => {}, turn:async (_game,_match,_session,signal) => ({signal,frameRequired:true}),
  };
  Object.assign(f.tables.whale,{
    invitedPersona:() => options.unbound ? undefined : 'invited',
    speechAvailable:options.support ?? true,
    async speak(input) {
      calls.push('speech');
      assert.equal(input.personaId,'invited');
      assert.equal(input.sessionId,'speech-session');
      return {say:options.say ? await options.say(input) : '下回再来。',personaId:input.personaId};
    },
    async decide(input) {
      calls.push(input.mode);
      if (options.frame) assert.equal(input.frameRequired,true);
      return input.mode === 'turn' ? {action:input.match.view.actions[0].id, say:'常规发言'} : {say:'赛后回复'};
    },
  });
  f.tables.registerGame({id:'speech',title:'发言测试桌',capabilities},rules,scope.signal);
  const session = 'speech-session';
  const id = await f.tables.start(session,'speech','off',{inviteWhale:options.invited !== false});
  const command = input => f.tables.human(session,{id,...input});
  const run = async () => {
    f.tables.kick(session,id);
    while (f.tables.jobs.has(id)) await f.tables.jobs.get(id);
    return f.archive.read(session,id);
  };
  return {f,id,session,calls,applied,hookViews,run,command};
}

test('only an invited, non-forced, unique move can use a declared speech turn', async t => {
  const cases = [
    {expected:['speech'], hooks:1},
    {legacyGame:true, expected:['modelView','turn'], hooks:0},
    {support:false, expected:['modelView','turn'], hooks:0},
    {unbound:true, expected:['modelView','turn'], hooks:0},
    {declaration:() => null, expected:['modelView','turn'], hooks:1},
    {declaration:() => ({action:'other',result:'平局'}), expected:['modelView','turn'], hooks:1},
    {declaration:() => {throw Error('optional hook failed');}, expected:['modelView','turn'], hooks:1},
    {actions:[{id:'a'},{id:'b'}], expected:['modelView','turn'], hooks:0},
    {actions:[{id:'close',forced:true}], expected:[], hooks:0},
    {frame:true, expected:['modelView','turn'], hooks:0},
    {invited:false, expected:[], hooks:0},
  ];
  for (const options of cases) {
    const table = await speechTable(t,options);
    const saved = await table.run();
    assert.deepEqual(table.calls,options.expected);
    assert.equal(table.hookViews.length,options.hooks);
    if (options.hooks) {
      assert.equal(table.hookViews[0].seat,1);
      assert.ok(!('secret' in table.hookViews[0].view));
    }
    assert.equal(saved.version,options.invited === false ? 1 : 2);
    if (options.invited !== false) assert.deepEqual(table.applied,[saved.moves.at(-1).actionId]);
  }
});

test('failed speech pauses at the saved move and retry writes one line and one move', async t => {
  let fail = true;
  const table = await speechTable(t,{say:() => {
    if (fail) throw Error('发言请求中断');
    return '庆祝一下。';
  }});
  const paused = await table.run();
  assert.equal(paused.version,1);
  assert.equal(paused.finished,false);
  assert.equal(paused.events.length,1);
  assert.deepEqual(table.applied,[]);
  assert.match((await table.f.tables.status(table.session)).error,/发言请求中断/);
  fail = false;
  await table.command({op:'retry'});
  await table.f.tables.jobs.get(table.id);
  const saved = await table.f.archive.read(table.session,table.id);
  assert.deepEqual(table.calls,['speech','speech']);
  assert.deepEqual(table.applied,['close']);
  assert.deepEqual(saved.events.map(e => e.kind), ['system','chat','action']);
  assert.equal(saved.events[1].text,'庆祝一下。');
  assert.equal(saved.settlementSeq,saved.events[2].seq);
  await table.command({op:'chat',text:'还想聊聊。'});
  await table.f.tables.jobs.get(table.id);
  assert.deepEqual(table.calls,['speech','speech','modelView','postgame']);
  assert.equal(table.hookViews.length,2);
});

test('a new message while speech is queued replaces the stale line before settlement', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(release.resolve);
  let attempts = 0;
  const table = await speechTable(t,{say:async ({data}) => {
    if (++attempts === 1) {
      entered.resolve();
      await release.promise;
      return '先前的草稿';
    }
    assert.deepEqual(data.最近桌聊.at(-1),['玩家','等下，平局也很好。']);
    return '是啊，下次再一起。';
  }});
  const finished = table.run();
  try {
    await Promise.race([entered.promise, finished.then(() => assert.fail('missing pending speech'))]);
    await table.command({op:'chat',text:'等下，平局也很好。'});
  } finally { release.resolve(); }
  const saved = await finished;
  assert.deepEqual(table.calls,['speech','speech']);
  assert.deepEqual(table.applied,['close']);
  assert.deepEqual(saved.events.filter(e => e.kind === 'chat').map(e => [e.seat,e.text]),
    [[0,'等下，平局也很好。'],[1,'是啊，下次再一起。']]);
});

// Two real decisions on one seat: first inspect an offer, then accept or decline its price.
async function planningTable(t, options = {}) {
  const f = await fixture(t);
  const lease = new AbortController();
  t.after(() => lease.abort());
  const spec = {conditions:['maxPrice']}, plan = {maxPrice:5};
  const players = [{name:'受邀席',role:'whale'},{name:'本机席',role:'human'}];
  let resolutions = 0;
  const rules = {
    newGame: () => ({stage:0,secret:'private'}),
    view: ({stage}) => ({stage,players, round:stage === 1 && options.newRound ? 2 : 1,
      current:stage === 1 && options.newSeat ? 1 : 0, turnId:options.extraTurn && stage === 1 ? 'bonus' : 'initial',
      finished:stage === 2, price:4,
      actions:(stage === 0 ? ['inspect','leave'] : stage === 1 ? options.nextActions ?? ['buy','pass'] : []).map(id => ({id,label:id}))}),
    act: ({stage,secret}, action) => {
      if (stage === 1 && action === 'buy' && options.rejectBuy) throw Error('报价已被规则拒绝');
      return {state:{stage:stage + 1,secret},events:[action]};
    },
    turnPlanSpec: (view, info) => {
      assert.equal(info.seat,0);
      assert.equal(view.secret,undefined);
      if (options.brokenSpec) throw Error('无计划资料');
      return view.stage === 0 ? spec : null;
    },
    resolveTurnPlan: async (before,after,params) => {
      resolutions++;
      assert.equal(before.stage,0);
      assert.equal(after.stage,1);
      assert.equal(after.secret,undefined);
      assert.deepEqual(params,{seat:0,action:'inspect',plan});
      const stored = await f.archive.read('plan-session',id);
      assert.equal(stored.moves.at(-1).actionId,'inspect','primary action has already been saved');
      if (options.resolve) return options.resolve();
      return after.price <= params.plan.maxPrice ? 'buy' : null;
    },
    getFrame() {},
  };
  if (options.requiredFrame) f.tables.access = {checkRequired:async () => {},turn:async (_g,_m,_s,signal) => ({signal,frameRequired:true})};
  const capabilities = options.requiredFrame ? [{id:'visual',required:true}] : [];
  f.tables.registerGame({id:'plan',title:'条件决定测试',capabilities},rules,lease.signal);
  const id = await f.tables.start('plan-session','plan','off',{inviteWhale:true});
  const calls = [];
  f.tables.whale.decide = async input => {
    calls.push(input);
    if (input.match.view.stage === 0) {
      if (options.beforeDecision) await options.beforeDecision();
      return {action:'inspect',say:'看一下报价',plan};
    }
    return {action:options.nextActions?.[0] ?? 'pass'};
  };
  const run = async () => {
    f.tables.kick('plan-session',id);
    while (f.tables.jobs.has(id)) await f.tables.jobs.get(id);
    return f.tables.replay('plan-session',id);
  };
  return {f, rules, lease, spec, calls, id, run, resolutions:() => resolutions};
}

test('a model can conditionally choose exactly the next action, with two durable receipts and one decision', async t => {
  const table = await planningTable(t);
  const result = await table.run();
  assert.equal(table.calls.length,1);
  assert.deepEqual(table.calls[0].turnPlanSpec,table.spec);
  assert.equal(table.resolutions(),1);
  assert.equal(result.version,3);
  const [first,second] = result.moves.slice(1);
  assert.deepEqual([first.actionId,second.actionId],['inspect','buy']);
  assert.equal(first.seat,0);
  assert.equal(second.seat,0);
  assert.equal(second.planFromSeq,first.seq);
  assert.equal(second.automatic,'plan');
  assert.equal(result.events.at(-1).planFromSeq,first.seq);
  assert.equal(result.events.at(-1).automatic,'plan');
  assert.equal(result.events.filter(e=>e.kind === 'chat').length,1);
  assert.ok(result.finished);
});

test('a pending plan preserves a declared speaking opportunity and still applies to ordinary sole choices', async t => {
  for (const [declared,supported] of [[true,true],[true,false],[false,true]]) {
    const table = await planningTable(t,{nextActions:['buy']});
    table.rules.speechTurn = view => declared && view.stage === 1 ? {action:'buy',result:'成交'} : null;
    table.f.tables.whale.invitedPersona = () => 'invited';
    table.f.tables.whale.speechAvailable = supported;
    let speeches = 0;
    table.f.tables.whale.speak = async () => { speeches++; return {say:'成交愉快。',personaId:'invited'}; };
    const saved = await table.run();
    assert.equal(saved.finished,true);
    assert.deepEqual(saved.moves.slice(1).map(m => m.actionId),['inspect','buy']);
    assert.equal(saved.moves.at(-1).automatic,declared ? undefined : 'plan');
    assert.equal(speeches,declared && supported ? 1 : 0);
    assert.equal(table.calls.length,declared && !supported ? 2 : 1);
  }
});

test('a missing, inapplicable or rejected plan leaves the next decision with its owner', async t => {
  for (const options of [{resolve:()=>null}, {resolve:()=>{ throw Error('风险已变'); }},
    {resolve:()=>'stale-id'}, {rejectBuy:true}, {brokenSpec:true}, {newRound:true}, {newSeat:true}, {extraTurn:true}, {requiredFrame:true}]) {
    const table = await planningTable(t,options);
    const result = await table.run();
    assert.deepEqual(result.moves.slice(1).map(move=>move.actionId),options.newSeat ? ['inspect'] : ['inspect','pass']);
    assert.equal(result.moves.at(-1).automatic,undefined);
    assert.equal(table.calls.length,options.newSeat ? 1 : 2);
    if (options.newSeat || options.newRound || options.extraTurn || options.requiredFrame || options.brokenSpec) assert.equal(table.resolutions(),0);
    if (options.requiredFrame || options.brokenSpec) assert.equal(table.calls[0].turnPlanSpec,undefined);
  }
});

test('human chat received during a decision or its pending resolver invalidates the follow-up', async t => {
  for (const timing of ['model','resolver']) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const hold = async () => { entered.resolve(); await release.promise; return 'buy'; };
    const table = await planningTable(t, timing === 'model' ? {beforeDecision:hold} : {resolve:hold});
    const finished = table.run();
    try {
      await Promise.race([entered.promise, finished.then(() => assert.fail('did not reach pending operation'))]);
      await table.f.tables.human('plan-session',{op:'chat',id:table.id,text:'先等等',requestId:'wait'});
    } finally { release.resolve(); }
    const result = await finished;
    assert.deepEqual(result.moves.slice(1).map(move=>move.actionId),['inspect','pass']);
    assert.equal(table.calls.length,2);
    assert.ok(table.calls[1].match.events.some(e=>e.text === '先等等'));
    assert.equal(table.resolutions(),timing === 'model' ? 0 : 1);
  }
});

test('an unresolved follow-up expires without blocking a fresh decision', async t => {
  const timer = new AbortController();
  t.mock.method(AbortSignal,'timeout',ms => { assert.equal(ms,30_000); return timer.signal; });
  const entered = Promise.withResolvers(), staleResult = Promise.withResolvers();
  const table = await planningTable(t,{resolve:() => { entered.resolve(); return staleResult.promise; }});
  const finished = table.run();
  try {
    await Promise.race([entered.promise, finished.then(() => assert.fail('resolver did not run'))]);
    timer.abort();
    const result = await finished;
    assert.deepEqual(result.moves.slice(1).map(move=>move.actionId),['inspect','pass']);
    assert.equal(table.calls.length,2);
  } finally { staleResult.resolve('buy'); }
});

test('the follow-up commit checks the archived version again after async resolution', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const table = await planningTable(t,{resolve:async () => { entered.resolve(); await release.promise; return 'buy'; }});
  const finished = table.run();
  try {
    await Promise.race([entered.promise, finished.then(() => assert.fail('resolver did not run'))]);
    await table.f.tables.serialize(async () => {
      const current = await table.f.archive.read('plan-session',table.id);
      current.version++;
      await table.f.archive.save(current);
    });
  } finally { release.resolve(); }
  const result = await finished;
  assert.deepEqual(result.moves.slice(1).map(move=>move.actionId),['inspect','pass']);
  assert.equal(table.calls.length,2);
});

test('a failed second disk write leaves the primary move durable and retries the remaining choice freshly', async t => {
  const table = await planningTable(t);
  const archive = table.f.archive, save = archive.save.bind(archive);
  t.mock.method(archive, 'save', async match => {
    if (match.moves.at(-1)?.automatic === 'plan') throw Error('第二步写盘中断');
    await save(match);
  });
  const interrupted = await table.run();
  assert.equal(interrupted.version,2);
  assert.deepEqual(interrupted.moves.slice(1).map(move=>move.actionId),['inspect']);
  assert.match((await table.f.tables.status('plan-session')).error,/写盘中断/);
  await table.f.tables.human('plan-session',{op:'retry',id:table.id});
  await table.f.tables.jobs.get(table.id);
  const result = await table.f.tables.replay('plan-session',table.id);
  assert.deepEqual(result.moves.slice(1).map(move=>move.actionId),['inspect','pass']);
  assert.equal(table.calls.length,2);
});

test('reloading after the first commit discards the in-flight plan and preserves the saved action', async t => {
  const entered = Promise.withResolvers(), staleResult = Promise.withResolvers();
  const table = await planningTable(t,{resolve:() => { entered.resolve(); return staleResult.promise; }});
  const pending = table.run();
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('resolver did not run'))]);
    table.lease.abort();
    const interrupted = await pending;
    assert.deepEqual(interrupted.moves.slice(1).map(move=>move.actionId),['inspect']);
    assert.ok(!JSON.stringify(await table.f.archive.read('plan-session',table.id)).includes('maxPrice'));
    const reopened = new Archive(table.f.archive.path);
    await reopened.open();
    const restored = new Tables(reopened,table.f.tables.whale,() => assert.fail(),new AbortController().signal);
    restored.registerGame({id:'plan',title:'重载的游戏'},table.rules,new AbortController().signal);
    await restored.human('plan-session',{op:'retry',id:table.id});
    await restored.jobs.get(table.id);
    const final = await restored.replay('plan-session',table.id);
    assert.deepEqual(final.moves.slice(1).map(move=>move.actionId),['inspect','pass']);
    assert.equal(table.resolutions(),1);
  } finally { staleResult.resolve('buy'); }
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
