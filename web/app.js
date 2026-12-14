/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const $ = (id) => document.getElementById(id);
const apiUrl = new URL('/plugins/games/api', location.origin);
const entry = document.documentElement.dataset.entry;
const childGame = entry === 'game' ? document.documentElement.dataset.game : null;
const linkedReplay = !childGame ? new URL(location.href).searchParams.get('replay') : null;
const seatMarks = ['◆', '●', '▲', '■'];
const panels = ['lobby', 'table', 'history-panel'];
const renderers = new Map();
const seatingDrafts = new Map();
let data;
let screen = 'play';
let replayMatch = null;
let replayRequest = 0;
let requestNumber = 0;
let mutation = false;
let pendingSetting = null;
let refreshing = false;
let renderKey = '';
let actionKey = '';
let tableId = '';
let pollTimer;
let chatAttempt = null;

function el(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content != null) element.textContent = String(content);
  return element;
}

function button(label, className, action) {
  const item = el('button', className, label);
  item.type = 'button';
  item.addEventListener('click', action);
  return item;
}

function gameLink(id,label) {
  const link = el('a','start',label);
  link.href = '/#plugin:' + encodeURIComponent('games/' + id);
  link.target = '_top';
  return link;
}

function requiredAccess(gameId) {
  return data.access?.games.find(game => game.id === gameId)?.capabilities.filter(item =>
    item.required && !item.inactive && (!item.available || !item.granted)) ?? [];
}

function accessHelp(items, name) {
  const subject = name ? '邀请' + name + '时需要' : '邀请本地 AI 时需要';
  const info = el('p','occupied',subject + items.map(item => '「' + item.label + '」').join('、') + '。');
  const link = el('a','','在游戏大厅查看接入授权');
  link.href = '/#plugin:games';
  link.target = '_top';
  info.append(link);
  return info;
}

function startForm(game, label, buttonClass) {
  const draft = seatingDrafts.get(game.id) ?? { inviteWhale: false };
  seatingDrafts.set(game.id, draft);
  const form = el('form','table-start');
  form.setAttribute('aria-label',game.title + '开桌');
  const controls = el('div','seat-controls');
  const invite = el('input');
  invite.name = 'inviteWhale';
  invite.type = 'checkbox';
  invite.checked = draft.inviteWhale;
  invite.disabled = mutation;
  const inviteLabel = el('label');
  const invitee = data.inviteeName;
  inviteLabel.append(invite,document.createTextNode(invitee ? '邀请' + invitee + '同桌' : '邀请本地 AI 同桌'));
  controls.append(inviteLabel);

  const limits = game.seating?.botCount;
  const count = el('input');
  if (limits) {
    count.name = 'botCount';
    count.type = 'number';
    count.min = limits.min;
    count.max = limits.max;
    count.step = '1';
    count.required = true;
    count.disabled = mutation;
    count.addEventListener('input', () => { draft.botCount = count.value; });
    const botLabel = el('label');
    botLabel.append(document.createTextNode('内置机器人'),count);
    controls.append(botLabel);
  }
  const missing = requiredAccess(game.id);
  const help = missing.length ? accessHelp(missing, invitee) : null;
  const start = el('button',buttonClass,label);
  start.type = 'submit';
  function update() {
    if (limits) count.value = draft.botCount ?? (invite.checked ? limits.defaultWithWhale : limits.defaultWithoutWhale);
    if (help) help.hidden = !invite.checked;
    start.disabled = !canStart() || Boolean(invite.checked && missing.length);
  }
  invite.addEventListener('change', () => {
    draft.inviteWhale = invite.checked;
    update();
  });
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (start.disabled) return;
    const seating = {inviteWhale:invite.checked};
    if (limits) seating.botCount = count.valueAsNumber;
    void send({op:'start',gameId:game.id,seating});
  });
  update();
  form.append(controls);
  if (help) form.append(help);
  form.append(start);
  return form;
}

function atThisEntry(item) {
  return !childGame || item?.gameId === childGame;
}

function rendererURL(game) {
  if (typeof game?.renderer !== 'string') return null;
  try {
    const url = new URL(game.renderer,location.origin);
    const directory = '/plugins/games/' + encodeURIComponent(game.id) + '/';
    if (url.origin === location.origin && url.pathname.startsWith(directory) && url.pathname.endsWith('.js')) return url;
  } catch { /* A missing presentation still leaves the public event record usable. */ }
  return null;
}

function rendererFor(game) {
  const url = rendererURL(game);
  if (!url) return null;
  const cached = renderers.get(url.href);
  if (cached) return cached;
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = new URL('board.css',url).href;
  const state = {module:null,loading:true,style};
  renderers.set(url.href,state);
  const styles = new Promise((resolve,reject) => { style.onload = resolve; style.onerror = reject; });
  document.head.append(style);
  Promise.all([import(url.href),styles]).then(([module]) => {
    state.module = module;
  }).catch(() => { style.remove(); }).finally(() => {
    state.loading = false;
    renderKey = '';
    render();
  });
  return state;
}

function drawGame(match,method,containers) {
  const game = data.games.find(item => item.id === match.gameId);
  const renderer = rendererFor(game);
  const root = containers.board || containers.root;
  if (typeof renderer?.module?.[method] === 'function') {
    try {
      renderer.module[method]({match,...containers});
      return;
    } catch { /* An incompatible snapshot can still be reviewed through its event log. */ }
  }
  root.replaceChildren();
  if (containers.details) containers.details.hidden = true;
  if (method === 'renderBoard') {
    root.append(el('p','empty',renderer?.loading ? '正在打开棋盘…' : '暂时无法显示棋盘，行动与桌聊仍可查看。'));
  } else if (method === 'renderRanking') {
    root.append(el('p','muted','对局已结束。'));
  }
}

function dateText(value, mode = 'full') {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const options = mode === 'clock' ? {hour:'2-digit', minute:'2-digit'} :
    {year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'};
  if (mode === 'save') options.second = '2-digit';
  return date.toLocaleString('zh-CN', {...options, hour12:false}).replaceAll('/', '-');
}

async function json(url, options = {}) {
  const response = await fetch(url, {cache:'no-store', ...options});
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || '暂时无法连接游戏桌');
  return body;
}

function notice(message = '') {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

async function refresh() {
  const serial = ++requestNumber;
  try {
    const update = await json(apiUrl);
    if (serial !== requestNumber) return;
    if (!Array.isArray(update.games)) throw new Error(update.error || '游戏桌返回了无效数据');
    if (replayMatch && !update.history.some(item => item.id === replayMatch.id && atThisEntry(item))) {
      replayMatch = null;
      ++replayRequest;
    }
    if (audioCapture && (!update.active || update.active.id !== audioCapture.id || !update.hearing)) cancelAudio();
    const available = new Set(update.games.map(game => rendererURL(game)?.href));
    for (const [url,state] of renderers) {
      if (!available.has(url)) {
        state.style.remove();
        renderers.delete(url);
      }
    }
    data = update;
    render();
  } catch (error) {
    if (serial === requestNumber) {
      notice(error.message);
      $('loading').hidden = true;
    }
  }
}

async function send(command) {
  if (mutation) return false;
  mutation = true;
  if (command.op === 'settings') pendingSetting = command.contextMode;
  ++requestNumber;
  notice('');
  render();
  try {
    const result = await json(apiUrl, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(command)});
    if (!result.ok) throw new Error(result.error || '操作未完成');
    if (command.op === 'returnContext' && replayMatch?.id === command.id) {
      delete replayMatch.contextReturnPending;
      if (contextModeOf(replayMatch) === 'summary') replayMatch.summaryInHistory = true;
    }
    return true;
  } catch (error) {
    notice(error.message);
    return false;
  } finally {
    mutation = false;
    if (linkedReplay === null) await refresh();
    pendingSetting = null;
    render();
  }
}

function showPanel(name) {
  $('loading').hidden = true;
  for (const id of panels) $(id).hidden = name !== id;
  for (const [id, current] of [['play-tab', screen === 'play'], ['history-tab', screen === 'history']]) {
    if (current) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
}

function render() {
  if (!data) return;
  const showTable = data.active && atThisEntry(data.active);
  const target = screen === 'history' ? 'history-panel' : showTable ? 'table' : 'lobby';
  showPanel(target);
  const key = JSON.stringify([target,data,mutation,pendingSetting,replayMatch?.id,replayMatch?.version,
    replayMatch?.summaryInHistory,replayMatch?.contextReturnPending]);
  if (key === renderKey) return;
  renderKey = key;
  if (target === 'history-panel') {
    $('history-list-pane').hidden = Boolean(replayMatch);
    $('back-list').hidden = !replayMatch || linkedReplay !== null;
    $('replay').hidden = !replayMatch;
    if (replayMatch) renderReplay(replayMatch);
    else renderHistory();
  } else if (target === 'lobby') renderLobby();
  else renderTable(data.active);
}

function renderLobby() {
  const root = $('games');
  root.replaceChildren();
  const games = childGame ? data.games.filter(game => game.id === childGame) : data.games;
  $('global-setting').hidden = Boolean(childGame);
  $('lobby-title').textContent = childGame ? '游戏开桌' : '游戏大厅';
  $('context-mode').value = pendingSetting ?? contextModeOf(data.settings);
  $('context-mode').disabled = mutation;
  $('receipt-help').hidden = data.contextReceipts === true;
  if (!games.length) {
    root.append(el('p','empty',childGame ? '这款游戏暂时未启用。请在插件管理中查看其状态。' : '还没有可用的游戏。请在插件管理中启用游戏子插件。'));
    return;
  }
  for (const game of games) {
    const card = el('article','game-card');
    const copy = el('div','game-copy');
    if (game.category) copy.append(el('p','eyebrow',game.category));
    copy.append(el('h2','',game.title));
    if (game.description) copy.append(el('p','intro',game.description));
    if (game.tags?.length) {
      const facts = el('div','facts');
      for (const value of game.tags) facts.append(el('span','',value));
      copy.append(facts);
    }
    const current = data.active;
    if (childGame && current && current.gameId !== game.id && !settled(current)) {
      const message = current.finished ? '请先完成《' + current.title + '》的局后记录。' :
        '请先搁置或完成《' + current.title + '》，再开新桌或继续存档。';
      copy.append(el('p','occupied',message),
        gameLink(current.gameId,current.finished ? '查看结算' : '继续对局'));
    } else {
      copy.append(startForm(game,'开一桌　→','start'));
    }
    card.append(copy);
    root.append(card);
    appendSavedTables(root, game);
  }
}

function appendSavedTables(root, game) {
  const saved = data.history.filter(item => item.gameId === game.id && item.suspended);
  if (!saved.length) return;
  const section = el('section','saved-tables');
  section.append(el('h3','',childGame ? '已搁置的对局' : game.title + ' · 已搁置的对局'));
  for (const item of saved) {
    const row = el('div','saved-table');
    const details = el('div');
    const round = '第 ' + item.round + ' 回合';
    const start = dateText(item.startedAt,'save') + ' 开局';
    details.append(el('strong','',round),el('small','muted',start));
    const resume = button('恢复对局','quiet',() => send({op:'resume', id:item.id, version:item.version}));
    resume.setAttribute('aria-label','恢复对局 · ' + game.title + ' · ' + round + ' · ' + start);
    resume.disabled = !canStart();
    row.append(details,resume);
    section.append(row);
  }
  root.append(section);
}

function playerName(match, seat) {
  return match.view?.players?.[seat]?.name || '系统';
}

function tablePersonaName(match) {
  const seat = match.roles?.indexOf('whale');
  return match.personaName || match.view.players[seat]?.name;
}

function contextModeOf(record) {
  return record?.contextMode ?? (record?.keepReflection === false ? 'off' : 'summary');
}

function settled(match) {
  return match.finished && (contextModeOf(match) === 'off' || ['saved','stopped'].includes(match.reflectionStatus));
}

function canStart() {
  return !mutation && (!data.active || settled(data.active));
}

function token(seat, name) {
  const item = el('span','token seat-' + seat,seatMarks[seat] ?? '•');
  item.title = name;
  item.setAttribute('aria-label',name);
  return item;
}

function chatRow(match,event,payload = event.payload) {
  const row = el('div',event.kind === 'chat' ? 'chat-row' : 'log-row');
  if (event.kind === 'chat') {
    const meta = el('div','chat-meta');
    meta.append(token(event.seat,playerName(match,event.seat)),el('strong','',playerName(match,event.seat)),el('time','',dateText(event.at,'clock')));
    if (event.phase === 'postgame') meta.append(el('span','event-tag','局后'));
    row.append(meta,el('div','bubble',event.text));
  } else {
    row.append(el('span','event-tag','回合 ' + event.round));
    if (event.automatic === 'plan') row.append(el('span','event-tag','按' + playerName(match,event.seat) + '的计划'));
    const entry = el('span','',event.text);
    if (payload !== undefined) {
      const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
      if (content !== event.text) entry.append(el('span','action-detail',content));
    }
    row.append(entry);
  }
  return row;
}

function renderChat(match) {
  const stream = $('chat-stream');
  const atBottom = stream.scrollHeight-stream.scrollTop-stream.clientHeight < 40;
  const atTop = stream.scrollTop;
  const rows = match.events.map(event => chatRow(match,event));
  stream.replaceChildren(...(rows.length ? rows : [el('p','empty','还没有人说话。')]));
  stream.scrollTop = atBottom ? stream.scrollHeight : atTop;
  $('chat-players').textContent = match.view.players.length + ' 位玩家';
  const canChat = !match.finished || match.chat?.canSendAfterFinish === true;
  $('chat-input').disabled = !canChat;
  $('chat-send').disabled = !canChat || mutation;
  $('hearing').hidden = !data.hearing || !canChat;
  $('hearing-help').hidden = data.hearing || !canChat;
  if (audioCapture && ($('hearing').hidden || audioCapture.id !== match.id)) cancelAudio();
}

function showRetainedContext(root, match, busy) {
  const mode = contextModeOf(match);
  if (mode === 'off') {
    root.append(el('p','muted','本局记录仅保存在本地。'));
    return;
  }
  const full = mode === 'full';
  const label = full ? '完整游戏上下文' : '局后总结';
  root.append(el('h3','',label));
  if (!full && match.reflection) root.append(el('p','reflection',match.reflection));
  if (match.reflectionStatus === 'saved' && (match.contextReturnPending || (!full && !match.summaryInHistory))) {
    root.append(el('p','muted',data.contextReceipts === true ? label + '尚未带回主干会话。' :
      label + '已存于本地。更新 WhaleLife 后，可在此带回主干会话。'));
    if (data.contextReceipts === true && match.roles?.includes('whale') && (full || match.reflection)) {
      const restore = button(full ? '带回完整对局' : '带回这局感想','quiet',() => send({op:'returnContext',id:match.id}));
      restore.disabled = mutation;
      root.append(restore);
    }
  } else if (match.reflectionStatus === 'saved') root.append(el('p','muted','已带回开局时的主干会话。'));
  else if (match.reflectionStatus === 'stopped') root.append(el('p','muted','已停止写入。此前写入的部分保留在主干会话中。'));
  else if (busy) root.append(el('p','muted',full || match.reflection ? '正在保存…' : (tablePersonaName(match) || '') + '正在写总结…'));
  else if (match.reflectionStatus === 'writing') root.append(el('p','muted','尚未写完，可在游戏桌重试。'));
  else root.append(el('p','muted',label + '尚未写入主干会话。'));
}

function renderSettlement(match) {
  const result = $('settlement');
  result.replaceChildren();
  if (!match.finished) return;
  const outcome = el('div');
  drawGame(match,'renderRanking',{root:outcome});
  result.append(outcome);
  showRetainedContext(result, match, data.busy);
  const games = data.games.filter(game => !childGame || game.id === childGame);
  if (games.length) {
    if (!childGame) {
      const nextSetting = el('label','next-setting','下一局带回主干会话的内容');
      const select = $('context-mode').cloneNode(true);
      select.removeAttribute('id');
      select.value = pendingSetting ?? contextModeOf(data.settings);
      select.disabled = mutation;
      select.addEventListener('change',() => send({op:'settings',contextMode:select.value}));
      nextSetting.append(select);
      result.append(nextSetting);
    }
    for (const game of games) {
      const label = games.length === 1 && game.id === match.gameId ? '再开一桌' : '开桌 · ' + game.title;
      result.append(startForm(game,label,'primary'));
      appendSavedTables(result,game);
    }
  }
}

function readActionPayload(raw,spec) {
  if (!raw.trim()) {
    if (spec.required === true) throw Error('请填写这一步的内容。');
    return;
  }
  let value = raw;
  if (spec.type === 'json') {
    try {
      value = JSON.parse(raw,(_key,item) => {
        if (typeof item === 'number' && !Number.isFinite(item)) throw Error('数值超出范围');
        return item;
      });
    }
    catch { throw Error('请检查 JSON 格式。'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('请填写一个 JSON 对象。');
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (Array.from(text).length > 2000) throw Error('行动内容请控制在 2000 字以内。');
  return value;
}

function actionForm(option, command) {
  const spec = option.payload;
  const form = el('form','action-form');
  form.hidden = true;
  const input = el('textarea');
  input.name = 'payload';
  input.rows = 2;
  input.required = spec.required === true;
  input.placeholder = spec.placeholder || (spec.type === 'json' ? '填写 JSON 对象' : '描述这一步怎么做');
  const caption = spec.label || option.label;
  const label = el('label','',caption + (input.required ? '（必填）' : '（选填）'));
  label.append(input);
  const submit = el('button','primary','提交行动');
  submit.type = 'submit';
  input.addEventListener('input',() => input.setCustomValidity(''));
  form.addEventListener('submit',event => {
    event.preventDefault();
    if (mutation || form.hidden || data.active?.id !== command.id || data.active.version !== command.version) return;
    try {
      const payload = readActionPayload(input.value,spec);
      void send({...command,payload});
    } catch (error) {
      input.setCustomValidity(error.message);
      input.reportValidity();
    }
  });
  form.append(label,submit);
  return form;
}

function renderActions(match,mine) {
  const root = $('actions');
  if (match.finished || !mine) {
    root.replaceChildren();
    actionKey = '';
    return;
  }
  // Keep the current editors mounted while chat, voice or polling updates the table.
  const key = JSON.stringify([match.id,match.version,match.view.actions]);
  if (actionKey !== key) {
    root.replaceChildren();
    const editors = [];
    for (const option of match.view.actions) {
      const command = {op:'action',id:match.id,version:match.version,action:option.id};
      if (!['text','json'].includes(option.payload?.type)) {
        root.append(button(option.label,'primary',() => send(command)));
        continue;
      }
      const form = actionForm(option,command);
      const control = button(option.label,'quiet',() => {
        const open = form.hidden;
        for (const editor of editors) {
          const selected = open && editor.form === form;
          editor.form.hidden = !selected;
          editor.control.setAttribute('aria-expanded',String(selected));
        }
        if (open) form.elements.payload.focus();
      });
      control.setAttribute('aria-expanded','false');
      editors.push({form,control});
      root.append(control);
    }
    for (const editor of editors) root.append(editor.form);
    actionKey = key;
  }
  for (const control of root.querySelectorAll('button')) control.disabled = mutation;
}

function renderTable(match) {
  if (match.id !== tableId) {
    tableId = match.id;
    seatingDrafts.delete(match.gameId);
    chatAttempt = null;
    $('rules').open = false;
    $('chat-input').value = '';
    $('chat-stream').replaceChildren();
  }
  $('table-title').textContent = match.title;
  $('rules').hidden = !match.view.rules;
  $('rules-text').textContent = match.view.rules || '';
  $('round-label').textContent = match.finished ? '已结算' : '第 ' + match.view.round + ' / ' + match.view.rounds + ' 回合';
  const suspend = $('suspend-table');
  suspend.hidden = match.finished;
  suspend.disabled = mutation;
  suspend.onclick = () => send({op:'suspend',id:match.id,version:match.version});
  drawGame(match,'renderPlayers',{root:$('players')});
  drawGame(match,'renderBoard',{board:$('board'),details:$('board-detail')});
  renderChat(match);
  const current = match.view.current;
  const mine = match.roles ? match.roles[current] === 'human' : current === 0;
  const humanSeatCount = match.roles?.filter(role => role === 'human').length ?? 1;
  const who = mine && humanSeatCount === 1 ? '轮到你了' : playerName(match,current) + ' 的回合';
  $('action-heading').textContent = match.finished ? '对局结算' : who;
  $('action-status').textContent = match.finished ? '' : mine ? '选择你的行动' : data.error ? '行动暂停' : '等待行动…';
  renderActions(match,mine);
  const actions = $('action-feedback');
  actions.replaceChildren();
  if (data.error) {
    const missing = requiredAccess(match.gameId);
    if (missing.length && (!match.roles || match.roles.includes('whale'))) actions.append(accessHelp(missing, tablePersonaName(match)));
    const retry = button('重试','quiet',() => send({op:'retry',id:match.id}));
    retry.disabled = mutation || data.busy;
    actions.append(el('span','error',data.error),retry);
    const partial = match.reflectionStatus === 'writing';
    if (match.finished && contextModeOf(match) !== 'off' && (match.reflectionStatus === 'pending' || partial)) {
      const skip = button(partial ? '停止继续写入' : '仅留本地，结束此局','quiet',() => send({op:'skipReflection',id:match.id}));
      skip.disabled = mutation || data.busy;
      actions.append(skip);
      if (partial) actions.append(el('small','muted','停止后，已写入的部分会保留在会话中。'));
    }
  }
  renderSettlement(match);
}

async function openReplay(id) {
  const serial = ++replayRequest;
  try {
    const url = new URL(apiUrl);
    url.searchParams.set('id',id);
    const result = await json(url);
    if (serial !== replayRequest || screen !== 'history') return;
    if (!result.match || !atThisEntry(result.match) || !data.history.some(item => item.id === id && atThisEntry(item))) throw new Error('没有找到这盘游戏的记录');
    replayMatch = result.match;
    render();
  } catch (error) {
    if (serial === replayRequest) notice(error.message);
  }
}

function historyState(match) {
  if (match.suspended) return '已搁置';
  return match.finished ? '已结算' : '进行中';
}

function renderHistory() {
  const filter = $('history-filter').value.trim().toLowerCase();
  const records = data.history.filter(item => atThisEntry(item) &&
    [item.title,dateText(item.startedAt),historyState(item)].join(' ').toLowerCase().includes(filter));
  const list = $('history-list');
  list.replaceChildren();
  for (const record of records) {
    const entry = button('','history-row',() => openReplay(record.id));
    const detail = el('span','');
    detail.append(el('strong','',record.title),el('small','',dateText(record.startedAt)));
    entry.append(detail,el('span','history-state',historyState(record) + '　→'));
    list.append(entry);
  }
  if (!records.length) list.append(el('p','empty',filter ? '没有找到匹配的对局。' : '开桌后可以在这里查看记录。'));
}

function renderReplay(match) {
  const root = $('replay');
  const selected = root.dataset.match === match.id ? root.querySelector('[name=round]')?.value : '';
  root.dataset.match = match.id;
  root.replaceChildren();
  root.append(el('h2','',match.title),el('p','muted',dateText(match.startedAt) + ' · ' + historyState(match)));
  if (match.finished) {
    showRetainedContext(root, match, false);
    const outcome = el('div');
    drawGame(match,'renderRanking',{root:outcome});
    root.append(outcome);
  }
  const filter = el('label','filter-label','筛选回合 ');
  const select = el('select','');
  select.name = 'round';
  select.add(new Option('所有回合',''));
  for (const round of [...new Set(match.events.map(e => e.round))].filter(n => n > 0).sort((a,b) => a-b)) select.add(new Option('第 ' + round + ' 回合',String(round)));
  select.value = selected || '';
  filter.append(select);
  const snapshotSelect = el('select');
  const snapshotLabel = el('label','filter-label','查看当时的棋盘 ');
  snapshotLabel.append(snapshotSelect);
  const snapshotBoard = el('div','replay-board');
  const snapshotDetail = el('p','board-detail');
  const timeline = el('div','timeline');
  const payloads = new Map((match.moves || []).filter(move => move.payload !== undefined).map(move => [move.seq,move.payload]));
  function filterEvents() {
    const events = match.events.filter(e => !select.value || String(e.round) === select.value);
    timeline.replaceChildren(...events.map(e => {
      const row = chatRow(match,e,payloads.get(e.seq));
      row.dataset.seq = String(e.seq);
      return row;
    }));
    if (!events.length) timeline.append(el('p','empty','本回合还没有记录。'));
    const moves = (match.moves || []).filter(m => !select.value || String(m.round) === select.value);
    snapshotSelect.replaceChildren();
    for (const [i,move] of moves.entries()) {
      const event = match.events.find(e => e.seq === move.seq);
      snapshotSelect.add(new Option(event?.text || (i ? '第 ' + move.round + ' 回合 · ' + playerName(match,move.seat) : '回合初始盘面'),String(i)));
    }
    snapshotLabel.hidden = snapshotBoard.hidden = moves.length === 0;
    function showMove() {
      const move = moves[Number(snapshotSelect.value)];
      for (const row of timeline.children) row.classList.toggle('selected-event',Boolean(move && row.dataset.seq === String(move.seq)));
      if (move) drawGame({...match,view:move.view,finished:move.view.finished},'renderBoard',{board:snapshotBoard,details:snapshotDetail});
      else snapshotDetail.hidden = true;
    }
    snapshotSelect.onchange = showMove;
    showMove();
  }
  select.addEventListener('change',filterEvents);
  root.append(filter,snapshotLabel,snapshotBoard,snapshotDetail,timeline);
  filterEvents();
}

$('play-tab').addEventListener('click',() => { screen = 'play'; ++replayRequest; render(); });
$('history-tab').addEventListener('click',() => { cancelAudio(); screen = 'history'; replayMatch = null; ++replayRequest; render(); });
$('back-list').addEventListener('click',() => { replayMatch = null; ++replayRequest; render(); });
$('history-filter').addEventListener('input',renderHistory);
$('context-mode').addEventListener('change',event => send({op:'settings',contextMode:event.target.value}));
$('chat-form').addEventListener('submit',async e => {
  e.preventDefault();
  const input = $('chat-input');
  const raw = input.value;
  const text = raw.trim();
  const id = tableId;
  if (data?.active?.id !== id) return;
  if (mutation || !id || !text) return;
  if (text.length > 2000) { notice('桌聊消息超过 2000 字，请分段发送。'); return; }
  if (!chatAttempt || chatAttempt.id !== id || chatAttempt.raw !== raw) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const requestId = [...bytes].map(byte => byte.toString(16).padStart(2,'0')).join('');
    chatAttempt = {id,raw,requestId};
  }
  const attempt = chatAttempt;
  if (await send({op:'chat',id,text,requestId:attempt.requestId}) && chatAttempt === attempt) {
    chatAttempt = null;
    if (tableId === id && input.value === raw) input.value = '';
  }
});
$('chat-input').addEventListener('input',() => { chatAttempt = null; });
$('chat-input').addEventListener('keydown',e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    $('chat-form').requestSubmit();
  }
});

let audioCapture = null;
function audioStatus(message = '') {
  const recording = audioCapture?.recorder?.state === 'recording';
  $('mic').textContent = recording ? '结束录音' : '录音';
  $('mic').disabled = Boolean(audioCapture && !recording) || !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder;
  $('audio-upload').disabled = Boolean(audioCapture);
  $('audio-cancel').hidden = !audioCapture;
  $('audio-status').textContent = message;
}

function stopDevice(capture) {
  clearTimeout(capture.timer);
  if (capture.recorder?.state === 'recording') capture.recorder.stop();
  for (const track of capture.stream?.getTracks() || []) track.stop();
}

function cancelAudio() {
  if (!audioCapture) return;
  const capture = audioCapture;
  audioCapture = null;
  capture.controller.abort();
  stopDevice(capture);
  audioStatus();
}

// The hearing service reads media duration before transcription. Some browser
// recorders produce streaming WebM with no duration. A finite PCM WAV carries
// its sample rate and frame count in its header, including for short clips.
async function speechWave(blob, recorded) {
  const rate = 16000;
  const limit = 30 * rate;
  let audio;
  try {
    const decoder = new OfflineAudioContext(1,1,rate);
    audio = await decoder.decodeAudioData(await blob.arrayBuffer());
  } catch {
    throw new Error('浏览器读不到这段声音，请选择带完整时长的 WAV 或 MP3 文件。');
  }
  if (!audio.length || !audio.numberOfChannels || audio.sampleRate !== rate) throw new Error('录音为空或无法转换，请重新选择音频。');
  if (!recorded && audio.length > limit) throw new Error('请选择不超过 30 秒的录音。');
  const frames = Math.min(audio.length,limit);
  const channels = Array.from({length:audio.numberOfChannels},(_,i) => audio.getChannelData(i));
  const bytes = new ArrayBuffer(44 + 2 * frames);
  const view = new DataView(bytes);
  function fourCC(offset,value) {
    for (let i=0;i<4;i++) view.setUint8(offset+i,value.charCodeAt(i));
  }
  fourCC(0,'RIFF');
  view.setUint32(4,36 + frames * 2,true);
  fourCC(8,'WAVE');
  fourCC(12,'fmt ');
  view.setUint32(16,16,true);
  view.setUint16(20,1,true); // PCM
  view.setUint16(22,1,true); // Mono
  view.setUint32(24,rate,true);
  view.setUint32(28,rate * 2,true);
  view.setUint16(32,2,true);
  view.setUint16(34,16,true);
  fourCC(36,'data');
  view.setUint32(40,frames * 2,true);
  for (let i=0;i<frames;i++) {
    let sample = 0;
    for (const channel of channels) sample += channel[i];
    sample = Math.max(-1,Math.min(1,sample / channels.length));
    view.setInt16(44 + i * 2,Math.round(sample * (sample < 0 ? 32768 : 32767)),true);
  }
  return new Blob([bytes],{type:'audio/wav'});
}

async function transcribe(blob,capture) {
  if (capture !== audioCapture) return;
  audioStatus('正在准备录音…');
  try {
    const wav = await speechWave(blob,Boolean(capture.recorder));
    if (capture !== audioCapture) return;
    audioStatus('正在通过听觉插件转写…');
    const url = new URL('/plugins/games/hearing',location.origin);
    url.searchParams.set('id',capture.id);
    const reply = await json(url,{method:'POST',body:wav,headers:{'Content-Type':'audio/wav'},signal:capture.controller.signal});
    if (capture !== audioCapture || capture.id !== tableId) return;
    if (!reply.text?.trim()) throw new Error(reply.error || '没有识别到文字');
    const input = $('chat-input');
    chatAttempt = null;
    input.value = [input.value.trimEnd(),reply.text.trim()].filter(Boolean).join(' ');
    input.focus();
    audioCapture = null;
    audioStatus('文字已放入输入框，请核对后发送。');
  } catch (error) {
    if (audioCapture !== capture) return;
    audioCapture = null;
    audioStatus(error.message || '听觉插件暂不可用');
  }
}

$('mic').addEventListener('click',async () => {
  if (audioCapture?.recorder?.state === 'recording') {
    stopDevice(audioCapture);
    audioStatus('正在准备转写…');
    return;
  }
  if (audioCapture || !data?.active || !data.hearing) return;
  const capture = {id:tableId,controller:new AbortController()};
  audioCapture = capture;
  audioStatus('正在申请麦克风…');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({audio:true});
    capture.stream = stream;
    if (capture !== audioCapture) { stopDevice(capture); return; }
    const mimeType = ['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(stream,mimeType ? {mimeType} : undefined);
    capture.recorder = recorder;
    const chunks = [];
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onerror = () => {
      if (audioCapture === capture) { cancelAudio(); audioStatus('麦克风录音中断，可以改选一段音频。'); }
    };
    recorder.onstop = () => {
      stopDevice(capture);
      if (capture === audioCapture) void transcribe(new Blob(chunks,{type:recorder.mimeType}),capture);
    };
    recorder.start();
    capture.timer = setTimeout(() => stopDevice(capture),30000);
    audioStatus('录音中，最长 30 秒。');
  } catch {
    if (audioCapture !== capture) return;
    cancelAudio();
    audioStatus('未能使用麦克风。可以选一段不超过 30 秒的音频。');
  }
});
$('audio-cancel').addEventListener('click',cancelAudio);
$('audio-upload').addEventListener('click',() => $('audio-file').click());
$('audio-file').addEventListener('change',() => {
  const file = $('audio-file').files[0];
  $('audio-file').value = '';
  if (!file || audioCapture || !data?.active || !data.hearing) return;
  if (file.size > 8 * 1024 * 1024) { audioStatus('音频超过 8 MB，请选择较短的录音。'); return; }
  const capture = {id:tableId,controller:new AbortController()};
  audioCapture = capture;
  void transcribe(file,capture);
});
window.addEventListener('pagehide',cancelAudio);
audioStatus('可录音或选取不超过 30 秒的音频。');
async function poll() {
  clearTimeout(pollTimer);
  if (!refreshing && !mutation && !document.hidden) {
    refreshing = true;
    try { await refresh(); } finally { refreshing = false; }
  }
  pollTimer = setTimeout(poll,2300);
}
async function showLinkedReplay() {
  screen = 'history';
  $('play-tab').hidden = $('history-tab').hidden = true;
  $('lobby-history').hidden = false;
  $('loading').textContent = '正在读取对局记录…';
  const url = new URL(apiUrl);
  url.searchParams.set('id',linkedReplay);
  try {
    const {match,renderer,contextReceipts} = await json(url);
    data = {games:[{id:match.gameId,renderer}],contextReceipts};
    replayMatch = match;
    render();
  } catch (error) {
    $('loading').hidden = true;
    notice(error.message);
  }
}

if (entry === 'lobby') {
  // A pre-0.1.2 lobby document can still reference this shared table script.
  location.replace('/plugins/games/lobby' + location.hash);
} else if (linkedReplay === null) {
  document.addEventListener('visibilitychange',() => { if (!document.hidden) poll(); });
  poll();
} else {
  void showLinkedReplay();
}
