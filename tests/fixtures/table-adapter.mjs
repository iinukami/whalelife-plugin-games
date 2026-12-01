/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// Two passes around a list of seats exercise table scheduling without any game rules.
export const fixtureInfo = {
  id: 'test-table', title: '对局测试夹具', category: '测试',
  seating: { inviteWhale: { default: true }, botCount: { min: 0, max: 3, defaultWithWhale: 2, defaultWithoutWhale: 0 } },
};

export const adapter = {
  newGame({ inviteWhale = true, botCount = 2 } = {}) {
    const roles = ['human', ...(inviteWhale ? ['whale'] : []), ...Array(botCount).fill('bot')];
    return { privateValue: '仅适配器可见的夹具种子', current: 0, steps: 0,
      players: roles.map((role, i) => ({ role, name: '测试席' + (i + 1) })) };
  },
  view({ steps, current, players }) {
    const finished = steps === 2 * players.length;
    return { current, players, finished, round: Math.min(2, 1 + Math.floor(steps / players.length)), rounds: 2,
      board: ['公开盘面步骤' + steps], actions: finished ? [] : [{ id: 'advance', label: '推进行动' + steps }],
      rankings: finished ? players.map((player, seat) => ({ seat, name: player.name })) : [] };
  },
  modelView(view, { seat, mode }) {
    return { fixturePerspective: { player: view.players[seat].name, mode } };
  },
  act(state, choice) {
    if (choice !== 'advance') throw Error('无效的夹具操作');
    return { state: { ...state, steps: state.steps + 1, current: (state.current + 1) % state.players.length },
      events: ['公开行动记录' + (state.steps + 1)] };
  },
  bot: () => 'advance',
};
