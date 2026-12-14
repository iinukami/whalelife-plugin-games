/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function contextMode(value) {
  if (typeof value === 'boolean') return value ? 'summary' : 'off';
  if (value === 'off' || value === 'summary' || value === 'full') return value;
  throw Error('请选择有效的游戏上下文保留方式');
}

export function inputContextMode(value = 'full') {
  if (value === 'full' || value === 'table') return value;
  throw Error('请选择全量或仅本桌上下文');
}

function settingsFor(mode, inputMode) {
  return { contextMode: mode, keepReflection: mode !== 'off', inputContextMode: inputContextMode(inputMode) };
}

async function atomicWrite(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, file); break; }
      catch (error) {
        if (attempt >= 7 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await delay(8 * (attempt + 1));
      }
    }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export class Archive {
  constructor(path) {
    this.path = path;
    this.directory = join(path, 'matches');
    this.entries = new Map();
    this.grants = new Set();
    this.settings = settingsFor('summary');
  }
  async open() {
    await mkdir(this.directory, { recursive: true });
    try {
      const saved = JSON.parse(await readFile(join(this.path, 'settings.json'), 'utf8'));
      const mode = Object.hasOwn(saved, 'contextMode') ? contextMode(saved.contextMode) :
        Object.hasOwn(saved, 'keepReflection') ? contextMode(saved.keepReflection === true) : 'summary';
      this.settings = settingsFor(mode, saved.inputContextMode);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try {
      const saved = JSON.parse(await readFile(join(this.path, 'permissions.json'), 'utf8'));
      if (!Array.isArray(saved)) throw Error('游戏授权记录格式有误');
      this.grants = new Set(saved.filter(key => typeof key === 'string' &&
        /^[a-z0-9][a-z0-9-]{0,63}\/(visual|input)$/.test(key)));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const file of await readdir(this.directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
      const match = JSON.parse(await readFile(join(this.directory, file), 'utf8'));
      if (file !== match.id + '.json' || !match.sessionId || !match.view || !Array.isArray(match.events)) {
        throw Error('对局存档格式不符，请备份并检查 ' + file);
      }
      this.index(match);
    }
  }
  index(match) {
    this.entries.set(match.id, { id: match.id, gameId: match.gameId, sessionId: match.sessionId,
      title: match.title, startedAt: match.startedAt, finished: match.finished,
      round: match.view.round, version: match.version, suspended: Boolean(match.suspendedAt),
      suspendedAt: match.suspendedAt, activation: match.activation ?? (Date.parse(match.startedAt) || 0) });
  }
  // Only opening or resuming a table changes which one is in front. Updating
  // an older record (e.g. postgame chat) must not bring it back to the front.
  async activate(match) {
    let activation = Date.now();
    for (const entry of this.entries.values()) {
      if (entry.sessionId === match.sessionId) activation = Math.max(activation, entry.activation + 1);
    }
    match.activation = activation;
    delete match.suspendedAt;
    await this.save(match);
  }
  history(sessionId) {
    return [...this.entries.values()].filter(item => item.sessionId === sessionId)
      .sort((a, b) => b.activation - a.activation)
      .map(({ sessionId: _, activation, ...item }) => item);
  }
  async read(sessionId, id) {
    if (!id || this.entries.get(id)?.sessionId !== sessionId) throw Error('当前会话中找不到这盘游戏');
    const match = JSON.parse(await readFile(join(this.directory, id + '.json'), 'utf8'));
    match.contextMode ??= contextMode(match.keepReflection === true);
    match.inputContextMode = inputContextMode(match.inputContextMode);
    // Up to 0.1.6 every archived event preceded or completed settlement.
    if (match.finished) match.settlementSeq ??= match.events.findLast(event => event.phase !== 'postgame')?.seq ?? 0;
    return match;
  }
  async save(match) {
    await atomicWrite(join(this.directory, match.id + '.json'), match);
    this.index(match);
  }
  async configure(value = this.settings.contextMode, inputMode = this.settings.inputContextMode) {
    const settings = settingsFor(contextMode(value), inputMode);
    await atomicWrite(join(this.path, 'settings.json'), settings);
    this.settings = settings;
  }
  async setGrant(key, allowed) {
    if (this.grants.has(key) === allowed) return;
    const updated = new Set(this.grants);
    if (allowed) updated.add(key);
    else updated.delete(key);
    await atomicWrite(join(this.path, 'permissions.json'), [...updated].sort());
    this.grants = updated;
  }
}
