/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWhale, recentActionTexts } from '../src/whale.mjs';

function match(label = '本桌私有标记') {
  return { id: label + 'ID', sessionId: 'not-model-input', controlSecret: 'private control token',
    view: { current: 1, title: label, actions: [{ id: 'buy', label: '买下书店' }] },
    events: [{ seq: 1, seat: 0, text: label + '聊天' }] };
}

function fixture(run, { immediate = false, isolatedContext, transientTaskData, currentPersona } = {}) {
  const controller = new AbortController();
  let tool;
  const calls = [];
  const tools = { registerTransient(t) { tool = t; } };
  const host = {signal:controller.signal, tools, sessions:{isolatedContext,transientTaskData,currentPersona,current:async () => 's'}};
  host.sessions[immediate ? 'runTransient' : 'enqueueTransient'] = async input => {
    calls.push(input);
    const session = { id: input.sessionId, peer: input.sessionId, personaId: input.persona ?? 'whale', channel: 'plugin',
      account: 'games', origin: { ...input.origin, plugin: 'games' }, transientContext: true,
      contextScope: input.context?.mode ?? (input.task?.excludeTools ? 'task' : undefined) };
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
    assert.doesNotMatch(result.content.instruction, /payload/);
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

test('AI action payloads are bound to the exact offered action and kept distinct from chat and plans', async () => {
  const table = {...match(), personaId:'invited', modelView:{scene:'码头'}};
  const note = '看看门上 #7 的号牌。';
  table.view.actions = [
    {id:'look', label:'察看', payload:{type:'text', required:true, label:'动作描述'}},
    {id:'look#7', label:'察看指定位置', payload:{type:'json', placeholder:'船号'}},
    {id:'wait', label:'等待'},
  ];
  function turn(answer) {
    const f = fixture(input => {
      assert.deepEqual(input.task.data.view.actions, table.view.actions);
      assert.match(input.text, /payload.*2000/);
      assert.doesNotMatch(input.text, /动作描述|察看指定位置/);
      return JSON.stringify(answer);
    }, {transientTaskData:true});
    return f.whale.decide({sessionId:'s', match:table, mode:'turn', turnPlanSpec:{next:'可选行动'}});
  }
  for (const answer of [{action:'look', payload:note, say:'稍等', plan:{next:'wait'}},
    {action:'look#7',payload:{boat:7}}, {action:'look#7'}, {action:'wait'}]) {
    assert.deepEqual(await turn(answer), {...answer, personaId:'invited'});
  }
  await assert.rejects(turn({action:'look#other'}), /不可用/);
  await assert.rejects(turn({action:'look'}), /请填写/);
  await assert.rejects(turn({action:'look',payload:{}}), /非空文字/);
  await assert.rejects(turn({action:'look',payload:'鲸'.repeat(2001)}), /2000/);
  await assert.rejects(turn({action:'look#7',payload:note}), /JSON 对象/);
  await assert.rejects(turn({action:'wait',payload:note}), /不接受/);
  const chat = fixture((_input,read) => { read(); return '{"payload":"行动"}'; });
  await assert.rejects(chat.whale.decide({sessionId:'s', match:table, mode:'chat'}), /不属于/);
});

test('protected first input can decide with the complete table packet, and supplemental reads remain scoped', async () => {
  const table = {...match(),modelView:{board:'码头'},personaId:'pinned'};
  table.view.rules = '按掷骰点数移动';
  for (const scope of ['full','table']) {
    const f = fixture((input,read) => {
      assert.equal(input.task.data.view.actions[0].id,'buy');
      assert.equal(input.task.data.events[0].text, table.events[0].text);
      assert.equal(input.task.data.mode,'turn');
      assert.equal(input.task.data.view.rules,table.view.rules);
      assert.equal(Object.keys(input.task.data.view)[0],'rules');
      assert.ok(!JSON.stringify(input.text).includes(table.events[0].text));
      if (scope === 'table') assert.deepEqual(input.context,{mode:'isolated',tools:['games_table_now']});
      else {
        assert.equal(input.context,undefined);
        assert.deepEqual(input.task.excludeTools,['games_replay','games_view_frame']);
      }
      return '{"action":"buy"}';
    },{isolatedContext:true,transientTaskData:true});
    const answer = await f.whale.decide({sessionId:'s',match:{...table,inputContextMode:scope},mode:'turn'});
    assert.deepEqual(answer,{action:'buy',personaId:'pinned'});
    assert.equal(f.calls.length,1);
  }
  const detail = fixture((_input,read) => {
    assert.equal(read({id:'unrelated'},{fullView:true}).content.available,false);
    assert.equal(read({contextScope:undefined},{fullView:true}).content.available,false);
    assert.deepEqual(read({}, {fullView:true}).content.view,table.view);
    return '{}';
  },{transientTaskData:true});
  await detail.whale.decide({sessionId:'s',match:table,mode:'chat'});
  for (const marker of [undefined, false, 'true']) {
    const legacy = fixture((input,read) => {
      assert.ok(!Object.hasOwn(input,'task'));
      assert.equal(read().content.mode,'chat');
      return '{}';
    }, {transientTaskData:marker});
    await legacy.whale.decide({sessionId:'s',match:table,mode:'chat'});
  }
});

test('oversized or deeply nested protected material falls back before dispatch to a full transient tool read', async () => {
  const deep = Array.from({length:24}).reduce(obj => ({child:obj}),{leaf:'公开叶节点'});
  for (const extra of ['鲸'.repeat(24_000),deep]) {
    const table = {...match(),personaId:'pinned'};
    table.view.extra = extra;
    const f = fixture((input,read) => {
      assert.equal(input.task.data,null);
      assert.doesNotMatch(input.text,/公开叶节点|本桌私有标记|鲸鲸鲸/);
      assert.equal(read({},{fullView:true}).content.available,false);
      assert.deepEqual(read().content.view.extra,extra);
      return '{"action":"buy"}';
    }, {transientTaskData:true});
    assert.equal((await f.whale.decide({sessionId:'s',match:table,mode:'turn'})).action,'buy');
    assert.equal(f.calls.length,1);
  }
});

test('read the host persona for a new invitation and pin old saves before the first direct decision', async () => {
  let active = '第一次受邀的人格', lookups = 0;
  const f = fixture((input,read) => {
    active = '入队后新选的人格';
    assert.equal(input.persona,'第一次受邀的人格');
    assert.ok(input.task.data);
    assert.equal(read({personaId:active},{fullView:true}).content.available,false);
    return '{"action":"buy"}';
  }, {transientTaskData:true, currentPersona:async () => { lookups++; return active; }});
  assert.equal(await f.whale.invitedPersona(),active);
  const result = await f.whale.decide({sessionId:'s',match:match(),mode:'turn'});
  assert.deepEqual(result,{action:'buy',personaId:'第一次受邀的人格'});
  await f.whale.decide({sessionId:'s',match:{...match(),personaId:result.personaId},mode:'turn'});
  assert.equal(lookups,2,'reopened bound tables keep their invitation without reading the new active persona');
  const legacy = fixture((input,read) => {
    assert.equal(input.task.data,null);
    assert.equal(input.persona,undefined);
    assert.equal(read().content.mode,'chat');
    return '{}';
  }, {transientTaskData:true});
  assert.equal(await legacy.whale.invitedPersona(),undefined);
  assert.deepEqual(await legacy.whale.decide({sessionId:'s',match:match(),mode:'chat'}),{personaId:'whale'});
  for (const currentPersona of [async () => ' ', async () => {throw Error('请先选择有效人格');}]) {
    const invalid = fixture(() => assert.fail('missing host persona cannot dispatch'),{transientTaskData:true,currentPersona});
    await assert.rejects(invalid.whale.decide({sessionId:'s',match:match(),mode:'chat'}), /有效.*人格/);
  }
});

test('the action text hints match the exact public event window, including duplicate real moves', () => {
  const events = Array.from({length:20}, (_,i) => ({seq:i+1,kind:'action',text:'走'+i}));
  events[10].kind = 'chat';
  events[19].text = events[18].text;
  for (const mode of ['turn','chat','postgame']) {
    assert.deepEqual(recentActionTexts(events,mode), events.slice(4).filter(e => e.kind === 'action').map(e => e.text));
  }
  assert.deepEqual(recentActionTexts(events,'reflection'),events.filter(e => e.kind === 'action').map(e => e.text));
});

test('only an offered turn accepts a bounded plan and a malformed plan never cancels the first legal action', async () => {
  const table = match();
  const spec = {format:{name:'string'}, rules:'仅当条件匹配时走下一步'};
  let offered = spec, plan = {name:'测试计划'};
  const f = fixture((_input, read) => {
    assert.deepEqual(read().content.turnPlanSpec,offered);
    return JSON.stringify({action:'buy',plan});
  });
  const turn = () => f.whale.decide({sessionId:'s',match:table,mode:'turn',turnPlanSpec:offered});
  assert.deepEqual((await turn()).plan,plan);
  for (const malformed of [null, [], true, '想法', {name:'鲸'.repeat(1400)}]) {
    plan = malformed;
    const answer = await turn();
    assert.equal(answer.action,'buy');
    assert.ok(!Object.hasOwn(answer,'plan'));
  }
  offered = undefined;
  plan = {name:'没提供条件'};
  assert.ok(!Object.hasOwn(await turn(),'plan'));
  const badSpec = fixture((_input,read) => {
    assert.equal(read().content.turnPlanSpec,undefined);
    return JSON.stringify({action:'buy',plan});
  });
  for (const turnPlanSpec of [{text:'鲸'.repeat(6000)}, {threshold:NaN}, {deadline:new Date(0)}, {limits:undefined}]) {
    const safe = await badSpec.whale.decide({sessionId:'s',match:table,mode:'turn',turnPlanSpec});
    assert.equal(safe.action,'buy');
    assert.ok(!Object.hasOwn(safe,'plan'));
  }
  const unsolicited = fixture((_input,read) => { read(); return '{"plan":{}}'; });
  await assert.rejects(unsolicited.whale.decide({sessionId:'s',match:table,mode:'chat',turnPlanSpec:spec}), /不属于/);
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
    seq:i + 1, at:'2026-01-01T00:00:00.000Z', round:8,
    kind:[1,11,65].includes(i) ? 'chat' : 'action', seat:i % 2 ? 0 : 1, text:'事件' + (i + 1),
    requestId:'不应进入模型的请求凭据',
  }));
  Object.assign(table.events.at(-2), {automatic:'forced',planFromSeq:2});
  Object.assign(table.events.at(-1), {automatic:'plan',planFromSeq:70});
  table.events[0].payload = '查看灯塔';
  table.events.at(-1).payload = {room:'阁楼'};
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
    assert.ok(initial.events.some(Array.isArray));
    const unpacked = initial.events.map(row => Array.isArray(row)
      ? {kind:'action', ...Object.fromEntries(row.map((value, i) => [initial.actionEventFields[i], value]))}
      : row);
    assert.equal(unpacked.at(-2).automatic,'forced');
    assert.equal(unpacked.at(-2).planFromSeq,undefined);
    assert.equal(unpacked.at(-1).automatic,'plan');
    assert.equal(unpacked.at(-1).planFromSeq,70);
    assert.deepEqual(unpacked.at(-1).payload, {room:'阁楼'});
    assert.doesNotMatch(JSON.stringify(initial), /展示层标记|invented|不应进入模型的请求凭据/);
    let cursor = initial.beforeSeq;
    const sequence = unpacked.map(e => e.seq);
    while (cursor) {
      const page = read({}, {beforeSeq:cursor});
      assert.equal(page.receipt, null);
      assert.equal(page.content.view, undefined);
      if (!page.content.beforeSeq) assert.equal(page.content.events[0].payload, '查看灯塔');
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
  table.events[0].payload = '先去码头';
  let answer = '{"say":"是的，我们收桌啦。"}';
  const f = fixture((_input, read) => {
    const current = read().content;
    assert.deepEqual(current.view.rankings, table.view.rankings);
    if (current.mode === 'reflection') {
      assert.deepEqual(current.events.map(e => e.text), table.events.map(e => e.text));
      assert.equal(current.events[0].payload, '先去码头');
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
