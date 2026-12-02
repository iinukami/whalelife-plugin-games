/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWhale } from '../src/whale.mjs';

function match(label = '本桌私有标记') {
  return { id: label + 'ID', sessionId: 'not-model-input', controlSecret: 'private control token',
    view: { current: 1, title: label, actions: [{ id: 'buy', label: '买下书店' }] },
    events: [{ seq: 1, seat: 0, text: label + '聊天' }] };
}

function fixture(run, { immediate = false, isolatedContext } = {}) {
  const controller = new AbortController();
  let tool;
  const calls = [];
  const host = { signal: controller.signal, tools: { registerTransient(t) { tool = t; } }, sessions: {isolatedContext} };
  host.sessions[immediate ? 'runTransient' : 'enqueueTransient'] = async input => {
    calls.push(input);
    const session = { id: input.sessionId, peer: input.sessionId, personaId: input.persona ?? 'whale', channel: 'plugin',
      account: 'games', origin: { ...input.origin, plugin: 'games' }, transientContext: true, contextScope:input.context?.mode };
    return run(input, (changes, args = {}) => tool.run(args, { ...session, ...changes }), session);
  };
  return { whale: createWhale(host), controller, calls, read: session => tool.run({}, session) };
}

test('only the transient tool sees the board; final and actions return to the game', async () => {
  const table = match();
  const f = fixture((input, read) => {
    assert.doesNotMatch(JSON.stringify(input), /本桌私有标记|买下书店|private control token/);
    assert.equal(input.permission, undefined, 'respect host persona permissions, including off');
    assert.equal(input.beforeRun(), true);
    table.events[0].text = 'mutated after enqueue';
    const result = read();
    assert.equal(result.receipt, null);
    assert.equal(result.content.mode, 'turn');
    assert.equal(result.content.view.title, '本桌私有标记');
    assert.equal(result.content.events[0].text, '本桌私有标记聊天');
    assert.doesNotMatch(JSON.stringify(result), /not-model-input|private control token/);
    return '{"action":"buy","say":"我来试试。"}';
  });
  assert.deepEqual(await f.whale.decide({ sessionId: 's', match: table, mode: 'turn' }),
    { action: 'buy', say: '我来试试。', personaId: 'whale' });
});

test('a no-tool model gets no board and cannot submit even a legal-looking action', async () => {
  const f = fixture(input => { assert.doesNotMatch(JSON.stringify(input), /本桌私有标记/); return '{"action":"buy"}'; });
  await assert.rejects(f.whale.decide({ sessionId: 's', match: match(), mode: 'turn' }), /未读取/);
});

test('only an explicit host capability enables isolated requests, including immediate transient execution', async () => {
  const table = {...match(), inputContextMode:'table', modelView:{}, personaId:'pinned'};
  table.view.rules = '公开玩法';
  for (const marker of [undefined, false, 'true']) {
    const f = fixture(() => assert.fail('unavailable scope dispatched a model request'), {isolatedContext:marker});
    assert.equal(f.whale.tableContextAvailable, false);
    await assert.rejects(f.whale.decide({sessionId:'s',match:table,mode:'chat'}), /仅本桌/);
  }
  for (const immediate of [true, false]) {
    const f = fixture((input, read) => {
      assert.deepEqual(input.context, {mode:'isolated', tools:['games_table_now']});
      assert.equal(input.persona, 'pinned');
      assert.equal(read({contextScope:undefined}).content.available, false);
      assert.equal(read().content.view.rules, table.view.rules);
      return '{}';
    }, {immediate, isolatedContext:true});
    await f.whale.decide({sessionId:'s',match:table,mode:'chat'});
  }
  const full = fixture((input, read) => { assert.ok(!Object.hasOwn(input,'context')); read(); return '{}'; }, {isolatedContext:true});
  await full.whale.decide({sessionId:'s',match:match(),mode:'chat'});
});

test('decision payload uses the public summary and recent window; current job can page history and request the full public board', async t => {
  const table = match();
  Object.assign(table, { roles: ['human','whale'], seenChat: 7,
    modelView: { shop: '书店', current: 0, actions: [{ id: 'invented' }] } });
  Object.assign(table.view, { players: [{ name: '玩家' }, { name: '鲸鲸' }], round: 8,
    animation: '展示层标记'.repeat(5000), actions: [{ id: 'buy', label: '买下书店' }, { id: 'pass', label: '放弃' }] });
  table.events = Array.from({length:72}, (_, i) => ({
    seq: i + 1, kind: [1,11,65].includes(i) ? 'chat' : 'action', seat:i % 2 ? 0 : 1, text:'事件' + (i + 1),
    requestId:'不应进入模型的请求凭据',
  }));
  let initialBytes;
  const f = fixture((_input, read) => {
    assert.equal(read({}, {fullView:true}).content.available, false);
    assert.equal(read({}, {beforeSeq:70}).content.available, false);
    const initial = read().content;
    initialBytes = Buffer.byteLength(JSON.stringify(initial));
    assert.equal(initial.view.shop, '书店');
    assert.equal(initial.view.current, 1);
    assert.equal(initial.view.round, 8);
    assert.deepEqual(initial.view.actions, table.view.actions);
    assert.deepEqual(initial.seats, [{ name:'玩家',role:'human' }, { name:'鲸鲸',role:'whale' }]);
    assert.deepEqual(initial.unansweredChat.map(e => e.seq), [12]);
    assert.equal(initial.events.length, 16);
    assert.doesNotMatch(JSON.stringify(initial), /展示层标记|invented|不应进入模型的请求凭据/);
    let cursor = initial.beforeSeq;
    const sequence = initial.events.map(e => e.seq);
    while (cursor) {
      const page = read({}, {beforeSeq:cursor});
      assert.equal(page.receipt, null);
      assert.equal(page.content.view, undefined);
      sequence.unshift(...page.content.events.map(e => e.seq));
      cursor = page.content.beforeSeq;
    }
    assert.deepEqual(sequence, table.events.map(e => e.seq));
    assert.deepEqual(read({}, {fullView:true}).content.view, table.view);
    assert.equal(read({}, {beforeSeq:'12'}).content.available, false);
    assert.equal(read({ id:'another-session' }, {fullView:true}).content.available, false);
    return '{"action":"pass"}';
  });
  assert.equal((await f.whale.decide({sessionId:'s',match:table,mode:'turn'})).action, 'pass');
  const previousBytes = Buffer.byteLength(JSON.stringify({ view:table.view, events:table.events }));
  t.diagnostic(`Synthetic table: first tool payload ${initialBytes} UTF-8 bytes; former view and events ${previousBytes} bytes`);
  assert.ok(initialBytes < previousBytes / 10, `model-bound fixture payload: ${initialBytes} vs ${previousBytes} bytes`);
  const invalid = fixture((_input, read) => {read(); return '{"action":"invented"}';});
  await assert.rejects(invalid.whale.decide({sessionId:'s',match:table,mode:'turn'}), /不可用/);
});

test('reflection sees the whole supplied settlement timeline; postgame can speak or remain silent and cannot act', async () => {
  const table = match();
  table.view = { finished:true, actions:[], rankings:[{seat:0,place:1},{seat:1,place:2}] };
  table.modelView = { result:'终局' };
  table.events = Array.from({length:35}, (_, i) => ({ seq:i+1, seat:0, kind:'action', text:'第'+(i+1)+'步' }));
  let answer = '{"say":"是的，我们收桌啦。"}';
  const f = fixture((_input, read) => {
    const current = read().content;
    assert.deepEqual(current.view.rankings, table.view.rankings);
    if (current.mode === 'reflection') {
      assert.deepEqual(current.events.map(e => e.text), table.events.map(e => e.text));
      assert.equal(current.beforeSeq, undefined);
      return '{"reflection":"收桌的那一刻很开心。"}';
    }
    assert.equal(current.mode,'postgame');
    assert.ok(current.events.length < table.events.length);
    assert.equal(current.events.at(-1).phase,'postgame');
    return answer;
  });
  assert.equal((await f.whale.decide({sessionId:'s',match:table,mode:'reflection'})).reflection,'收桌的那一刻很开心。');
  table.events.push({seq:36,kind:'chat',seat:0,text:'收桌了吗？',phase:'postgame'});
  assert.equal((await f.whale.decide({sessionId:'s',match:table,mode:'postgame'})).say,'是的，我们收桌啦。');
  answer = '{}';
  assert.equal((await f.whale.decide({sessionId:'s',match:table,mode:'postgame'})).say,undefined);
  answer = '{"action":"again"}';
  await assert.rejects(f.whale.decide({sessionId:'s',match:table,mode:'postgame'}), /不属于/);
});

test('wrong routing, missing isolation, wrong persona, expired and unrelated sessions have no read', async () => {
  let route;
  const table = { ...match(), personaId: 'pinned' };
  const f = fixture((input, read, source) => {
    route = source;
    assert.equal(input.persona, 'pinned');
    for (const wrong of [ { id: 'other' }, { peer: 'other' }, { account: 'other' }, { channel: 'web' },
      { origin: { ...source.origin, plugin: 'other' } }, { origin: { ...source.origin, action: 'another call' } },
      { personaId: 'not-pinned' }, { transientContext: false }, { signal: AbortSignal.abort() } ]) {
      assert.deepEqual(read(wrong), { content: { available: false }, receipt: null });
    }
    assert.equal(read().content.mode, 'chat');
    return '{}';
  });
  assert.deepEqual(await f.whale.decide({ sessionId: 's', match: table, mode: 'chat' }), { personaId: 'pinned' });
  assert.deepEqual(f.read(route), { content: { available: false }, receipt: null });
  assert.deepEqual(f.read(undefined), { content: { available: false }, receipt: null });
});

test('overlapping calls cannot read other pending tables, even in one host session', async () => {
  const held = [];
  const f = fixture((input, read) => new Promise(resolve => held.push({ input, read, resolve })));
  const tasks = ['s', 's', 'other'].map((sessionId, i) => f.whale.decide({ sessionId, match: match('desk' + i), mode: 'chat' }));
  assert.equal(new Set(held.map(call => call.input.origin.action)).size, 3);
  for (const [index, entry] of held.entries()) {
    assert.equal(entry.read().content.view.title, 'desk' + index);
    entry.resolve('{}');
  }
  await Promise.all(tasks);
});

test('opted-in reflection is separate from table statements and has no mutators or durable writes', async () => {
  const f = fixture((_input, read) => {
    assert.equal(read().content.mode, 'reflection');
    return '```json\n{"reflection":"我还记得你把码头留给了我。"}\n```';
  }, { immediate: true });
  assert.deepEqual(await f.whale.decide({ sessionId: 's', match: match(), mode: 'reflection' }),
    { reflection: '我还记得你把码头留给了我。', personaId: 'whale' });
});

test('bad responses stay outside the game; errors do not quote model output', async () => {
  const cases = [ ['turn', '本桌私有标记'], ['turn', '[]'], ['turn', '{"action":"unknown"}'], ['turn', '{}'],
    ['turn', '{"action":"buy","say":false}'], ['chat', '{"action":"buy"}'], ['reflection', '{"reflection":" "}'],
    ['reflection', '{"reflection":"x","save":true}'], ['chat', JSON.stringify({ say: '鲸'.repeat(2001) })] ];
  for (const [mode, final] of cases) {
    const f = fixture((_input, read) => { read(); return final; });
    await assert.rejects(f.whale.decide({ sessionId: 's', match: match(), mode }), error => {
      assert.doesNotMatch(error.message, /本桌私有标记/);
      return true;
    });
  }
});

test('withdrawal and host stop revoke table access and discard a late model result', async () => {
  for (const stopHost of [false, true]) {
    let release, readPending;
    const f = fixture((_input, read) => new Promise(resolve => { readPending = read; read(); release = resolve; }));
    const own = new AbortController();
    const pending = f.whale.decide({ sessionId: 's', match: match(), mode: 'turn', signal: own.signal });
    (stopHost ? f.controller : own).abort(Error('stopped'));
    assert.equal(f.calls[0].beforeRun(), false);
    assert.equal(readPending().content.available, false);
    release('{"action":"buy"}');
    await assert.rejects(pending, /stopped/);
  }
});

test('unavailable host and host failures never fall back to durable chat or bot decisions', async () => {
  let ordinary = 0;
  const whale = createWhale({ sessions: { run() { ordinary++; }, enqueue() { ordinary++; } }, tools: {} });
  await assert.rejects(whale.decide({ sessionId: 's', match: match(), mode: 'turn' }), /缺少临时/);
  assert.equal(ordinary, 0);
  const f = fixture(() => { throw Error('host paused'); });
  await assert.rejects(f.whale.decide({ sessionId: 's', match: match(), mode: 'turn' }), /host paused/);
  for (const current of [0, 2]) {
    const table = match(); table.view.current = current;
    await assert.rejects(f.whale.decide({ sessionId: 's', match: table, mode: 'turn' }), /没有轮到/);
  }
  assert.equal(f.calls.length, 1);
});
