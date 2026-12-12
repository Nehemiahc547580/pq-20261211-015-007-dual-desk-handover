import {must} from './availability.js';
import {findStation} from './timetable.js';

export const deskIds = [1, 2];
export const deskLabels = {1: '1 号台', 2: '2 号台'};

function blankSite(site) {
  return {site, nextNumber: 0, windows: {1: {open: true, busy: null}, 2: {open: false, busy: null}}};
}

export function deskStates(rows) {
  const map = new Map();
  for (const row of rows) {
    const saved = JSON.parse(row.value);
    const windows = {};
    for (const id of deskIds) {
      const window = saved.windows[String(id)] ?? saved.windows[id];
      windows[id] = {open: Boolean(window?.open), busy: window?.busy ?? null};
    }
    map.set(saved.site, {site: saved.site, nextNumber: Number(saved.nextNumber) || 0, windows});
  }
  return map;
}

export function deskView(state, site) {
  const current = state.get(site) ?? blankSite(site);
  return {
    nextNumber: current.nextNumber,
    windows: deskIds.map(id => ({id, label: deskLabels[id], open: current.windows[id].open,
      busy: current.windows[id].busy, suspended: !current.windows[id].open})),
    suspended: deskIds.every(id => !current.windows[id].open),
    openCount: deskIds.filter(id => current.windows[id].open).length,
  };
}

export function siteDesk(state, site) {
  must(findStation(site), 'missing_station', '没有这样的服务点', 404);
  if (!state.has(site)) state.set(site, blankSite(site));
  return state.get(site);
}

export function takeNumber(siteState) {
  siteState.nextNumber += 1;
  return siteState.nextNumber;
}
