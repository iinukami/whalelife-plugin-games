/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { isDeepStrictEqual } from 'node:util';

export function acceptsPayload(action) {
  return action.payload?.type === 'text' || action.payload?.type === 'json';
}

export function validatePayload(selectedAction, value) {
  const spec = selectedAction.payload;
  if (!acceptsPayload(selectedAction)) {
    if (value !== undefined) throw Error('这一步不接受附加内容');
    return;
  }
  if (value === undefined) {
    if (spec.required === true) throw Error('请填写这一步的行动内容');
    return;
  }
  if (spec.type === 'text') {
    if (typeof value !== 'string' || !value.trim()) throw Error('行动内容需要非空文字');
    if (Array.from(value).length > 2000) throw Error('行动内容最多 2000 字');
    return value;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('行动参数需要 JSON 对象');
  const encoded = JSON.stringify(value);
  if (Array.from(encoded).length > 2000) throw Error('行动参数最多 2000 字');
  const copy = JSON.parse(encoded);
  if (!isDeepStrictEqual(copy, value)) throw Error('行动参数只能包含可保存的 JSON 数据');
  return copy;
}
