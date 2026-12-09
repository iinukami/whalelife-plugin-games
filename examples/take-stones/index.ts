/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { readFile } from 'node:fs/promises';
import { adapter, rules } from './rules.mjs';

const id = 'take-stones';
const title = '拿石子';
const base = '/plugins/games/' + id + '/';

export async function apply(ctx) {
  const games = ctx.get('games');
  await games.registerGame({
    id, title, category: '策略桌游', description: rules,
    seating: {inviteWhale: {default: false}},
    renderer: base + 'board.js',
  }, adapter, ctx.signal);

  const table = await games.getTablePage(id);
  ctx.web.page(base + 'table', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(table);
  }, {title, settings: true, navigation: true});

  for (const [file, mime] of [['board.js', 'text/javascript'], ['board.css', 'text/css']]) {
    const content = await readFile(new URL(file, import.meta.url));
    ctx.web.page(base + file, (_req, res) => {
      res.setHeader('Content-Type', mime + '; charset=utf-8');
      res.end(content);
    });
  }
}
