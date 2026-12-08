/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFullContextWriter, createSummaryWriter, fullContextText, summaryText, supportsContextReceipts } from '../src/context.mjs';

function finishedMatch() {
  const players = [{ role: 'human', name: '玩家' }, { role: 'whale', name: '鲸鲸' }];
  const start = { players, turn: 0, choices: ['选一'], board: ['鲸🐳'.repeat(12500)] };
  const middle = { ...start, turn: 1, choices: ['选二'] };
  const end = { round: 2, players, turn: 1, board: [], finished: true, ranking: [1, 0] };
  return { contextReceiptVersion:1, contextMode: 'full', id: 'fixture-match', gameId: 'fixture', title: '测试局',
    sessionId: 'private-test-session', personaId: 'private-test-persona', roles: ['human','whale'],
    startedAt: '2030-01-01T10:00:00Z', endedAt: '2030-01-01T10:01:00Z', finished: true, view: end,
    state: { seed: 'private-test-seed' },
    events: [
      { seq: 1, kind: 'system', seat: null, round: 1, text: '开局' },
      { seq: 2, kind: 'chat', at: '2030-01-01T10:00:08Z', seat: 0, round: 1, text: '留给你的棋子', requestId: 'private-test-key' },
      { seq: 3, kind: 'action', seat: 0, round: 1, text: '换手' },
      { seq: 4, kind: 'action', seat: 1, round: 1, text: '终局' },
    ],
    moves: [
      { seq: 1, seat: null, round: 1, action: '开桌', view: start },
      { seq: 3, seat: 0, round: 1, action: '落子', actionId: 'one', view: middle },
      { seq: 4, seat: 1, round: 1, action: '收子', actionId: 'two', view: end },
    ] };
}

test('完整回执可逐步还原每个公开盘面、实际行动与顺序', () => {
  const match = finishedMatch();
  Object.assign(match.events.at(-1), {automatic:'plan', planFromSeq:3});
  Object.assign(match.moves.at(-1), {automatic:'plan', planFromSeq:3});
  const text = fullContextText(match);
  assert.ok(text.isWellFormed() && !text.includes('private-test-'));
  const records = text.slice(text.indexOf('{"type":"对局"')).split('\n').map(JSON.parse);
  assert.equal(records[0].title, match.title);
  assert.deepEqual(records[0].roles, match.roles);
  const events = records.filter(row => row.type === '事件');
  assert.deepEqual(events.map(row => row.seq), [1, 2, 3, 4]);
  assert.equal(events[1].text, match.events[1].text);
  assert.equal(events[1].at, match.events[1].at);
  const moves = records.filter(row => row.type === '行动');
  assert.equal(events.at(-1).automatic, 'plan');
  assert.equal(events.at(-1).planFromSeq, moves[1].seq);
  assert.equal(moves.at(-1).automatic, 'plan');
  assert.equal(moves.at(-1).planFromSeq, moves[1].seq);
  const board = {};
  for (const [index, move] of moves.entries()) {
    Object.assign(board, move.set);
    for (const key of move.remove ?? []) delete board[key];
    assert.equal(move.seat, match.moves[index].seat);
    assert.equal(move.actionId, match.moves[index].actionId);
    assert.deepEqual(board, match.moves[index].view);
  }
  assert.equal(moves.length, match.moves.length);
  assert.deepEqual(board, match.view);
});

function silentContext(appendContext) {
  const unexpected = () => assert.fail('静默保存不应调用模型、聊天或召回经历');
  return {signal:new AbortController().signal,
    sessions:{appendContext, enqueue:unexpected, enqueueTransient:unexpected},
    memory:{readSession:unexpected, recordExperience:unexpected}};
}

function acknowledge(record) {
  return {id:record.key, recordIds:record.parts.map((_, i) => record.key + '-' + i), duplicate:false};
}

test('默认总结原样保留鱼写的感想、局号与复盘入口，不包含逐步棋盘', async () => {
  const match = {...finishedMatch(), contextMode:'summary', reflection:'自己写的原文🐟'.repeat(1000)};
  const records = [];
  const ctx = silentContext(async record => { records.push(record); return acknowledge(record); });
  assert.equal(await createSummaryWriter(ctx)(match), true);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.sessionId, match.sessionId);
  assert.equal(record.persona, match.personaId);
  assert.equal(record.author, 'persona');
  assert.equal(record.occurred_at, match.endedAt);
  const text = record.parts.join('');
  assert.equal(text, summaryText(match));
  assert.ok(text.endsWith('\n' + match.reflection));
  assert.ok(text.includes('plugins/games/data/matches/fixture-match.json') &&
    text.includes('games_replay({"id":"fixture-match","round":1})') &&
    text.includes('终局回合：2') && text.includes(match.endedAt));
  assert.doesNotMatch(text, /留给你的棋子|private-test-|请简短确认收到/);
});

test('超出单份回执容量时完整内容分批保存，重试复用同一键与正文', async () => {
  const match = finishedMatch();
  match.moves[0].view.board = ['🐟'.repeat(525000) + ' '.repeat(64000)];
  match.moves[1].view.board = match.moves[0].view.board;
  const receipts = new Map(), calls = [];
  const ctx = silentContext(async record => {
    calls.push(record.key);
    assert.equal(record.author, undefined);
    assert.equal(record.persona, match.personaId);
    assert.equal(record.sessionId, match.sessionId);
    assert.ok(record.parts.length <= 128 && record.parts.every(part => part.trim() && part.length <= 32000 && part.isWellFormed()));
    assert.ok(record.parts.join('').length <= 1000000);
    if (receipts.has(record.key)) assert.deepEqual(record, receipts.get(record.key));
    else receipts.set(record.key, record);
    if (calls.length === 2) throw Error('保存成功后连接中断');
    return acknowledge(record);
  });
  const write = createFullContextWriter(ctx);
  await assert.rejects(write(match), /连接中断/);
  assert.equal(await write(match), true);
  assert.deepEqual(calls, [...receipts.keys(), ...receipts.keys()]);
  const parts = [...receipts.values()].flatMap(record => record.parts);
  const body = parts.map((part, i) => {
    const heading = '【对局 ' + match.id + ' · 正文 ' + (i + 1) + '/' + parts.length + '，按序拼接】\n';
    assert.ok(part.startsWith(heading));
    return part.slice(heading.length);
  }).join('');
  assert.equal(body, fullContextText(match));
});

test('主干回执缺片时保留待重试状态', async () => {
  const ctx = silentContext(async () => ({id:'partial', recordIds:[]}));
  await assert.rejects(createFullContextWriter(ctx)(finishedMatch()), /未确认全部/);
});

test('旧宿主只留下本地记录，完整和总结都不会要求模型确认', async () => {
  const ctx = silentContext(undefined);
  assert.equal(supportsContextReceipts(ctx), false);
  const match = finishedMatch();
  assert.equal(await createFullContextWriter(ctx)(match), false);
  assert.equal(await createSummaryWriter(ctx)({...match, contextMode:'summary', reflection:'感想'}), false);
});

test('会话、人格、模式和参局状态都要与结算记录相符', async () => {
  const match = finishedMatch();
  const ctx = silentContext(() => assert.fail('不应写入回执'));
  for (const change of [{ contextMode: 'off' }, { contextMode: undefined }, {roles:['human','bot']},
    {finished:false}, {sessionId:undefined}, {personaId:undefined}]) {
    await assert.rejects(createFullContextWriter(ctx)({...match,...change}));
    await assert.rejects(createSummaryWriter(ctx)({...match,contextMode:'summary',reflection:'感想',...change}));
  }
  await assert.rejects(createSummaryWriter(ctx)({...match, contextMode:'summary', reflection:' '}), /感想/);
});
