/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const knownRoles = new Set(['human', 'whale', 'bot']);

export function seatingSpec(spec) {
  if (spec === undefined) return undefined;
  if (typeof spec?.inviteWhale?.default !== 'boolean') throw Error('无效的本地 AI 席位声明');
  const result = { inviteWhale: { default: spec.inviteWhale.default } };
  if (spec.botCount !== undefined) {
    const { min, max, defaultWithWhale, defaultWithoutWhale } = spec.botCount ?? {};
    if (![min, max, defaultWithWhale, defaultWithoutWhale].every(Number.isSafeInteger) ||
        min < 0 || max < min || [defaultWithWhale,defaultWithoutWhale].some(n => n < min || n > max)) {
      throw Error('无效的游戏机器人数范围');
    }
    result.botCount = { min, max, defaultWithWhale, defaultWithoutWhale };
  }
  return result;
}

export function seatingChoice(spec, choice = {}) {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice) ||
      Object.keys(choice).some(key => key !== 'inviteWhale' && key !== 'botCount')) throw Error('无效的开局席位');
  const { inviteWhale = false } = choice;
  if (typeof inviteWhale !== 'boolean') throw Error('请选择是否邀请本地 AI');
  const limits = spec?.botCount;
  if (!limits) {
    if (Object.hasOwn(choice, 'botCount')) throw Error('本游戏没有可配置的机器人数');
    return { inviteWhale };
  }
  const { botCount = inviteWhale ? limits.defaultWithWhale : limits.defaultWithoutWhale } = choice;
  if (!Number.isSafeInteger(botCount) || botCount < limits.min || botCount > limits.max) throw Error('机器人数超出本游戏的范围');
  return { inviteWhale, botCount };
}

function viewRoles(view, requireRoles = false) {
  if (!Array.isArray(view.players) || !view.players.length) throw Error('游戏没有返回玩家名单');
  const legacy = !requireRoles && view.players.every(p => p && p.role === undefined);
  const roles = legacy ? view.players.map((_, i) => ['human','whale'][i] ?? 'bot') : view.players.map(p => p?.role);
  if (roles.some(role => !knownRoles.has(role)) || !roles.includes('human') || roles.filter(role => role === 'whale').length > 1) {
    throw Error('游戏返回了无效的席位角色');
  }
  return roles;
}

export function matchRoles(match) {
  return match.roles ?? viewRoles(match.view);
}

export function newRoster(game, view, choice) {
  const roles = viewRoles(view, Boolean(game.seating));
  // Older fixed boards reserve a character for the AI. A player can operate it locally.
  if (!game.seating && !choice.inviteWhale) {
    const reserved = roles.indexOf('whale');
    if (reserved >= 0) roles[reserved] = 'human';
  }
  if (roles.includes('whale') !== choice.inviteWhale ||
      (choice.botCount !== undefined && roles.filter(role => role === 'bot').length !== choice.botCount)) {
    throw Error('游戏返回的席位与本局邀请不一致');
  }
  if (roles.includes('bot') && typeof game.adapter.bot !== 'function') throw Error('游戏未提供机器人的行动接口');
  return roles;
}

export function seatedView(view, roles, legacyControl, personaName) {
  const returned = viewRoles(view);
  if (roles.length !== returned.length || (!view.finished && (!Number.isInteger(view.current) || !roles[view.current]))) {
    throw Error('游戏的行动席或玩家名单无效');
  }
  const players = view.players.map((player, i) => {
    const role = roles[i];
    if (returned[i] !== role) {
      if (legacyControl && returned[i] === 'whale' && role === 'human') return { ...player, role, name: '玩家 ' + (i + 1) };
      throw Error('游戏不能在对局中更换席位角色');
    }
    if (role === 'whale' && personaName && player.name !== personaName) return { ...player, role, name: personaName };
    return player.role === role ? player : { ...player, role };
  });
  const seated = { ...view, players };
  if (personaName && Array.isArray(view.rankings)) {
    const ai = roles.indexOf('whale');
    seated.rankings = view.rankings.map(row => row?.seat === ai && typeof row.name === 'string' &&
      row.name === view.players[ai]?.name ? { ...row, name: personaName } : row);
  }
  return seated;
}
