/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const scratch = resolve(project, '.artifacts', 'tests');
const priorConversation = '日常聊天夹具：昨天在码头捡到了贝壳。';
const playerChat = '本局桌聊夹具：记得那家海风书店。';
const whaleChat = '鲸鲸的桌聊夹具：我去下一条街。';
const reflection = '我记得在码头开店的这晚，掷骰时还一起聊起了海风。' +
  '再走一圈我会多看看别人的位置，留个小点数有时比选大点数更有趣。🐳'.repeat(17);

async function installProgram(target) {
  // The test instance receives only program sources, never the user's local
  // archives, configuration, installed plugins or instance credentials.
  for (const name of ['index.ts', 'plugin.yaml', 'src', 'web', 'sub/whale-bay/index.ts',
    'sub/whale-bay/plugin.yaml', 'sub/whale-bay/plugin.mjs', 'sub/whale-bay/engine.mjs']) {
    const installed = join(target, name);
    await mkdir(dirname(installed), { recursive: true });
    await cp(join(project, name), installed, { recursive: true });
  }
}

function reply(text = '', toolCalls = []) {
  return { text, toolCalls, usage: { prompt_tokens: 50, completion_tokens: 12 } };
}

function fixtureModel() {
  let counter = 0;
  const seen = new Set();
  let afterGame;
  let ordinary = true;
  const chat = async request => {
    const messages = request.messages;
    if (ordinary) {
      afterGame = JSON.stringify(messages);
      return reply('收到。');
    }
    assert.ok(JSON.stringify(messages).includes(priorConversation), '鲸鲸在游戏里沿用原聊天历史');
    const last = messages.at(-1);
    if (last.role !== 'tool') {
      return reply('', [{ id: 'mock-game-' + ++counter, name: 'games_table_now', arguments: '{}' }]);
    }
    const result = JSON.parse(last.content);
    assert.equal(result.ok, true, JSON.stringify(result));
    const table = result.result;
    seen.add(table.mode);
    if (table.mode === 'chat') return reply(JSON.stringify({ say: whaleChat }));
    if (table.mode === 'reflection') return reply(JSON.stringify({ reflection }));
    assert.equal(table.mode, 'turn', JSON.stringify(table));
    const action = table.view.actions[0];
    assert.ok(action?.id);
    return reply(JSON.stringify({ action: action.id, say: whaleChat }));
  };
  return { chat, seen, ordinary: value => { ordinary = value; }, lastContext: () => afterGame };
}

test('isolated WhaleLife host plays a complete four-player game, reopens it and respects the memory choice',
  { timeout: 180_000 }, async t => {
    assert.ok(process.env.WHALELIFE_HOST, 'WHALELIFE_HOST must point to the host source checkout');
    const host = pathToFileURL(resolve(process.env.WHALELIFE_HOST, 'core', 'index.ts'));
    const { boot } = await import(host.href);
    await mkdir(scratch, { recursive: true });
    assert.equal(resolve(await realpath(scratch)), scratch);
    const root = await mkdtemp(join(scratch, 'whale-game-host-'));
    let app;
    t.after(async () => {
      try { await app?.close(); }
      finally {
        assert.equal(dirname(resolve(root)), scratch);
        assert.equal(resolve(await realpath(root)), resolve(root));
        assert.equal((await lstat(root)).isSymbolicLink(), false);
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    });
    if (process.env.WHALELIFE_GAME_PACKAGE) {
      const pkg = await readFile(process.env.WHALELIFE_GAME_PACKAGE);
      const sha256 = createHash('sha256').update(pkg).digest('hex');
      const cache = join(root, '.artifacts', 'official-packages');
      await mkdir(cache, { recursive: true });
      await writeFile(join(cache, sha256 + '.wlpkg.gz'), pkg);
      const { installOfficialFiles, inspectOfficialFiles } = await import(new URL('official-package-files.ts', host));
      const spec = { directory: 'plugins/games', sha256 };
      await installOfficialFiles(root, spec);
      assert.equal((await inspectOfficialFiles(root, spec)).state, 'installed');
    } else await installProgram(join(root, 'plugins', 'games'));
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'config.json'), JSON.stringify({
      log: { level: 'warn' }, web: { host: '127.0.0.1', port: 0 },
      providers: [{ id: 'fixture', base_url: 'http://127.0.0.1:1/v1' }],
      models: [{ id: 'chat', provider: 'fixture', model: 'fixture', type: 'chat', enabled: true, context_window: 96000 }],
      model_bindings: { chat: 'chat' }, personas: { test: { name: '鲸鲸', file: 'fixture.md', permission: 'full' } },
      channels: { web: { persona: 'test', permission: 'full' } }, memory: { root: 'memory', budget_tokens: 6000 },
    }));
    app = await boot(root);
    const child = 'games/whale-bay';
    for (const id of ['games', child]) {
      const entry = app.runtime.records.get(id);
      assert.equal(entry?.status, 'active', id + ': ' + entry?.error);
      assert.ok(entry.execution, 'host loaded ' + id + ' into an isolated plugin process');
    }
    assert.equal(app.runtime.services.has('vision'), false);
    const model = fixtureModel();
    app.llm.chat = model.chat;
    const session = await app.sessions.current();
    await app.sessions.chat(session, priorConversation, () => {});
    model.ordinary(false);
    const origin = 'http://127.0.0.1:' + app.web.server.address().port;
    const login = await fetch(origin + '/api/login', { method: 'POST', body: '{}' });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const request = (path, body) => fetch(origin + path, {
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: origin },
      method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const status = await (await request('/api/status')).json();
    const page = status.pluginPages.find(p => p.owner === 'games' && p.navigation);
    assert.ok(page);
    assert.equal((await fetch(origin + page.path)).status, 401);
    assert.match(await (await request(page.path)).text(), /游戏桌/);
    const api = new URL('./api', origin + page.path).pathname;
    const read = async (query = '') => {
      const response = await request(api + query);
      assert.equal(response.status, 200);
      return response.json();
    };
    const post = async command => {
      const response = await request(api, command);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.ok, true, JSON.stringify(result));
    };
    const wait = async condition => {
      const end = Date.now() + 12_000;
      for (;;) {
        const snapshot = await read();
        if (condition(snapshot)) return snapshot;
        assert.ok(Date.now() < end, 'timed out while waiting: ' +
          JSON.stringify({ error: snapshot.error, busy: snapshot.busy, round: snapshot.active?.view.round }));
        await delay(35);
      }
    };
    const lobby = await read();
    assert.equal(lobby.hearing, false, 'the complete game remains available without an audio plugin');
    assert.ok(lobby.games.some(g => g.id === 'whale-bay'));
    await app.runtime.action(child, 'stop');
    assert.equal(app.runtime.records.get('games').status, 'active');
    await wait(snapshot => snapshot.games.every(g => g.id !== 'whale-bay'));
    await app.runtime.action(child, 'start');
    await wait(snapshot => snapshot.games.some(g => g.id === 'whale-bay'));

    const play = async keepReflection => {
      await post({ op: 'start', gameId: 'whale-bay', keepReflection });
      let board = (await read()).active;
      assert.equal(board.view.players.length, 4);
      assert.equal(board.view.board.length, 16);
      assert.ok(!Object.hasOwn(board, 'state'), 'the UI must never receive the deterministic dice cursor');
      await post({ op: 'chat', id: board.id, text: playerChat });
      await wait(s => !s.busy && s.active.events.some(e => e.text?.includes(whaleChat)));
      for (let turns = 0; !board.finished; turns++) {
        assert.ok(turns < 30, 'the human seat should finish in at most twenty decisions');
        board = (await wait(s => !s.busy && (s.active.finished || s.active.view.current === 0))).active;
        if (board.finished) break;
        const action = board.view.actions[0];
        await post({ op: 'action', id: board.id, version: board.version, action: action.id });
      }
      const done = await wait(s => s.active.finished && !s.busy && (!keepReflection || s.active.reflection));
      const replay = (await read('?id=' + board.id)).match;
      assert.equal(replay.view.round, 10);
      assert.equal(replay.view.rankings.length, 4);
      assert.ok(done.history.some(item => item.id === board.id));
      assert.ok(replay.events.some(e => e.text?.includes(playerChat)));
      assert.ok(replay.events.some(e => e.text?.includes(whaleChat)));
      if (keepReflection) assert.equal(replay.reflection, reflection);
      else assert.ok(!replay.reflection);
      return board.id;
    };
    const first = await play(false);
    const toolResult = await app.tools.call('games_replay', { id: first, round: 1 }, { id: session, permission: 'full' });
    assert.equal(toolResult.ok, true);
    assert.ok(toolResult.result.moves.some(move => move.seat === 1));
    assert.ok(toolResult.result.events.some(event => event.text === playerChat));
    const otherSession = await app.tools.call('games_replay', { id: first, round: 1 }, { id: 'other-fixture', permission: 'full' });
    assert.ok(otherSession.result.error);
    assert.ok(!JSON.stringify(otherSession).includes(playerChat));
    model.ordinary(true);
    await app.sessions.chat(session, '日常谈话接着聊。', () => {});
    const context = model.lastContext();
    assert.ok(context.includes(priorConversation));
    assert.ok(!context.includes(playerChat));
    assert.ok(!context.includes(whaleChat));
    await app.runtime.action('games', 'reload');
    assert.ok((await read('?id=' + first)).match.finished);
    model.ordinary(false);
    await play(true);
    await app.runtime.events.drain();
    assert.deepEqual([...model.seen].sort(), ['chat', 'reflection', 'turn']);
    const memory = await app.memoryEngine.state(session);
    const notes = memory.records.filter(row => row.origin?.action === '局后感想');
    assert.ok(notes.length > 1);
    const originalText = notes.map(note => note.text.replace(/^（\d+\/\d+）/u, '')).join('');
    assert.equal(originalText, reflection);
    const saved = JSON.stringify(memory);
    assert.ok(!saved.includes(playerChat));
    assert.ok(!saved.includes(whaleChat));
});
