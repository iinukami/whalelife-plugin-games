/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const actionFields = ['seq', 'at', 'round', 'seat', 'text', 'phase', 'automatic', 'planFromSeq', 'payload'];
const knownKeys = new Set(['kind', ...actionFields]);
export const actionEventHint = 'events 中的数组均为 action，按 actionEventFields 列序读取，省略的尾项表示原字段缺失。';

export function compactRecentEvents(events) {
  const original = { events };
  // A pre-existing array would be ambiguous alongside the packed rows.
  if (events.some(Array.isArray)) return original;
  const candidates = events.filter(event => event?.kind === 'action' &&
    Object.keys(event).every(key => knownKeys.has(key) && event[key] !== undefined));
  if (candidates.length < 2) return original;

  const actionEventFields = actionFields.filter(key => candidates.some(event => Object.hasOwn(event, key)));
  const eligible = new Set(candidates);
  const rows = events.map(event => {
    if (!eligible.has(event)) return event;
    const row = [];
    for (const [index, field] of actionEventFields.entries()) {
      if (!Object.hasOwn(event, field)) continue;
      // Padding a missing field with null could erase the difference between
      // an explicitly null value and a field absent from an older archive.
      if (index !== row.length) return event;
      row.push(event[field]);
    }
    return row;
  });
  const compact = { actionEventFields, events: rows };
  const compactBytes = Buffer.byteLength(JSON.stringify(compact)) + Buffer.byteLength(actionEventHint);
  return compactBytes < Buffer.byteLength(JSON.stringify(original)) ? compact : original;
}
