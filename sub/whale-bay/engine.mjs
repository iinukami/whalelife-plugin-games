/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomInt } from 'node:crypto';

const rounds = 10;
const rules = '每回合从两枚骰子选一枚向前走，未选的留给下家。经过码头领35贝币。空店可买可放弃，对手的店收租，同街两家归同一人时租金翻倍。每人十回合，最终按现金加店铺买入价排名。';
const soloRules = '每回合从两枚骰子选一枚向前走，未选的留给自己下回合使用。经过码头领35贝币。空店可买可放弃，十回合后结算现金加店铺买入价。';
const openingCash = 120;
const harborIncome = 35;
const dieRange = 0x100000000;
const botNames = ['阿潮', '小满', '阿屿', '小汐', '海盐', '阿舟', '小岚', '阿帆'];
export const maxBots = botNames.length;
const originalSeatRoles = ['human', 'whale', 'bot', 'bot'];

function seatRole(player, seat) {
  // Original four-seat saves predate the role field.
  return player.role ?? originalSeatRoles[seat];
}

function shop(name, district, price, rent) {
  return { kind: 'shop', name, district, price, rent };
}

const map = [
  { kind: 'start', name: '鲸湾码头' },
  shop('海风书店', '书街', 30, 8),
  shop('旧报亭', '书街', 28, 7),
  shop('阿婆面馆', '鱼市', 38, 10),
  { kind: 'rest', name: '听潮亭' },
  shop('船工食堂', '鱼市', 40, 11),
  shop('玻璃工坊', '匠人巷', 46, 12),
  shop('帆布小铺', '匠人巷', 44, 12),
  { kind: 'rest', name: '海滨广场' },
  shop('日落咖啡', '夕照街', 52, 14),
  shop('咸风茶室', '夕照街', 50, 13),
  shop('月牙旅馆', '月牙湾', 58, 16),
  { kind: 'rest', name: '白石灯塔' },
  shop('潮声客栈', '月牙湾', 54, 15),
  shop('贝壳邮局', '栈桥街', 34, 9),
  shop('汽水小摊', '栈桥街', 32, 8),
];

// Keep the generator cursor in the saved game so restoring or retrying a move
// yields the same roll. Only the child sees this cursor; view exposes the dice.
function roll(state) {
  state.seed = (Math.imul(state.seed, 1664525) + 1013904223) >>> 0;
  return 1 + Math.floor(state.seed / dieRange * 6);
}

export function newGame(settings = {}, seed) {
  if (typeof settings === 'number') {
    seed = settings;
    settings = {};
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('无效的开桌设置。');
  const { inviteWhale = true, botCount = inviteWhale ? 2 : 0 } = settings;
  if (typeof inviteWhale !== 'boolean') throw Error('请选择是否邀请鲸鲸。');
  if (!Number.isInteger(botCount) || botCount < 0 || botCount > maxBots) {
    throw Error('内置玩家数量须为 0 至 ' + maxBots + ' 的整数。');
  }
  if (seed === undefined) seed = randomInt(dieRange);
  if (!Number.isInteger(seed) || seed < 0 || seed >= dieRange) throw Error('无效的起局种子。');
  const seats = [{ name: '你', role: 'human' }];
  if (inviteWhale) seats.push({ name: '鲸鲸', role: 'whale' });
  for (const name of botNames.slice(0, botCount)) seats.push({ name, role: 'bot' });
  const state = {
    version: 1, seed, round: 1, current: 0, phase: 'move', dice: [],
    owners: Array(map.length).fill(null),
    players: seats.map(seat => ({ ...seat, cash: openingCash, position: 0 })),
  };
  state.dice = [roll(state), roll(state)];
  return state;
}

function hasNeighbor(state, index, seat) {
  return map.some((space, other) => other !== index && space.kind === 'shop' &&
    space.district === map[index].district && state.owners[other] === seat);
}

function rentAt(state, index) {
  const space = map[index];
  if (space.kind !== 'shop') return 0;
  const owner = state.owners[index];
  return owner !== null && hasNeighbor(state, index, owner) ? space.rent * 2 : space.rent;
}

function moveOption(state, die) {
  const player = state.players[state.current];
  const steps = state.dice[die];
  const traveled = player.position + steps;
  const position = traveled % map.length;
  const income = traveled >= map.length ? harborIncome : 0;
  return { die, steps, position, income, remaining: state.dice[1 - die] };
}

function options(state) {
  if (state.phase === 'finished') return [];
  const player = state.players[state.current];
  if (state.phase === 'purchase') {
    const space = map[player.position];
    return [{ id: 'buy', label: '花 ' + space.price + ' 贝币买下' + space.name },
      { id: 'pass', label: '放弃买店' }];
  }
  const indices = state.dice[0] === state.dice[1] ? [0] : [0, 1];
  return indices.map(die => {
    const move = moveOption(state, die);
    let label = '走 ' + move.steps + ' 格到' + map[move.position].name;
    if (state.players.length > 1) label += '，留下 ' + move.remaining + ' 点';
    else if (state.round < rounds) label += '，给自己下回合留下 ' + move.remaining + ' 点';
    return { id: 'move:' + die, label, ...move };
  });
}

export function view(state) {
  const board = map.map((space, i) => {
    if (space.kind !== 'shop') return { ...space };
    const details = { ...space, rent: rentAt(state, i) };
    if (state.owners[i] !== null) details.owner = state.owners[i];
    return details;
  });
  const players = state.players.map((player, seat) => {
    const assets = board.reduce((sum, space) => sum + (space.owner === seat ? space.price : 0), 0);
    return { ...player, role: seatRole(player, seat), assets, total: player.cash + assets };
  });
  const rankings = players.map(({ total }, seat) => ({ seat, total })).sort((a, b) => b.total - a.total);
  return { board, players, current: state.current, round: state.round, rounds,
    finished: state.phase === 'finished', phase: state.phase, dice: [...state.dice],
    actions: options(state), rankings, rules: players.length === 1 ? soloRules : rules,
    harborIncome, presentation: { currency: '贝币', assetLabel: '店产' } };
}

function finishTurn(state) {
  if (state.current === state.players.length - 1 && state.round === rounds) {
    state.phase = 'finished';
    return;
  }
  state.current = (state.current + 1) % state.players.length;
  if (state.current === 0) state.round++;
  state.dice = [state.remainingDie, roll(state)];
  delete state.remainingDie;
  state.phase = 'move';
}

export function act(previous, actionId) {
  const choice = options(previous).find(action => action.id === actionId);
  if (!choice) throw Error('这个动作当前不可用。');
  const state = structuredClone(previous);
  const seat = state.current;
  const player = state.players[seat];
  const events = [];
  if (state.phase === 'purchase') {
    const space = map[player.position];
    if (actionId === 'buy') {
      player.cash -= space.price;
      state.owners[player.position] = seat;
      events.push(player.name + '花 ' + space.price + ' 贝币买下' + space.name + '。');
      if (hasNeighbor(state, player.position, seat)) events.push(space.district + '两店齐全，租金翻倍。');
    } else {
      events.push(player.name + '放弃购买' + space.name + '。');
    }
    finishTurn(state);
    return { state, events };
  }

  const space = map[choice.position];
  player.position = choice.position;
  state.remainingDie = choice.remaining;
  events.push(player.name + choice.label + '。');
  if (choice.income) {
    player.cash += choice.income;
    events.push(player.name + '经过鲸湾码头，领到 ' + choice.income + ' 贝币。');
  }
  if (space.kind === 'shop') {
    const owner = state.owners[player.position];
    if (owner === null && player.cash >= space.price) {
      state.phase = 'purchase';
      return { state, events };
    }
    if (owner === null) {
      events.push(player.name + '手上的贝币不够买下' + space.name + '。');
    } else if (owner !== seat) {
      const rent = Math.min(player.cash, rentAt(state, player.position));
      player.cash -= rent;
      state.players[owner].cash += rent;
      events.push(player.name + '向' + state.players[owner].name + '支付 ' + rent + ' 贝币租金。');
    }
  }
  finishTurn(state);
  return { state, events };
}

export function bot(state) {
  const player = state.players[state.current];
  if (state.phase === 'finished' || seatRole(player, state.current) !== 'bot') throw Error('现在不是内置玩家的回合。');
  // 阿潮先占铺，小满留足下次房租。新增的店主交替沿用这两种风格。
  const botsBefore = state.players.slice(0, state.current).filter((p, seat) => seatRole(p, seat) === 'bot').length;
  const reserve = botsBefore % 2 === 0 ? 0 : 15;
  if (state.phase === 'purchase') {
    const cost = map[player.position].price;
    return player.cash - cost >= reserve || hasNeighbor(state, player.position, state.current) ? 'buy' : 'pass';
  }
  const nextSeat = (state.current + 1) % state.players.length;
  const moves = options(state).map(move => {
    let score = move.income;
    const space = map[move.position];
    if (space.kind === 'shop') {
      const owner = state.owners[move.position];
      if (owner === null && player.cash + move.income >= space.price + reserve) {
        score += space.rent * (hasNeighbor(state, move.position, state.current) ? 3 : 1);
      } else if (owner !== null && owner !== state.current) {
        score -= rentAt(state, move.position);
      }
    }
    const nextSpot = (state.players[nextSeat].position + move.remaining) % map.length;
    if (state.owners[nextSpot] === state.current) score += rentAt(state, nextSpot) / 3;
    return { id: move.id, score };
  });
  return moves.sort((a, b) => b.score - a.score)[0].id;
}
