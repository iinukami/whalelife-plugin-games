/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { newGame, view, act, bot, maxBots } from './engine.mjs';
import { readFile } from 'node:fs/promises';

export async function apply(ctx) {
  const games = ctx.get('games');
  const base = '/plugins/games/whale-bay/';
  await games.registerGame({ id: 'whale-bay', title: '鲸湾开店', category: '港口地产棋', renderer: base + 'board.js',
    description: '从两枚骰子里选一枚走，在码头边买下小店，把一条街慢慢经营起来。',
    tags: ['默认 4 席', '16 格港湾', '10 回合'],
    seating: { inviteWhale: { default: true }, botCount: { min: 0, max: maxBots, defaultWithWhale: 2, defaultWithoutWhale: 0 } } },
    { newGame, view, act, bot }, ctx.signal);
  const page = await games.getTablePage('whale-bay');
  ctx.web.page(base + 'table', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(page);
  }, { title: '鲸湾开店', settings: true, navigation: true });
  for (const [name, mime] of [['board.js', 'text/javascript'], ['board.css', 'text/css']]) {
    const asset = await readFile(new URL('./web/' + name, import.meta.url));
    ctx.web.page(base + name, (_req, res) => {
      res.setHeader('Content-Type', mime + '; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(asset);
    });
  }
}
