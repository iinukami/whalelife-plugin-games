/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { actionOptionInstruction, compactActionOptions } from '../src/action-options.mjs';

function crossing() {
  const bases = [{id:'__proto__',label:'沿桥渡河，预计余款 41'},
    {id:'south@2',label:'乘第二班船，预计余款 58'}, {id:'["north",1]',label:'绕山路，预计余款 70'}];
  const actions = [...bases, {id:'wait@home',label:'原地等候',cost:3}];
  const spec = {parameter:'随行物资', variants:[]};
  const values = ['constructor', '__proto__', 'a@b', '3', '清除', '其他/组合'];
  for (const [i, base] of bases.entries()) {
    for (const [j, value] of values.entries()) {
      if (j === 5 && i !== 1) continue;
      const id = 'opaque-action/' + (31 * i + 13 * j);
      const label = '调整物资至第' + (j + 1) + '档';
      actions.push({id, label:base.label + '，' + label});
      spec.variants.push({id, base:base.id, value, label});
    }
  }
  // This price and route apply to this exact pair only. They must reach the first prompt verbatim.
  actions.at(-1).label = '山口遇雨，运价 17，付清后余额 53';
  return {actions, spec};
}

test('every projected choice recovers its exact legal ID and original public description', () => {
  const {actions, spec} = crossing();
  const before = structuredClone({actions, spec});
  const result = compactActionOptions(actions,spec);
  assert.ok(result);
  assert.deepEqual(result.actions, actions.slice(0,4));
  const basic = new Map(result.actions.map(action => [action.id,action]));
  const meanings = new Map(result.actionOptions.values);
  const legal = new Map(actions.map(action => [action.id,action.label]));
  const original = new Map(spec.variants.map(item => [item.id,item]));
  const recovered = new Set(basic.keys());
  for (const [base, values] of result.actionOptions.allowed) {
    for (const value of values) {
      const id = result.resolve(base,value);
      assert.ok(!recovered.has(id));
      recovered.add(id);
      assert.deepEqual([original.get(id).base, original.get(id).value], [base,value]);
      const detail = result.actionOptions.details.find(([b,v]) => b === base && v === value);
      assert.equal(detail?.[2] ?? basic.get(base).label + '，' + meanings.get(value), legal.get(id));
    }
  }
  assert.deepEqual(recovered,new Set(legal.keys()));
  assert.deepEqual(result.actionOptions.details, [['["north",1]','清除','山口遇雨，运价 17，付清后余额 53']]);
  assert.equal(result.resolve('__proto__','其他/组合'),undefined);
  assert.equal(result.resolve('south@2',3),undefined);
  assert.equal(result.resolve('wait@home','清除'),undefined);
  assert.equal(result.resolve('never-offered','constructor'),undefined);
  assert.equal(new Set(result.actionOptions.values.map(([v]) => v)).size,6);
  assert.deepEqual({actions, spec},before);
  const {resolve, ...wire} = result;
  assert.ok(Buffer.byteLength(JSON.stringify(wire)) + Buffer.byteLength(actionOptionInstruction) < Buffer.byteLength(JSON.stringify({actions})));
});

test('invalid or ambiguous metadata falls back to every original action', () => {
  const mutations = [
    ({spec}) => { spec.parameter = ''; },
    ({spec}) => { spec.variants = []; },
    ({spec}) => { spec.variants[0].id = 'missing'; },
    ({spec}) => { spec.variants[0].base = 'missing'; },
    ({spec}) => { spec.variants[0].base = spec.variants[0].id; },
    ({spec}) => { spec.variants[0].base = spec.variants[1].id; },
    ({spec}) => { spec.variants[0].value = null; },
    ({spec}) => { spec.variants[0].label = ''; },
    ({spec}) => { spec.variants[0].label = '同值不同含义'; },
    ({spec}) => { spec.variants[1].id = spec.variants[0].id; },
    ({spec}) => { Object.assign(spec.variants[1], {value:spec.variants[0].value, label:spec.variants[0].label}); },
    ({actions}) => { actions[1].id = actions[0].id; },
    ({actions}) => { actions.at(-1).risk = 0.5; },
  ];
  for (const mutate of mutations) {
    const sample = crossing();
    mutate(sample);
    assert.equal(compactActionOptions(sample.actions,sample.spec),null, String(mutate));
  }
  const {actions} = crossing();
  assert.equal(compactActionOptions(actions,undefined),null);
  assert.equal(compactActionOptions(actions,{get parameter() {throw Error('optional projection unavailable');}}),null);
});

test('small representations with more overhead than savings keep the original wire format', () => {
  const data = {parameter:'x',variants:[{base:'a',id:'b',value:'1',label:'1'}]};
  assert.equal(compactActionOptions([{id:'a',label:'A'}, {id:'b',label:'A，1'}],data),null);
});
