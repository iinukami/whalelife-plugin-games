/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from 'node:crypto';
import { gameCapabilities, GameAccess } from './access.mjs';
import { contextMode, inputContextMode } from './archive.mjs';
import { acceptsPayload, validatePayload } from './payload.mjs';
import { recentActionTexts, speechTurnData, tableContextUnavailable } from './whale.mjs';
import { matchRoles, newRoster, seatedView, seatingChoice, seatingSpec } from './seating.mjs';

function publicMatch(match, replay = false) {
  const { state, sessionId, seenChat, personaId, moves, activation, legacyLocalControl, contextReceiptVersion, ...visible } = match;
  visible.suspended = Boolean(match.suspendedAt);
  visible.roles = matchRoles(match);
  visible.chat = { canSendAfterFinish: true };
  return replay ? { ...visible, moves } : visible;
}

function note(match, kind, seat, text) {
  match.events.push({ seq: match.events.length + 1, at: new Date().toISOString(),
    round: match.view.round, kind, seat, text,
    ...(kind === 'chat' && match.finished ? { phase: 'postgame' } : {}) });
}

function snapshot(match, seat, action, round, actionId) {
  match.moves.push({ seq: match.events.length, round, seat, action, actionId, view: match.view });
}

function adapterChoice(choice) {
  if (typeof choice === 'string') return { action: choice };
  return { action: choice?.action, payload: choice?.payload };
}

function latestChat(match) {
  const roles = matchRoles(match);
  return match.events.findLast(event => event.kind === 'chat' && roles[event.seat] === 'human')?.seq ?? 0;
}

const planLifetimeMs = 30_000;
const optionalInputTimeoutMs = 30_000;
function planObject(value) {
  return value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

// An optional adapter hook may decline, fail or outlive its table. None of
// those outcomes should block a fresh decision on the latest public view.
async function readOptionalHook(read, signal) {
  if (signal.aborted) return;
  let cancel;
  const cancelled = new Promise(resolve => { cancel = () => resolve(undefined); });
  signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([read(), cancelled]); }
  catch { return undefined; }
  finally { signal.removeEventListener('abort', cancel); }
}

async function declaredSpeech(game, match, signal) {
  const {view} = match;
  if (typeof game.adapter.speechTurn !== 'function' || match.finished ||
      view.actions.length !== 1 || view.actions[0].forced === true || acceptsPayload(view.actions[0]) ||
      matchRoles(match)[view.current] !== 'whale' || game.capabilities.some(item => item.required)) return null;
  const hookSignal = AbortSignal.any([signal, AbortSignal.timeout(optionalInputTimeoutMs)]);
  const declaration = await readOptionalHook(() => game.adapter.speechTurn(
    structuredClone(view), {seat:view.current}), hookSignal);
  return speechTurnData(match, declaration);
}

function sameTurnAfter(before, after) {
  return !after.finished && after.version === before.version + 1 &&
    after.view.round === before.view.round && after.view.current === before.view.current &&
    after.view.turnId === before.view.turnId &&
    latestChat(after) === latestChat(before);
}

function settlementTask(match) {
  if (!match.finished || !match.keepReflection || ['saved', 'stopped'].includes(match.reflectionStatus)) return null;
  if (match.contextMode === 'full') return 'full';
  return match.reflection ? 'remember' : 'reflection';
}

function settledRecord(match) {
  return { ...match, events: match.events.filter(event => event.seq <= match.settlementSeq) };
}

function nextTask(match) {
  if (match.suspendedAt) return null;
  const roles = matchRoles(match);
  if (!match.finished && roles[match.view.current] === 'bot') return 'bot';
  if (!roles.includes('whale')) return null;
  if (!match.finished && roles[match.view.current] === 'whale') return 'turn';
  if (!match.finished && latestChat(match) > match.seenChat) return 'chat';
  if (match.finished && latestChat(match) > Math.max(match.seenChat ?? 0, match.settlementSeq)) return 'postgame';
  return settlementTask(match);
}

export class Tables {
  constructor(archive, whale, writeSummary, signal, access = new GameAccess(archive, () => undefined, false), writeFullContext) {
    this.archive = archive;
    this.whale = whale;
    this.writeSummary = writeSummary;
    this.writeFullContext = writeFullContext;
    this.signal = signal;
    this.access = access;
    this.games = new Map();
    this.jobs = new Map();
    this.controllers = new Map();
    this.contextReturns = new Map();
    this.wakeAgain = new Map();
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
  get inputContext() {
    const tableAvailable = this.whale.tableContextAvailable === true;
    return tableAvailable ? { tableAvailable } : { tableAvailable, reason: tableContextUnavailable };
  }
  requireInputMode(value) {
    const mode = inputContextMode(value);
    if (mode === 'table' && !this.inputContext.tableAvailable) throw Error(tableContextUnavailable);
    return mode;
  }
  catalog(sessionId) {
    const history = this.archive.history(sessionId);
    const latest = history[0];
    return {
      games: [...this.games.values()].map(({ id, title, category }) => ({ id, title, category })),
      active: latest && !latest.suspended
        ? { id: latest.id, gameId: latest.gameId, finished: latest.finished, version: latest.version } : null,
      history,
      inputContext: this.inputContext,
      settings: this.archive.settings,
    };
  }
  async status(sessionId) {
    const history = this.archive.history(sessionId);
    const latest = history[0];
    const saved = latest && !latest.suspended ? await this.archive.read(sessionId, latest.id) : null;
    const match = saved?.suspendedAt ? null : saved;
    const busy = match ? this.jobs.has(match.id) : false;
    let error = this.errors.get(match?.id);
    if (match && !busy && !error && nextTask(match)) error = '对局已暂停，可以从当前进度继续';
    return { games: [...this.games.values()].map(({ adapter, signal, ...info }) => info),
      active: match && publicMatch(match), history, busy, error, settings: this.archive.settings, inputContext: this.inputContext };
  }
  async replay(sessionId, id) { return publicMatch(await this.archive.read(sessionId, id), true); }
  async requireFreeTable(sessionId) {
    const latest = this.archive.history(sessionId)[0];
    if (!latest || latest.suspended) return;
    if (!latest.finished) throw Error('请先完成当前对局或搁置本局');
    if (settlementTask(await this.archive.read(sessionId, latest.id))) throw Error('请先完成当前对局及局后记录');
  }
  async start(sessionId, gameId, requestedMode, seating) {
    return this.serialize(async () => {
      const mode = contextMode(requestedMode === undefined ? this.archive.settings.contextMode : requestedMode);
      await this.requireFreeTable(sessionId);
      const game = this.game(gameId);
      const choice = seatingChoice(game.seating, seating);
      const inputMode = this.archive.settings.inputContextMode;
      let personaId, personaName;
      if (choice.inviteWhale) {
        this.requireInputMode(inputMode);
        personaId = await this.whale.invitedPersona?.(sessionId);
        personaName = await this.whale.personaName?.(personaId) ?? '本地 AI';
        await this.access.checkRequired(game);
      }
      game.signal.throwIfAborted();
      const setup = personaName ? { ...choice, personaName } : choice;
      const state = game.seating ? await game.adapter.newGame(setup) : await game.adapter.newGame();
      const initial = await game.adapter.view(state);
      const roles = newRoster(game, initial, choice);
      const legacyLocalControl = !game.seating && !choice.inviteWhale;
      const view = seatedView(initial, roles, legacyLocalControl, personaName);
      game.signal.throwIfAborted();
      const effectiveMode = choice.inviteWhale ? mode : 'off';
      const keepReflection = effectiveMode !== 'off';
      const match = { id: randomUUID(), sessionId, gameId, title: game.title, ...(personaId ? {personaId} : {}),
        ...(personaName ? { personaName } : {}),
        startedAt: new Date().toISOString(), state, view, roles, legacyLocalControl, version: 1, events: [], moves: [],
        inputContextMode: inputMode, contextMode: effectiveMode, contextReceiptVersion: 1, keepReflection,
        reflectionStatus: keepReflection ? 'pending' : 'off',
        seenChat: 0, finished: view.finished === true };
      if (match.finished) match.endedAt = match.startedAt;
      note(match, 'system', null, roles.length + ' 位玩家已入座');
      if (match.finished) match.settlementSeq = match.events.length;
      snapshot(match, null, '开桌', view.round);
      await this.archive.activate(match);
      return match.id;
    });
  }
  async move(match, action, seat, { payload, automatic, planFromSeq } = {}) {
    const game = this.game(match.gameId);
    const roles = matchRoles(match);
    const selected = match.view.actions.find(item => item.id === action);
    if (match.finished || match.suspendedAt || match.view.current !== seat || !selected) throw Error('这一步已失效，请查看最新棋盘');
    const input = validatePayload(selected, payload);
    const round = match.view.round;
    const result = input === undefined ? await game.adapter.act(match.state, action)
      : await game.adapter.act(match.state, action, structuredClone(input));
    const updatedView = seatedView(await game.adapter.view(result.state), roles, match.legacyLocalControl, match.personaName);
    game.signal.throwIfAborted();
    note(match, 'action', seat, result.events.length ? result.events.join(' ') : selected.label);
    match.state = result.state;
    match.view = updatedView;
    match.finished = updatedView.finished;
    if (match.finished) {
      match.endedAt = new Date().toISOString();
      match.settlementSeq = match.events.length;
    }
    match.version++;
    snapshot(match, seat, selected.label, round, action);
    if (input !== undefined) {
      match.events.at(-1).payload = input;
      match.moves.at(-1).payload = input;
    }
    if (automatic) {
      const receipt = { automatic, ...(planFromSeq === undefined ? {} : {planFromSeq}) };
      Object.assign(match.events.at(-1), receipt);
      Object.assign(match.moves.at(-1), receipt);
    }
  }
  // Older archives may have an invited seat without a recorded host identity.
  // Save the first trusted binding even if its model request fails and is retried later.
  async bindArchivedPersona(match, signal) {
    if (match.personaId) return match.personaId;
    const invited = await this.whale.invitedPersona?.(match.sessionId);
    if (!invited) return;
    return this.serialize(async () => {
      signal.throwIfAborted();
      const current = await this.archive.read(match.sessionId, match.id);
      if (!current.personaId) {
        current.personaId = invited;
        await this.archive.save(current);
      }
      return current.personaId;
    });
  }
  async followPlan(game, before, after, answer, signal) {
    if (signal.aborted || !sameTurnAfter(before, after)) return;
    const seat = before.view.current;
    const first = { seat, action: answer.action, plan: answer.plan };
    if (answer.payload !== undefined) first.payload = structuredClone(answer.payload);
    const { action, payload } = adapterChoice(await readOptionalHook(() => game.adapter.resolveTurnPlan(
      structuredClone(before.view), structuredClone(after.view), first
    ), signal));
    if (signal.aborted || typeof action !== 'string' || !after.view.actions.some(option => option.id === action)) return;
    // The next seat gets its own speaking opportunity, including on the ordinary-turn fallback.
    if (await declaredSpeech(game, after, signal)) return;
    const planFromSeq = after.moves.at(-1).seq;
    await this.serialize(async () => {
      const current = await this.archive.read(before.sessionId, before.id);
      if (signal.aborted || this.games.get(game.id) !== game || !sameTurnAfter(before, current) ||
          current.events.at(-1)?.seq !== planFromSeq || !current.view.actions.some(option => option.id === action)) return;
      try { await this.move(current, action, seat, { payload, automatic: 'plan', planFromSeq }); }
      catch { return; } // A rejected conditional action leaves the first saved move intact.
      if (!signal.aborted) await this.archive.save(current);
    });
  }
  async persistContext(match) {
    const summary = match.contextMode === 'summary';
    if (summary && (typeof match.reflection !== 'string' || !match.reflection.trim())) {
      throw Error('这桌没有可带回的局后感想');
    }
    const writer = summary ? this.writeSummary : this.writeFullContext;
    const delivered = typeof writer === 'function' && await writer(settledRecord(match)) !== false;
    await this.serialize(async () => {
      const current = await this.archive.read(match.sessionId, match.id);
      if (delivered) {
        delete current.contextReturnPending;
        if (summary) current.summaryInHistory = true;
      } else {
        current.contextReturnPending = true;
      }
      current.reflectionStatus = 'saved';
      await this.archive.save(current);
    });
    return delivered;
  }
  async returnSavedContext(sessionId, id, summaryOnly) {
    const { writing } = await this.serialize(async () => {
      const match = await this.archive.read(sessionId, id);
      const summary = match.contextMode === 'summary';
      if (!match.finished || !match.keepReflection || !matchRoles(match).includes('whale') ||
          match.reflectionStatus !== 'saved' || (!summary && (summaryOnly || match.contextMode !== 'full'))) {
        throw Error('只能补带本桌已保存的局后感想或完整记录');
      }
      // Earlier full-mode saves already delivered every part. Old summary saves may have
      // recorded only a retrievable experience, distinguished by summaryInHistory.
      if (summary ? match.summaryInHistory === true : match.contextReturnPending !== true) return {};
      let writing = this.contextReturns.get(id);
      if (!writing) {
        writing = this.persistContext(match).finally(() => this.contextReturns.delete(id));
        this.contextReturns.set(id, writing);
      }
      return { writing };
    });
    if (await writing === false) throw Error('记录已保存在本地，请更新 WhaleLife 主干后再带回会话');
  }
  async switchTable(match, command) {
    if (!Number.isSafeInteger(command.version) || command.version !== match.version) throw Error('棋盘已更新，请刷新后重试');
    if (match.finished) throw Error('这局已经结算，可以查看复盘');
    if (command.op === 'suspend') {
      if (match.suspendedAt) throw Error('这局已经搁置');
      match.suspendedAt = new Date().toISOString();
      match.version++;
      await this.archive.save(match);
      // Cancel only after the save succeeds. A late answer from this run must
      // never write to the table, even if it is immediately resumed.
      this.controllers.get(match.id)?.abort();
      this.controllers.delete(match.id);
      this.jobs.delete(match.id);
      this.wakeAgain.delete(match.id);
      this.errors.delete(match.id);
      return false;
    }
    if (!match.suspendedAt) throw Error('这局没有搁置');
    await this.requireFreeTable(match.sessionId);
    const game = this.game(match.gameId);
    if (matchRoles(match).includes('whale')) {
      this.requireInputMode(match.inputContextMode);
      await this.access.checkRequired(game);
    }
    game.signal.throwIfAborted();
    match.version++;
    await this.archive.activate(match);
    return 'all';
  }
  async human(sessionId, command) {
    if (command.op === 'returnContext' || command.op === 'returnSummary') {
      return this.returnSavedContext(sessionId, command.id, command.op === 'returnSummary');
    }
    const scope = await this.serialize(async () => {
      const match = await this.archive.read(sessionId, command.id);
      if (command.op === 'suspend' || command.op === 'resume') return this.switchTable(match, command);
      if (match.suspendedAt) throw Error('这局已搁置，请先恢复对局');
      if (command.op === 'retry') {
        if (!nextTask(match)) throw Error('这盘没有等待继续的操作');
        return;
      }
      if (command.op === 'skipReflection') {
        const partial = match.reflectionStatus === 'writing';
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
        await this.move(match, command.action, seat, { payload: command.payload });
      } else if (command.op === 'chat') {
        const requestId = command.requestId;
        if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
          throw Error('消息编号无效');
        }
        if (typeof command.text !== 'string' || !command.text.trim() || command.text.length > 2000) {
          throw Error('桌聊请填写 1 至 2000 字');
        }
        const text = command.text.trim();
        const previous = requestId && match.events.find(event => event.requestId === requestId);
        if (previous) {
          if (previous.text !== text) throw Error('消息编号已用于另一条消息');
          const processed = Math.max(match.seenChat ?? 0, match.finished ? match.settlementSeq : 0);
          if (previous.seq <= processed || !matchRoles(match).includes('whale') || this.jobs.has(match.id)) return false;
          return match.finished ? 'postgame' : 'all';
        }
        note(match, 'chat', matchRoles(match).indexOf('human'), text);
        if (requestId) match.events.at(-1).requestId = requestId;
      } else throw Error('未知操作');
      await this.archive.save(match);
      return match.finished && command.op === 'chat' ? 'postgame' : 'all';
    });
    if (scope !== false) this.kick(sessionId, command.id, scope);
  }
  kick(sessionId, id, scope = 'all') {
    if (this.signal.aborted) return;
    if (this.jobs.has(id)) {
      if (this.wakeAgain.get(id) !== 'all') this.wakeAgain.set(id, scope);
      return;
    }
    this.errors.delete(id);
    const controller = new AbortController();
    const runSignal = AbortSignal.any([this.signal, controller.signal]);
    this.controllers.set(id, controller);
    const job = this.drain(sessionId, id, scope, runSignal)
      .catch(error => { if (!runSignal.aborted) this.errors.set(id, error.message || '游戏处理失败，请重试'); })
      .finally(() => {
        if (this.jobs.get(id) !== job) return;
        this.jobs.delete(id);
        this.controllers.delete(id);
        const pendingScope = this.wakeAgain.get(id);
        this.wakeAgain.delete(id);
        if (pendingScope && !this.errors.has(id)) this.kick(sessionId, id, pendingScope);
      });
    this.jobs.set(id, job);
  }
  async drain(sessionId, id, scope, runSignal) {
    for (;;) {
      runSignal.throwIfAborted();
      const match = await this.archive.read(sessionId, id);
      runSignal.throwIfAborted();
      const mode = nextTask(match);
      if (!mode || (scope === 'postgame' && mode !== 'postgame')) return;
      if (mode === 'remember' || mode === 'full') {
        if (mode === 'full' && match.reflectionStatus === 'pending') {
          await this.serialize(async () => {
            const current = await this.archive.read(sessionId, id);
            current.reflectionStatus = 'writing';
            await this.archive.save(current);
          });
        }
        await this.persistContext(match);
        continue;
      }
      if (mode !== 'bot') this.requireInputMode(match.inputContextMode);
      // A finished table remains available even if the game that created it was removed.
      const game = match.finished ? this.games.get(match.gameId) : this.game(match.gameId);
      let signal = game ? AbortSignal.any([runSignal, game.signal]) : runSignal;
      const forced = mode === 'turn' && match.view.actions.length === 1 &&
        match.view.actions[0].forced === true && !acceptsPayload(match.view.actions[0]) && latestChat(match) <= match.seenChat &&
        !game.capabilities.some(item => item.required);
      let answer, turnPlanSpec, modelActions, personaId, speech;
      if (!forced && mode !== 'bot') {
        personaId = await this.bindArchivedPersona(match, signal);
        if (mode === 'turn' && personaId && this.whale.speechAvailable === true) {
          speech = await declaredSpeech(game, match, signal);
          signal.throwIfAborted();
        }
      }
      if (forced) answer = { action: match.view.actions[0].id };
      else if (mode === 'bot') answer = adapterChoice(await game.adapter.bot(match.state));
      else if (speech) {
        const reply = await this.whale.speak({sessionId, personaId, data:speech, signal});
        answer = {say:reply.say, personaId:reply.personaId, action:match.view.actions[0].id};
      } else {
        const options = mode === 'turn' ? await this.access.turn(game, match, sessionId, signal) : { signal };
        signal = options.signal;
        const input = publicMatch(mode === 'reflection' ? settledRecord(match) : match);
        if (typeof game?.adapter.modelView === 'function') {
          input.modelView = await game.adapter.modelView(structuredClone(match.view), {
            seat: input.roles.indexOf('whale'), mode, recentActionTexts: recentActionTexts(input.events, mode) });
          signal.throwIfAborted();
        }
        if (mode === 'turn' && match.view.actions.length > 1 && typeof game.adapter.modelActions === 'function' &&
            !match.view.actions.some(acceptsPayload)) {
          const hookSignal = AbortSignal.any([signal, AbortSignal.timeout(optionalInputTimeoutMs)]);
          modelActions = await readOptionalHook(() => game.adapter.modelActions(
            structuredClone(match.view), {seat:match.view.current}), hookSignal);
          signal.throwIfAborted();
        }
        if (mode === 'turn' && Number.isSafeInteger(match.view.round) && !game.capabilities.some(item => item.required) &&
            typeof game.adapter.turnPlanSpec === 'function' && typeof game.adapter.resolveTurnPlan === 'function') {
          const hookSignal = AbortSignal.any([signal, AbortSignal.timeout(optionalInputTimeoutMs)]);
          const spec = await readOptionalHook(() => game.adapter.turnPlanSpec(structuredClone(match.view), {seat:match.view.current}), hookSignal);
          signal.throwIfAborted();
          if (planObject(spec)) turnPlanSpec = spec;
        }
        input.seenChat = mode === 'postgame' ? Math.max(match.seenChat ?? 0, match.settlementSeq) : match.seenChat;
        answer = await this.whale.decide({ sessionId, mode, ...options, turnPlanSpec, modelActions,
          match: { ...input, personaId } });
      }
      signal.throwIfAborted();
      const planSignal = turnPlanSpec && planObject(answer.plan) ? AbortSignal.any([signal, AbortSignal.timeout(planLifetimeMs)]) : null;
      const committed = await this.serialize(async () => {
        signal.throwIfAborted();
        const current = await this.archive.read(sessionId, id);
        if (current.suspendedAt || (current.finished && mode !== 'reflection' && mode !== 'postgame')) return;
        if (mode !== 'chat' && match.version !== current.version) return;
        if (forced && latestChat(current) > current.seenChat) return;
        if (speech && (latestChat(current) !== latestChat(match) ||
            current.view.actions.length !== 1 || current.view.actions[0].id !== answer.action)) return;
        if (answer.personaId && !current.personaId) current.personaId = answer.personaId;
        if (mode === 'reflection') {
          if (!answer.reflection?.trim()) throw Error('还没有收到受邀 AI 的感想');
          current.reflection = answer.reflection.trim();
          current.reflectionStatus = 'writing';
        } else {
          if (mode !== 'bot' && !forced) {
            current.seenChat = Math.max(current.seenChat, latestChat(match));
            if (answer.say) note(current, 'chat', matchRoles(current).indexOf('whale'), answer.say);
          }
          if (mode !== 'chat' && mode !== 'postgame') {
            await this.move(current, answer.action, match.view.current, { payload: answer.payload, automatic: forced ? 'forced' : undefined });
          }
        }
        await this.archive.save(current);
        return current;
      });
      if (committed && planSignal) await this.followPlan(game, match, committed, answer, planSignal);
    }
  }
}
