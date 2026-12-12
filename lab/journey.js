import assert from 'node:assert/strict';
import {compareOffers} from './competition.js';

const marked = (page, key, value) => page.locator('[data-' + key + (value ? '="' + value + '"' : '') + ']');

async function tap(page, key, value) {
  await marked(page, key, value).click();
}

async function result(page, command, target, status = 201) {
  const wait = page.waitForResponse(reply => reply.url().endsWith('/api/actions/' + command));
  await target.click();
  const response = await wait;
  assert.equal(response.status(), status, await response.text());
  const body = await response.json();
  const pattern = status < 300 ? /办理已确认|原办理结果/u : /已满|更新|过期/u;
  await page.getByRole('status').filter({hasText: pattern}).waitFor();
  return body;
}

async function retrieve(page, id) {
  await page.getByRole('button', {name: '找回预约卡'}).click();
  await page.getByLabel('到场代码').fill(id);
  await page.getByRole('button', {name: '查找预约'}).click();
  await marked(page, 'code', id).waitFor();
}

async function move(page, reserved) {
  await tap(page, 'move');
  assert.equal(await marked(page, 'slot', 'grove-b').isDisabled(), true);
  const receipt = await result(page, 'move', marked(page, 'slot', 'grove-c'));
  assert.equal(receipt.ticket.key, reserved.key);
  assert.equal(receipt.ticket.revision, 1);
  assert.equal(receipt.ticket.slot, 'grove-c');
  return receipt.ticket;
}

async function advance(page) {
  await page.getByRole('button', {name: '现场工作台'}).click();
  await marked(page, 'desk', 'grove').waitFor();
  await page.getByLabel('推进演示时钟').fill('08:22');
  const response = await result(page, 'advance', marked(page, 'clock'));
  assert.equal(response.now, 502);
}

async function lostArrival(page) {
  let first;
  await page.route('**/api/actions/arrive', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    first = await response.json();
    await route.abort('failed');
  }, {times: 1});
  await tap(page, 'arrive');
  const resume = page.getByRole('button', {name: '确认刚才的操作'});
  await resume.waitFor();
  const restored = await result(page, 'arrive', resume, 200);
  assert.deepEqual(restored, {...first, reused: true});
  return restored.ticket;
}

async function downloadReport(page) {
  const trigger = page.waitForEvent('download');
  await page.getByRole('link', {name: '下载本班小结'}).click();
  const file = await trigger;
  const input = await file.createReadStream();
  const parts = [];
  for await (const piece of input) parts.push(piece);
  assert.equal(file.suggestedFilename(), 'grove-c.txt');
  return Buffer.concat(parts).toString('utf8');
}

async function takeOther(client, origin) {
  const response = await client.post(origin + '/api/actions/book', {
    headers: {'x-operation': 'competing-worker'},
    data: {role: 'parcel', slot: 'grove-c'},
  });
  assert.equal(response.status(), 201);
  return (await response.json()).ticket;
}

async function bookSlot(client, origin, id, slot) {
  const response = await client.post(origin + '/api/actions/book', {
    headers: {'x-operation': id}, data: {role: 'parcel', slot},
  });
  assert.equal(response.status(), 201, await response.text());
  return (await response.json()).ticket;
}

async function rescueToHall(page, origin, waitingKey) {
  await retrieve(page, waitingKey);
  await marked(page, 'rescue-note').waitFor();
  await tap(page, 'rescue');
  await page.getByLabel('选择其他服务点').selectOption('hall');
  await page.locator('[data-slot="hall-c"]:enabled').waitFor();
  const receipt = await result(page, 'rescue', marked(page, 'slot', 'hall-c'));
  assert.equal(receipt.ticket.slot, 'hall-c');
  assert.equal(receipt.ticket.state, 'booked');
  assert.equal(receipt.ticket.number, null);
}

export async function walk(page, monitor, origin) {
  await page.goto(origin, {waitUntil: 'load'});
  await marked(page, 'site', 'grove').waitFor();
  const initial = await monitor.metrics();
  assert.ok(!monitor.rows().some(row => row.path.startsWith('/api/desk/') || row.path.startsWith('/api/report/')));
  const competition = await compareOffers(page, origin, monitor);
  monitor.boundary('choice');
  await tap(page, 'site', 'grove');
  await marked(page, 'calendar', 'grove').waitFor();
  const role = page.getByLabel('岗位');
  await role.selectOption('driver');
  await tap(page, 'filter');
  await page.getByText('与岗位不匹配').first().waitFor();
  assert.equal(await marked(page, 'slot', 'grove-b').isDisabled(), true);
  await role.selectOption('parcel');
  await tap(page, 'filter');
  await marked(page, 'slot', 'grove-b').waitFor();

  monitor.boundary('booking');
  const reserved = (await result(page, 'book', marked(page, 'slot', 'grove-b'))).ticket;
  assert.equal(reserved.state, 'booked');
  assert.equal(await marked(page, 'arrive').isDisabled(), true);
  monitor.boundary('move');
  const moved = await move(page, reserved);
  const other = await takeOther(page.request, origin);
  assert.notEqual(other.key, moved.key);

  monitor.boundary('shift');
  await advance(page);
  await retrieve(page, moved.key);
  const first = await lostArrival(page);
  assert.equal(first.number, 1);
  await page.getByRole('button', {name: '现场工作台'}).click();
  await tap(page, 'assist');
  await page.getByLabel('到场代码').fill(other.key);
  await page.getByRole('button', {name: '核对票证'}).click();
  const second = (await result(page, 'arrive', marked(page, 'assist-arrive'))).ticket;
  assert.equal(second.number, 2);
  const thirdBooking = await bookSlot(page.request, origin, 'book-grove-d', 'grove-d');

  monitor.boundary('queue');
  await page.getByRole('button', {name: '现场工作台'}).click();
  await marked(page, 'desk', 'grove').waitFor();
  assert.equal(await marked(page, 'call', '1').isEnabled(), true);
  const waitingCall = marked(page, 'call', '2');
  await waitingCall.waitFor();
  assert.equal(await waitingCall.isDisabled(), true);
  assert.equal(await marked(page, 'resume', '2').isEnabled(), true);
  await result(page, 'window', marked(page, 'resume', '2'));
  await marked(page, 'window-state', '2').getByText('开启 · 空闲').waitFor();
  const activePanel = page.locator('[data-queue="active"]');
  await result(page, 'call', page.locator('[data-queue="waiting"] [data-call="1"]'));
  await activePanel.locator('[data-finish="1"]').waitFor();
  await result(page, 'call', page.locator('[data-queue="waiting"] [data-call="2"]'));
  await activePanel.locator('[data-finish="2"]').waitFor();
  assert.equal(await activePanel.locator('[data-finish]').count(), 2);
  await result(page, 'finish', activePanel.locator('[data-finish="2"]'));
  await marked(page, 'window-state', '2').getByText('开启 · 空闲').waitFor();
  await result(page, 'halt', activePanel.locator('[data-halt="1"]'));
  await marked(page, 'window-state', '1').getByText('暂停').waitFor();
  const priorityRow = page.locator('[data-queue="priority"]');
  await priorityRow.getByText('排队号 1').waitFor();
  assert.equal(await page.locator('[data-queue="waiting"] [data-call]').count(), 0);
  await result(page, 'call', priorityRow.locator('[data-call="1"]'));
  await marked(page, 'window-state', '1').getByText('办理中').waitFor();
  await result(page, 'finish', activePanel.locator('[data-finish="1"]'));
  await marked(page, 'window-state', '1').getByText('开启 · 空闲').waitFor();
  await page.getByLabel('推进演示时钟').fill('08:52');
  await result(page, 'advance', marked(page, 'clock'));
  await marked(page, 'desk', 'grove').waitFor();
  await tap(page, 'assist');
  await page.getByLabel('到场代码').fill(thirdBooking.key);
  await page.getByRole('button', {name: '核对票证'}).click();
  const third = (await result(page, 'arrive', marked(page, 'assist-arrive'))).ticket;
  assert.equal(third.number, 3);
  await page.getByRole('button', {name: '现场工作台'}).click();
  await marked(page, 'desk', 'grove').waitFor();
  await result(page, 'window', marked(page, 'pause', '1'));
  await result(page, 'window', marked(page, 'pause', '2'));
  await marked(page, 'suspended', 'grove').waitFor();

  monitor.boundary('rescue');
  await page.getByRole('button', {name: '跨站找时间'}).click();
  await page.getByLabel('最早可到').fill('08:00');
  await page.getByLabel('最迟离开').fill('10:00');
  await page.getByLabel('优先服务点').selectOption('grove');
  await page.locator('[data-alternatives]').click();
  await marked(page, 'suspended', 'grove').waitFor();
  const order = await page.locator('[data-suspended]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-suspended')));
  assert.deepEqual(order, ['grove']);
  const titles = await page.locator('[data-alternative-title]').allTextContents();
  assert.ok(titles.findIndex(text => text.includes('白沙服务点')) < titles.findIndex(text => text.includes('榆桥园区')));
  await rescueToHall(page, origin, third.key);
  const rescueNote = page.locator('[data-rescue-note]');
  assert.equal(await rescueNote.count(), 0);
  assert.equal(await marked(page, 'queue-number', '0').textContent(), '签到后生成排队号');
  assert.equal(await marked(page, 'stage', 'booked').count(), 1);

  monitor.boundary('summary');
  await page.getByRole('button', {name: '现场工作台'}).click();
  await marked(page, 'suspended', 'grove').waitFor();
  await result(page, 'window', marked(page, 'resume', '1'));
  await result(page, 'window', marked(page, 'resume', '2'));
  assert.equal(await page.locator('[data-suspended]').count(), 0);
  await tap(page, 'report');
  await tap(page, 'report-slot', 'grove-c');
  const output = await downloadReport(page);
  assert.match(output, /改签转入 1/u);
  assert.match(output, /中止转交 1/u);
  assert.match(output, /1 号台/u);
  assert.match(output, /2 号台/u);
  assert.match(output, /办结 2/u);
  const groveD = await (await page.request.get(origin + '/api/report/grove/grove-d.txt')).text();
  assert.match(groveD, /改签转出 1/u);
  assert.match(groveD, /3 号/u);
  const hallC = await (await page.request.get(origin + '/api/report/hall/hall-c.txt')).text();
  assert.match(hallC, /脱困改签 1/u);
  assert.match(hallC, /3 号/u);
  const servedTickets = await page.request.get(origin + '/api/desk/grove').then(r => r.json());
  assert.deepEqual(servedTickets.done.map(row => row.number), [1, 2]);
  assert.equal(new Set(servedTickets.done.map(row => row.key)).size, 2);

  monitor.boundary('history');
  await retrieve(page, third.key);
  await tap(page, 'history', third.key);
  await marked(page, 'history-event', 'rescue').waitFor();
  const actions = await page.locator('[data-history-event]').allTextContents();
  const hallCheck = await page.request.get(origin + '/api/desk/hall');
  const hallQueue = await hallCheck.json();
  assert.deepEqual(hallQueue.done.map(row => row.number), []);
  assert.equal(hallQueue.suspended, false);
  return {initial, end: await monitor.metrics(), requests: monitor.rows(),
    result: {competition, actions, first: first.number, second: second.number,
      served: hallQueue.done.length, summary: output}};
}
