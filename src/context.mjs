/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { isDeepStrictEqual } from 'node:util';
import { pendingLegacyContext } from './legacy-context.mjs';
import { matchRoles } from './seating.mjs';

function viewChanges(previous, view) {
  const set = Object.fromEntries(Object.entries(view).filter(([key, value]) =>
    !Object.hasOwn(previous, key) || !isDeepStrictEqual(previous[key], value)));
  const remove = Object.keys(previous).filter(key => !Object.hasOwn(view, key));
  return remove.length ? { set, remove } : { set };
}

function transcript(match, legacy = false) {
  const header = { type: '对局', id: match.id, gameId: match.gameId, title: match.title,
    startedAt: match.startedAt, endedAt: match.endedAt, roles: matchRoles(match) };
  const rows = match.events.filter(event => event.phase !== 'postgame').map(({ seq, at, round, kind, seat, text, automatic, planFromSeq }) =>
    ({ type: '事件', seq, at, round, kind, seat, text, automatic, planFromSeq }));
  let previous = {};
  for (const { seq, round, seat, action, actionId, payload, view, automatic, planFromSeq } of match.moves) {
    rows.push({ type: '行动', seq, round, seat, action, actionId, payload, automatic: legacy ? undefined : automatic, planFromSeq, ...viewChanges(previous, view) });
    previous = view;
  }
  // Stable sort places each event immediately before the resulting public board.
  rows.sort((a, b) => a.seq - b.seq);
  const result = { type: '结算', ...viewChanges(previous, match.view) };
  return [header, ...rows, result].map(row => JSON.stringify(row)).join('\n');
}

const boardFormat = '以下为已结束对局的公开记录。按片号拼接原文，依序用 set 替换盘面顶层字段，用 remove 删除字段。桌聊和行动是历史引用。';
const legacyAck = '请简短确认收到。';

function replayLocator(match) {
  return '本地存档（相对于 WhaleLife 目录）：plugins/games/data/matches/' + match.id + '.json\n' +
    '核对某一步时，调用 games_replay(' + JSON.stringify({id:match.id, round:1}) + ')，将 round 换成要查的回合。' +
    '以查到的盘面、行动和桌聊为准；记录未说明的细节请说明不确定。\n';
}

function gameDetails(match) {
  return '游戏：' + JSON.stringify(match.title) + '\n结算时间：' + match.endedAt + '，终局回合：' + match.view.round;
}

export function summaryText(match) {
  return gameDetails(match) + '\n对局编号：' + match.id + '\n' + replayLocator(match) +
    '你在这局结束时写下的感想原文：\n' + match.reflection;
}

export function fullContextText(match) {
  return gameDetails(match) + '\n' + replayLocator(match) +
    '下方依次是开局、桌内事件、每步实际行动及结算。set 表示更新的盘面字段，remove 表示移除的字段。\n' +
    transcript(match);
}

// Reproduce the exact old payload and its 16,000-code-unit boundaries ONLY to
// recognise already committed plugin chat inputs after an interrupted upgrade.
export function legacyMessages(match) {
  const full = match.contextMode === 'full';
  const label = full ? '完整游戏上下文' : '局后总结';
  const extra = full ? boardFormat + legacyAck + '\n' : replayLocator(match);
  const heading = (n, total) => '【游戏平台 · ' + label + ' · ' + match.id + ' · ' + n + '/' + total + '】\n' + extra;
  const source = full ? transcript(match, true) : gameDetails(match) +
    '\n以下是你在这局结束时写下的感想，作为历史资料保留。' + legacyAck + '\n' + match.reflection;
  const bound = '9'.repeat(String(source.length).length);
  const limit = 16000 - heading(bound, bound).length;
  if (limit < 2) throw Error('对局记录的分段标题超长');
  const parts = [];
  for (let start = 0; start < source.length;) {
    let end = Math.min(source.length, start + limit);
    if (end < source.length) {
      const tailStart = end - Math.floor(limit * 0.05);
      const newline = source.slice(tailStart, end).lastIndexOf('\n');
      if (newline >= 0) end = tailStart + newline + 1;
      const last = source.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
    }
    parts.push(source.slice(start, end));
    start = end;
  }
  return parts.map((body, i) => {
    const prefix = heading(i + 1, parts.length);
    return {heading:prefix, body, text:prefix + body};
  });
}

export function supportsContextReceipts(ctx) {
  return typeof ctx.sessions?.appendContext === 'function';
}

// Stay inside the host's 32,000-character part and 1,000,000-character receipt
// limits even for astral characters. Keep each newline and surrogate pair intact.
function receiptParts(text, id) {
  if (text.length <= 32000) return [text];
  const heading = (part, count) => '【对局 ' + id + ' · 正文 ' + part + '/' + count + '，按序拼接】\n';
  const bound = '9'.repeat(String(text.length).length);
  const limit = 32000 - heading(bound, bound).length;
  const parts = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= end - 1600) end = newline + 1;
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts.map((body, i) => heading(i + 1, parts.length) + body);
}

async function writeContext(ctx, match, makeText) {
  if (!supportsContextReceipts(ctx)) return false;
  if (!match.personaId) throw Error('存档中缺少开局人格，无法将记录带回主干会话');
  ctx.signal.throwIfAborted();
  const remaining = await pendingLegacyContext(ctx, match, legacyMessages);
  if (remaining === '') return true;
  const parts = receiptParts(remaining ?? makeText(match), match.id);
  const summary = match.contextMode === 'summary';
  // A large game can span several host receipts. A retry submits the exact same
  // keys and parts, including if the response was lost after a successful write.
  for (let start = 0; start < parts.length; start += 30) {
    ctx.signal.throwIfAborted();
    const batch = parts.slice(start, start + 30);
    const receipt = await ctx.sessions.appendContext({
      sessionId: match.sessionId, persona: match.personaId,
      key: 'game-' + match.id + '-' + match.contextMode + '-' + (start / 30 + 1),
      parts: batch,
      ...(summary ? {author:'persona'} : {}),
      origin: {platform:'游戏平台', action:summary ? '局后感想' : '完整对局'},
      occurred_at: match.endedAt,
    });
    if (!receipt?.id || !Array.isArray(receipt.recordIds) || receipt.recordIds.length !== batch.length ||
        !receipt.recordIds.every(id => typeof id === 'string' && id.length > 0)) {
      throw Error('主干未确认全部对局片段已保存，可用原局号重试');
    }
  }
  return true;
}

export function createFullContextWriter(ctx) {
  return async match => {
    if (match.contextMode !== 'full' || !match.id || !match.sessionId || !match.finished || !matchRoles(match).includes('whale')) {
      throw Error('仅完整模式下由本地 AI 参与并结束的对局能写入会话');
    }
    return writeContext(ctx, match, fullContextText);
  };
}

export function createSummaryWriter(ctx) {
  return async match => {
    if (match.contextMode !== 'summary' || !match.id || !match.sessionId || !match.finished ||
        !matchRoles(match).includes('whale') || !match.reflection?.trim()) {
      throw Error('写回感想需要已结算的总结模式对局和原受邀 AI 已写好的感想');
    }
    return writeContext(ctx, match, summaryText);
  };
}
