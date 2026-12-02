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
  value = '';
  contains() { return false; }
  replaceChildren() {}
  append() {}
  querySelectorAll() { return []; }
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
  const commands = [];
  let refuse = false;
  const fetch = async (_url, options) => {
    if (options?.method !== 'POST') return Response.json({games: [], history: [], settings, inputContext});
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
  await runInContext('refresh()', context);
  assert.equal(table.disabled, false);
  assert.equal(nodes.get('input-context-reason').hidden, true);
  refuse = true;
  await change(incoming, 'table');
  assert.equal(selected(incoming), 'full');
  refuse = false;
  await change(incoming, 'table');
  await change(outgoing, 'summary');
  assert.deepEqual(commands.at(-1), {op: 'settings', contextMode: 'summary'});
  assert.equal(selected(incoming), 'table');
  delete settings.inputContextMode;
  await runInContext('refresh()', context);
  assert.equal(selected(incoming), 'full', 'old settings default to full');
});
