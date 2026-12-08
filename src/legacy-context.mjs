/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

// Old writers persisted "writing" before sending anything. A saved summary can
// also have an interrupted manual return. New tables have never used chat for storage.
export async function pendingLegacyContext(ctx, match, makeLegacyMessages) {
  if (match.contextReceiptVersion === 1 || !['writing', 'saved'].includes(match.reflectionStatus)) return null;
  if (typeof ctx.memory?.readSession !== 'function') throw Error('宿主无法核对旧版已经带回的对局片段');

  const label = match.contextMode === 'summary' ? '局后总结' : '完整游戏上下文';
  const prefix = '【游戏平台 · ' + label + ' · ' + match.id + ' · ';
  const saved = new Set();
  const cursors = new Set();
  let before, parts, expected;
  for (;;) {
    ctx.signal.throwIfAborted();
    const rows = await ctx.memory.readSession(match.sessionId, 100, before);
    ctx.signal.throwIfAborted();
    for (const row of rows) {
      if (row.type !== 'message' || row.role !== 'user' || row.channel !== 'plugin' || row.account !== 'games' ||
          row.origin?.plugin !== 'games' || row.session !== match.sessionId || row.peer !== match.sessionId ||
          !match.personaId || row.persona_id !== match.personaId || typeof row.text !== 'string' ||
          !row.text.startsWith(prefix)) continue;
      if (!expected) {
        parts = makeLegacyMessages(match);
        expected = new Map(parts.map((part, index) => [part.text, index]));
      }
      const index = expected.get(row.text);
      if (index === undefined) throw Error('旧版已带回的对局片段与本地记录不一致，请核对原会话和存档');
      saved.add(index);
    }
    if (rows.length < 100 || (parts && saved.size === parts.length)) break;
    before = rows[0].id;
    if (!before || cursors.has(before)) throw Error('无法继续核对旧版对局片段，请重试');
    cursors.add(before);
  }
  if (saved.size === 0) return null;
  for (let index = 0; index < saved.size; index++) {
    if (!saved.has(index)) throw Error('旧版已带回的对局片段不连续，请核对原会话和存档');
  }
  if (saved.size === parts.length) return '';
  let remaining = parts.slice(saved.size).map(part => part.body).join('');
  if (match.contextMode === 'summary') {
    // A long title can split the old instruction across parts. Its final
    // sentence ends immediately before the verbatim reflection.
    const introEnd = remaining.length - match.reflection.length;
    if (introEnd > 0) {
      const keep = Math.max(0, introEnd - '请简短确认收到。\n'.length);
      remaining = remaining.slice(0, keep) + '\n' + match.reflection;
    }
  }
  const first = saved.size + 1;
  const range = first === parts.length ? String(first) : first + ' 至 ' + parts.length;
  return '【' + label + '续片 · ' + match.id + ' · 原第 ' + range + ' 片，共 ' + parts.length + ' 片】\n' + remaining;
}
