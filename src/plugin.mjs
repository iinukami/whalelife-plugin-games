/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Archive } from './archive.mjs';
import { GameAccess } from './access.mjs';
import { Tables } from './table.mjs';
import { createWhale } from './whale.mjs';
import { createFullContextWriter } from './context.mjs';

const base = '/plugins/games/';
async function body(req, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > limit) throw Error('内容超出容量，请缩短后重试');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
function send(res, code, value) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(value));
}
function requestedMode(command) {
  if (Object.hasOwn(command, 'contextMode')) {
    if (typeof command.contextMode !== 'string' || Object.hasOwn(command, 'keepReflection')) {
      throw Error('请使用一种有效的游戏上下文设置');
    }
    return command.contextMode;
  }
  if (Object.hasOwn(command, 'keepReflection') && typeof command.keepReflection !== 'boolean') throw Error('感想设置需要开或关');
  return command.keepReflection;
}
function jsonRoute(handler) {
  return async (req, res, context) => {
    try {
      send(res, 200, await handler(req, new URL(req.url, 'http://localhost'), context));
    } catch (error) {
      if (!res.destroyed && !res.writableEnded) send(res, 400, { error: error.message || '请求失败' });
    }
  };
}

export async function transcribe(binding, req, sessionId, signal) {
  if (!binding || binding.signal.aborted) throw Error('请先启用支持听觉的官方视听理解插件');
  const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav', 'audio/mpeg', 'audio/flac'].includes(mime)) {
    throw Error('请选择视听插件支持的音频格式');
  }
  const bytes = await body(req, 8 * 1024 * 1024);
  const options = { signal: AbortSignal.any([binding.signal, signal]) };
  const { service } = binding;
  const offer = await service.offerMedia({ sessionId, mime, base64: bytes.toString('base64') }, options);
  const media = { sessionId, mediaRef: offer.mediaRef };
  try {
    const result = await service.understand({ ...media, visual: false, audio: ['speech'],
      fromSeconds: 0, toSeconds: Math.min(30, offer.info?.durationSeconds || 30) }, options);
    const speech = result.audio?.tasks?.find(task => task.task === 'speech' && task.status === 'completed');
    if (!speech?.evidence?.text?.trim()) throw Error('未取得转写，请检查视听插件的语音后端或重新录音');
    return { text: speech.evidence.text.trim() };
  } finally {
    if (!binding.signal.aborted) await service.release(media, { signal: binding.signal });
  }
}

export async function apply(ctx) {
  const archive = new Archive(fileURLToPath(new URL('../data/', import.meta.url)));
  await archive.open();
  const template = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const whale = createWhale(ctx);
  async function currentInviteeName(sessionId) {
    try { return await whale.personaName(await whale.invitedPersona(sessionId)); }
    catch { return null; }
  }
  let vision;
  const access = new GameAccess(archive, () => vision, typeof ctx.tools?.registerMultimodal === 'function');
  const tables = new Tables(archive, whale, async (session, entry) => {
    // Each host episode accepts 500 Unicode code points. Stable part IDs make retries
    // safe if the process stops between writes. The archive keeps one verbatim reflection.
    const chars = Array.from(entry.text);
    const parts = Math.ceil(chars.length / 480);
    for (let i = 0; i < parts; i++) {
      const content = chars.slice(i * 480, (i + 1) * 480).join('');
      await ctx.memory.recordExperience(session, { ...entry,
        event_id: entry.event_id + '-' + (i + 1),
        text: (parts > 1 ? '（' + (i + 1) + '/' + parts + '）' : '') + content });
    }
  }, ctx.signal, access, createFullContextWriter(ctx));
  ctx.provide('games', {
    registerGame: (info, adapter, signal) => tables.registerGame(info, adapter, signal),
    getTablePage(id) {
      const game = tables.game(id);
      return template.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-entry="game" data-game="' + game.id + '">');
    },
  });
  let hearing;
  ctx.optional?.('vision', binding => {
    vision = binding;
    const service = binding?.service;
    hearing = service?.audiovisualApiVersion === '1.0.0' &&
      ['offerMedia', 'understand', 'release'].every(name => typeof service[name] === 'function') ? binding : undefined;
  });
  const accessStatus = () => access.catalog(tables.games.values(), Boolean(hearing && !hearing.signal.aborted));
  for (const [path, asset, mime] of [
    ['lobby', await readFile(new URL('../web/lobby.html', import.meta.url)), 'text/html'],
    ['lobby.js', await readFile(new URL('../web/lobby.js', import.meta.url)), 'text/javascript'],
    ['lobby.css', await readFile(new URL('../web/lobby.css', import.meta.url)), 'text/css'],
    ['table', template, 'text/html'],
    ['style.css', await readFile(new URL('../web/style.css', import.meta.url)), 'text/css'],
    ['app.js', await readFile(new URL('../web/app.js', import.meta.url)), 'text/javascript'],
  ]) {
    ctx.web.page(base + path, (_req, res) => {
      res.setHeader('Content-Type', mime + '; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(asset);
    }, path === 'lobby' ? { title: '游戏大厅', settings: true, navigation: true } : undefined);
  }
  ctx.web.page(base + 'catalog', jsonRoute(async () => {
    const session = await ctx.sessions.current();
    return { ...tables.catalog(session), inviteeName: await currentInviteeName(session), access: await accessStatus() };
  }));
  const gameApi = jsonRoute(async (req, url) => {
    const session = await ctx.sessions.current();
    if (req.method === 'GET') {
      if (url.searchParams.has('id')) {
        const match = await tables.replay(session, url.searchParams.get('id'));
        return { match, renderer: tables.games.get(match.gameId)?.renderer ?? null };
      }
      const capabilities = await accessStatus();
      return { ...await tables.status(session), inviteeName: await currentInviteeName(session),
        hearing: capabilities.hearing.available, access: capabilities };
    }
    if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      throw Error('操作需要 JSON POST 请求');
    }
    const command = JSON.parse((await body(req, 24 * 1024)).toString('utf8'));
    switch (command?.op) {
      case 'start': {
        if (Object.hasOwn(command, 'inputContextMode')) throw Error('带入游戏的上下文由大厅设置，开桌时自动沿用');
        const id = await tables.start(session, command.gameId, requestedMode(command), command.seating);
        tables.kick(session, id);
        return { ok: true, id };
      }
      case 'settings': {
        const mode = requestedMode(command);
        const changeInput = Object.hasOwn(command, 'inputContextMode');
        if (mode === undefined && !changeInput) throw Error('请选择要修改的上下文设置');
        await tables.serialize(() => archive.configure(mode, changeInput ? tables.requireInputMode(command.inputContextMode) : undefined));
        break;
      }
      case 'permission':
        await tables.serialize(() => access.set(tables.games, command.gameId, command.capability, command.allowed));
        break;
      default: await tables.human(session, command);
    }
    return { ok: true };
  });
  ctx.web.page(base + 'api', gameApi);
  ctx.web.api(base + 'api', gameApi);
  ctx.web.api(base + 'hearing', jsonRoute(async (req, url, context) => {
    if (req.method !== 'POST') throw Error('录音转写需要 POST');
    const session = await ctx.sessions.current();
    await archive.read(session, url.searchParams.get('id'));
    return transcribe(hearing, req, session, AbortSignal.any([ctx.signal, context.signal]));
  }));
  ctx.tools.registerTransient({
    name: 'games_replay', danger: 'safe',
    description: '查看与你当前会话关联的本地游戏记录。不传 id 可列出对局；传 id 与可选 round 查看该回合的棋盘、实际行动及桌聊。',
    schema: { type: 'object', properties: { id: { type: 'string' }, round: { type: 'integer', minimum: 1 } },
      additionalProperties: false },
    async run(args, session) {
      try {
        if (!session.id) throw Error('缺少会话');
        const history = archive.history(session.id);
        if (!args?.id) return { content: { matches: history }, receipt: null };
        const match = await archive.read(session.id, args.id);
        const round = args.round ?? match.view.round;
        if (!Number.isInteger(round) || round < 1 || round > match.view.rounds) throw Error('回合无效');
        return { content: { id: match.id, title: match.title, startedAt: match.startedAt, round,
          moves: match.moves.filter(move => move.round === round),
          events: match.events.filter(event => event.round === round) }, receipt: null };
      } catch (error) { return { content: { error: error.message }, receipt: null }; }
    },
  });
}
