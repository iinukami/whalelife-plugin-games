/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { firstTable } from './model-table.mjs';

export const contextMarkers = {
  priorConversation:'日常聊天夹具：昨天在码头捡到了贝壳。',
  priorFact:'宿主全局事实夹具：工作室挂着一只橘色风筝。',
  priorLocalFact:'本会话事实夹具：钥匙挂在帆船旁边。',
  basePersona:'人格夹具：喜欢用海鸟来比喻天气。',
};
const tableChat = '仅本桌专属标记：码头上亮起了青色灯笼。';
const postgameChat = '仅本桌结算提问：还记得码头上亮起的灯吗？';
const reflection = '今晚坐在桌边觉得很开心。';

export function assertIsolatedRequest(request, allowedTools) {
  const {basePersona,priorConversation,priorFact,priorLocalFact} = contextMarkers;
  const wire = JSON.stringify(request.messages);
  assert.ok(wire.includes(basePersona), 'the isolated request retained the invited persona');
  for (const marker of [priorConversation,priorFact,priorLocalFact]) {
    assert.ok(!wire.includes(marker), 'the isolated request included a non-table history/fact marker');
  }
  const actualTools = (request.tools ?? []).map(tool => tool.function.name).sort();
  assert.deepEqual(actualTools, [...allowedTools].sort(), 'advertised tools are limited to this table task');
}

export async function checkSupportedInputMode({app,catalog,read,post,wait,session,oldId,game,seatName,reply,contextReceipts,priorReceipt}) {
  await post({op:'settings',contextMode:'summary'});
  await post({op:'settings',inputContextMode:'table'});
  await app.runtime.action('games','reload');
  assert.deepEqual((await catalog()).settings,{keepReflection:true,contextMode:'summary',inputContextMode:'table'});

  let calls = 0;
  const readTable = () => reply('', [{id:'read-isolated-' + ++calls,name:'games_table_now',arguments:'{}'}]);
  // The default changed, but an already finished pre-setting table still receives the full context.
  const previousModel = app.llm.chat;
  try {
    app.llm.chat = async ({messages}) => {
      const wire = JSON.stringify(messages);
      for (const marker of Object.values(contextMarkers)) assert.ok(wire.includes(marker), 'old table lost full input');
      const table = firstTable({messages});
      if (!table) return readTable();
      assert.equal(table.mode,'postgame');
      return reply(JSON.stringify({say:'旧桌仍然记得日常谈话。'}));
    };
    await post({op:'chat',id:oldId,text:'旧桌输入模式检查',requestId:'legacy-scope-check'});
    const end = Date.now() + 10_000;
    for (;;) {
      const {match} = await read('?id=' + oldId);
      assert.equal(match.inputContextMode,'full');
      if (match.events.at(-1).text === '旧桌仍然记得日常谈话。') break;
      assert.ok(Date.now() < end, 'old table did not reply under its original input mode');
      await delay(30);
    }

    const seen = new Set();
    app.llm.chat = async request => {
      assertIsolatedRequest(request,['games_table_now']);
      assert.ok(!JSON.stringify(request.messages).includes(priorReceipt),'an isolated table saw another table’s receipt');
      const table = firstTable(request);
      if (!table) return readTable();
      assert.ok(table.events.some(e => e.text === tableChat),'table-local public conversation missing');
      assert.deepEqual(table.view.fixturePerspective,{player:seatName,mode:table.mode});
      seen.add(table.mode);
      if (table.mode === 'turn') return reply(JSON.stringify({action:table.view.actions[0].id}));
      if (table.mode === 'reflection') {
        assert.ok(!table.events.some(e => e.phase === 'postgame'));
        return reply(JSON.stringify({reflection}));
      }
      if (table.mode === 'chat') return reply(JSON.stringify({say:'我看到了！'}));
      assert.equal(table.mode,'postgame');
      assert.ok(table.events.some(e => e.phase === 'postgame' && e.text === postgameChat));
      return reply(JSON.stringify({say:'还记得呢。'}));
    };
    await post({op:'start',gameId:game.id,seating:{inviteWhale:true,botCount:0}});
    const {active} = await read();
    assert.equal(active.inputContextMode,'table');
    assert.equal(active.contextMode,'summary');
    await post({op:'chat',id:active.id,text:tableChat,requestId:'local-scope-chat'});
    await wait(s => !s.busy && s.active.events.some(e => e.text === '我看到了！'));
    await post({op:'settings',inputContextMode:'full'});
    await app.runtime.action('games','reload');
    assert.equal((await catalog()).settings.inputContextMode,'full');
    assert.equal((await read()).active.inputContextMode,'table');
    for (let i = 0; i < 2; i++) {
      const board = (await read()).active;
      await post({op:'action',id:board.id,version:board.version,action:board.view.actions[0].id});
      await wait(s => !s.busy && !s.error &&
        (s.active.finished ? s.active.reflectionStatus === 'saved' : s.active.view.current === 0));
    }
    await post({op:'chat',id:active.id,text:postgameChat,requestId:'local-scope-postgame'});
    await wait(s => !s.busy && s.active.events.some(e => e.text === '还记得呢。'));
    assert.deepEqual([...seen].sort(), ['chat','postgame','reflection','turn']);

    let ordinary;
    app.llm.chat = async ({messages}) => { ordinary = JSON.stringify(messages); return reply('好。'); };
    await app.sessions.chat(session,'继续之前的日常话题。',() => {});
    for (const marker of Object.values(contextMarkers)) assert.ok(ordinary.includes(marker));
    assert.equal(ordinary.includes(reflection),contextReceipts);
    assert.ok(!ordinary.includes(tableChat) && !ordinary.includes(postgameChat));
  } finally { app.llm.chat = previousModel; }
}
