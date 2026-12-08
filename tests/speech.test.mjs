/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWhale, speechTurnData } from '../src/whale.mjs';

function record() {
  return {title:'鹭岛', roles:['human','whale'],
    view:{current:1, round:3, actions:[{id:'greet',label:'致意'}],
      players:[{name:'船长'},{name:'鲸鲸'}], board:['不应送出的棋盘']},
    events:[{kind:'chat',seat:0,text:'最早的一句'}]};
}

const declaration = {action:'greet', result:{名次:1, 结局:'同分'}};

test('speech input carries the result and the latest six attributed chat messages across action windows', () => {
  const match = record();
  const expected = [];
  for (let i = 0; i < 6; i++) {
    const text = `第 ${i} 句 🐳\n  保留原文`, seat = i % 2;
    expected.push([match.view.players[seat].name,text]);
    match.events.push({kind:'chat',seat,text,requestId:'内部请求标记'});
    for (let j = 0; j < 17; j++) match.events.push({kind:'action',seat,text:'行动流水'});
  }
  const packet = speechTurnData(match,declaration);
  assert.deepEqual(packet, {游戏:'鹭岛',本席:'鲸鲸',轮数:3,结果:declaration.result,最近桌聊:expected});
  assert.notEqual(packet.结果,declaration.result);
  match.view.players[0].name = match.view.players[1].name;
  const tied = speechTurnData(match,declaration);
  assert.notEqual(tied.最近桌聊[0][0],tied.最近桌聊[1][0]);
  assert.equal(tied.本席,tied.最近桌聊[1][0]);
});

test('a speech declaration needs a public JSON result and a unique matching action', () => {
  const match = record();
  for (const result of ['我赢了。', [['一号',1,120]], {draw:true}]) {
    assert.deepEqual(speechTurnData(match,{...declaration,result}).结果,result);
  }
  const cycle = {};
  cycle.loop = cycle;
  for (const result of [null,[],{},'  ',{n:Infinity},{when:new Date(0)},cycle,'鲸'.repeat(24_000)]) {
    assert.equal(speechTurnData(match,{...declaration,result}),null);
  }
  assert.equal(speechTurnData(match,{...declaration,action:'another'}),null);
  match.view.actions.push({id:'pass'});
  assert.equal(speechTurnData(match,declaration),null);
});

test('speech queues a no-tool protected task for the bound persona and accepts direct Unicode text', async () => {
  const data = speechTurnData(record(),declaration);
  const controller = new AbortController();
  let response = ' 蓝港再见！🐳 ', calls = 0, onStart;
  const sessions = {isolatedContext:true, transientTaskData:true,
    async enqueueTransient(input) {
      calls++;
      onStart = input.beforeRun;
      assert.ok(onStart());
      assert.equal(input.persona,'bound');
      assert.equal(input.sessionId,'original-session');
      assert.deepEqual(input.context,{mode:'isolated',tools:[]});
      assert.deepEqual(input.task,{data});
      assert.ok(!input.text.includes('鹭岛'));
      return response;
    }};
  const whale = createWhale({sessions,signal:controller.signal});
  const speak = () => whale.speak({sessionId:'original-session',personaId:'bound',data});
  assert.equal(whale.speechAvailable,true);
  assert.deepEqual(await speak(),{say:'蓝港再见！🐳',personaId:'bound'});
  for (response of ['', {}, '鲸'.repeat(2001)]) await assert.rejects(speak);
  assert.equal(calls,4);
  controller.abort();
  assert.equal(onStart(),false);
  await assert.rejects(speak);
  assert.equal(calls,4);
  for (const missing of [{isolatedContext:'true'},{transientTaskData:false},{enqueueTransient:undefined}]) {
    const old = createWhale({sessions:{...sessions,...missing}});
    assert.equal(old.speechAvailable,false);
    await assert.rejects(() => old.speak({sessionId:'a',personaId:'p',data}));
  }
});
