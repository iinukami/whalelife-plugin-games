/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';

class Element extends EventTarget {
  elements = [];
  children = [];
  dataset = {};
  classList = { toggle() {} };
  value = '';
  contains() { return false; }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  setAttribute(key, value) { this[key] = value; }
  removeAttribute(key) { delete this[key]; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  add(option) { this.children.push(option); }
}

test('the lobby preserves table-only selection across capability changes and saves each preference separately', async () => {
  const [html, script] = await Promise.all(['lobby.html', 'lobby.js'].map(file =>
    readFile(new URL('../web/' + file, import.meta.url), 'utf8')));
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  for (const [, id, body] of html.matchAll(/<fieldset[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/fieldset>/g)) {
    for (const [input, value] of body.matchAll(/<input [^>]*\bvalue="([^"]+)"[^>]*>/g)) {
      const option = nodes.get(input.match(/\bid="([^"]+)"/)?.[1]) ?? new Element();
      option.value = value;
      nodes.get(id).elements.push(option);
    }
  }
  const settings = {keepReflection: false, contextMode: 'off', inputContextMode: 'table'};
  const inputContext = {tableAvailable: false, reason: '当前宿主无法隔离普通聊天。'};
  let contextReceipts = false;
  const commands = [];
  let refuse = false;
  const fetch = async (_url, options) => {
    if (options?.method !== 'POST') return Response.json({games: [], history: [], settings, inputContext, contextReceipts});
    const command = JSON.parse(options.body);
    commands.push(command);
    if (refuse) return Response.json({ok: false}, {status: 400});
    const {op, ...change} = command;
    Object.assign(settings, change);
    return Response.json({ok: true});
  };
  const document = Object.assign(new EventTarget(), {querySelectorAll: () => [], getElementById: id => nodes.get(id),
    createElement: () => new Element()});
  const context = createContext({document, window: new EventTarget(), location: {hash: '#settings'}, fetch, setInterval() {}});
  runInContext(script, context);
  await setImmediate();
  const incoming = nodes.get('input-context-setting');
  const outgoing = nodes.get('context-setting');
  const selected = field => field.elements.find(option => option.checked)?.value;
  const table = nodes.get('input-context-table');
  assert.equal(selected(incoming), 'table');
  assert.equal(selected(outgoing), 'off');
  assert.equal(nodes.get('context-receipt-help').hidden, false);
  assert.equal(table.disabled, true);
  assert.equal(incoming.disabled, false);
  assert.equal(nodes.get('input-context-reason').textContent, inputContext.reason);
  const change = async (field, value) => {
    for (const option of field.elements) option.checked = option.value === value;
    field.value = value;
    field.dispatchEvent(new Event('change'));
    await setImmediate();
  };
  await change(incoming, 'full');
  assert.deepEqual(commands.at(-1), {op: 'settings', inputContextMode: 'full'});
  assert.equal(selected(outgoing), 'off');
  inputContext.tableAvailable = true;
  contextReceipts = true;
  await runInContext('refresh()', context);
  assert.equal(table.disabled, false);
  assert.equal(nodes.get('input-context-reason').hidden, true);
  assert.equal(nodes.get('context-receipt-help').hidden, true);
  refuse = true;
  await change(incoming, 'table');
  assert.equal(selected(incoming), 'full');
  refuse = false;
  await change(incoming, 'table');
  await change(outgoing, 'summary');
  assert.deepEqual(commands.at(-1), {op: 'settings', contextMode: 'summary'});
  assert.equal(selected(incoming), 'table');
  contextReceipts = false;
  delete settings.inputContextMode;
  await runInContext('refresh()', context);
  assert.equal(selected(incoming), 'full', 'old settings default to full');
  assert.equal(selected(outgoing), 'summary', 'host capability does not change the retention choice');
  assert.equal(nodes.get('context-receipt-help').hidden, false);
});

test('the shared table invites the current persona and credits the saved seat after a persona switch', async () => {
  const [html, script] = await Promise.all(['index.html','app.js'].map(file =>
    readFile(new URL('../web/' + file, import.meta.url), 'utf8')));
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id]) => [id, new Element()]));
  const document = Object.assign(new EventTarget(), {hidden:true, documentElement:{dataset:{entry:'game',game:'test'}},
    getElementById:id => nodes.get(id), createElement:() => new Element(), createTextNode:text => text});
  const snapshot = {games:[{id:'test', title:'测试桌'}], history:[], inviteeName:'泡泡'};
  const context = createContext({document, window:new EventTarget(), navigator:{}, location:new URL('http://localhost/'),
    URL, fetch:async () => Response.json(snapshot), setTimeout(){}, clearTimeout(){}});
  runInContext(script, context);
  const textOf = el => typeof el === 'string' ? el : (el.textContent ?? '') + el.children.map(textOf).join('');
  const refresh = () => runInContext('refresh()', context);
  await refresh();
  assert.match(textOf(nodes.get('games')), /邀请泡泡同桌/);
  snapshot.inviteeName = null;
  await refresh();
  assert.match(textOf(nodes.get('games')), /邀请本地 AI 同桌/);

  snapshot.inviteeName = '阿蓝';
  snapshot.busy = true;
  snapshot.active = {id:'finished', gameId:'test', title:'测试桌', finished:true, contextMode:'summary',
    personaName:'泡泡', roles:['human','whale'], view:{players:[{name:'玩家'},{name:'泡泡'}], current:1, actions:[]},
    events:[{kind:'chat', seat:1, text:'下次再玩。'}, {kind:'action',round:1,seat:1,automatic:'plan',text:'前进'}]};
  await refresh();
  assert.match(textOf(nodes.get('chat-stream')), /泡泡.*下次再玩。.*按泡泡的计划/);
  assert.match(textOf(nodes.get('settlement')), /泡泡正在写总结.*邀请阿蓝同桌/);
  delete snapshot.active.personaName;
  snapshot.active.view.players[1].name = '旧桌名字';
  await refresh();
  assert.match(textOf(nodes.get('settlement')), /旧桌名字正在写总结.*邀请阿蓝同桌/);
});

test('a linked replay returns the selected local material when the host supports silent receipts', async () => {
  const [html, script] = await Promise.all(['index.html','app.js'].map(file =>
    readFile(new URL('../web/' + file, import.meta.url), 'utf8')));
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id]) => [id, new Element()]));
  const document = Object.assign(new EventTarget(), {hidden:true,documentElement:{dataset:{}},
    getElementById:id => nodes.get(id),createElement:() => new Element()});
  const table = {id:'old-game',gameId:'unloaded',title:'测试桌',contextMode:'summary',finished:true,
    reflectionStatus:'saved',reflection:'留下的旧感想',roles:['human','whale'],events:[],moves:[],view:{players:[]}};
  const requests = [];
  let fail = true;
  let contextReceipts = false;
  const fetch = async (url, options) => {
    if (options.method !== 'POST') {
      assert.equal(url.searchParams.get('id'),table.id);
      return Response.json({match:table,renderer:null,contextReceipts});
    }
    requests.push(JSON.parse(options.body));
    if (fail) return Response.json({error:'写入失败，请重试'}, {status:400});
    return Response.json({ok:true});
  };
  const context = createContext({document,window:new EventTarget(),navigator:{},location:new URL('http://localhost/?replay=old-game'),
    URL,Option:class {},fetch,setTimeout(){},clearTimeout(){}});
  runInContext(script,context);
  const replay = nodes.get('replay');
  const restore = () => replay.children.find(item => item.type === 'button');
  const hasText = text => replay.children.some(item => item.textContent?.includes(text));
  await setImmediate();
  assert.equal(requests.length,0);
  assert.equal(restore(),undefined);
  assert.ok(hasText('更新 WhaleLife 后'));
  contextReceipts = true;
  await runInContext('showLinkedReplay()',context);
  assert.equal(restore().textContent,'带回这局感想');
  restore().dispatchEvent(new Event('click'));
  await setImmediate();
  assert.match(nodes.get('notice').textContent,/写入失败/);
  assert.ok(restore());
  fail = false;
  restore().dispatchEvent(new Event('click'));
  await setImmediate();
  assert.deepEqual(requests,[{op:'returnContext',id:table.id},{op:'returnContext',id:table.id}]);
  assert.equal(restore(),undefined);
  assert.ok(hasText('已带回开局时的主干会话'));

  table.contextMode = 'full';
  delete table.reflection;
  await runInContext('showLinkedReplay()',context);
  assert.equal(restore(),undefined,'completed full history is already in the host session');
  table.contextReturnPending = true;
  await runInContext('showLinkedReplay()',context);
  assert.equal(restore().textContent,'带回完整对局');
  assert.equal(requests.length,2,'opening a record never initiates a write');
  restore().dispatchEvent(new Event('click'));
  await setImmediate();
  assert.deepEqual(requests.at(-1),{op:'returnContext',id:table.id});
  assert.equal(restore(),undefined);
  assert.ok(hasText('已带回开局时的主干会话'));
});
