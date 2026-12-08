/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFullContextWriter, createSummaryWriter, fullContextMessages, summaryMessages } from '../src/context.mjs';

function finishedMatch() {
  const players = [{ role: 'human', name: '玩家' }, { role: 'whale', name: '鲸鲸' }];
  const start = { players, turn: 0, choices: ['选一'], board: ['鲸🐳'.repeat(12500)] };
  const middle = { ...start, turn: 1, choices: ['选二'] };
  const end = { players, turn: 1, board: [], finished: true, ranking: [1, 0] };
  return { contextMode: 'full', id: 'fixture-match', gameId: 'fixture', title: '测试局',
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

test('完整记录可逐步还原每个公开盘面，分片保留原文和完整 Unicode 字符', () => {
  const match = finishedMatch();
  Object.assign(match.events.at(-1), {automatic:'plan', planFromSeq:3});
  Object.assign(match.moves.at(-1), {automatic:'plan', planFromSeq:3});
  const parts = fullContextMessages(match);
  assert.ok(parts.length >= 3);
  assert.ok(parts.every(part => part.length <= 16000 && part.isWellFormed() && !part.includes('private-test-')));
  const records = parts.map(part => part.split('\n').slice(2).join('\n')).join('').split('\n').map(JSON.parse);
  assert.equal(records[0].title, match.title);
  assert.deepEqual(records[0].roles, match.roles);
  const events = records.filter(row => row.type === '事件');
  assert.deepEqual(events.map(row => row.seq), [1, 2, 3, 4]);
  assert.equal(events[1].text, match.events[1].text);
  assert.equal(events[1].at, match.events[1].at);
  const moves = records.filter(row => row.type === '行动');
  assert.equal(events.at(-1).automatic, 'plan');
  assert.equal(events.at(-1).planFromSeq, moves[1].seq);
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

test('仅认领原会话内本插件提交的片段，输入落盘前后失败均可跨页续写', async () => {
  const match = finishedMatch();
  const parts = fullContextMessages(match);
  const owner = { type: 'message', role: 'user', origin: { plugin: 'games' }, channel: 'plugin',
    account: 'games', session: match.sessionId, peer: match.sessionId };
  const history = [ { ...owner, session: '另一会话' }, { ...owner, peer: '另一会话' },
    { ...owner, role: 'assistant' }, { ...owner, account: 'other' }, { ...owner, channel: 'web' },
    { ...owner, origin: { plugin: 'other' } } ].map((row, i) => ({ ...row, id: 'other-' + i, text: parts[0] }));
  const committed = [];
  const attempts = [];
  const pages = [];
  const ctx = { signal: new AbortController().signal,
    memory: { async readSession(session, limit, before) {
      assert.equal(session, match.sessionId);
      assert.equal(limit, 100);
      pages.push(before);
      const end = before === undefined ? history.length : history.findIndex(row => row.id === before);
      assert.ok(end >= 0);
      return history.slice(Math.max(0, end - limit), end);
    } },
    sessions: { async enqueue(input) {
      attempts.push(input.text);
      assert.equal(input.permission, 'off');
      assert.equal(input.sessionId, match.sessionId);
      assert.equal(input.persona, match.personaId);
      if (attempts.length === 2) throw Error('落盘前失败');
      history.push({ ...owner, id: 'saved-' + committed.length, text: input.text });
      committed.push(input.text);
      if (attempts.length === 1) throw Error('宿主已写入输入，模型回执失败');
    } },
  };
  await assert.rejects(createFullContextWriter(ctx)(match), /尚未全部写入/);
  assert.deepEqual(committed, [parts[0]]);
  for (let i = 0; i < 110; i++) history.push({ id: 'later-' + i });
  await createFullContextWriter(ctx)(match);
  assert.ok(pages.some(Boolean));
  assert.deepEqual(committed, parts);
  await createFullContextWriter(ctx)(match);
  assert.deepEqual(committed, parts);
  assert.equal(attempts.length, parts.length + 1);
});

test('完整写入只接受明确参局且选择完整模式的已结算对局，并检测宿主接口', async () => {
  const match = finishedMatch();
  for (const change of [{ contextMode: 'summary' }, { contextMode: 'off' }, { contextMode: undefined },
    { roles: ['human', 'bot'] }, { finished: false }, { sessionId: undefined }]) {
    await assert.rejects(createFullContextWriter({})({ ...match, ...change }), /完整模式/);
  }
  await assert.rejects(createFullContextWriter({})(match), /宿主缺少/);
});

test('八千个非 BMP 字符的感想可完整回到会话，每段都指向同一局；失败重试不重发', async () => {
  const match = {...finishedMatch(), contextMode:'summary', reflection:'🐟'.repeat(8000)};
  match.view.round = 12;
  const parts = summaryMessages(match);
  assert.equal(parts.length, 2);
  assert.ok(parts.every(text => text.isWellFormed() && text.length <= 16000 &&
    text.includes('plugins/games/data/matches/fixture-match.json') &&
    text.includes('games_replay({"id":"fixture-match","round":1})')));
  assert.ok(parts[0].includes('终局回合：12') && parts[0].includes(match.endedAt));
  assert.equal(parts.join('').match(/🐟/gu).length, 8000);
  assert.ok(parts.every(text => !text.includes('留给你的棋子') && !text.includes('private-test-seed')));
  const rows = [], episodes = new Map();
  let fail = true;
  const writer = createSummaryWriter({signal:new AbortController().signal,
    sessions:{enqueue: async input => {
      assert.equal(input.persona, match.personaId);
      assert.equal(input.permission, 'off');
      rows.push({type:'message', role:'user', channel:'plugin', origin:{plugin:'games'},
        account:'games', session:input.sessionId, peer:input.sessionId, text:input.text});
    }},
    memory:{readSession:async () => rows, recordExperience:async (session, entry) => {
      assert.equal(session, match.sessionId);
      if (fail && episodes.size === 1) throw Error('暂时无法写入经历');
      episodes.set(entry.event_id, entry.text);
    }},
  });
  await assert.rejects(writer(match), /暂时/);
  fail = false;
  await writer(match);
  await writer(match);
  assert.deepEqual(rows.map(row => row.text), parts);
  assert.equal([...episodes.values()].map(text => text.replace(/^（\d+\/\d+）/u,'')).join(''), match.reflection);
});
