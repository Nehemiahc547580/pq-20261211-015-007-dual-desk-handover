import {must, slot, station, openSlot} from '../station/availability.js';
import {arrivalLead, ensureCurrent, observed} from './ticket.js';
import {deskIds, deskLabels, siteDesk, takeNumber} from '../station/desk.js';

const states = {arrive: 'queued', call: 'called', finish: 'served'};
const labels = {queued: '等候', called: '办理中', served: '已办结'};

export function doorQueue(at, tickets) {
  station(at);
  return tickets.filter(ticket => slot(ticket.slot).station === at && ['queued', 'called', 'served'].includes(ticket.stage))
    .sort((a, b) => a.number - b.number);
}

function isPriority(ticket) {
  return ticket.stage === 'queued' && ticket.interrupted === true;
}

function show(ticket, deskOf) {
  return {number: ticket.number, stage: ticket.stage, label: labels[ticket.stage],
    key: ticket.key, revision: ticket.revision, slot: ticket.slot,
    interrupted: isPriority(ticket), desk: deskOf(ticket.number) ?? ticket.desk ?? null};
}

function deskIndex(siteState, number) {
  const found = deskIds.find(id => siteState.windows[id].busy === number);
  return found ?? null;
}

export function queue(at, tickets, now, state) {
  const site = station(at);
  const siteState = siteDesk(state, at);
  const group = doorQueue(at, tickets);
  const deskOf = number => deskIndex(siteState, number);
  const waiting = group.filter(ticket => ticket.stage === 'queued');
  const priority = waiting.filter(isPriority);
  const view = {
    site, now,
    windows: deskIds.map(id => ({id, label: deskLabels[id], open: siteState.windows[id].open,
      number: siteState.windows[id].busy})),
    suspended: deskIds.every(id => !siteState.windows[id].open),
    openCount: deskIds.filter(id => siteState.windows[id].open).length,
    nextNumber: siteState.nextNumber,
    waiting: waiting.filter(ticket => !isPriority(ticket)).map(ticket => show(ticket, deskOf)),
    priority: priority.map(ticket => show(ticket, deskOf)),
    active: group.filter(ticket => ticket.stage === 'called')
      .map(ticket => show(ticket, deskOf)).sort((a, b) => a.number - b.number),
    done: group.filter(ticket => ticket.stage === 'served')
      .map(ticket => show(ticket, deskOf)).sort((a, b) => a.number - b.number),
  };
  return view;
}

function assignDesk(siteState, number) {
  const free = deskIds.find(id => siteState.windows[id].open && siteState.windows[id].busy === null);
  must(free, 'no_window', '当前没有开启且空闲的受理台');
  siteState.windows[free].busy = number;
  return free;
}

function releaseDesk(siteState, id) {
  siteState.windows[id].busy = null;
}

export function enter(ticket, operation, input, all, now, state) {
  ensureCurrent(ticket, input.revision);
  const spec = slot(ticket.slot);
  must(station(input.station).id === spec.station, 'wrong_station', '请到预约卡标明的服务点办理');
  const current = observed(ticket, now);
  const siteState = siteDesk(state, spec.station);
  const rows = doorQueue(spec.station, all);
  let number = ticket.number;
  let record = ticket;
  if (operation === 'arrive') {
    must(current === 'booked', current === 'expired' ? 'expired' : 'bad_stage', '当前预约无法签到');
    must(now >= spec.start - arrivalLead, 'too_early', '可在预约开始前十分钟签到', 409,
      {opens: spec.start - arrivalLead});
    number = takeNumber(siteState);
    record = {...ticket, stage: 'queued', number, revision: ticket.revision + 1,
      events: [...ticket.events, {kind: 'arrive', at: now, slot: ticket.slot, number}]};
  } else if (operation === 'call') {
    must(current === 'queued', 'bad_stage', '只可叫号等待中的预约');
    const waiting = rows.filter(entry => entry.stage === 'queued');
    const ordered = [...waiting.filter(isPriority), ...waiting.filter(entry => !isPriority(entry))]
      .sort((a, b) => a.number - b.number);
    const first = ordered[0];
    must(first?.key === ticket.key, 'queue_order', '请按排队号顺序叫号', 409, {next: first?.number ?? null});
    const wasInterrupted = ticket.interrupted === true;
    if (wasInterrupted) {
      const home = deskIds.find(id => siteState.windows[id].open === false && siteState.windows[id].busy === null);
      must(home !== undefined || deskIds.some(id => siteState.windows[id].open && siteState.windows[id].busy === null),
        'no_window', '当前没有开启且空闲的受理台');
      if (home !== undefined) siteState.windows[home].open = true;
    }
    const id = assignDesk(siteState, ticket.number);
    record = {...ticket, stage: 'called', interrupted: false, desk: id, revision: ticket.revision + 1,
      events: [...ticket.events, {kind: 'call', at: now, slot: ticket.slot, number: ticket.number, desk: id}]};
  } else if (operation === 'finish') {
    must(current === 'called', 'bad_stage', '该号码尚未进入办理');
    const id = Number(input.desk);
    must(deskIds.includes(id), 'invalid_desk', '请指定办结的受理台', 422);
    must(siteState.windows[id].busy === ticket.number, 'wrong_desk', '该号码不在这个受理台名下');
    releaseDesk(siteState, id);
    record = {...ticket, stage: 'served', desk: id, revision: ticket.revision + 1,
      events: [...ticket.events, {kind: 'finish', at: now, slot: ticket.slot, number: ticket.number, desk: id}]};
  } else if (operation === 'halt') {
    must(current === 'called', 'bad_stage', '该号码未在受理中，可直接暂停空闲窗口');
    const id = Number(input.desk);
    must(deskIds.includes(id), 'invalid_desk', '请指定要暂停的受理台', 422);
    must(siteState.windows[id].busy === ticket.number, 'wrong_desk', '该号码不在这个受理台名下');
    releaseDesk(siteState, id);
    siteState.windows[id].open = false;
    record = {...ticket, stage: 'queued', interrupted: true, desk: null, revision: ticket.revision + 1,
      events: [...ticket.events, {kind: 'halt', at: now, slot: ticket.slot, number: ticket.number, desk: id}]};
  } else {
    must(false, 'missing_action', '没有这样的操作', 404);
  }
  return {record, state};
}

export function setWindow(input, state) {
  const siteState = siteDesk(state, input.station);
  const id = Number(input.desk);
  must(deskIds.includes(id), 'invalid_desk', '没有这个受理台', 422);
  const open = input.open === true;
  const window = siteState.windows[id];
  if (open) {
    must(!window.open, 'unchanged_desk', '该受理台已处于开启状态');
    must(window.busy === null, 'desk_busy', '请先中止该台正在受理的号码');
    window.open = true;
  } else {
    must(window.open, 'unchanged_desk', '该受理台已处于暂停状态');
    must(window.busy === null, 'desk_busy', '该台仍有号码办理中，请使用中止并转交暂停');
    window.open = false;
  }
  return state;
}

export function rescue(ticket, input, all, now, state) {
  ensureCurrent(ticket, input.revision);
  const spec = slot(ticket.slot);
  const current = observed(ticket, now);
  must(current === 'queued', 'not_waiting', '仅现场已签到等候的持票人可临停脱困改签');
  const originState = siteDesk(state, spec.station);
  must(deskIds.every(id => !originState.windows[id].open), 'desk_open',
    '本站窗口已恢复开启，常规改签规则恢复，不适用临停脱困');
  const target = openSlot(input.slot, ticket.role, all, now);
  must(target.station !== spec.station, 'same_station', '脱困改签须改去其他服务点', 422);
  const targetState = siteDesk(state, target.station);
  must(deskIds.some(id => targetState.windows[id].open), 'target_closed', '目标服务点窗口同样临停，无法接收');
  const from = ticket.slot;
  const moved = {...ticket, slot: target.id, stage: 'booked', number: null, interrupted: false, desk: null,
    revision: ticket.revision + 1,
    events: [...ticket.events,
      {kind: 'rescue', at: now, slot: target.id, from, number: ticket.number},
      {kind: 'moveOut', at: now, slot: from, number: ticket.number}]};
  return moved;
}
