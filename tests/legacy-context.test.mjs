/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { legacyMessages } from '../src/context.mjs';
import { pendingLegacyContext } from '../src/legacy-context.mjs';

const table = { id:'test-game', gameId:'board', title:'测试桌', sessionId:'session-a', personaId:'fish-a',
  contextMode:'full', reflectionStatus:'writing', roles:['human','whale'],
  startedAt:'2026-01-01T09:00:00Z', endedAt:'2026-01-01T10:00:00Z', view:{ round:4 },
  moves:[], events:[1,2,3,4].map(seq => ({ seq, round:seq, kind:'chat', seat:1, text:String(seq).repeat(12000) })) };

function oldInput(text, change) {
  return { type:'message', role:'user', channel:'plugin', account:'games', peer:table.sessionId,
    origin:{plugin:'games',action:'接收消息'}, session:table.sessionId, persona_id:table.personaId, text, ...change };
}

function hostWith(rows) {
  const history = rows.map((row, i) => ({...row, id:'test-' + i}));
  const pages = [];
  const ctx = {signal:new AbortController().signal, memory:{
    async readSession(id, limit, cursor) {
      assert.equal(id,table.sessionId);
      assert.equal(limit,100);
      pages.push(cursor);
      const end = cursor ? history.findIndex(row => row.id === cursor) : history.length;
      assert.ok(end >= 0);
      return history.slice(Math.max(0,end - limit), end);
    },
  }};
  return { ctx, pages };
}

test('历史比对保持 0.1.13 已发送的正文及分片边界', () => {
  // Hashes of JSON.stringify(messages) from release 0.1.13's original writers.
  for (const [mode, hash] of [
    ['full','6d08d6f3ff8fe40c664a320a32d448286c7e5cc5e7922aa2c0d0972dade41226'],
    ['summary','576d00f9a03b0a8818e640ac0c0e05f065afe92b87f76fb64f102916f8e941fd'],
  ]) {
    const match = {...table,contextMode:mode,reflection:'🐟'.repeat(7900) + '请简短确认收到。'};
    const texts = legacyMessages(match).map(part => part.text);
    assert.equal(createHash('sha256').update(JSON.stringify(texts)).digest('hex'),hash);
  }
});

test('新桌和旧版尚未开始写入的桌无需扫描聊天，其他来源的相同正文不算已写入', async () => {
  const text = legacyMessages(table)[0].text;
  const foreign = [{type:'context_receipt'}, {role:'assistant'}, {channel:'web'}, {account:'other'},
    {peer:'another-session'}, {origin:{plugin:'other'}}, {session:'another-session'},
    {persona_id:'another-fish'}, {persona_id:undefined}, {text:text.replace(table.id,'other-game')}, {text:7}];
  const {ctx,pages} = hostWith(foreign.map(change => oldInput(text,change)));
  const neverEncode = () => assert.fail('no matching legacy input to verify');
  assert.equal(await pendingLegacyContext(ctx,{...table,contextReceiptVersion:1},neverEncode),null);
  assert.equal(await pendingLegacyContext(ctx,{...table,reflectionStatus:'pending'},neverEncode),null);
  assert.equal(pages.length,0);
  assert.equal(await pendingLegacyContext(ctx,table,neverEncode),null);
});

test('旧版已落盘的片段跨页核对，只从第一个缺片续上原文', async () => {
  const parts = legacyMessages(table);
  assert.ok(parts.length >= 3);
  const between = Array.from({length:110},() => ({type:'message',role:'assistant'}));
  const {ctx,pages} = hostWith([oldInput(parts[0].text),...between,oldInput(parts[1].text)]);
  const text = await pendingLegacyContext(ctx,table,legacyMessages);
  const newline = text.indexOf('\n');
  assert.ok(text.slice(0,newline).includes('原第 3'));
  assert.equal(text.slice(newline + 1),parts.slice(2).map(part => part.body).join(''));
  assert.ok(!text.includes('请简短确认收到'));
  assert.ok(pages.some(Boolean));
  const completed = hostWith(parts.map(part => oldInput(part.text))).ctx;
  assert.equal(await pendingLegacyContext(completed,table,legacyMessages),'');
});

test('遇到对应正文不一致或不连续的旧记录时不猜测进度', async () => {
  const parts = legacyMessages(table);
  const corrupt = hostWith([oldInput(parts[0].text + '发生变化')]).ctx;
  await assert.rejects(pendingLegacyContext(corrupt,table,legacyMessages),/不一致/);
  const gap = hostWith([oldInput(parts[1].text)]).ctx;
  await assert.rejects(pendingLegacyContext(gap,table,legacyMessages),/不连续/);
});

test('旧总结中断补写只保留缺少的原文，作者感想里的相同措辞照原样保留', async () => {
  const quote = '请简短确认收到。';
  const summary = {...table,contextMode:'summary',reflectionStatus:'saved',reflection:'🐟'.repeat(7900) + quote};
  for (const title of ['旧桌','港'.repeat(17000)]) {
    const match = {...summary,title};
    const parts = legacyMessages(match);
    assert.ok(parts.length > 1);
    const {ctx} = hostWith([oldInput(parts[0].text)]);
    const text = await pendingLegacyContext(ctx,match,legacyMessages);
    assert.equal(text.split(quote).length - 1,1);
    assert.ok(text.endsWith(quote));
    const originalTail = parts.slice(1).map(part => part.body).join('');
    assert.ok(text.endsWith(originalTail.includes(quote + '\n') ? originalTail.replace(quote + '\n','\n') : originalTail));
  }
});
