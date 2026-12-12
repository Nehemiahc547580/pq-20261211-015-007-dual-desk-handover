import {call} from './api.js';
import {button, el, form, group, h, hour, option, p, panel, parseHour} from './parts.js';

const groups = [
  {key: 'active', title: '窗口办理中'}, {key: 'priority', title: '中断优先待接'},
  {key: 'waiting', title: '等候区'}, {key: 'done', title: '已办结'},
];

function line(row, site, send, command, disabled = false) {
  const desk = row.desk ? ' · ' + row.desk + ' 号台' : '';
  const entry = el('li', {}, h(3, '排队号 ' + row.number),
    p(row.label + desk + ' · ' + row.slot));
  if (command) {
    const commands = Array.isArray(command) ? command : [command];
    entry.append(group(...commands.map(name => {
      const caption = name === 'call' ? (row.interrupted ? '优先接回 ' + row.number : '叫号')
        : name === 'halt' ? '中止并转交暂停' : '确认办结';
      return button(caption, () => send(name, {
        station: site, key: row.key, revision: row.revision, desk: row.desk,
      }), {disabled, ['data-' + name]: row.number});
    })));
  }
  return entry;
}

function windowPanel(window, site, send) {
  const status = window.open ? (window.number ? '办理中 · ' + window.number + ' 号' : '开启 · 空闲') : '暂停';
  const controls = [];
  if (window.open) {
    if (window.number === null) {
      controls.push(button('暂停窗口', () => send('window', {station: site, desk: window.id, open: false}),
        {class: 'alt', 'data-pause': window.id}));
    }
  } else {
    controls.push(button('开启窗口', () => send('window', {station: site, desk: window.id, open: true}),
      {'data-resume': window.id}));
  }
  return panel({'data-window': window.id}, h(3, window.label),
    p(status, {'data-window-state': window.id, class: window.open ? '' : 'halt'}), group(...controls));
}

export async function staff(host, sites, scope, changed, openReport, assist) {
  const picker = el('select', {name: 'staff-site'}, ...sites.map(item => option(item.id, item.name)));
  const now = el('input', {name: 'minute', type: 'time', required: true});
  const queues = el('div', {'aria-live': 'polite'});
  const clock = form(values => changed('advance', {minute: Number(parseHour(values.get('minute')))}, reload),
    el('label', {}, '推进演示时钟', now), group(el('button', {type: 'submit', 'data-clock': true}, '更新时间')));
  host.replaceChildren(h(2, '现场工作台'), p('本机合成演示'),
    panel(el('label', {}, '当前服务点', picker), clock, group(button('刷新现场队列', reload, {class: 'alt'}),
      button('协助签到', () => assist(sites.find(item => item.id === picker.value)), {'data-assist': true, class: 'alt'}),
      button('班次小结', () => openReport(sites.find(item => item.id === picker.value)), {'data-report': true, class: 'alt'}))),
    queues);
  let local;
  picker.addEventListener('change', reload);
  async function reload() {
    local?.abort();
    local = new AbortController();
    const signal = AbortSignal.any([scope, local.signal]);
    const id = picker.value;
    queues.textContent = '正在查看现场…';
    try {
      const data = await call('desk/' + id, {signal});
      if (signal.aborted) return;
      now.min = hour(data.now);
      now.value = hour(data.now);
      const submit = (operation, body) => changed(operation, body, reload);
      const head = data.priority[0]?.number ?? data.waiting[0]?.number ?? null;
      const freeWindow = data.windows.some(window => window.open && window.number === null);
      const stages = groups.map(({key, title}) => {
        const cards = data[key].map(item => {
          if (key === 'active') {
            return line(item, id, submit, ['finish', 'halt'], false);
          }
          if (key === 'priority' || key === 'waiting') {
            const blockedByPriority = key === 'waiting' && data.priority.length > 0;
            return line(item, id, submit, 'call', !freeWindow || blockedByPriority || item.number !== head);
          }
          return line(item, id, submit, null, false);
        });
        return panel({'data-queue': key}, h(3, title), cards.length
          ? el('ol', {class: 'timeline'}, ...cards) : p('暂无号码。'));
      });
      const banner = data.suspended
        ? p('本站两台窗口全部临停：签到留号仍可办理，已签到持票人可在预约卡使用脱困改签。',
          {class: 'halt', 'data-suspended': id})
        : p('开启窗口 ' + data.openCount + ' 个，中断优先待接 ' + data.priority.length + ' 位。',
          {class: 'muted', 'data-desk-meta': id});
      queues.replaceChildren(h(2, data.site.name, {'data-desk': id}), banner,
        ...data.windows.map(window => windowPanel(window, id, submit)), ...stages);
    } catch (error) {
      if (!signal.aborted) queues.textContent = error.message;
    }
  }
  await reload();
}
