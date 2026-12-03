/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { Archive } from '../../src/archive.mjs';
import { Tables } from '../../src/table.mjs';
import { firstTable } from './model-table.mjs';

export const invitedMarker = '人格路由夹具：在雾港记潮汐。';
export const observerMarker = '人格路由夹具：在山上记风向。';

export async function checkInvitedPersona({app, api, archive, tables, signal, prepared, reply, t}) {
  const session = await app.sessions.create('席位路由夹具');
  const oldId = await tables.start(session, 'retention', false, {inviteWhale:true});
  assert.equal((await archive.read(session,oldId)).personaId, prepared ? 'local' : undefined);
  if (prepared) app.config.channels.web.persona = 'observer'; // Between invitation and the first turn.
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const realChat = app.sessions.chat;
  const originalModel = app.llm.chat;
  let holding = true;
  let expectedPersona = 'local';
  let rejectArchived = false;
  let requests = 0;
  // Observe routing after submission to the real queue. The test changes the web persona
  // while an ordinary model call still holds the session, before the game model is invoked.
  const spy = t.mock.method(app.sessions, 'chat', function(...args) {
    const task = realChat.apply(this,args);
    if (args[5]?.account === 'games' && args[6] === true) queued.resolve();
    return task;
  });
  app.llm.chat = async request => {
    if (holding) {
      started.resolve();
      await release.promise;
      return reply('排队测试已就绪。');
    }
    requests++;
    const invited = expectedPersona === 'local';
    assert.ok(request.messages[0].content.includes(invited ? invitedMarker : observerMarker));
    const tools = (request.tools ?? []).map(entry => entry.function.name);
    if (invited) assert.ok(tools.includes('games_table_now'));
    else assert.deepEqual(tools, [], 'the game must inherit the no-tools persona permission');
    const table = firstTable(request);
    if (!table) return invited
      ? reply('', [{ id:'persona-table', name:'games_table_now', arguments:'{}' }])
      : reply('{}');
    if (rejectArchived) return reply('invalid fixture decision');
    return reply(table.mode === 'turn' ? '{"action":"step"}' : '{"say":"已看桌。"}');
  };
  const blockingChat = app.sessions.chat(session,'普通会话占用队列。',() => {});
  try {
    await started.promise;
    await tables.human(session,{id:oldId,op:'chat',text:'一起试试。'});
    await Promise.race([queued.promise, tables.jobs.get(oldId).then(() => { throw Error('first game task never reached the host queue'); })]);
    app.config.channels.web.persona = 'observer';
    app.config.personas.local.permission = 'off';
    holding = false;
    release.resolve();
    await blockingChat;
    await tables.jobs.get(oldId);
    assert.equal((await tables.status(session)).error, undefined);
    assert.equal((await archive.read(session,oldId)).personaId,'local');
    assert.equal(requests, prepared ? 1 : 2, 'first successful decision used the persona captured at invitation');

    // A saved table must still invite its original participant after a reload and persona switch.
    app.config.personas.local.permission = 'ask';
    const reopened = new Archive(archive.path);
    await reopened.open();
    const resumed = new Tables(reopened, api, undefined, signal);
    resumed.registerGame({id:'retention',title:'记忆测试局'}, tables.game('retention').adapter, signal);
    requests = 0;
    const before = await reopened.read(session,oldId);
    await resumed.human(session,{id:oldId,op:'action',version:before.version,action:'step'});
    await resumed.jobs.get(oldId);
    const saved = await reopened.read(session,oldId);
    assert.ok(saved.finished);
    assert.equal(saved.personaId,'local');
    assert.equal(requests, prepared ? 1 : 2);

    // A legacy save with neither input mode nor persona resolves the current real invitation.
    const newId = await resumed.start(session,'retention',false,{inviteWhale:true});
    const legacy = await reopened.read(session,newId);
    assert.equal(legacy.personaId,prepared ? 'observer' : undefined);
    delete legacy.personaId;
    delete legacy.inputContextMode;
    await reopened.save(legacy);
    requests = 0;
    expectedPersona = 'observer';
    rejectArchived = prepared;
    await resumed.human(session,{id:newId,op:'chat',text:'轮到旁观席。'});
    await resumed.jobs.get(newId);
    assert.equal(requests,1);
    const result = await reopened.read(session,newId);
    if (prepared) {
      assert.equal(result.personaId,'observer');
      assert.match((await resumed.status(session)).error,/JSON/);
      app.config.channels.web.persona = 'local';
      rejectArchived = false;
      await resumed.human(session,{id:newId,op:'retry'});
      await resumed.jobs.get(newId);
      assert.equal(requests,2,'each attempt on a genuinely unbound old table issued one request');
      const retried = await reopened.read(session,newId);
      assert.equal(retried.personaId,'observer');
      assert.ok(retried.events.some(event => event.text === '已看桌。'));
    } else {
      assert.equal(result.personaId,undefined);
      assert.match((await resumed.status(session)).error,/未读取/);
    }
  } finally {
    holding = false;
    release.resolve();
    await blockingChat;
    spy.mock.restore();
    app.llm.chat = originalModel;
    app.config.channels.web.persona = 'local';
    app.config.personas.local.permission = 'ask';
  }
}
