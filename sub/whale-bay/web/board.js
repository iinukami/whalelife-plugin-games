/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const roleNames = {human:'玩家',whale:'鲸鲸',bot:'机器人'};
const seatMarks = ['◆','●','▲','■'];
const selections = new WeakMap();
const wheelGuards = new WeakSet();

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

function playerName(match, seat) {
  return match.view?.players?.[seat]?.name || '系统';
}

function seatLabel(seat,name) {
  return (seat + 1) + ' 号 ' + name;
}

function amount(view,value) {
  return [String(value),view.presentation?.currency].filter(Boolean).join(' ');
}

function token(seat, name) {
  const item = el('span','token seat-' + seat + (seatMarks[seat] ? ' symbol' : ''),seatMarks[seat] ?? seat + 1);
  item.title = seatLabel(seat,name);
  item.setAttribute('aria-label',item.title);
  return item;
}

function mount(root,content) {
  const surface = el('div','whale-bay-view');
  surface.append(content);
  root.replaceChildren(surface);
}

export function renderPlayers({match,root}) {
  const previous = root.querySelector('.players');
  const sameMatch = previous && previous.dataset.match === match.id;
  const scrollTop = sameMatch ? previous.scrollTop : 0;
  const focused = previous && previous === document.activeElement;
  const cards = match.view.players.map((p, seat) => {
    const current = !match.finished && seat === match.view.current;
    const card = el('div','player-card seat-' + seat + (current ? ' current-player' : ''));
    if (current) card.setAttribute('aria-current','true');
    const name = el('div','player-name');
    name.append(token(seat,p.name),el('strong','',p.name));
    const role = roleNames[p.role];
    if (role && role !== p.name) name.append(el('small','seat-role',role));
    if (current) name.append(el('span','turn-lamp','行动中'));
    const balance = el('div','balance','现金 ' + amount(match.view,p.cash));
    const assetLabel = match.view.presentation?.assetLabel || '持有资产';
    card.append(name,balance,el('div','property-value',assetLabel + ' ' + (p.assets || 0)));
    return card;
  });
  const list = el('div','players');
  list.style.setProperty('--seat-count',String(Math.min(cards.length,4)));
  list.dataset.match = match.id;
  const current = match.finished ? -1 : match.view.current;
  list.dataset.current = String(current);
  if (cards.length > 4) list.classList.add('many-players');
  list.append(...cards);
  mount(root,list);
  if (list.scrollHeight > list.clientHeight) {
    list.tabIndex = 0;
    list.setAttribute('aria-label','玩家席位，共 ' + cards.length + ' 人');
    list.setAttribute('role','region');
    list.scrollTop = scrollTop;
    if (cards[current] && (!sameMatch || previous.dataset.current !== list.dataset.current)) {
      const bounds = list.getBoundingClientRect();
      const card = cards[current].getBoundingClientRect();
      if (card.top < bounds.top) list.scrollTop += card.top - bounds.top;
      else if (card.bottom > bounds.bottom) list.scrollTop += card.bottom - bounds.bottom;
    }
    if (focused) list.focus({preventScroll:true});
  }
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

function tableSizeControl() {
  const standalone = el('a','table-size','在独立页面打开棋桌');
  standalone.href = '/plugins/games/whale-bay/table';
  standalone.target = '_blank';
  standalone.rel = 'noopener';
  const embedded = window.self !== window.top;
  if (!document.fullscreenEnabled) return embedded ? standalone : null;

  const control = button('','table-size',async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      if (embedded) control.replaceWith(standalone);
      else control.textContent = '请用浏览器全屏键 F11';
    }
  });
  // CSS follows the native fullscreen state, including exits through Escape.
  control.append(el('span','maximize-label','最大化棋桌'),el('span','restore-label','还原棋桌'));
  return control;
}

function guardTableWheel(board) {
  const table = board.closest('#table');
  if (!table || wheelGuards.has(table)) return;
  wheelGuards.add(table);
  // Chromium can send wheel input straight to the host when the iframe fits its contents.
  table.addEventListener('wheel',event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const page = document.scrollingElement;
    if (!page || page.scrollHeight > page.clientHeight + 1 || !board.querySelector('.whale-bay-view')) return;
    for (let pane = event.target; pane instanceof Element; pane = pane.parentElement) {
      if (pane.scrollHeight <= pane.clientHeight + 1 || !['auto','scroll','overlay'].includes(getComputedStyle(pane).overflowY)) continue;
      if (event.deltaY < 0 ? pane.scrollTop > 0 : pane.scrollTop + pane.clientHeight < pane.scrollHeight - 1) return;
    }
    event.preventDefault();
  },{passive:false});
}

// Start at the lower left corner, then move clockwise around the board.
function cellPosition(index) {
  if (index < 5) return [5-index,1];
  if (index < 9) return [1,index-3];
  if (index < 13) return [index-7,5];
  return [5,17-index];
}

function seatsOnTile(players,index) {
  return players.flatMap((p,seat) => p.position === index ? [seat] : []);
}

function describeTile(match,index,seats = seatsOnTile(match.view.players,index)) {
  const tile = match.view.board[index];
  const info = [tile.name];
  if (tile.district) info.push(tile.district);
  if (Number.isInteger(tile.owner) && tile.owner >= 0) info.push('店主 ' + seatLabel(tile.owner,playerName(match,tile.owner)));
  else if (tile.price > 0) info.push('售价 ' + amount(match.view,tile.price));
  if (tile.rent > 0) info.push('租金 ' + amount(match.view,tile.rent));
  const here = seats.map(seat => seatLabel(seat,playerName(match,seat)));
  if (here.length) info.push('在此 ' + here.length + ' 人：' + here.join('、'));
  return info.join(' · ');
}

export function renderBoard({match,board,details}) {
  const view = match.view;
  const center = el('div','board-center');
  center.append(el('span','center-anchor','⚓'),el('strong','board-name',match.title));
  if (!match.finished && Array.isArray(view.dice)) {
    const dice = el('div','dice-row');
    for (const [index,value] of view.dice.entries()) dice.append(die(value,index ? '本回合新骰' : '桌上留骰'));
    center.append(dice);
    if (view.players.length === 1 && view.round < view.rounds) center.append(el('small','dice-note','未选的骰子留给自己下回合'));
  } else center.append(el('span','board-end','对局结束'));
  const liveTable = board.id === 'board';
  if (liveTable) {
    guardTableWheel(board);
    const sizeControl = tableSizeControl();
    if (sizeControl) center.append(sizeControl);
  }
  const children = [center];
  view.board.forEach((tile,i) => {
    const seats = seatsOnTile(view.players,i);
    const text = describeTile(match,i,seats);
    const owned = Number.isInteger(tile.owner) && tile.owner >= 0;
    const node = button('','tile' + (owned ? ' owned seat-' + tile.owner : '') + (i === 0 ? ' origin' : ''),() => {
      selections.set(board,{id:match.id,index:i});
      details.textContent = text;
      details.hidden = false;
    });
    const [row,col] = cellPosition(i);
    node.style.gridRow = String(row);
    node.style.gridColumn = String(col);
    node.title = text;
    node.setAttribute('aria-label',text);
    const top = el('span','tile-top');
    top.append(el('span','tile-no',String(i+1).padStart(2,'0')));
    if (owned) top.append(el('span','owner-mark',seatMarks[tile.owner] ?? '店' + (tile.owner + 1)));
    node.append(top,el('span','tile-name',tile.name));
    const occupants = el('span','occupants');
    const crowded = seats.length > 4;
    for (const seat of crowded ? seats.slice(0,2) : seats) occupants.append(token(seat,playerName(match,seat)));
    if (seats.length > 2) {
      occupants.classList.add('grouped');
      occupants.append(el('small',crowded ? 'occupant-count' : 'occupant-count compact-count',seats.length + '人'));
    }
    node.append(occupants);
    children.push(node);
  });
  const grid = el('div','board');
  grid.append(...children);
  const sizeHadFocus = liveTable && board.contains(document.activeElement) &&
    document.activeElement.classList.contains('table-size');
  mount(board,grid);
  if (sizeHadFocus) center.querySelector('.table-size')?.focus({preventScroll:true});
  const selection = selections.get(board);
  if (selection?.id === match.id && view.board[selection.index]) {
    details.textContent = describeTile(match,selection.index);
    details.hidden = false;
  } else details.hidden = true;
}

export function renderRanking({match,root}) {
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
  mount(root,ranking);
}
