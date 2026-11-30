/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { newGame, view, act, bot } from './engine.mjs';

export async function apply(ctx) {
  const games = ctx.get('games');
  await games.registerGame({ id: 'whale-bay', title: '鲸湾开店', category: '四人港口地产棋',
    description: '从两枚骰子里选一枚走，另一枚留给下家。在码头边买下小店，把一条街慢慢经营起来。',
    tags: ['4 位玩家', '16 格港湾', '10 回合'] },
    { newGame, view, act, bot }, ctx.signal);
}
