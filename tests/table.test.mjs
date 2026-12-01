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
import { transcribe } from '../src/plugin.mjs';
import * as rules from '../sub/whale-bay/engine.mjs';

async function fixture(t) {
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
  }, () => assert.fail('关闭感想不应写入记忆'), lifetime.signal);
  tables.registerGame({ id: 'whale-bay', title: '鲸湾开店' },
    { ...rules, newGame: () => rules.newGame(3) }, lifetime.signal);
  const id = await tables.start('session-a', 'whale-bay', false, {inviteWhale:true});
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
  await writeFile(join(f.archive.path, 'settings.json'), '{}');
  assert.equal((await opened()).settings.keepReflection, true);
  const update = f.tables.serialize(() => f.archive.configure(false));
  const start = f.tables.start('session-b', 'whale-bay', undefined, {inviteWhale:true});
  const [, id] = await Promise.all([update, start]);
  const restored = await opened();
  assert.equal(restored.settings.keepReflection, false);
  assert.equal((await restored.read('session-b', id)).keepReflection, false);
  await f.archive.configure(true);
  assert.equal((await f.read()).keepReflection, false);
});

test('a saved table from before seat roles keeps the original invited whale and can resume', async t => {
  const f = await fixture(t);
  const saved = await f.read();
  delete saved.roles;
  delete saved.seating;
  for (const player of saved.state.players) delete player.role;
  saved.state.current = 1;
  saved.view = rules.view(saved.state);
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
