/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
export function renderPlayers({match, root}) {
  root.textContent = match.view.players.map(player => player.name).join('　对　');
}

export function renderBoard({match, board, details}) {
  const count = match.view.board.stones;
  const pile = document.createElement('div');
  pile.className = 'take-stones-pile';
  pile.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < count; i++) pile.append(document.createElement('span'));
  board.replaceChildren(pile);
  details.hidden = false;
  details.textContent = '桌上还剩 ' + count + ' 颗石子';
}

export function renderRanking({match, root}) {
  root.textContent = match.view.players[match.view.winner].name + ' 拿到最后一颗，获胜！';
}
