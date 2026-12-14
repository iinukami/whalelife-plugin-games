/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionEventHint, compactRecentEvents } from '../src/model-events.mjs';

function actions(count) {
  return Array.from({length: count}, (_, index) => ({
    seq: index + 21, at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    round: 3 + Math.floor(index / 4), kind: 'action', seat: index % 4, text: '共用的行动原文。',
  }));
}

// Independent wire reader, including serialization as seen by the model.
function restored(packet) {
  const {events, actionEventFields} = JSON.parse(JSON.stringify(packet));
  return events.map(row => Array.isArray(row) ? {
    kind: 'action',
    ...Object.fromEntries(row.map((value, i) => [actionEventFields[i], value])),
  } : row);
}

test('15- and 16-event windows round-trip in order with verbatim conversations and plan receipts', () => {
  for (const length of [15, 16]) {
    const events = actions(length);
    const quote = '“同一句话”\n🐳\t留给下一位。';
    for (const [index, seat] of [[2,0], [3,1]]) Object.assign(events[index], {kind:'chat', seat, text:quote});
    Object.assign(events[4], {kind:'system', seat:null});
    events[5].automatic = 'forced';
    Object.assign(events[6], {automatic:'plan', planFromSeq:events[1].seq});
    const before = structuredClone(events);
    const packet = compactRecentEvents(events);
    assert.deepEqual(packet.actionEventFields, ['seq','at','round','seat','text','automatic','planFromSeq']);
    assert.equal(packet.events[2], events[2]);
    assert.equal(packet.events[3], events[3]);
    assert.equal(packet.events[4], events[4]);
    assert.deepEqual(packet.events[6].slice(-2), ['plan',events[1].seq]);
    assert.deepEqual(restored(packet), before);
    assert.deepEqual(events, before);
    assert.ok(Buffer.byteLength(JSON.stringify(packet)) + Buffer.byteLength(actionEventHint) <
      Buffer.byteLength(JSON.stringify({events})));
  }
});

test('text and structured action payloads survive both packed rows and optional column gaps', () => {
  const events = actions(16);
  events[2].payload = '第一行\n第二行 # 🐳';
  Object.assign(events[4], {automatic:'plan', planFromSeq:events[0].seq, payload:{seats:[1, 2]}});
  const packet = compactRecentEvents(events);
  assert.equal(packet.actionEventFields.at(-1), 'payload');
  assert.equal(packet.events[2], events[2]);
  assert.ok(Array.isArray(packet.events[4]));
  assert.deepEqual(restored(packet), events);
});

test('an explicit null, missing optional columns, extensions and old rows remain distinguishable', () => {
  const events = actions(16);
  Object.assign(events[3], {phase:null, automatic:'plan', planFromSeq:events[1].seq});
  Object.assign(events[4], {automatic:'plan', planFromSeq:events[1].seq});
  Object.assign(events[5], {futureReceipt:{seat:0, labels:['新规则']}});
  delete events[6].at;
  Object.assign(events[7], {kind:'chat', phase:'postgame', text:'请保留。'});
  const packet = compactRecentEvents(events);
  assert.ok(Array.isArray(packet.events[3]));
  for (const index of [4,5,6,7]) assert.equal(packet.events[index], events[index]);
  assert.deepEqual(restored(packet), events);
});

test('short or incompatible windows keep the original shape and no header', () => {
  const named = actions(1)[0];
  for (const events of [[], [named], actions(2), [{...named, kind:'chat'}], [...actions(16), ['legacy']],
    actions(16).map(event => ({...event, unknown:'kind metadata'}))]) {
    const packet = compactRecentEvents(events);
    assert.deepEqual(Object.keys(packet), ['events']);
    assert.equal(packet.events, events);
  }
});
