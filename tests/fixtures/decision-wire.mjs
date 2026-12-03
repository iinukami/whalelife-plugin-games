/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { assertIsolatedRequest, contextMarkers } from './input-context.mjs';

const toolsForTable = ['games_table_now'];
const earlyClue = '在第一座桥看见的标记是青色';
const hiddenFromSummary = '路线图上青色对应北边的出口';
const longForecast = '潮'.repeat(22500) + '航线末端有封航预警';
const players = [{name:'试验玩家',role:'human'}, {name:'试验鲸鲸',role:'whale'}];
const option = id => ({id, label:'选择 ' + id});

// Capture the actual messages/tools at the host's model API. This measures UTF-8 bytes, not tokens.
export async function checkDecisionWire({app,post,read,wait,isolated,prepared,reply,firstTable,session,t}) {
  const lifetime = new AbortController();
  const service = app.runtime.services.get('games').value;
  const originalModel = app.llm.chat;
  const id = 'decision-wire';
  let scenario;
  let replayId;
  const published = {
    newGame: () => ({stage:scenario === 'inspect' ? 'walk' : 'first', steps:0}),
    view(state) {
      const {stage, steps, price} = state;
      const choices = {walk:['step'],first:['survey','stop'],second:['rent','leave'],research:['south','north'],done:[]};
      return {stage,steps,price,players,board:[hiddenFromSummary],rules:'可以在价格可接受时租船。',
        ...(scenario === 'large' ? {forecast:longForecast} : {}),
        current:stage === 'walk' ? 0 : 1, round:1, rounds:1, finished:stage === 'done', actions:choices[stage].map(option)};
    },
    act(state, selected) {
      if (selected === 'step') {
        const steps = state.steps + 1;
        return {state:{stage:steps === 18 ? 'research' : 'walk',steps},events:[steps === 1 ? earlyClue : '经过桥 ' + steps]};
      }
      if (selected === 'survey') return {state:{...state,stage:'second',price:scenario === 'expensive' ? 70 : 12},events:['价格揭晓']};
      return {state:{...state,stage:'done'},events:['作出选择 ' + selected]};
    },
    modelView: view => ({stage:view.stage, price:view.price, ...(view.forecast ? {forecast:view.forecast} : {})}),
    turnPlanSpec: view => view.stage === 'first' && ['cheap','expensive'].includes(scenario) ?
      {after:'survey', condition:'当实际价格不高于你选的 ceiling 时租船',choices:['rent']} : null,
    resolveTurnPlan(before, after, {seat,action,plan}) {
      assert.equal(seat,1);
      assert.equal(before.stage,'first');
      assert.equal(after.stage,'second');
      assert.equal(action,'survey');
      assert.deepEqual(plan, {ceiling:20});
      return after.price <= plan.ceiling ? 'rent' : null;
    },
  };
  try {
    await service.registerGame({id,title:'条件与补读测试桌'}, published, lifetime.signal);
    await post({op:'settings',contextMode:'off'});
    for (const scope of isolated ? ['full','table'] : ['full']) {
      await post({op:'settings',inputContextMode:scope});
      for (scenario of ['ordinary','cheap','expensive','inspect','large', ...(scope === 'full' ? ['weather'] : [])]) {
        const sizes = [];
        let decisions = 0, checkedClue = false, cursor;
        let skipLargeRead = prepared && scenario === 'large';
        const unreadReply = '未查看海况的临时技术测试回复';
        const ask = args => reply('',[{id:'lookup-' + sizes.length,name:'games_table_now',arguments:JSON.stringify(args)}]);
        app.llm.chat = async request => {
          sizes.push(Buffer.byteLength(JSON.stringify({messages:request.messages,tools:request.tools})));
          if (sizes.length === 1 && scenario === 'ordinary') {
            const names = (request.tools ?? []).map(tool => tool.function.name);
            const gameTools = names.filter(name => name.startsWith('games_'));
            const hostTools = names.filter(name => !name.startsWith('games_'));
            t.diagnostic(scope + ' first request tools: game=' + gameTools.join(',') +
              ', other=' + hostTools.length + (hostTools.length ? ' (e.g. ' + hostTools[0] + ')' : ''));
          }
          if (scope === 'table') assertIsolatedRequest(request,toolsForTable);
          else {
            const messages = JSON.stringify(request.messages);
            for (const marker of Object.values(contextMarkers)) assert.ok(messages.includes(marker));
            if (prepared) {
              const gameTools = (request.tools ?? []).map(tool => tool.function.name).filter(name => name.startsWith('games_'));
              assert.deepEqual(gameTools,toolsForTable);
            }
          }
          const last = request.messages.at(-1);
          const result = last.role === 'tool' ? JSON.parse(last.content).result : undefined;
          if (scenario === 'weather' && result?.forecast === '晴天夹具') {
            decisions++;
            return reply('{"action":"stop"}');
          }
          if (cursor && result?.events && !result.mode) {
            checkedClue = result.events.some(e => e.text === earlyClue);
            assert.ok(checkedClue, 'older public events were retrievable');
            return ask({fullView:true});
          }
          if (checkedClue && result?.view && !result.mode) {
            assert.deepEqual(result.view.board,[hiddenFromSummary]);
            decisions++;
            return reply('{"action":"north"}');
          }
          const table = firstTable(request);
          if (skipLargeRead) {
            assert.equal(table,undefined,'oversized material should request the protected table tool');
            return reply(JSON.stringify({action:'stop',say:unreadReply}));
          }
          if (!table) return ask({});
          assert.equal(table.mode,'turn');
          assert.equal(table.seat,1);
          assert.ok(!Object.hasOwn(table.view,'board'));
          const stage = table.view.stage;
          if (stage === 'research') {
            assert.ok(!table.events.some(e => e.text === earlyClue));
            assert.ok(table.beforeSeq);
            cursor = table.beforeSeq;
            return ask({beforeSeq:cursor});
          }
          if (scenario === 'weather') {
            assert.ok(request.tools.some(tool => tool.function.name === 'fixture_local_weather'));
            return reply('',[{id:'weather',name:'fixture_local_weather',arguments:'{}'}]);
          }
          decisions++;
          const ids = table.view.actions.map(action => action.id);
          if (stage === 'second') {
            assert.equal(scenario,'expensive');
            assert.equal(table.view.price,70);
            assert.deepEqual(ids,['rent','leave']);
            return reply('{"action":"leave"}');
          }
          assert.equal(stage,'first');
          assert.deepEqual(ids,['survey','stop']);
          if (scenario === 'large') assert.ok(table.view.forecast === longForecast, 'the complete decision material survived the host inline limit');
          if (scenario === 'ordinary' || scenario === 'large') return reply('{"action":"stop"}');
          assert.equal(table.turnPlanSpec.after,'survey');
          return reply('{"action":"survey","plan":{"ceiling":20}}');
        };
        await post({op:'start',gameId:id,seating:{inviteWhale:true}});
        if (skipLargeRead) {
          const paused = await wait(s => !s.busy && (s.error || s.active?.finished));
          assert.ok(paused.error && !paused.active.finished,'skipping required oversized material cannot submit a move');
          assert.equal(paused.active.version,1);
          assert.equal(sizes.length,1);
          assert.ok(!JSON.stringify(paused.active.events).includes(unreadReply));
          assert.ok(!JSON.stringify(await app.memory.readSession(session)).includes(unreadReply));
          skipLargeRead = false;
          sizes.length = 0;
          await post({op:'retry',id:paused.active.id});
        }
        if (scenario === 'inspect') {
          for (let step = 0; step < 18; step++) {
            const active = (await read()).active;
            await post({op:'action',id:active.id,version:active.version,action:'step'});
          }
        }
        const {active} = await wait(s => !s.busy && (s.error || s.active?.finished));
        const {match} = await read('?id=' + active.id);
        if (scenario === 'cheap') replayId = active.id;
        assert.ok(match.finished, 'expected recorded decision for ' + scenario);
        const moves = match.moves.filter(move => move.seat === 1);
        const selected = moves.map(move => move.actionId);
        if (scenario === 'cheap') {
          assert.deepEqual(selected,['survey','rent']);
          assert.equal(moves[1].automatic,'plan');
          assert.equal(moves[1].planFromSeq,moves[0].seq);
          assert.equal(match.events.find(e => e.seq === moves[1].seq).planFromSeq,moves[0].seq);
        } else if (scenario === 'expensive') {
          assert.deepEqual(selected,['survey','leave']);
          assert.equal(moves[1].automatic,undefined);
        } else assert.deepEqual(selected, [scenario === 'inspect' ? 'north' : 'stop']);
        assert.equal(decisions,scenario === 'expensive' ? 2 : 1);
        const direct = prepared && scenario !== 'large';
        const extra = scenario === 'inspect' ? 2 : scenario === 'weather' ? 1 : 0;
        const expected = decisions * (direct ? 1 : 2) + extra;
        assert.equal(sizes.length,expected, 'unexpected model request count for ' + scope + '/' + scenario);
        t.diagnostic(scope + '/' + scenario + ' actual model inputs: ' + sizes.length + ' requests, ' +
          sizes.reduce((a,b) => a+b,0) + ' UTF-8 bytes of serialized messages and tools');
      }
    }
    let ordinaryCalls = 0;
    app.llm.chat = async request => {
      ordinaryCalls++;
      const names = request.tools.map(tool => tool.function.name);
      for (const name of ['games_view_frame','games_replay','fixture_local_weather']) assert.ok(names.includes(name));
      const last = request.messages.at(-1);
      if (last.role !== 'tool') {
        return reply('',[{id:'ordinary-replay',name:'games_replay',arguments:JSON.stringify({id:replayId,round:1})}]);
      }
      const replay = JSON.parse(last.content).result;
      assert.equal(replay.id,replayId);
      assert.ok(replay.moves.length >= 2);
      return reply('已看到这盘测试复盘。');
    };
    await app.sessions.chat(session,'回到普通对话，请看看刚才的测试复盘。',() => {});
    assert.equal(ordinaryCalls,2,'the scoped tool restriction ended with the task');
  } finally {
    app.llm.chat = originalModel;
    lifetime.abort();
  }
}
