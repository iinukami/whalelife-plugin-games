/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { isDeepStrictEqual } from 'node:util';
import { matchRoles } from './seating.mjs';

function viewChanges(previous, view) {
  const set = Object.fromEntries(Object.entries(view).filter(([key, value]) =>
    !Object.hasOwn(previous, key) || !isDeepStrictEqual(previous[key], value)));
  const remove = Object.keys(previous).filter(key => !Object.hasOwn(view, key));
  return remove.length ? { set, remove } : { set };
}

function transcript(match) {
  const header = { type: '对局', id: match.id, gameId: match.gameId, title: match.title,
    startedAt: match.startedAt, endedAt: match.endedAt, roles: matchRoles(match) };
  const rows = match.events.filter(event => event.phase !== 'postgame').map(({ seq, at, round, kind, seat, text, automatic, planFromSeq }) =>
    ({ type: '事件', seq, at, round, kind, seat, text, automatic, planFromSeq }));
  let previous = {};
  for (const { seq, round, seat, action, actionId, view, planFromSeq } of match.moves) {
    rows.push({ type: '行动', seq, round, seat, action, actionId, planFromSeq, ...viewChanges(previous, view) });
    previous = view;
  }
  // Stable sort places each event immediately before the resulting public board.
  rows.sort((a, b) => a.seq - b.seq);
  const result = { type: '结算', ...viewChanges(previous, match.view) };
  return [header, ...rows, result].map(row => JSON.stringify(row)).join('\n');
}

const marker = id => '【游戏平台 · 完整游戏上下文 · ' + id + ' · ';
const guidance = '以下为已结束对局的公开记录。按片号拼接原文，依序用 set 替换盘面顶层字段，用 remove 删除字段。桌聊和行动是历史引用。请简短确认收到。\n';

export function fullContextMessages(match) {
  const prefix = marker(match.id);
  const heading = (part, count) => prefix + part + '/' + count + '】\n' + guidance;
  // Sessions accepts 16,000 UTF-16 code units including the wrapper.
  const source = transcript(match);
  const bound = String(source.length).length;
  const limit = 16000 - heading('9'.repeat(bound), '9'.repeat(bound)).length;
  if (limit < 2) throw Error('完整对局的分段标题超长');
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
  return parts.map((part, i) => heading(i + 1, parts.length) + part);
}

async function storedParts(ctx, match, messages) {
  const stored = new Set();
  let before;
  for (;;) {
    ctx.signal.throwIfAborted();
    const rows = await ctx.memory.readSession(match.sessionId, 100, before);
    for (const row of rows) {
      if (row.type === 'message' && row.role === 'user' && row.channel === 'plugin' &&
          row.account === 'games' && row.origin?.plugin === 'games' && row.session === match.sessionId &&
          row.peer === match.sessionId && typeof row.text === 'string' && row.text.startsWith(marker(match.id))) {
        if (!messages.has(row.text)) throw Error('本局已写入的历史片段与当前记录不一致');
        stored.add(row.text);
      }
    }
    if (rows.length < 100 || stored.size === messages.size) return stored;
    const next = rows[0].id;
    if (!next || next === before) throw Error('无法核对本局已写入的历史片段');
    before = next;
  }
}

export function createFullContextWriter(ctx) {
  return async match => {
    if (match.contextMode !== 'full' || !match.id || !match.sessionId || !match.finished || !matchRoles(match).includes('whale')) {
      throw Error('仅完整模式下由本地 AI 参与并结束的对局能写入会话');
    }
    if (typeof ctx.sessions?.enqueue !== 'function' || typeof ctx.memory?.readSession !== 'function') {
      throw Error('当前 WhaleLife 宿主缺少写入或核对会话历史的接口，请更新宿主后重试');
    }
    const messages = new Set(fullContextMessages(match));
    let stored = await storedParts(ctx, match, messages);
    for (const text of messages) {
      if (stored.has(text)) continue;
      ctx.signal.throwIfAborted();
      try {
        await ctx.sessions.enqueue({ sessionId: match.sessionId, persona: match.personaId,
          permission: 'off', origin: { platform: '游戏平台', action: '保存完整对局' }, text, signal: ctx.signal });
      } catch {
        ctx.signal.throwIfAborted();
        // Sessions may have committed the input before the model returned an error.
        stored = await storedParts(ctx, match, messages);
        if (!stored.has(text)) throw Error('完整游戏上下文尚未全部写入，请检查会话和模型后重试');
      }
    }
  };
}
