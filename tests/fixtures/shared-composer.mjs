/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';

// Exercise the served script and form handlers without opening the player's browser.
class Element {
  listeners = new Map();
  children = [];
  value = '';
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this[key] = value; }
  removeAttribute(key) { delete this[key]; }
}

export async function checkSharedComposer(html, script, state) {
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/gu)].map(([,id]) => [id, new Element()]));
  const get = id => { assert.ok(nodes.has(id), 'missing table element ' + id); return nodes.get(id); };
  const document = { hidden:true, getElementById:get, addEventListener() {},
    documentElement:{dataset:{entry:'game',game:state.active.gameId}},
    createElement:() => new Element(), createTextNode:text => text };
  const commands = [];
  let succeed = false;
  let snapshot = {...state, hearing:true};
  const fetch = async (_url, options) => {
    if (options?.method !== 'POST') return Response.json(snapshot);
    commands.push(JSON.parse(options.body));
    return succeed ? Response.json({ok:true}) : Response.json({error:'模拟断连'}, {status:503});
  };
  const context = createContext({ document, navigator:{}, window:{addEventListener() {}}, location:new URL('http://localhost/'),
    URL, crypto, fetch, setTimeout() {}, clearTimeout() {} });
  runInContext(script, context);
  const refresh = () => runInContext('refresh()', context);
  await refresh();
  const input = get('chat-input');
  assert.equal(input.disabled, false);
  assert.equal(get('chat-send').disabled, false);
  assert.equal(get('hearing').hidden, false);
  assert.equal(get('actions').children.length, 0);
  input.value = '局后输入框测试';
  const submit = () => get('chat-form').listeners.get('submit')({preventDefault() {}});
  await submit();
  assert.equal(input.value, '局后输入框测试');
  succeed = true;
  await submit();
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[1], commands[0]);
  assert.equal(commands[0].id, state.active.id);
  assert.equal(commands[0].text, '局后输入框测试');
  assert.match(commands[0].requestId, /^[a-zA-Z0-9-]+$/);
  assert.equal(input.value, '');
  snapshot = {...snapshot, hearing:false};
  await refresh();
  assert.equal(get('hearing').hidden, true);
  assert.equal(input.disabled, false);
  input.value = '未发送的上桌草稿';
  snapshot = {...snapshot, active:{...snapshot.active, id:'next-table'}};
  await refresh();
  assert.equal(input.value, '');
}
