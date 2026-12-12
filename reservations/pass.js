import {time} from '../station/timetable.js';
import {arrivalLead} from '../station/timing.js';

const stages = {
  booked: '尚未签到', queued: '已签到等候', called: '正在受理', served: '已办结',
  expired: '已过签到时段', cancelled: '已取消',
};
const journal = {book: '预约', move: '更换时段', cancel: '取消', arrive: '签到', call: '叫号',
  finish: '办结', halt: '中止转交', rescue: '脱困改签', moveOut: '转出原班'};

export function arrival(ticket, queue) {
  const {state, number, now, start, end, key} = ticket;
  const line = [...queue.priority, ...queue.waiting];
  const deskInfo = {openCount: queue.openCount, suspended: queue.suspended,
    priorityWaiting: queue.priority.length};
  if (state === 'queued') {
    const position = line.findIndex(row => row.key === key);
    const priorityAhead = queue.priority.filter(row => row.number < (number ?? Infinity)).length;
    return {allowed: false, ahead: Math.max(position, 0) + queue.active.length,
      priorityAhead, now, state, number, ...deskInfo};
  }
  if (state === 'booked') {
    return {allowed: now >= start - arrivalLead && now <= end, opens: start - arrivalLead, until: end,
      now, state, number, ...deskInfo};
  }
  return {allowed: false, now, state, number, ...deskInfo};
}

export function printable(ticket, events) {
  const content = [
    '流动车到场调度台 · 预约卡',
    '到场代码 ' + ticket.key,
    '当前状态 ' + stages[ticket.state] + ' · 工作版 ' + ticket.revision,
    '服务点 ' + ticket.place.name,
    '预约时段 ' + ticket.time + ' · ' + ticket.roleName,
    '打印时点 ' + time(ticket.now),
  ];
  if (ticket.number) content.push('排队号 ' + ticket.number);
  if (ticket.state === 'booked') content.push('签到时间 ' + time(ticket.start - arrivalLead) + ' 至 ' + time(ticket.end));
  content.push('', ticket.place.note, '', '办理记录');
  for (const entry of events) {
    content.push(time(entry.at) + ' · ' + journal[entry.kind] + ' · ' + entry.place + ' · ' + entry.time +
      (entry.number ? ' · ' + entry.number + ' 号' : '') + (entry.desk ? ' · ' + entry.desk + ' 号台' : ''));
  }
  return content.join('\n') + '\n';
}
