/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const byId = id => document.getElementById(id);
const navLinks = [...document.querySelectorAll('nav a')];
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
const reflection = byId('keep-reflection');
let catalog;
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
  li.append(copy, link);
  return li;
}

function updateRows(list, rows) {
  const focused = list.contains(document.activeElement) ? document.activeElement.href : null;
  list.replaceChildren(...rows);
  if (focused) [...list.querySelectorAll('a')].find(link => link.href === focused)?.focus({preventScroll: true});
}

function renderLibrary() {
  const games = catalog.games;
  byId('library-count').hidden = !games.length;
  byId('library-count').textContent = '已启用 ' + games.length + ' 款游戏';
  byId('no-games').hidden = games.length > 0;
  const rows = games.map(game => {
    let label = '进入游戏';
    if (catalog.active?.gameId === game.id) label = catalog.active.finished ? '查看结算' : '继续对局';
    return row(game.title, game.category, label, '/#plugin:' + encodeURIComponent('games/' + game.id), true);
  });
  updateRows(byId('games'), rows);
}

function dateText(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? dateFormat.format(date).replaceAll('/', '-') : '';
}

function renderHistory() {
  if (!catalog) return;
  const query = byId('history-filter').value.trim().toLowerCase();
  const rows = [];
  for (const match of catalog.history) {
    const date = dateText(match.startedAt);
    if (!(match.title + ' ' + date).toLowerCase().includes(query)) continue;
    const summary = [date, match.finished ? '已结算' : '进行中'].filter(Boolean).join(' · ');
    rows.push(row(match.title, summary, '查看记录', '/plugins/games/table?replay=' + encodeURIComponent(match.id)));
  }
  updateRows(byId('matches'), rows);
  byId('no-matches').hidden = rows.length > 0;
  byId('no-matches').textContent = query ? '没有找到匹配的对局。' : '当前会话还没有对局记录。';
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
    if (request !== generation) return;
    const snapshot = JSON.stringify(next);
    if (lastSnapshot !== snapshot) {
      catalog = next;
      renderLibrary();
      renderHistory();
      reflection.checked = next.settings.keepReflection;
      lastSnapshot = snapshot;
    }
    byId('load-error').hidden = true;
    reflection.disabled = false;
  } catch {
    if (request === generation) byId('load-error').hidden = false;
  } finally {
    reading = false;
    byId('loading').hidden = true;
    showSection();
    if (request !== generation && !saving) void refresh();
  }
}

reflection.addEventListener('change', async () => {
  if (saving || !catalog) return;
  saving = true;
  generation++;
  reflection.disabled = true;
  const keepReflection = reflection.checked;
  const status = byId('setting-status');
  status.textContent = '正在保存…';
  try {
    const response = await fetch('/plugins/games/api', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({op: 'settings', keepReflection}),
    });
    if (!response.ok || !(await response.json()).ok) throw Error();
    catalog.settings.keepReflection = keepReflection;
    status.textContent = '设置已保存。';
  } catch {
    reflection.checked = catalog.settings.keepReflection;
    status.textContent = '未能确认保存结果，请重试。';
  } finally {
    lastSnapshot = null;
    saving = false;
    reflection.disabled = false;
    void refresh();
  }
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
