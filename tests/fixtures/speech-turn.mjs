/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { assertIsolatedRequest, contextMarkers } from './input-context.mjs';
import { firstTable, isSummaryWrite } from './model-table.mjs';

const gameId = 'speech-turn';
const title = '隔离航程发言夹具';
const speechInstruction = '用自己的口吻，按本桌结果和最近桌聊对同桌说一句简短的话。直接返回这句发言。';
const privateBoard = '仅普通回合可见的航线布局夹具';
const actionLog = '逐格通过航标夹具';
const result = {名次:2,得分:17};
const players = [{name:'领航员',role:'human'},{name:'鲸鲸',role:'whale'}];
const speechStage = 18;
const adapter = {
  newGame:() => 0,
  view(stage) {
    const actions = stage === 0 ? [{id:'start'}] : stage < speechStage ? [{id:'walk',forced:true}] :
      stage === speechStage ? [{id:'finish-speech'}] : stage === speechStage + 1 ? [{id:'north'},{id:'south'}] : [];
    return {stage,players,current:stage ? 1 : 0, round:4,rounds:4,finished:!actions.length,
      board:[privateBoard],actions:actions.map(a => ({...a,label:a.id}))};
  },
  act(stage, action) {
    assert.ok(adapter.view(stage).actions.some(a => a.id === action));
    return {state:stage+1,events:[actionLog + ' ' + stage]};
  },
  speechTurn(view,{seat}) {
    assert.equal(seat,1);
    return view.stage === speechStage ? {action:'finish-speech',result} : null;
  },
};

export async function checkSpeechTurn({app,post,read,wait,session,isolated,prepared,seatName,reply}) {
  const originalModel = app.llm.chat;
  const registration = new AbortController();
  try {
    await app.runtime.services.get('games').value.registerGame({id:gameId,title},adapter,registration.signal);
    const enabled = isolated && prepared;
    for (const scope of isolated ? ['full','table'] : ['full']) {
      const chat = [];
      const saying = '试验航程' + scope + '：下次在灯塔边见！';
      const summary = '我记得这次同行的感受。';
      const modes = new Set();
      let tryEmpty = true, speeches = 0, ordinary = false;
      app.llm.chat = async request => {
        const wire = JSON.stringify(request.messages);
        if (ordinary) {
          assert.ok(wire.includes(contextMarkers.priorConversation));
          assert.equal(wire.includes(summary),scope === 'table');
          for (const quote of [saying,chat[0][1],privateBoard]) assert.ok(!wire.includes(quote));
          return reply('日常回复。');
        }
        if (isSummaryWrite(request)) return reply('已记下。');
        const last = request.messages.at(-1);
        if (last.role === 'user' && last.content.includes(speechInstruction)) {
          assert.equal(enabled,true);
          assertIsolatedRequest(request,[]);
          for (const marker of [privateBoard,actionLog,chat[0][1],chat[1][1]]) assert.ok(!wire.includes(marker));
          const lines = last.content.trimEnd().split('\n');
          assert.equal(lines.at(-1),'【临时任务参考资料 · JSON 引用结束】');
          assert.deepEqual(JSON.parse(lines.at(-2)),{
            游戏:title,本席:seatName,轮数:4,结果:result,最近桌聊:chat.slice(-6),
          });
          speeches++;
          return reply(tryEmpty ? '  ' : saying);
        }
        if (scope === 'full') {
          for (const marker of Object.values(contextMarkers)) assert.ok(wire.includes(marker));
          assert.ok(request.tools.some(tool => tool.function.name === 'fixture_local_weather'));
        } else assertIsolatedRequest(request,['games_table_now']);
        const table = firstTable(request);
        if (!table) return reply('',[{id:'ordinary-table',name:'games_table_now',arguments:'{}'}]);
        modes.add(table.mode);
        if (table.mode === 'chat') return reply(JSON.stringify({say:chat.at(-1)[1]}));
        if (table.mode === 'reflection') return reply(JSON.stringify({reflection:summary}));
        if (table.mode === 'postgame') return reply('{"say":"原桌还可以继续聊。"}');
        assert.equal(table.mode,'turn');
        assert.deepEqual(table.view.board,[privateBoard]);
        if (table.view.stage === speechStage) {
          assert.equal(enabled,false,'a capable host must use the isolated speech request');
          return reply(JSON.stringify({action:'finish-speech',say:saying}));
        }
        assert.equal(table.view.stage,speechStage+1);
        return reply('{"action":"south"}');
      };
      await post({op:'settings',inputContextMode:scope,contextMode:scope === 'table' ? 'summary' : 'off'});
      await post({op:'start',gameId,seating:{inviteWhale:true}});
      const {id,version} = (await read()).active;
      for (let i=1; i<=4; i++) {
        const line = scope + ' 引航信号 ' + i;
        const echo = scope + ' 收到 ' + i + '\n“在这里。”';
        chat.push([players[0].name,line],[seatName,echo]);
        await post({op:'chat',id,text:line});
        const snapshot = await wait(s => !s.busy && (s.error || s.active.events.at(-1)?.text === echo));
        assert.ok(!snapshot.error,snapshot.error);
      }
      await post({op:'action',id,version,action:'start'});
      if (enabled) {
        const paused = await wait(s => !s.busy && (s.error || s.active.finished));
        assert.ok(paused.error);
        assert.equal(speeches,1);
        assert.equal(paused.active.view.stage,speechStage);
        assert.equal(paused.active.events.filter(e => e.kind === 'chat').length,8);
        tryEmpty = false;
        await post({op:'retry',id});
      }
      const done = await wait(s => !s.busy && (s.error || s.active.finished));
      assert.ok(done.active.finished,done.error);
      assert.equal(speeches,enabled ? 2 : 0);
      assert.equal(done.active.reflection,scope === 'table' ? summary : undefined);
      const {match} = await read('?id=' + id);
      assert.equal(match.inputContextMode,scope);
      assert.deepEqual(match.moves.slice(-2).map(m => m.actionId),['finish-speech','south']);
      assert.deepEqual(match.events.filter(e => e.kind === 'chat' && e.text === saying).map(e => e.seat),[1]);
      await post({op:'chat',id,text:'同一桌再说一句。'});
      const after = await wait(s => !s.busy && (s.error || s.active.events.at(-1)?.text === '原桌还可以继续聊。'));
      assert.ok(!after.error,after.error);
      assert.deepEqual([...modes].sort(),(scope === 'table' ? ['chat','postgame','reflection','turn'] : ['chat','postgame','turn']));
      const history = JSON.stringify(await app.memory.readSession(session));
      for (const quote of [saying,privateBoard,chat[0][1]]) assert.ok(!history.includes(quote));
      ordinary = true;
      await app.sessions.chat(session,'回到本来的对话。',() => {});
    }
  } finally {
    app.llm.chat = originalModel;
    registration.abort();
  }
}
