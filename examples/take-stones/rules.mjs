/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const initialStones = 7;
export const rules = '桌上有 ' + initialStones + ' 颗石子，两人轮流拿 1 颗或 2 颗，拿到最后一颗的人获胜。';

function legalActions(stones) {
  return [1, 2].filter(count => count <= stones).map(count => ({
    id: 'take-' + count,
    label: '拿 ' + count + ' 颗',
    count,
    remainingAfter: stones - count,
    winsNow: stones === count,
  }));
}

export const adapter = {
  newGame({inviteWhale, personaName}) {
    const second = inviteWhale
      ? {role: 'whale', name: personaName || '本地 AI'}
      : {role: 'human', name: '玩家 2'};
    return {
      stones: initialStones, current: 0, round: 1,
      players: [{role: 'human', name: '玩家 1'}, second],
    };
  },

  view({stones, current, round, players}) {
    const finished = stones === 0;
    return {
      rules, board: {stones}, current, round, rounds: Math.ceil(initialStones / 2), players,
      finished, actions: legalActions(stones), winner: finished ? current : null,
      rankings: finished ? [current, 1 - current].map(seat => ({seat, name: players[seat].name})) : [],
    };
  },

  act(state, actionId) {
    const action = legalActions(state.stones).find(option => option.id === actionId);
    if (!action) throw Error('当前盘面不能执行这个动作');
    const seat = state.current;
    const name = state.players[seat].name;
    const stones = action.remainingAfter;
    const event = action.winsNow ? name + ' 拿到最后一颗，获胜！' : '桌上还剩 ' + stones + ' 颗。';
    return {
      state: {...state, stones, current: action.winsNow ? seat : 1 - seat,
        round: state.round + (seat === 1 && !action.winsNow ? 1 : 0)},
      events: [name + ' 拿走 ' + action.count + ' 颗。' + event],
    };
  },
};
