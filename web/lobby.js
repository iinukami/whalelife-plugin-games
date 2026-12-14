/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const byId = id => document.getElementById(id);
const navLinks = [...document.querySelectorAll('nav a')];
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const contextSetting = byId('context-setting');
const inputContextSetting = byId('input-context-setting');
let catalog;
let inventory;
let lastSnapshot;
let reading = false;
let saving = false;
let generation = 0;

function showSection() {
  const selected = navLinks.find(link => link.hash === location.hash) || navLinks[0];
  for (const link of navLinks) {
    if (link === selected) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    byId(link.hash.slice(1) + '-panel').hidden = !catalog || link !== selected;
  }
}

function row(title, subtitle, label, href, openHost = false) {
  const li = document.createElement('li');
  const copy = document.createElement('div');
  const name = document.createElement('strong');
  name.textContent = title;
  copy.append(name);
  if (subtitle) {
    const detail = document.createElement('small');
    detail.textContent = subtitle;
    copy.append(detail);
  }
  const link = document.createElement('a');
  link.className = 'open';
  link.href = href;
  if (openHost) link.target = '_top';
  link.textContent = label;
  link.setAttribute('aria-label', label + ' · ' + title);
  const actions = document.createElement('div');
  actions.className = 'row-actions';
  actions.append(link);
  li.append(copy, actions);
  return li;
}

function updateRows(list, rows) {
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  list.replaceChildren(...rows);
  if (!focused) return;
  const replacement = focused.href ? [...list.querySelectorAll('a')].find(link => link.href === focused.href)
    : [...list.querySelectorAll('button')].find(button => button.dataset.key === focused.dataset.key);
  replacement?.focus({preventScroll: true});
}

const gameHref = id => '/#plugin:' + encodeURIComponent('games/' + id);

function linkTo(text, href, host = false) {
  const link = document.createElement('a');
  link.className = 'inline-link';
  link.href = href;
  link.textContent = text;
  if (host) link.target = '_top';
  return link;
}

async function providerInventory(access) {
  const providers = (access?.games ?? []).flatMap(game => game.capabilities);
  if (access?.hearing) providers.push(access.hearing);
  const ids = [...new Set(providers.filter(item => !item.available && !item.inactive).map(item => item.providerId))];
  if (!ids.length) return null;
  try {
    const response = await fetch('/api/status', {cache: 'no-store', signal: AbortSignal.timeout(3500)});
    if (!response.ok) return null;
    const {plugins} = await response.json();
    if (!Array.isArray(plugins) || plugins.some(plugin => typeof plugin?.id !== 'string' || typeof plugin.status !== 'string')) return null;
    return Object.fromEntries(ids.map(id => [id, plugins.find(plugin => plugin.id === id)?.status ?? 'missing']));
  } catch { return null; }
}

function providerHelp(capability) {
  const {available, providerId, providerName, supported} = capability;
  if (available && supported !== false) return {text: providerName + '可用'};
  const state = inventory?.[providerId];
  const status = {stopped: '已停用', blocked: '正在等待依赖', failed: '加载失败', loading: '正在加载'};
  let text, link;
  if (state === 'missing') {
    text = '尚未安装' + providerName;
    link = linkTo('前往插件商店', '/#market/' + encodeURIComponent(providerId), true);
  } else if (state) {
    const unavailable = capability.id === 'visual' ? '运行中，画面接口或视觉后端暂不可用' : '运行中，所需接口暂不可用';
    text = providerName + (status[state] || (state === 'active' ? unavailable : '暂不可用'));
    link = linkTo('管理插件', '/#plugin:' + encodeURIComponent(providerId), true);
  } else {
    text = '暂时无法核对' + providerName + '的安装状态';
  }
  if (supported === false) text += '。当前版本尚未接入这项能力';
  return {text, link};
}

function needsAccess(capability) {
  return !capability.granted || !capability.available || !capability.supported;
}

function renderLibrary() {
  const games = catalog.games;
  byId('library-count').hidden = !games.length;
  byId('library-count').textContent = '已启用 ' + games.length + ' 款游戏';
  byId('no-games').hidden = games.length > 0;
  const rows = games.map(game => {
    let label = '进入游戏';
    if (catalog.active?.gameId === game.id) label = catalog.active.finished ? '查看结算' : '继续对局';
    const item = row(game.title, game.category, label, gameHref(game.id), true);
    const declared = catalog.access?.games.find(entry => entry.id === game.id)?.capabilities ?? [];
    const needed = declared.filter(cap => !cap.inactive && needsAccess(cap));
    if (needed.length) {
      const info = document.createElement('p');
      info.className = 'requirement';
      const issue = needed.find(cap => cap.required) || needed[0];
      const reason = issue.available && issue.supported ? '等待授权' : providerHelp(issue).text;
      const invite = catalog.inviteeName ? '邀请' + catalog.inviteeName + '时需要' : '邀请本地 AI 时需要';
      info.append((issue.required ? invite : '本地 AI 可选能力') + ' · ' + issue.label + ' · ' + reason, linkTo('查看接入授权', '#settings'));
      item.firstElementChild.append(info);
    }
    return item;
  });
  updateRows(byId('games'), rows);
  const saves = catalog.history.filter(match => !match.finished).sort((a, b) => {
    if (Boolean(a.suspended) !== Boolean(b.suspended)) return a.suspended ? 1 : -1;
    return (b.suspendedAt || b.startedAt).localeCompare(a.suspendedAt || a.startedAt);
  });
  byId('saves').hidden = !saves.length;
  updateRows(byId('unfinished'), saves.map(matchRow));
  const hearing = catalog.access?.hearing;
  const hint = byId('hearing-hint');
  hint.hidden = !games.length || !hearing || hearing.available;
  if (!hint.hidden) {
    const help = providerHelp(hearing);
    hint.replaceChildren('语音桌聊（可选） · ' + help.text + '。文字桌聊可照常使用。');
    if (help.link) hint.append(help.link);
  }
}

function renderPermissions() {
  const root = byId('game-access');
  const focusKey = root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  root.replaceChildren();
  const games = (catalog.access?.games ?? []).filter(game => game.capabilities.length);
  if (!games.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = catalog.access ? '当前启用的游戏均未申请额外能力。' : '暂时无法读取游戏的授权状态。';
    root.append(empty);
    return;
  }
  for (const game of games) {
    const title = document.createElement('h3');
    title.textContent = game.title;
    const list = document.createElement('ul');
    list.className = 'entries';
    for (const capability of game.capabilities) {
      const item = document.createElement('li');
      const copy = document.createElement('div');
      const label = document.createElement('strong');
      label.textContent = capability.label;
      const help = capability.inactive ? {text: '游戏当前未申请此能力'} : providerHelp(capability);
      const detail = document.createElement('small');
      const source = capability.inactive ? '已保存的授权' : capability.required ? '邀请本地 AI 时需要' : '本地 AI 可选能力';
      detail.append([source, help.text, capability.granted ? '已授权' : '未授权'].join(' · '));
      if (help.link) detail.append(help.link);
      copy.append(label, detail);
      if (capability.id === 'visual' && !capability.inactive) {
        const scope = document.createElement('small');
        scope.textContent = '授权后，这款游戏提供的画面可在游戏回合中交给当前会话的模型。';
        copy.append(scope);
      }
      item.append(copy);
      if (capability.granted || (capability.available && capability.supported)) {
        const action = document.createElement('button');
        action.type = 'button';
        action.dataset.key = game.id + '/' + capability.id;
        action.textContent = capability.granted ? '撤销' : '允许';
        action.setAttribute('aria-label', action.textContent + '《' + game.title + '》' + capability.label);
        action.addEventListener('click', () => saveCommand(
          {op: 'permission', gameId: game.id, capability: capability.id, allowed: !capability.granted},
          byId('access-status'), () => {
            capability.granted = !capability.granted;
            renderPermissions();
            renderLibrary();
            return '已' + (capability.granted ? '允许' : '撤销') + '《' + game.title + '》' + capability.label + '。';
          }));
        item.append(action);
      }
      list.append(item);
    }
    root.append(title, list);
  }
  if (focusKey) [...root.querySelectorAll('button')].find(button => button.dataset.key === focusKey)?.focus({preventScroll: true});
}

function dateText(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? dateFormat.format(date).replaceAll('/', '-') : '';
}

function matchSummary(match) {
  const state = match.finished ? '已结算' : match.suspended ? '已搁置' : '进行中';
  const round = Number.isInteger(match.round) ? '第 ' + match.round + ' 回合' : '';
  return [state, round, dateText(match.startedAt)].filter(Boolean).join(' · ');
}

function matchRow(match) {
  const summary = matchSummary(match);
  const item = row(match.title, summary, '查看记录', '/plugins/games/table?replay=' + encodeURIComponent(match.id));
  if (match.finished) return item;
  const enabled = catalog.games.some(game => game.id === match.gameId);
  const occupied = catalog.active && !catalog.active.finished;
  if (!enabled || (match.suspended && occupied)) {
    const reason = document.createElement('small');
    reason.textContent = !enabled ? '请先在插件管理中启用这款游戏，再继续对局。' : '请先搁置或完成当前对局。';
    item.firstElementChild.append(reason);
    if (match.suspended) return item;
  }
  const op = match.suspended ? 'resume' : 'suspend';
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.key = op + '/' + match.id;
  button.textContent = match.suspended ? '恢复对局' : '搁置本局';
  button.setAttribute('aria-label', [button.textContent, match.title, summary].join(' · '));
  button.addEventListener('click', () => saveCommand(
    {op, id:match.id, version:match.version}, byId('match-status'), () => {
      if (match.suspended) {
        window.top.location.href = gameHref(match.gameId);
        return '已恢复《' + match.title + '》。';
      }
      return '已搁置《' + match.title + '》，可以开新局或恢复其他对局。';
    }));
  item.lastElementChild.append(button);
  return item;
}

function renderHistory() {
  if (!catalog) return;
  const query = byId('history-filter').value.trim().toLowerCase();
  const rows = catalog.history.filter(match => !query || (match.title + ' ' + matchSummary(match)).toLowerCase().includes(query))
    .map(matchRow);
  updateRows(byId('matches'), rows);
  byId('no-matches').hidden = rows.length > 0;
  byId('no-matches').textContent = query ? '没有找到匹配的对局。' : '当前会话还没有对局记录。';
}

function showContextSettings({settings, inputContext, contextReceipts}) {
  const mode = settings.contextMode ?? (settings.keepReflection === false ? 'off' : 'summary');
  for (const option of contextSetting.elements) option.checked = option.value === mode;
  byId('context-receipt-help').hidden = contextReceipts === true;
  const inputMode = settings.inputContextMode ?? 'full';
  for (const option of inputContextSetting.elements) option.checked = option.value === inputMode;
  const available = inputContext?.tableAvailable === true;
  byId('input-context-table').disabled = !available;
  const reason = byId('input-context-reason');
  reason.hidden = available;
  if (!available) reason.textContent = inputContext?.reason || '当前宿主暂不支持仅使用本桌上下文。';
}

async function refresh() {
  if (reading || saving || document.hidden) return;
  reading = true;
  const request = generation;
  try {
    const response = await fetch('/plugins/games/catalog', {cache: 'no-store'});
    if (!response.ok) throw Error();
    const next = await response.json();
    if (!Array.isArray(next.games) || !Array.isArray(next.history) || typeof next.settings?.keepReflection !== 'boolean') throw Error();
    const states = await providerInventory(next.access);
    if (request !== generation) return;
    const snapshot = JSON.stringify([next,states]);
    if (lastSnapshot !== snapshot) {
      catalog = next;
      inventory = states;
      renderLibrary();
      renderHistory();
      renderPermissions();
      showContextSettings(next);
      lastSnapshot = snapshot;
    }
    byId('load-error').hidden = true;
    contextSetting.disabled = false;
    inputContextSetting.disabled = false;
  } catch {
    if (request === generation) byId('load-error').hidden = false;
  } finally {
    reading = false;
    byId('loading').hidden = true;
    showSection();
    if (request !== generation && !saving) void refresh();
  }
}

async function saveCommand(command, status, onSaved) {
  if (saving || !catalog) return;
  saving = true;
  generation++;
  contextSetting.disabled = true;
  inputContextSetting.disabled = true;
  const actions = document.querySelectorAll('.entries button');
  actions.forEach(action => { action.setAttribute('aria-disabled', 'true'); });
  status.textContent = '正在保存…';
  try {
    const response = await fetch('/plugins/games/api', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(command),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      showContextSettings(catalog);
      status.textContent = result.error || '未能确认保存结果，请重试。';
      return;
    }
    status.textContent = onSaved();
  } catch {
    showContextSettings(catalog);
    status.textContent = '未能确认保存结果，请重试。';
  } finally {
    lastSnapshot = null;
    saving = false;
    contextSetting.disabled = false;
    inputContextSetting.disabled = false;
    actions.forEach(action => { action.removeAttribute('aria-disabled'); });
    void refresh();
  }
}

contextSetting.addEventListener('change', event => {
  const contextMode = event.target.value;
  void saveCommand({op: 'settings', contextMode}, byId('setting-status'), () => {
    catalog.settings.contextMode = contextMode;
    return '已保存，从下一局生效。';
  });
});

inputContextSetting.addEventListener('change', event => {
  const inputContextMode = event.target.value;
  void saveCommand({op: 'settings', inputContextMode}, byId('input-setting-status'), () => {
    catalog.settings.inputContextMode = inputContextMode;
    return '已保存，从下一局生效。';
  });
});

window.addEventListener('hashchange', showSection);
window.addEventListener('pageshow', refresh);
window.addEventListener('focus', refresh);
document.addEventListener('visibilitychange', refresh);
byId('retry').addEventListener('click', refresh);
byId('history-filter').addEventListener('input', renderHistory);
showSection();
void refresh();
setInterval(refresh, 8000);
