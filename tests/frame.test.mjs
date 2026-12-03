/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareGameFrame, supportsFrameStatus } from '../src/frame.mjs';
import { createWhale } from '../src/whale.mjs';

const png = {mime:'image/png', base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQaToBAAIMAV9k0FF2AAAAAElFTkSuQmCC'};
const okStatus = {serviceVersion:'1.0.0', mediaPreparation:true, mainModelViewing:true, localVision:{backend:'main'}};

function provider() {
  const calls = [];
  const controller = new AbortController();
  const binding = {signal:controller.signal, service:{
    status: () => okStatus,
    offerMedia: (input, options) => {
      calls.push('offer');
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(input,{sessionId:'s',...png});
      return {mediaRef:'temporary', info:{kind:'image',mime:'image/png'}};
    },
    prepare: (input, options) => {
      calls.push('prepare');
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(input,{sessionId:'s',mediaRef:'temporary'});
      return {mediaRef:'temporary',images:[png],detail:'overview'};
    },
    release: (input, options) => {
      calls.push('release');
      assert.deepEqual(input,{sessionId:'s',mediaRef:'temporary'});
      assert.equal(options.signal.aborted,false);
      return {released:true};
    },
  }};
  return {calls, binding};
}

test('game-frame preparation offers only the selected game pixels and releases the reference before returning', async () => {
  const {binding,calls} = provider();
  const content = await prepareGameFrame(binding,{sessionId:'s',signal:new AbortController().signal,
    getFrame:signal => { signal.throwIfAborted(); calls.push('frame'); return png; }});
  assert.deepEqual(content,[{type:'image',mimeType:'image/png',data:Buffer.from(png.base64,'base64'),detail:'low'}]);
  assert.deepEqual(calls,['frame','offer','prepare','release']);
});

test('local-only visual settings and malformed or oversized game frames never expose pixels', async () => {
  const {binding,calls} = provider();
  const input = {sessionId:'s',signal:new AbortController().signal};
  binding.service.status = () => ({...okStatus,localVision:{backend:'ollama'}});
  assert.equal(supportsFrameStatus(binding.service.status()),false);
  await assert.rejects(prepareGameFrame(binding,{...input,getFrame:() => {calls.push('frame');return png;}}));
  binding.service.status = () => okStatus;
  for (const frame of [{...png,mime:'image/jpeg'}, {...png,base64:'secret game data'}, {...png,base64:'A'.repeat(6*1024*1024)}]) {
    await assert.rejects(prepareGameFrame(binding,{...input,getFrame:() => frame}), error => !error.message.includes('secret game'));
  }
  assert.deepEqual(calls,[]);
});

test('revocation during decoding discards late pixels and cleans up the offer', async () => {
  const {binding,calls} = provider();
  const grant = new AbortController();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  binding.service.prepare = (_input, options) => {
    calls.push('prepare');
    started.resolve(options.signal);
    return finish.promise;
  };
  const pending = prepareGameFrame(binding,{sessionId:'s',getFrame:() => png,signal:grant.signal});
  const signal = await started.promise;
  grant.abort();
  assert.equal(signal.aborted,true);
  finish.resolve({mediaRef:'temporary',images:[png]});
  await assert.rejects(pending);
  assert.deepEqual(calls,['offer','prepare','release']);
});

test('the transient game-frame tool requires its own current turn, authorized reader and prior table read', async () => {
  let tableTool, frameTool, run, route;
  const whale = createWhale({
    tools:{registerTransient:tool => {tableTool=tool;},registerMultimodal:tool => {frameTool=tool;}},
    sessions:{enqueueTransient:async input => {
      route = {id:'s',peer:'s',channel:'plugin',account:'games',origin:{...input.origin,plugin:'games'},personaId:'p',transientContext:true};
      assert.ok(!input.text.includes(png.base64));
      await run();
      return '{"action":"next"}';
    }},
  });
  const match = {personaId:'p',view:{current:1,actions:[{id:'next'}]},events:[]};
  const read = async(session=route) => frameTool.run({},session);
  let reads = 0;
  const args = {mode:'turn',match,sessionId:'s',frameRequired:true,
    readFrame: signal => {signal.throwIfAborted(); reads++; return [{type:'image',mimeType:png.mime,data:Buffer.from(png.base64,'base64')}];}};
  run = async () => {
    assert.equal((await read()).content[0].type,'text');
    const table = tableTool.run({},route);
    assert.match(table.content.instruction,/games_view_frame/);
    assert.ok(!JSON.stringify(table).includes(png.base64));
    for (const denied of [{id:'other'}, {personaId:'other'}, {origin:{plugin:'games',action:'other'}}, {transientContext:false}]) {
      assert.equal((await read({...route,...denied})).content[0].type,'text');
    }
    const frame = await read();
    assert.equal(frame.content[0].type,'image');
    assert.equal(frame.receipt,null);
  };
  assert.deepEqual(await whale.decide(args),{action:'next',personaId:'p'});
  assert.equal((await read()).content[0].type,'text');
  run = () => tableTool.run({},route);
  await assert.rejects(whale.decide(args),/未读取本回合需要的/);
  await whale.decide({...args,frameRequired:false});
  await assert.rejects(whale.decide({...args,readFrame:undefined}),/需要获准/);
  run = async () => {tableTool.run({},route);assert.equal((await read()).content[0].type,'text');};
  await whale.decide({...args,readFrame:undefined,frameRequired:false});
  assert.equal(reads,1);
});

test('a protected first table permits its authorized frame immediately and still checks required viewing', async () => {
  let frameTool, fetchFrame = false;
  const whale = createWhale({
    tools:{registerTransient() {}, registerMultimodal(tool) { frameTool = tool; }},
    sessions:{transientTaskData:true, isolatedContext:true, runTransient:async input => {
      assert.equal(input.task.data.view.actions[0].id,'next');
      assert.match(input.text,/games_view_frame/);
      if (input.context) assert.deepEqual(input.context.tools,['games_table_now','games_view_frame']);
      else assert.deepEqual(input.task.excludeTools,['games_replay']);
      if (fetchFrame) {
        const route = {id:'s',peer:'s',channel:'plugin',account:'games',origin:{...input.origin,plugin:'games'},
          personaId:input.persona,transientContext:true,contextScope:input.context?.mode ?? 'task'};
        assert.equal((await frameTool.run({}, {...route,personaId:'other'})).content[0].type,'text');
        assert.equal((await frameTool.run({},route)).content[0].type,'image');
      }
      return '{"action":"next"}';
    }},
  });
  const match = {personaId:'p',view:{current:1,actions:[{id:'next'}]},events:[]};
  const args = {mode:'turn',sessionId:'s',match,frameRequired:true,readFrame:() => [{type:'image',data:Buffer.from(png.base64,'base64'),mimeType:png.mime}]};
  for (const scope of ['full','table']) {
    match.inputContextMode = scope;
    fetchFrame = false;
    await assert.rejects(whale.decide(args),/未读取本回合需要的游戏画面/);
    fetchFrame = true;
    assert.deepEqual(await whale.decide(args),{action:'next',personaId:'p'});
  }
});
