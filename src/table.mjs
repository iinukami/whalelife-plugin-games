/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from 'node:crypto';
import { gameCapabilities, GameAccess } from './access.mjs';
import { contextMode } from './archive.mjs';
import { matchRoles, newRoster, seatedView, seatingChoice, seatingSpec } from './seating.mjs';

function publicMatch(match, replay = false) {
  const { state, sessionId, seenChat, personaId, moves, legacyLocalControl, ...visible } = match;
  visible.roles = matchRoles(match);
  return replay ? { ...visible, moves } : visible;
}

function note(match, kind, seat, text) {
  match.events.push({ seq: match.events.length + 1, at: new Date().toISOString(),
    round: match.view.round, kind, seat, text });
}

function snapshot(match, seat, action, round, actionId) {
  match.moves.push({ seq: match.events.length, round, seat, action, actionId, view: match.view });
}

function latestChat(match) {
  const roles = matchRoles(match);
  return match.events.findLast(event => event.kind === 'chat' && roles[event.seat] === 'human')?.seq ?? 0;
}

function nextTask(match) {
  const roles = matchRoles(match);
  if (!match.finished && roles[match.view.current] === 'bot') return 'bot';
  if (!roles.includes('whale')) return null;
  if (!match.finished && roles[match.view.current] === 'whale') return 'turn';
  if (!match.finished && latestChat(match) > match.seenChat) return 'chat';
  if (match.finished && match.keepReflection && !['saved', 'stopped'].includes(match.reflectionStatus)) {
    if (match.contextMode === 'full') return 'full';
    return match.reflection ? 'remember' : 'reflection';
  }
  return null;
}

export class Tables {
  constructor(archive, whale, remember, signal, access = new GameAccess(archive, () => undefined, false), writeFullContext) {
    this.archive = archive;
    this.whale = whale;
    this.remember = remember;
    this.writeFullContext = writeFullContext;
    this.signal = signal;
    this.access = access;
    this.games = new Map();
    this.jobs = new Map();
    this.wakeAgain = new Set();
    this.errors = new Map();
    this.tail = Promise.resolve();
  }
  serialize(fn) {
    const result = this.tail.then(() => { this.signal.throwIfAborted(); return fn(); });
    this.tail = result.catch(() => {});
    return result;
  }
  registerGame(info, adapter, signal) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(info?.id) || !info.title?.trim() ||
        !['newGame', 'act', 'view'].every(key => typeof adapter?.[key] === 'function')) {
      throw Error('游戏注册资料或操作接口不完整');
    }
    signal.throwIfAborted();
    if (this.games.has(info.id)) throw Error('游戏已经注册');
    if (info.renderer !== undefined && info.renderer !== '/plugins/games/' + info.id + '/board.js') {
      throw Error('棋盘模块须使用游戏子插件自己的公开路径');
    }
    const game = { id: info.id, title: info.title, adapter, signal,
      capabilities: gameCapabilities(info.capabilities, adapter),
      seating: seatingSpec(info.seating),
      renderer: info.renderer,
      category: String(info.category || ''), description: String(info.description || ''),
      tags: Array.isArray(info.tags) ? info.tags.filter(tag => typeof tag === 'string') : [] };
    this.games.set(info.id, game);
    signal.addEventListener('abort', () => {
      if (this.games.get(info.id) === game) this.games.delete(info.id);
    }, { once: true });
    return true;
  }
  game(id) {
    const game = this.games.get(id);
    if (!game || game.signal.aborted) throw Error('这款游戏未启用，启用子插件后可以继续');
    return game;
  }
  catalog(sessionId) {
    const history = this.archive.history(sessionId);
    const latest = history[0];
    return {
      games: [...this.games.values()].map(({ id, title, category }) => ({ id, title, category })),
      active: latest ? { id: latest.id, gameId: latest.gameId, finished: latest.finished } : null,
      history,
      settings: this.archive.settings,
    };
  }
  async status(sessionId) {
    const history = this.archive.history(sessionId);
    const match = history.length ? await this.archive.read(sessionId, history[0].id) : null;
    const busy = match ? this.jobs.has(match.id) : false;
    let error = this.errors.get(match?.id);
    if (match && !busy && !error && nextTask(match)) error = '对局已暂停，可以从当前进度继续';
    return { games: [...this.games.values()].map(({ adapter, signal, ...info }) => info),
      active: match && publicMatch(match), history, busy, error, settings: this.archive.settings };
  }
  async replay(sessionId, id) { return publicMatch(await this.archive.read(sessionId, id), true); }
  async start(sessionId, gameId, requestedMode, seating) {
    return this.serialize(async () => {
      const mode = contextMode(requestedMode === undefined ? this.archive.settings.contextMode : requestedMode);
      const previous = this.archive.history(sessionId)[0];
      if (previous) {
        const match = await this.archive.read(sessionId, previous.id);
        if (!match.finished || nextTask(match)) throw Error('请先完成当前对局及局后记录');
      }
      const game = this.game(gameId);
      const choice = seatingChoice(game.seating, seating);
      if (choice.inviteWhale) await this.access.checkRequired(game);
      game.signal.throwIfAborted();
      const state = game.seating ? await game.adapter.newGame(choice) : await game.adapter.newGame();
      const initial = await game.adapter.view(state);
      const roles = newRoster(game, initial, choice);
      const legacyLocalControl = !game.seating && !choice.inviteWhale;
      const view = seatedView(initial, roles, legacyLocalControl);
      game.signal.throwIfAborted();
      const effectiveMode = choice.inviteWhale ? mode : 'off';
      const keepReflection = effectiveMode !== 'off';
      const match = { id: randomUUID(), sessionId, gameId, title: game.title,
        startedAt: new Date().toISOString(), state, view, roles, legacyLocalControl, version: 1, events: [], moves: [],
        contextMode: effectiveMode, keepReflection, reflectionStatus: keepReflection ? 'pending' : 'off',
        seenChat: 0, finished: view.finished === true };
      if (match.finished) match.endedAt = match.startedAt;
      note(match, 'system', null, roles.length + ' 位玩家已入座');
      snapshot(match, null, '开桌', view.round);
      await this.archive.save(match);
      return match.id;
    });
  }
  async move(match, action, seat) {
    const game = this.game(match.gameId);
    const roles = matchRoles(match);
    const selected = match.view.actions.find(item => item.id === action);
    if (match.finished || match.view.current !== seat || !selected) throw Error('这一步已失效，请查看最新棋盘');
    const round = match.view.round;
    const result = await game.adapter.act(match.state, action);
    const updatedView = seatedView(await game.adapter.view(result.state), roles, match.legacyLocalControl);
    game.signal.throwIfAborted();
    note(match, 'action', seat, result.events.length ? result.events.join(' ') : selected.label);
    match.state = result.state;
    match.view = updatedView;
    match.finished = updatedView.finished;
    if (match.finished) match.endedAt = new Date().toISOString();
    match.version++;
    snapshot(match, seat, selected.label, round, action);
  }
  async human(sessionId, command) {
    await this.serialize(async () => {
      const match = await this.archive.read(sessionId, command.id);
      if (command.op === 'retry') {
        if (!nextTask(match)) throw Error('这盘没有等待继续的操作');
        return;
      }
      if (command.op === 'skipReflection') {
        const partial = match.contextMode === 'full' && match.reflectionStatus === 'writing';
        if (!match.finished || (!partial && match.reflectionStatus !== 'pending') || this.jobs.has(match.id)) {
          throw Error('当前不能停止局后记录');
        }
        if (partial) {
          match.reflectionStatus = 'stopped';
        } else {
          match.contextMode = 'off';
          match.keepReflection = false;
          match.reflectionStatus = 'off';
          delete match.reflection;
        }
      } else if (command.op === 'action') {
        if (command.version !== match.version) throw Error('棋盘已更新，请在最新棋盘上选择');
        const seat = match.view.current;
        if (matchRoles(match)[seat] !== 'human') throw Error('现在不是本地玩家的回合');
        await this.move(match, command.action, seat);
      } else if (command.op === 'chat') {
        const requestId = command.requestId;
        if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
          throw Error('消息编号无效');
        }
        const previous = requestId && match.events.find(event => event.requestId === requestId);
        if (previous) {
          if (previous.text !== command.text?.trim()) throw Error('消息编号已用于另一条消息');
          return;
        }
        if (match.finished) throw Error('这盘游戏已经结束');
        if (typeof command.text !== 'string' || !command.text.trim() || command.text.length > 2000) {
          throw Error('桌聊请填写 1 至 2000 字');
        }
        note(match, 'chat', matchRoles(match).indexOf('human'), command.text.trim());
        if (requestId) match.events.at(-1).requestId = requestId;
      } else throw Error('未知操作');
      await this.archive.save(match);
    });
    this.kick(sessionId, command.id);
  }
  kick(sessionId, id) {
    if (this.signal.aborted) return;
    if (this.jobs.has(id)) {
      this.wakeAgain.add(id);
      return;
    }
    this.errors.delete(id);
    const job = this.drain(sessionId, id)
      .catch(error => { if (!this.signal.aborted) this.errors.set(id, error.message || '游戏处理失败，请重试'); })
      .finally(() => {
        this.jobs.delete(id);
        if (this.wakeAgain.delete(id) && !this.errors.has(id)) this.kick(sessionId, id);
      });
    this.jobs.set(id, job);
  }
  async drain(sessionId, id) {
    for (;;) {
      this.signal.throwIfAborted();
      const match = await this.archive.read(sessionId, id);
      const mode = nextTask(match);
      if (!mode) return;
      if (mode === 'full' || mode === 'remember') {
        if (mode === 'full') {
          if (!this.writeFullContext) throw Error('宿主缺少完整游戏上下文写入接口');
          if (match.reflectionStatus === 'pending') {
            match.reflectionStatus = 'writing';
            await this.serialize(() => this.archive.save(match));
          }
          await this.writeFullContext(match);
        } else {
          await this.remember(sessionId, {
            event_id: 'game-' + id, outcome: 'succeeded', text: match.reflection,
            origin: { platform: '游戏平台', action: '局后感想' }, occurred_at: match.endedAt,
          });
        }
        await this.serialize(async () => {
          const current = await this.archive.read(sessionId, id);
          current.reflectionStatus = 'saved';
          await this.archive.save(current);
        });
        continue;
      }
      const game = this.game(match.gameId);
      let signal = AbortSignal.any([this.signal, game.signal]);
      let answer;
      if (mode === 'bot') answer = { action: await game.adapter.bot(match.state) };
      else {
        const options = mode === 'turn' ? await this.access.turn(game, match, sessionId, signal) : { signal };
        signal = options.signal;
        answer = await this.whale.decide({ sessionId, mode, ...options,
          match: { ...publicMatch(match), personaId: match.personaId } });
      }
      signal.throwIfAborted();
      await this.serialize(async () => {
        signal.throwIfAborted();
        const current = await this.archive.read(sessionId, id);
        if (current.finished && mode !== 'reflection') return;
        if (mode !== 'chat' && match.version !== current.version) return;
        if (answer.personaId && !current.personaId) current.personaId = answer.personaId;
        if (mode === 'reflection') {
          if (!answer.reflection?.trim()) throw Error('还没有收到鲸鲸的感想');
          current.reflection = answer.reflection.trim();
          current.reflectionStatus = 'writing';
        } else {
          if (mode !== 'bot') {
            current.seenChat = Math.max(current.seenChat, latestChat(match));
            if (answer.say) note(current, 'chat', matchRoles(current).indexOf('whale'), answer.say);
          }
          if (mode !== 'chat') await this.move(current, answer.action, match.view.current);
        }
        await this.archive.save(current);
      });
    }
  }
}
