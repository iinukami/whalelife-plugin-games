/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { firstTable } from './model-table.mjs';

const gameId = 'compact-input';
const humanChat = '保留原话 “朝东吗？”\n第二行：🚢';
const whaleChat = '我也在看“东线”。\n先比报价。';
const bases = ['slow','fast'].map(id => ({id,label:'从' + id + '航线前往目的地'}));
const destinations = Array.from({length:12}, (_,i) => ({value:'port-' + i,label:'在第 ' + i + ' 座港口补给'}));
const variants = bases.flatMap(({id:base},b) => destinations.slice(b).map(({value,label},i) => ({
  id:'ticket/' + b + '/' + i, base, value, label,
})));
const legal = [...bases,...variants.map(v => ({
  id:v.id,label:v.id === 'ticket/1/0' ? '快线在第二个港口仅余 9 枚币' : bases.find(b => b.id === v.base).label + '，' + v.label,
}))];
const info = {parameter:'补给港',variants};
const players = [{name:'试验玩家',role:'human'}, {name:'试验鲸鲸',role:'whale'}];
const step = id => ({id,label:id});

const adapter = {
  newGame: () => 0,
  view(stage) {
    let actions;
    if (stage === 0) actions = [step('begin')];
    else if (stage < 13) actions = [{...step('sail'),forced:true}];
    else if (stage === 14) actions = [step('accept'),step('wait')];
    else actions = stage === 16 ? [] : legal;
    return {stage,players,current:stage ? 1 : 0,round:1,rounds:1,finished:stage === 16,actions};
  },
  act(stage,action) {
    assert.ok(adapter.view(stage).actions.some(option => option.id === action));
    return {state:stage + 1, events:['第 ' + stage + ' 步选了 ' + action]};
  },
  modelActions(view, {seat}) {
    assert.equal(seat,1);
    return [13,15].includes(view.stage) ? info : null;
  },
  turnPlanSpec: view => view.stage === 13 ? {when:'confirmed'} : null,
  resolveTurnPlan: (_before,_after,{action,plan}) => action === 'ticket/0/0' && plan.when === 'confirmed' ? 'accept' : null,
};

export async function checkCompactInput({app,post,read,wait,isolated,reply}) {
  const originalModel = app.llm.chat;
  const registration = new AbortController();
  try {
    await app.runtime.services.get('games').value.registerGame({id:gameId,title:'航线参数测试桌'},adapter,registration.signal);
    for (const scope of isolated ? ['full','table'] : ['full']) {
      const windows = [], pages = [];
      let invalid = true, cursor, fullRead = false, call = 0;
      const ask = args => reply('', [{id:'compact-' + ++call,name:'games_table_now',arguments:JSON.stringify(args)}]);
      app.llm.chat = async request => {
        const last = request.messages.at(-1);
        const result = last.role === 'tool' ? JSON.parse(last.content).result : undefined;
        if (result?.events && !result.mode) {
          assert.ok(result.events.every(e => !Array.isArray(e)));
          pages.push(...result.events);
          return ask({fullView:true});
        }
        if (result?.view && !result.mode) {
          assert.deepEqual(result.view.actions,legal);
          fullRead = true;
          return reply(JSON.stringify({action:'ticket/1/0'}));
        }
        const table = firstTable(request);
        if (!table) return ask({});
        if (table.mode === 'chat') {
          assert.ok(table.events.some(e => e.kind === 'chat' && e.seat === 0 && e.text === humanChat));
          return reply(JSON.stringify({say:whaleChat}));
        }
        assert.equal(table.mode,'turn');
        assert.deepEqual(table.view.actions,bases);
        const options = table.view.actionOptions;
        assert.equal(options.parameter,info.parameter);
        assert.deepEqual([...new Map(options.values).entries()].sort(),
          destinations.map(({value,label}) => [value,label]).sort());
        const pairs = options.allowed.flatMap(([base,values]) => values.map(value => [base,value]));
        assert.deepEqual(pairs.sort(),variants.map(({base,value}) => [base,value]).sort());
        assert.ok(options.details.some(([base,value,label]) => base === 'fast' && value === 'port-1' &&
          label === legal.find(x => x.id === 'ticket/1/0').label));
        assert.ok(table.events.some(Array.isArray));
        const events = table.events.map(row => Array.isArray(row) ? {kind:'action',
          ...Object.fromEntries(row.map((value,i) => [table.actionEventFields[i],value]))} : row);
        windows.push(events);
        if (table.view.stage === 13) {
          assert.ok(events.some(e => e.seat === 0 && e.text === humanChat));
          assert.ok(events.some(e => e.seat === 1 && e.text === whaleChat));
          if (invalid) return reply(JSON.stringify({action:'fast',actionOption:'port-0',say:'非法组合不可提交'}));
          return reply(JSON.stringify({action:'slow',actionOption:'port-0',plan:{when:'confirmed'}}));
        }
        assert.equal(table.view.stage,15);
        assert.ok(events.some(e => e.automatic === 'plan' && Number.isSafeInteger(e.planFromSeq)));
        cursor = table.beforeSeq;
        assert.ok(cursor);
        return ask({beforeSeq:cursor});
      };
      await post({op:'settings',inputContextMode:scope,contextMode:'off'});
      await post({op:'start',gameId,seating:{inviteWhale:true}});
      const {id,version} = (await read()).active;
      await post({op:'chat',id,text:humanChat});
      await wait(s => !s.busy && s.active.events.at(-1)?.text === whaleChat);
      await post({op:'action',id,version,action:'begin'});
      const paused = await wait(s => !s.busy && (s.error || s.active.finished));
      assert.ok(paused.error);
      assert.equal(paused.active.view.stage,13,paused.error);
      assert.deepEqual(paused.active.view.actions,legal);
      assert.ok(!paused.active.events.some(e => e.text === '非法组合不可提交'));
      invalid = false;
      await post({op:'retry',id});
      const done = await wait(s => !s.busy && (s.active.finished || s.error));
      assert.ok(done.active.finished,done.error);
      assert.ok(fullRead);
      const {match} = await read('?id=' + id);
      const moves = match.moves.slice(-3);
      assert.deepEqual(moves.map(move => move.actionId),['ticket/0/0','accept','ticket/1/0']);
      assert.equal(moves[1].planFromSeq,moves[0].seq);
      for (const window of windows) {
        const start = window[0].seq;
        assert.deepEqual(window,match.events.filter(e => e.seq >= start && e.seq <= window.at(-1).seq));
      }
      assert.deepEqual(pages,match.events.filter(e => e.seq < cursor));
      assert.ok(match.events.every(e => !Array.isArray(e)));
    }
  } finally {
    app.llm.chat = originalModel;
    registration.abort();
  }
}
