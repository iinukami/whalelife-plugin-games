/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, bot, newGame, view } from '../engine.mjs';

test('四家开局、两骰二选一，未选的点数传给下家', () => {
  const state = newGame(21);
  state.dice = [2, 4];
  const start = view(state);
  assert.equal(start.board.length, 16);
  assert.equal(start.players.length, 4);
  assert.equal(start.players.every(player => player.cash === 120), true);
  assert.deepEqual(start.actions.map(item => item.position), [2, 4]);
  assert.equal('seed' in start, false);
  const original = structuredClone(state);
  const { state: next, events } = act(state, 'move:1');
  assert.deepEqual(state, original);
  assert.equal(next.players[0].position, 4);
  assert.equal(next.current, 1);
  assert.equal(next.dice[0], 2);
  assert.match(events[0], /听潮亭，留下 2 点/);
  assert.deepEqual(act(original, 'move:1').state, next);
});

test('相同点数只显示一个选择，空铺可单独买下或放弃', () => {
  const initial = newGame(42);
  initial.dice = [2, 2];
  assert.deepEqual(view(initial).actions.map(action => action.id), ['move:0']);
  const pending = act(initial, 'move:0').state;
  assert.equal(pending.current, 0);
  assert.deepEqual(view(pending).actions.map(action => action.id), ['buy', 'pass']);
  assert.throws(() => act(pending, 'move:0'), /不可用/);
  const purchased = act(pending, 'buy').state;
  assert.equal(purchased.owners[2], 0);
  assert.equal(purchased.players[0].cash, 92);
  assert.equal(view(purchased).players[0].total, 120);
  assert.equal(purchased.dice[0], 2);
  const skipped = act(pending, 'pass').state;
  assert.equal(skipped.owners[2], null);
  assert.equal(skipped.players[0].cash, 120);
  assert.equal(skipped.current, 1);
});

test('同区两家店租金翻倍，缺钱只付实际余额并可继续参加', () => {
  const state = newGame(9);
  state.owners[1] = 1;
  state.owners[2] = 1;
  state.players[0].cash = 5;
  state.dice = [1, 2];
  assert.equal(view(state).board[1].rent, 16);
  const { state: next, events } = act(state, 'move:0');
  assert.equal(next.players[0].cash, 0);
  assert.equal(next.players[1].cash, 125);
  assert.equal(next.current, 1);
  assert.match(events[1], /5 贝币租金/);
});

test('经过起点先领收入，可用当次收入买店；口袋空时买不起的店不能买', () => {
  const state = newGame(77);
  state.players[0].position = 15;
  state.players[0].cash = 0;
  state.dice = [2, 1];
  const { state: next, events } = act(state, 'move:0');
  assert.equal(next.players[0].position, 1);
  assert.equal(next.players[0].cash, 35);
  assert.equal(next.phase, 'purchase');
  assert.match(events[1], /领到 35/);
  state.players[0].position = 0;
  const unable = act(state, 'move:0').state;
  assert.equal(unable.current, 1);
  assert.equal(unable.owners[2], null);
});

test('机器人按各自的现金偏好作决定，真人和鲸鲸不被代走', () => {
  const state = newGame(21);
  assert.throws(() => bot(state), /不是内置玩家/);
  state.current = 2;
  state.players[2].cash = 32;
  state.dice = [1, 4];
  const buy = act(state, bot(state)).state;
  assert.equal(bot(buy), 'buy');
  state.current = 3;
  state.players[3].cash = 32;
  const save = act(state, 'move:0').state;
  assert.equal(bot(save), 'pass');
});

test('走完四十回合，保存并重新加载可继续，排名按现金加店铺价值结算', () => {
  let state = newGame(42);
  const moves = [0, 0, 0, 0];
  let previousSeat = 0;
  for (let steps = 0; steps < 80 && state.phase !== 'finished'; steps++) {
    const current = view(state);
    if (current.phase === 'move') {
      moves[current.current]++;
      previousSeat = current.current;
      assert.equal(current.round, moves[current.current]);
    } else {
      assert.equal(current.current, previousSeat);
    }
    const actionId = current.current >= 2 ? bot(state) : current.actions[0].id;
    state = JSON.parse(JSON.stringify(act(state, actionId).state));
  }
  const final = view(state);
  assert.equal(final.finished, true);
  assert.equal(final.round, 10);
  assert.deepEqual(moves, [10, 10, 10, 10]);
  assert.deepEqual(final.actions, []);
  assert.throws(() => act(state, 'move:0'), /不可用/);
  assert.deepEqual(final.rankings.map(entry => entry.total),
    final.players.map(player => player.cash + player.assets).sort((a, b) => b - a));
  assert.ok(final.players.every(player => player.cash >= 0));
});
