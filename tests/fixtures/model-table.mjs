/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';

export function isSummaryWrite({messages,tools}) {
  const last = messages.at(-1);
  if (last.role !== 'user' || typeof last.content !== 'string' || !last.content.startsWith('【游戏平台 · 局后总结 · ')) return false;
  assert.equal((tools ?? []).length, 0, 'transferring an approved reflection requires no tools');
  return true;
}

// Read only the newest input. A table quoted in ordinary history is not a current decision.
export function firstTable({messages}) {
  const last = messages.at(-1);
  if (last.role === 'tool') {
    const envelope = JSON.parse(last.content);
    assert.equal(envelope.ok, true);
    return envelope.result?.mode ? envelope.result : undefined;
  }
  if (last.role !== 'user' || typeof last.content !== 'string') return;
  if (!last.content.includes('【临时任务参考资料 · JSON 引用开始】')) return;
  const lines = last.content.trimEnd().split('\n');
  assert.equal(lines.at(-1),'【临时任务参考资料 · JSON 引用结束】');
  const value = JSON.parse(lines.at(-2));
  if (value === null) return;
  assert.ok(value?.mode && value.view && Array.isArray(value.events));
  return value;
}

export function checkExpectedTaskData(available) {
  assert.equal(typeof available,'boolean');
  const configured = process.env.WHALELIFE_EXPECT_TASK_DATA;
  if (configured === undefined) return;
  assert.ok(['true','false'].includes(configured),'Set WHALELIFE_EXPECT_TASK_DATA to true or false');
  assert.equal(available,configured === 'true','unexpected host transient-task-data capability');
}
