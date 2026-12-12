import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {visits} from '../ledger/session.js';
import {local, operations, temp} from './harness.js';

const filters = {role: 'parcel', start: null, end: null};

test('entry describes three separate service locations and offers a whole feasible time window', t => {
  const desk = local(t);
  const board = desk.board();
  assert.deepEqual(board.roles.map(item => item.key), ['parcel', 'rider', 'driver']);
  assert.deepEqual(board.sites.map(item => [item.type, item.next]), [['流动车', 450], ['流动车', 510], ['固定点', 480]]);
  assert.ok(board.sites.every(site => !Object.hasOwn(site, 'slots')));
  const window = desk.options('grove', {...filters, start: 470, end: 540});
  assert.deepEqual(window.windows.map(slot => [slot.id, slot.canBook]), [['grove-b', true], ['grove-c', true]]);
  const noOverlap = desk.options('grove', {...filters, start: 481, end: 539});
  assert.deepEqual(noOverlap.windows, []);
  const lastExact = desk.options('grove', {...filters, start: 510, end: 540});
  assert.deepEqual(lastExact.windows.map(row => row.id), ['grove-c']);
  const noRole = desk.options('grove', {...filters, role: 'driver'});
  assert.deepEqual(noRole.windows.map(item => item.reason), ['role', 'role', null, null]);
});

test('availability reports competing conditions while one booking uses only one location', t => {
  const desk = local(t);
  const task = operations(desk);
  const parcel = task.book('grove-b');
  assert.equal(parcel.place.id, 'grove');
  assert.equal(parcel.state, 'booked');
  assert.equal(parcel.revision, 0);
  assert.match(parcel.key, /^[a-f0-9]{16}$/u);
  const before = desk.options('grove', filters).windows.find(row => row.id === 'grove-b');
  assert.equal(before.reason, 'full');
  assert.throws(() => task.book('grove-b', 'driver'), {code: 'role'});
  assert.throws(() => task.book('grove-b'), {code: 'full'});
  const another = task.book('hall-a', 'driver');
  assert.notEqual(parcel.key, another.key);
  assert.equal(another.place.id, 'hall');
  task.advance(480);
  const passed = desk.options('grove', filters).windows.find(row => row.id === 'grove-b');
  assert.equal(passed.reason, 'closed');
  assert.throws(() => task.book('grove-b'), {code: 'closed'});
});

test('an unsuccessful reschedule holds the old place while a successful move releases it', t => {
  const desk = local(t);
  const task = operations(desk);
  const move = task.book('grove-b');
  const rival = task.book('grove-c');
  task.book('grove-c', 'driver');
  const request = {slot: rival.slot, key: move.key, revision: 0};
  assert.throws(() => task.send('move', request, 'retry-original-slot'), {code: 'full'});
  assert.equal(desk.read(move.key).slot, 'grove-b');
  assert.equal(desk.read(move.key).revision, 0);
  assert.equal(desk.history(move.key).length, 1);
  task.send('cancel', {key: rival.key, revision: 0});
  const next = task.send('move', request, 'retry-original-slot').ticket;
  assert.equal(next.slot, 'grove-c');
  assert.equal(next.revision, 1);
  assert.equal(next.key, move.key);
  assert.equal(task.book('grove-b').state, 'booked');
  assert.deepEqual(desk.history(move.key).map(item => [item.kind, item.slot, item.from]), [
    ['book', 'grove-b', undefined], ['move', 'grove-c', 'grove-b'],
  ]);
});

test('cross-location suggestions prioritize the preferred station and reveal only future options', t => {
  const desk = local(t);
  const ops = operations(desk);
  const request = {role: 'parcel', site: 'river', start: 470, end: 580};
  const result = desk.alternatives(request);
  assert.deepEqual(result.result.map(item => [item.site.id, item.first.id, item.more]),
    [['river', 'river-b', 0], ['grove', 'grove-b', 2], ['hall', 'hall-a', 2]]);
  assert.ok(result.result.every(item => Object.keys(item.first).length === 3));
  assert.equal(result.reasons.role, 1);
  ops.book('grove-b');
  const updated = desk.alternatives({...request, site: 'grove'});
  assert.equal(updated.result[0].first.id, 'grove-c');
  assert.equal(updated.reasons.full, 1);
  ops.advance(540);
  const last = desk.alternatives(request);
  assert.equal(last.result.length, 0);
  assert.ok(last.reasons.closed >= 1);
  assert.throws(() => desk.alternatives({...request, site: 'invalid'}), {code: 'missing_station'});
  assert.throws(() => desk.alternatives({...request, end: 400}), {code: 'invalid_window'});
});

test('earliest and latest arrival boundaries distinguish an expiration from a real queue position', t => {
  const desk = local(t);
  const task = operations(desk);
  const first = task.book('grove-b');
  const later = task.book('hall-a');
  task.advance(469);
  assert.deepEqual(desk.arrival(first.key).arrival, {allowed: false, now: 469, number: null,
    opens: 470, until: 510, state: 'booked', openCount: 1, suspended: false, priorityWaiting: 0});
  assert.throws(() => task.stage('arrive', first), error => error.code === 'too_early' && error.details.opens === 470);
  task.advance(470);
  assert.equal(desk.arrival(first.key).arrival.allowed, true);
  assert.throws(() => task.stage('arrive', first, 'hall'), {code: 'wrong_station'});
  const arrived = task.stage('arrive', first);
  assert.equal(arrived.number, 1);
  assert.equal(desk.arrival(first.key).arrival.ahead, 0);
  task.advance(511);
  assert.equal(desk.read(later.key).state, 'expired');
  assert.throws(() => task.stage('arrive', later), {code: 'expired'});
  assert.equal(desk.read(first.key).state, 'queued');
  assert.equal(desk.door('hall').waiting.length, 0);
  assert.equal(desk.door('grove').waiting.length, 1);
  assert.throws(() => task.send('cancel', {key: later.key, revision: 0}), {code: 'expired'});
});

test('server orders arrivals by on-site receipt, not reservation order or last caller', t => {
  const desk = local(t);
  const task = operations(desk);
  const earlyBooking = task.book('grove-c');
  const secondBooking = task.book('grove-c');
  task.advance(503);
  const firstArrival = task.stage('arrive', secondBooking);
  const lastArrival = task.stage('arrive', earlyBooking);
  assert.equal(firstArrival.number, 1);
  assert.equal(lastArrival.number, 2);
  assert.equal(desk.arrival(lastArrival.key).arrival.ahead, 1);
  assert.throws(() => task.stage('call', lastArrival), {code: 'queue_order'});
  const firstCalled = task.stage('call', firstArrival);
  assert.equal(desk.arrival(lastArrival.key).arrival.ahead, 1);
  task.send('halt', {station: 'grove', key: firstCalled.key, revision: firstCalled.revision, desk: 1});
  assert.equal(desk.read(firstCalled.key).state, 'queued');
  assert.equal(desk.read(firstCalled.key).interrupted, true);
  assert.throws(() => task.stage('call', lastArrival), {code: 'queue_order'});
  const parked = desk.read(firstCalled.key);
  const resumed = task.stage('call', parked);
  assert.equal(resumed.state, 'called');
  assert.equal(resumed.desk, 1);
  task.stage('finish', resumed, resumed.place.id, {desk: 1});
  const served = desk.read(resumed.key);
  assert.throws(() => task.stage('finish', served, served.place.id, {desk: 1}), {code: 'bad_stage'});
  assert.throws(() => task.stage('finish', lastArrival), {code: 'bad_stage'});
  assert.equal(desk.arrival(lastArrival.key).arrival.ahead, 0);
  const last = task.stage('call', lastArrival);
  assert.equal(last.state, 'called');
  assert.equal(desk.door('grove').active.length, 1);
  assert.deepEqual(desk.door('grove').done.map(row => row.number), [1]);
});

test('the appointment code and exact receipt continue to work after restart and operation replay', async t => {
  const file = join(await temp(t), 'scheduling.sqlite');
  const original = visits(file);
  let created;
  let arrived;
  try {
    created = original.submit('book', 'persistent-ticket', {role: 'parcel', slot: 'grove-b'});
    original.submit('advance', 'set-clock-before', {minute: 479});
    arrived = original.submit('arrive', 'original-arrival',
      {key: created.ticket.key, revision: 0, station: 'grove'});
    assert.equal(arrived.ticket.number, 1);
  } finally {
    original.close();
  }
  const reopened = local(t, file);
  const task = operations(reopened);
  const read = reopened.read(created.ticket.key);
  assert.equal(read.now, 479);
  assert.equal(read.state, 'queued');
  const handled = task.stage('call', read);
  assert.equal(handled.state, 'called');
  const replay = reopened.submit('arrive', 'original-arrival',
    {station: 'grove', revision: 0, key: read.key});
  assert.deepEqual(replay, {...arrived, reused: true});
  assert.throws(() => reopened.submit('arrive', 'original-arrival',
    {station: 'hall', revision: 0, key: read.key}), {code: 'different_request'});
  assert.equal(reopened.read(read.key).state, 'called');
});

test('a shifted seat retains transfer history in both reports and exposes current handles only at desk', t => {
  const desk = local(t);
  const task = operations(desk);
  const first = task.book('grove-b');
  const moved = task.send('move', {key: first.key, slot: 'hall-b', revision: 0}).ticket;
  task.advance(502);
  const arrived = task.stage('arrive', moved);
  const deskCount = desk.door('hall');
  assert.equal(deskCount.waiting[0].key, moved.key);
  assert.deepEqual(desk.door('grove').waiting, []);
  const outbound = desk.brief('grove', 'grove-b', 420, 502);
  assert.deepEqual(outbound.events.map(event => event.kind), ['book', 'moveOut']);
  const inbound = desk.brief('hall', 'hall-b', 420, 502);
  assert.deepEqual(inbound.events.map(event => event.kind), ['move', 'arrive']);
  assert.ok(inbound.events.every(event => !Object.hasOwn(event, 'key')));
  const history = desk.history(moved.key);
  assert.equal(history.at(-1).number, arrived.number);
  assert.equal(desk.register('grove').slots.find(item => item.id === 'grove-b').booked, 0);
  assert.equal(desk.register('hall').slots.find(item => item.id === 'hall-b').queued, 1);
  assert.throws(() => desk.brief('grove', 'hall-b', 420, 502), {code: 'wrong_station'});
});

test('finished staff counts and active obligations survive the clock going past the scheduled slots', t => {
  const desk = local(t);
  const task = operations(desk);
  const wait = task.book('grove-b');
  const gone = task.book('grove-c');
  const served = task.book('grove-c', 'driver');
  task.advance(505);
  const checked = task.stage('arrive', served);
  const call = task.stage('call', checked);
  task.stage('finish', call, call.place.id, {desk: 1});
  task.advance(541);
  const report = desk.register('grove');
  const lateB = report.slots.find(row => row.id === 'grove-b');
  const lateC = report.slots.find(row => row.id === 'grove-c');
  assert.equal(desk.read(wait.key).state, 'expired');
  assert.equal(desk.read(gone.key).state, 'expired');
  assert.equal(lateB.expired, 1);
  assert.equal(lateC.expired, 1);
  assert.equal(lateC.served, 1);
  assert.equal(lateB.available, 0);
  assert.equal(lateC.available, 0);
  assert.equal(lateC.isOpen, false);
  assert.deepEqual(desk.door('grove').done.map(row => row.number), [1]);
  const onlyArrivalActions = desk.brief('grove', 'grove-c', 505, 505);
  assert.deepEqual(onlyArrivalActions.events.map(event => event.kind), ['arrive', 'call', 'finish']);
  assert.equal(onlyArrivalActions.tally.find(record => record.kind === 'finish').count, 1);
});

test('an existing receipt is independent of a later change, even after the target slot closes', t => {
  const desk = local(t);
  const task = operations(desk);
  const earlier = task.book('hall-a');
  const moved = {key: earlier.key, slot: 'hall-b', revision: 0};
  const result = task.send('move', moved, 'retained-move-identifier');
  task.advance(550);
  assert.equal(desk.read(earlier.key).state, 'expired');
  assert.deepEqual(task.send('move', moved, 'retained-move-identifier'), {...result, reused: true});
  assert.equal(result.ticket.state, 'booked');
  assert.throws(() => task.send('move', {...moved, revision: 1}), {code: 'expired'});
  assert.throws(() => task.send('cancel', moved, 'retained-move-identifier'), {code: 'different_request'});
  assert.equal(desk.history(earlier.key).length, 2);
  const report = desk.brief('hall', 'hall-b', null, null);
  assert.equal(report.events[0].kind, 'move');
  assert.equal(report.events[0].at, 420);
});

test('each site starts with window 1 open and window 2 paused, and board exposes the status', t => {
  const desk = local(t);
  for (const site of ['grove', 'river', 'hall']) {
    const view = desk.door(site);
    assert.deepEqual(view.windows.map(window => [window.id, window.open]), [[1, true], [2, false]]);
    assert.equal(view.suspended, false);
    assert.equal(view.openCount, 1);
  }
  const board = desk.board();
  assert.deepEqual(board.sites.map(site => [site.suspended, site.openCount]),
    [[false, 1], [false, 1], [false, 1]]);
  assert.throws(() => desk.submit('window', 'bad-desk-input', {station: 'grove', desk: 3, open: true}),
    {code: 'invalid_desk'});
  assert.throws(() => desk.submit('window', 'repeat-open', {station: 'grove', desk: 1, open: true}),
    {code: 'unchanged_desk'});
});

test('two open windows serve two different numbers in parallel and finish only the named desk', t => {
  const desk = local(t);
  const task = operations(desk);
  const one = task.book('grove-c');
  const two = task.book('grove-c');
  task.advance(503);
  const first = task.stage('arrive', one);
  const second = task.stage('arrive', two);
  assert.deepEqual([first.number, second.number], [1, 2]);
  desk.submit('window', 'open-desk-2', {station: 'grove', desk: 2, open: true});
  const called1 = task.stage('call', first);
  assert.equal(called1.desk, 1);
  const called2 = task.stage('call', second);
  assert.equal(called2.desk, 2);
  const view = desk.door('grove');
  assert.deepEqual(view.active.map(row => [row.number, row.desk]), [[1, 1], [2, 2]]);
  assert.throws(() => task.stage('finish', called1, 'grove', {desk: 2}), {code: 'wrong_desk'});
  task.stage('finish', called1, 'grove', {desk: 1});
  assert.equal(desk.door('grove').windows.find(window => window.id === 1).number, null);
  assert.equal(desk.door('grove').windows.find(window => window.id === 2).number, 2);
  assert.deepEqual(desk.door('grove').done.map(row => row.number), [1]);
});

test('halting a busy window parks the number in the priority queue and it is recalled first by either window', t => {
  const desk = local(t);
  const task = operations(desk);
  const a = task.book('grove-d');
  const b = task.book('grove-d');
  const c = task.book('grove-d');
  task.advance(532);
  const n1 = task.stage('arrive', a);
  const n2 = task.stage('arrive', b);
  const n3 = task.stage('arrive', c);
  desk.submit('window', 'open-desk-2', {station: 'grove', desk: 2, open: true});
  const busy1 = task.stage('call', n1);
  const busy2 = task.stage('call', n2);
  task.send('halt', {station: 'grove', key: busy1.key, revision: busy1.revision, desk: 1}, 'halt-desk-1');
  const view = desk.door('grove');
  assert.equal(view.suspended, false);
  assert.equal(view.windows.find(window => window.id === 1).open, false);
  assert.deepEqual(view.priority.map(row => row.number), [1]);
  assert.deepEqual(view.waiting.map(row => row.number), [3]);
  assert.equal(desk.read(n1.key).interrupted, true);
  assert.equal(desk.read(n1.key).number, 1);
  assert.throws(() => task.stage('call', n3), {code: 'queue_order'});
  const recalled = task.stage('call', desk.read(n1.key));
  assert.equal(recalled.desk, 1);
  assert.equal(recalled.number, 1);
  assert.equal(desk.door('grove').windows.find(window => window.id === 1).open, true);
  assert.equal(desk.read(n1.key).interrupted, false);
  task.stage('finish', recalled, 'grove', {desk: 1});
  const nextCall = task.stage('call', n3);
  assert.equal(nextCall.number, 3);
  assert.equal(nextCall.desk, 1);
  const brief = desk.brief('grove', 'grove-d', 532, 532);
  const halts = brief.events.filter(event => event.kind === 'halt');
  assert.equal(halts.length, 1);
  assert.deepEqual(halts[0].number, 1);
  assert.equal(halts[0].desk, 1);
  assert.equal(brief.events.filter(event => event.kind === 'finish').length, 1);
});

test('a whole-site suspension flags every surface, ranks the site last, and still permits check-in', t => {
  const desk = local(t);
  const task = operations(desk);
  const localTicket = task.book('grove-c');
  task.advance(503);
  const checked = task.stage('arrive', localTicket);
  desk.submit('window', 'pause-desk-1', {station: 'grove', desk: 1, open: false});
  const view = desk.door('grove');
  assert.equal(view.suspended, true);
  assert.equal(view.openCount, 0);
  assert.equal(desk.board().sites.find(site => site.id === 'grove').suspended, true);
  const request = {role: 'parcel', site: 'grove', start: 470, end: 580};
  const alternatives = desk.alternatives(request);
  assert.equal(alternatives.result.at(-1).site.id, 'grove');
  assert.equal(alternatives.result.at(-1).suspended, true);
  assert.ok(alternatives.result.slice(0, -1).every(row => row.suspended === false));
  const lateBooking = task.book('grove-c');
  const lateArrival = task.stage('arrive', lateBooking);
  assert.equal(lateArrival.number, checked.number + 1);
  const arrival = desk.arrival(checked.key).arrival;
  assert.equal(arrival.suspended, true);
  assert.equal(arrival.openCount, 0);
});

test('rescue rebook during full suspension leaves the on-site queue and reopens normal rules afterwards', t => {
  const desk = local(t);
  const task = operations(desk);
  const grove = task.book('grove-c');
  const hall = task.book('hall-b');
  task.advance(503);
  const waiting = task.stage('arrive', grove);
  const hallTicket = task.stage('arrive', hall);
  desk.submit('window', 'pause-grove-1', {station: 'grove', desk: 1, open: false});
  assert.throws(() => task.send('move', {key: waiting.key, slot: 'hall-c', revision: waiting.revision}),
    {code: 'already_arrived'});
  assert.throws(() => task.send('rescue', {key: waiting.key, slot: 'grove-d', revision: waiting.revision}),
    {code: 'same_station'});
  const rescued = task.send('rescue',
    {key: waiting.key, slot: 'hall-c', revision: waiting.revision}, 'rescue-to-hall').ticket;
  assert.equal(rescued.slot, 'hall-c');
  assert.equal(rescued.state, 'booked');
  assert.equal(rescued.number, null);
  assert.equal(rescued.interrupted, false);
  assert.deepEqual(desk.door('grove').waiting.map(row => row.key), []);
  assert.deepEqual(desk.door('grove').priority.map(row => row.key), []);
  const newer = task.stage('arrive', task.book('grove-c'));
  assert.notEqual(newer.number, waiting.number);
  const history = desk.history(rescued.key);
  assert.deepEqual(history.at(-2).kind, 'rescue');
  assert.equal(history.at(-2).number, waiting.number);
  assert.equal(history.at(-1).kind, 'moveOut');
  assert.throws(() => task.send('rescue', {key: hallTicket.key, slot: 'hall-c', revision: hallTicket.revision}),
    {code: 'desk_open'});
  assert.throws(() => task.send('rescue', {key: desk.read(rescued.key).key, slot: 'hall-d',
    revision: rescued.revision}), {code: 'not_waiting'});
  desk.submit('window', 'resume-grove-1', {station: 'grove', desk: 1, open: true});
  assert.throws(() => task.send('rescue', {key: newer.key, slot: 'hall-d',
    revision: newer.revision}), {code: 'desk_open'});
});

test('a rescued ticket cannot target another suspended site and number watermarks survive restart', async t => {
  const file = join(await temp(t), 'desk.sqlite');
  const first = visits(file);
  const task = operations(first);
  const held = task.book('grove-c');
  task.advance(503);
  const arrived = task.stage('arrive', held);
  first.submit('window', 'pause-grove-1', {station: 'grove', desk: 1, open: false});
  first.submit('window', 'pause-river-1', {station: 'river', desk: 1, open: false});
  assert.throws(() => first.submit('rescue', 'rescue-to-river',
    {key: arrived.key, slot: 'river-b', revision: arrived.revision}), {code: 'target_closed'});
  first.close();
  const reopened = local(t, file);
  assert.equal(reopened.door('grove').suspended, true);
  assert.equal(reopened.door('river').suspended, true);
  const second = reopened.submit('book', 'restart-book-grove-d', {role: 'parcel', slot: 'grove-d'}).ticket;
  reopened.submit('advance', 'restart-clock', {minute: 532});
  const reArrived = reopened.submit('arrive', 'restart-arrive',
    {key: second.key, revision: second.revision, station: 'grove'}).ticket;
  assert.equal(reArrived.number, arrived.number + 1);
});
