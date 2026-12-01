/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { prepareGameFrame, supportsFrameService, supportsFrameStatus } from './frame.mjs';

const capabilities = new Map([
  ['visual', { label: '读取游戏画面', providerId: 'vision', providerName: '视听理解' }],
  ['input', { label: '操作游戏窗口', providerId: 'computer', providerName: '电脑与文件' }],
]);

export function gameCapabilities(declarations = [], adapter) {
  if (!Array.isArray(declarations) || declarations.length > capabilities.size) throw Error('游戏能力声明无效');
  const seen = new Set();
  return declarations.map(item => {
    if (!capabilities.has(item?.id) || typeof item.required !== 'boolean' || seen.has(item.id)) {
      throw Error('请逐项声明游戏能力及是否必需');
    }
    if (item.id === 'visual' && typeof adapter.getFrame !== 'function') throw Error('读取游戏画面需要游戏提供 getFrame');
    seen.add(item.id);
    return { id: item.id, required: item.required };
  });
}

export class GameAccess {
  constructor(archive, getVision, multimodal) {
    this.archive = archive;
    this.getVision = getVision;
    this.multimodal = multimodal;
    this.leases = new Map();
  }
  async frameAvailable() {
    const binding = this.getVision();
    if (!this.multimodal || !supportsFrameService(binding)) return false;
    try {
      const status = await binding.service.status();
      return !binding.signal.aborted && supportsFrameStatus(status);
    } catch { return false; }
  }
  describe(gameId, item, frameAvailable) {
    return { ...item, ...capabilities.get(item.id), supported: item.id === 'visual' && this.multimodal,
      available: item.id === 'visual' && frameAvailable, granted: this.archive.grants.has(gameId + '/' + item.id) };
  }
  async catalog(games, hearing) {
    const requested = new Map([...games].filter(game => game.capabilities.length)
      .map(game => [game.id, { id: game.id, title: game.title, capabilities: [...game.capabilities] }]));
    // Saved grants also remain revocable when a game is disabled or drops a capability.
    for (const key of this.archive.grants) {
      const [id, capability] = key.split('/');
      if (!capabilities.has(capability)) continue;
      const game = requested.get(id) || { id, title: id, capabilities: [] };
      if (!game.capabilities.some(item => item.id === capability)) {
        game.capabilities.push({ id: capability, required: false, inactive: true });
      }
      requested.set(id, game);
    }
    const entries = [...requested.values()];
    const visual = entries.some(g => g.capabilities.some(c => c.id === 'visual' && !c.inactive)) && await this.frameAvailable();
    return { games: entries.map(game => ({ ...game, capabilities: game.capabilities.map(item =>
      this.describe(game.id, item, visual && !item.inactive)) })),
      hearing: { providerId: 'vision', providerName: '视听理解', available: hearing } };
  }
  async set(games, gameId, capability, allowed) {
    if (typeof gameId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(gameId) ||
      !capabilities.has(capability) || typeof allowed !== 'boolean') throw Error('游戏授权请求无效');
    const key = gameId + '/' + capability;
    if (allowed) {
      const game = games.get(gameId);
      if (!game?.capabilities.some(c => c.id === capability)) throw Error('游戏未申请这项能力');
      if (capability !== 'visual' || !await this.frameAvailable()) throw Error('当前没有可用的游戏能力接口，请查看大厅提示');
      game.signal.throwIfAborted();
    }
    await this.archive.setGrant(key, allowed);
    if (!allowed) {
      this.leases.get(key)?.abort(Error('游戏画面授权已撤回'));
      this.leases.delete(key);
    }
  }
  async checkRequired(game) {
    for (const item of game.capabilities.filter(c => c.required)) {
      if (item.id === 'input') throw Error('电脑与文件暂未开放指定游戏窗口的输入接口');
      if (!await this.frameAvailable()) throw Error('游戏需要兼容的视听理解插件，请查看游戏大厅的接入提示');
      if (!this.archive.grants.has(game.id + '/' + item.id)) throw Error('请先在游戏大厅授权读取这款游戏的画面');
    }
  }
  async turn(game, match, sessionId, signal) {
    await this.checkRequired(game);
    const visual = game.capabilities.find(c => c.id === 'visual');
    const key = game.id + '/visual';
    if (!visual) return { signal };
    if (!this.archive.grants.has(key)) {
      if (visual.required) throw Error('请先在游戏大厅授权读取这款游戏的画面');
      return { signal };
    }
    if (!visual.required && !await this.frameAvailable()) return { signal };
    const binding = this.getVision();
    // Recheck after asynchronous provider status lookup, before creating the lease.
    if (!supportsFrameService(binding) || !this.archive.grants.has(key)) {
      if (visual.required) throw Error('本局的画面接入已中断');
      return { signal };
    }
    if (!this.leases.has(key)) this.leases.set(key, new AbortController());
    const scoped = AbortSignal.any([signal, binding.signal, this.leases.get(key).signal]);
    return { signal: scoped, frameRequired: visual.required, readFrame: requestSignal =>
      prepareGameFrame(binding, { sessionId, signal: AbortSignal.any([scoped, requestSignal]),
        getFrame: frameSignal => game.adapter.getFrame(match.view, { signal: frameSignal }) }) };
  }
}
