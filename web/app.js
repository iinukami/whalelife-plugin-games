/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const $ = (id) => document.getElementById(id);
const apiUrl = new URL('./api', location.href);
const seatMarks = ['◆', '●', '▲', '■'];
const panels = ['lobby', 'table', 'history-panel'];
let data;
let screen = 'play';
let replayMatch = null;
let replayRequest = 0;
let requestNumber = 0;
let mutation = false;
let pendingSetting = null;
let refreshing = false;
let renderKey = '';
let selectedTile = null;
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

function dateText(value, mode = 'full') {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const options = mode === 'clock' ? {hour:'2-digit', minute:'2-digit'} :
    {year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'};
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
    if (replayMatch && !update.history.some(item => item.id === replayMatch.id)) {
      replayMatch = null;
      ++replayRequest;
    }
    if (audioCapture && (!update.active || update.active.id !== audioCapture.id || !update.hearing)) cancelAudio();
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
  if (command.op === 'settings') pendingSetting = command.keepReflection;
  ++requestNumber;
  notice('');
  render();
  try {
    const result = await json(apiUrl, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(command)});
    if (!result.ok) throw new Error(result.error || '操作未完成');
    return true;
  } catch (error) {
    notice(error.message);
    return false;
  } finally {
    mutation = false;
    await refresh();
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
  const target = screen === 'history' ? 'history-panel' : data.active ? 'table' : 'lobby';
  showPanel(target);
  const key = JSON.stringify([target,data,mutation,pendingSetting,replayMatch?.id,replayMatch?.version]);
  if (key === renderKey) return;
  renderKey = key;
  if (target === 'history-panel') {
    $('history-list-pane').hidden = Boolean(replayMatch);
    $('back-list').hidden = !replayMatch;
    $('replay').hidden = !replayMatch;
    if (replayMatch) renderReplay(replayMatch);
    else renderHistory();
  } else if (target === 'lobby') renderLobby();
  else renderTable(data.active);
}

function renderLobby() {
  const root = $('games');
  root.replaceChildren();
  $('keep-reflection').checked = pendingSetting ?? Boolean(data.settings?.keepReflection);
  $('keep-reflection').disabled = mutation;
  if (!data.games.length) {
    root.append(el('p','empty','还没有可用的游戏。请在插件管理中启用游戏子插件。'));
    return;
  }
  for (const game of data.games) {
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
    const join = button('开一桌　→','start',() => send({op:'start',gameId:game.id,keepReflection:$('keep-reflection').checked}));
    join.disabled = !canStart();
    copy.append(join);
    const graphic = el('div','game-art');
    graphic.setAttribute('aria-hidden','true');
    const art = el('div','harbor-seal');
    art.append(el('span','orbit orbit-one'),el('span','orbit orbit-two'),el('span','beacon'),el('span','horizon'),el('span','sea sea-one'),el('span','sea sea-two'));
    graphic.append(art);
    card.append(copy,graphic);
    root.append(card);
  }
}

function playerName(match, seat) {
  return match.view?.players?.[seat]?.name || '系统';
}

function amount(view,value) {
  return [String(value),view.presentation?.currency].filter(Boolean).join(' ');
}

function canStart() {
  const match = data.active;
  return !mutation && !data.busy && (!match || (match.finished && (!match.keepReflection || match.reflectionStatus === 'saved')));
}

function token(seat, name) {
  const item = el('span','token seat-' + seat,seatMarks[seat] ?? '•');
  item.title = name;
  item.setAttribute('aria-label',name);
  return item;
}

function renderPlayers(match) {
  const cards = match.view.players.map((p, seat) => {
    const current = !match.finished && seat === match.view.current;
    const card = el('div','player-card seat-' + seat + (current ? ' current-player' : ''));
    const name = el('div','player-name');
    name.append(token(seat,p.name),el('strong','',p.name));
    if (current) name.append(el('span','turn-lamp','行动中'));
    const balance = el('div','balance','现金 ' + amount(match.view,p.cash));
    const assetLabel = match.view.presentation?.assetLabel || '持有资产';
    card.append(name,balance,el('div','property-value',assetLabel + ' ' + (p.assets || 0)));
    return card;
  });
  $('players').replaceChildren(...cards);
}

const pipMap = [[],[4],[0,8],[0,4,8],[0,2,6,8],[0,2,4,6,8],[0,2,3,5,6,8]];
function die(value, label) {
  const wrap = el('div','die-wrap');
  const die = el('div','die');
  die.setAttribute('aria-label',label + ' ' + value + ' 点');
  for (let i=0; i<9; i++) die.append(el('i',pipMap[value]?.includes(i) ? 'pip on' : 'pip'));
  wrap.append(die,el('small','',label));
  return wrap;
}

// Start at the lower left corner, then move clockwise around the board.
function cellPosition(index) {
  if (index < 5) return [5-index,1];
  if (index < 9) return [1,index-3];
  if (index < 13) return [index-7,5];
  return [5,17-index];
}

function describeTile(match,index) {
  const tile = match.view.board[index];
  const info = [tile.name];
  if (tile.district) info.push(tile.district);
  if (Number.isInteger(tile.owner) && tile.owner >= 0) info.push('店主 ' + playerName(match,tile.owner));
  else if (tile.price > 0) info.push('售价 ' + amount(match.view,tile.price));
  if (tile.rent > 0) info.push('租金 ' + amount(match.view,tile.rent));
  const here = match.view.players.filter(p => p.position === index).map(p => p.name);
  if (here.length) info.push(here.join('、') + ' 在这里');
  return info.join(' · ');
}

function renderBoard(match,board = $('board'),details = $('tile-detail')) {
  const view = match.view;
  const center = el('div','board-center');
  center.append(el('span','center-anchor','⚓'),el('strong','board-name',match.title));
  if (!match.finished && Array.isArray(view.dice)) {
    const dice = el('div','dice-row');
    for (const [index,value] of view.dice.entries()) dice.append(die(value,index ? '本回合新骰' : '桌上留骰'));
    center.append(dice);
  } else center.append(el('span','board-end','对局结束'));
  const children = [center];
  view.board.forEach((tile,i) => {
    const text = describeTile(match,i);
    const owned = Number.isInteger(tile.owner) && tile.owner >= 0;
    const node = button('','tile' + (owned ? ' owned seat-' + tile.owner : '') + (i === 0 ? ' origin' : ''),() => {
      if (board.id === 'board') selectedTile = i;
      details.textContent = describeTile(match,i);
      details.hidden = false;
    });
    const [row,col] = cellPosition(i);
    node.style.gridRow = String(row);
    node.style.gridColumn = String(col);
    node.title = text;
    node.setAttribute('aria-label',text);
    const top = el('span','tile-top');
    top.append(el('span','tile-no',String(i+1).padStart(2,'0')));
    if (owned) top.append(el('span','owner-mark',seatMarks[tile.owner]));
    node.append(top,el('span','tile-name',tile.name));
    const occupants = el('span','occupants');
    view.players.forEach((p,seat) => { if (p.position === i) occupants.append(token(seat,p.name)); });
    node.append(occupants);
    children.push(node);
  });
  board.replaceChildren(...children);
  if (board.id === 'board' && selectedTile != null && view.board[selectedTile]) {
    details.textContent = describeTile(match,selectedTile);
    details.hidden = false;
  } else details.hidden = true;
}

function chatRow(match,event) {
  const row = el('div',event.kind === 'chat' ? 'chat-row' : 'log-row');
  if (event.kind === 'chat') {
    const meta = el('div','chat-meta');
    meta.append(token(event.seat,playerName(match,event.seat)),el('strong','',playerName(match,event.seat)),el('time','',dateText(event.at,'clock')));
    row.append(meta,el('div','bubble',event.text));
  } else row.append(el('span','event-tag','回合 ' + event.round),el('span','',event.text));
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
  $('chat-input').disabled = Boolean(match.finished);
  $('chat-send').disabled = Boolean(match.finished || mutation);
  $('hearing').hidden = !data.hearing || match.finished;
  if (audioCapture && ($('hearing').hidden || audioCapture.id !== match.id)) cancelAudio();
}

function renderSettlement(match) {
  const result = $('settlement');
  result.replaceChildren();
  if (!match.finished) return;
  const ranking = el('ol','ranking');
  const places = match.view.rankings || [];
  let rank = 0;
  for (const [index, place] of places.entries()) {
    if (!index || place.total !== places[index - 1].total) rank = index + 1;
    const line = el('li','');
    line.value = rank;
    line.append(token(place.seat,playerName(match,place.seat)),el('span','',playerName(match,place.seat)),el('strong','',amount(match.view,place.total)));
    ranking.append(line);
  }
  result.append(ranking);
  if (match.reflection) result.append(el('h3','','鲸鲸的感想'),el('p','reflection',match.reflection));
  else if (match.keepReflection) result.append(el('p','muted',data.busy ? '鲸鲸正在写感想…' : '感想尚未写回。'));
  if (data.games.length) {
    const nextSetting = el('label','next-setting');
    const keep = el('input');
    keep.type = 'checkbox';
    keep.checked = pendingSetting ?? Boolean(data.settings?.keepReflection);
    keep.disabled = mutation;
    keep.addEventListener('change',() => send({op:'settings',keepReflection:keep.checked}));
    nextSetting.append(keep,document.createTextNode('下一局带回游戏感想'));
    result.append(nextSetting);
    const choices = el('div','action-buttons');
    for (const game of data.games) {
      const label = data.games.length === 1 && game.id === match.gameId ? '再开一桌' : '开桌 · ' + game.title;
      const restart = button(label,'primary',() => send({op:'start',gameId:game.id,keepReflection:keep.checked}));
      restart.disabled = !canStart();
      choices.append(restart);
    }
    result.append(choices);
  }
}

function renderTable(match) {
  if (match.id !== tableId) {
    tableId = match.id;
    chatAttempt = null;
    selectedTile = null;
    $('rules').open = false;
    $('chat-input').value = '';
    $('chat-stream').replaceChildren();
  }
  $('table-title').textContent = match.title;
  $('rules').hidden = !match.view.rules;
  $('rules-text').textContent = match.view.rules || '';
  $('round-label').textContent = match.finished ? '已结算' : '第 ' + match.view.round + ' / ' + match.view.rounds + ' 回合';
  renderPlayers(match);
  renderBoard(match);
  renderChat(match);
  const mine = match.view.current === 0;
  $('action-heading').textContent = match.finished ? '最终排名' : mine ? '轮到你了' : playerName(match,match.view.current) + ' 的回合';
  $('action-status').textContent = match.finished ? '' : mine ? '选择你的行动' : data.error ? '行动暂停' : '等待行动…';
  const actions = $('actions');
  actions.replaceChildren();
  if (!match.finished && mine) {
    for (const option of match.view.actions) {
      const control = button(option.label,'primary',() => send({op:'action',id:match.id,version:match.version,action:option.id}));
      control.disabled = mutation;
      actions.append(control);
    }
  }
  if (data.error) {
    const retry = button('重试','quiet',() => send({op:'retry',id:match.id}));
    retry.disabled = mutation || data.busy;
    actions.append(el('span','error',data.error),retry);
    if (match.finished && match.keepReflection && match.reflectionStatus === 'pending') {
      const skip = button('仅留本地，结束此局','quiet',() => send({op:'skipReflection',id:match.id}));
      skip.disabled = mutation || data.busy;
      actions.append(skip);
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
    if (!result.match || !data.history.some(item => item.id === id)) throw new Error('没有找到这盘游戏的记录');
    replayMatch = result.match;
    render();
  } catch (error) {
    if (serial === replayRequest) notice(error.message);
  }
}

function renderHistory() {
  const filter = $('history-filter').value.trim().toLowerCase();
  const records = data.history.filter(item => (item.title + ' ' + dateText(item.startedAt)).toLowerCase().includes(filter));
  const list = $('history-list');
  list.replaceChildren();
  for (const record of records) {
    const entry = button('','history-row',() => openReplay(record.id));
    const detail = el('span','');
    detail.append(el('strong','',record.title),el('small','',dateText(record.startedAt)));
    entry.append(detail,el('span','history-state',record.finished ? '已结算　→' : '进行中　→'));
    list.append(entry);
  }
  if (!records.length) list.append(el('p','empty',filter ? '没有找到匹配的对局。' : '开桌后可以在这里查看记录。'));
}

function renderReplay(match) {
  const root = $('replay');
  const selected = root.dataset.match === match.id ? root.querySelector('[name=round]')?.value : '';
  root.dataset.match = match.id;
  root.replaceChildren();
  root.append(el('h2','',match.title),el('p','muted',dateText(match.startedAt) + ' · ' + (match.finished ? '已结算' : '进行中')));
  if (match.reflection) root.append(el('h3','','鲸鲸的感想'),el('p','reflection',match.reflection));
  if (match.finished && match.view.rankings?.length) {
    const scores = match.view.rankings.map(score => playerName(match,score.seat) + ' ' + amount(match.view,score.total));
    root.append(el('p','summary','最终资产　' + scores.join('　/　')));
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
  const snapshotBoard = el('div','board replay-board');
  const snapshotDetail = el('p','tile-detail');
  const timeline = el('div','timeline');
  function filterEvents() {
    const events = match.events.filter(e => !select.value || String(e.round) === select.value);
    timeline.replaceChildren(...events.map(e => {
      const row = chatRow(match,e);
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
      if (move) renderBoard({...match,view:move.view,finished:move.view.finished},snapshotBoard,snapshotDetail);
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
$('keep-reflection').addEventListener('change',() => send({op:'settings',keepReflection:$('keep-reflection').checked}));
$('chat-form').addEventListener('submit',async e => {
  e.preventDefault();
  const input = $('chat-input');
  const raw = input.value;
  const text = raw.trim();
  const id = data?.active?.id;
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
    const url = new URL('./hearing',location.href);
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
document.addEventListener('visibilitychange',() => { if (!document.hidden) poll(); });
poll();
