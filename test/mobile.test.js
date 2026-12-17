'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createApp } = require('../server/index');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-mobile-'));
  const app = createApp({ dataDir: path.join(dir, 'data'), backupDir: path.join(dir, 'backups') });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise((r) => app.server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, data: await res.json() };
  };
  const login = await call('POST', '/api/login', { pin: '1234' });
  const admin = { 'X-Admin-Token': login.data.token };
  await call('POST', '/api/devices/secret', { secret: 'restaurant shared phrase' }, admin);
  const registered = await call('POST', '/api/devices/register', { secret: 'restaurant shared phrase', name: 'Phone 1' });
  const device = { 'X-Device-Token': registered.data.token };
  let serial = 0;
  const mutate = (method, url, body, id = `request-${++serial}`, headers = device) => call(method, url, body, { ...headers, 'X-Request-ID': id });
  const tableId = (await call('GET', '/api/floor')).data[0].tables[0].id;
  return { app, call, admin, device, mutate, tableId, token: registered.data.token };
}

test('named devices: secret hashing, uniqueness, limited permissions, rename and revocation', async (t) => {
  const { app, call, admin, device, token } = await setup(t);
  assert.equal((await call('POST', '/api/devices/register', { secret: 'wrong', name: 'Phone 2' })).status, 401);
  assert.equal((await call('POST', '/api/devices/register', { secret: 'restaurant shared phrase', name: 'phone 1' })).status, 409);
  assert.equal((await call('GET', '/api/mobile/bootstrap', undefined, device)).data.device.name, 'Phone 1');
  const settings = (await call('GET', '/api/settings')).data;
  assert.equal(settings.deviceSecret, undefined);
  assert.equal(settings.adminPin, undefined);
  assert.notEqual(app.db.prepare('SELECT token_hash FROM devices').get().token_hash, token);
  for (const [method, url, body] of [['PUT','/api/settings',{}], ['POST','/api/tables/1/settle',{}], ['GET','/api/bills'], ['GET','/api/settings'], ['POST','/api/login',{pin:'1234'}], ['GET','/api/activity']]) {
    assert.equal((await call(method, url, body, { ...device, ...admin })).status, 403, url);
  }
  assert.equal((await call('GET', '/api/floor', undefined, { 'X-Device-Token': 'bad' })).status, 401);
  assert.equal((await call('PUT', '/api/devices/1', { name: 'Patio phone' }, admin)).status, 200);
  assert.equal((await call('GET', '/api/mobile/bootstrap', undefined, device)).data.device.name, 'Patio phone');
  await call('POST', '/api/devices/secret', { secret: 'a new shared phrase' }, admin);
  assert.equal((await call('GET', '/api/mobile/bootstrap', undefined, device)).status, 200);
  await call('DELETE', '/api/devices/1', {}, admin);
  assert.equal((await call('GET', '/api/mobile/bootstrap', undefined, device)).status, 401);
});

test('mobile mutations are idempotent, conflict checked, audited and immutable after payment', async (t) => {
  const { app, call, admin, device, mutate, tableId } = await setup(t);
  const url = `/api/tables/${tableId}/items`;
  const body = { code: '101', qty: 2, orderId: null, revision: 0 };
  assert.equal((await call('POST', url, body, device)).status, 400);
  const first = await mutate('POST', url, body, 'one');
  assert.equal(first.status, 200);
  assert.equal(first.data.revision, 1);
  assert.deepEqual((await mutate('POST', url, body, 'one')).data, first.data);
  assert.equal((await mutate('POST', url, { ...body, qty: 3 }, 'one')).status, 409);
  assert.equal((await mutate('POST', url, body)).status, 409);
  let o = first.data;
  const lineUrl = `/api/order-items/${o.items[0].id}`;
  const reduced = await mutate('PATCH', lineUrl, { qty: 1, orderId: o.id, revision: o.revision, reason: 'Guest changed mind' });
  assert.equal(reduced.status, 200); o = reduced.data;
  const stale = await mutate('PATCH', lineUrl, { qty: 3, orderId: o.id, revision: 1 });
  assert.equal(stale.status, 409);
  const activity = (await call('GET', `/api/activity?orderId=${o.id}`, undefined, admin)).data;
  assert.equal(activity.length, 2);
  assert.equal(activity[0].actor, 'Phone 1');
  assert.equal(activity[0].before.items[0].qty, 2);
  assert.equal(activity[0].after.items[0].qty, 1);
  assert.equal(activity[0].reason, 'Guest changed mind');
  const paid = await call('POST', `/api/tables/${tableId}/settle`, { paymentMode: 'Cash' });
  assert.equal(paid.status, 200);
  const before = app.db.prepare('SELECT * FROM orders WHERE id=?').get(o.id);
  assert.equal((await mutate('PATCH', lineUrl, { qty: 5, orderId: o.id, revision: o.revision })).status, 409);
  assert.equal((await call('PATCH', lineUrl, { qty: 5 })).status, 409);
  assert.equal((await mutate('POST', url, { code: '101', qty: 1, orderId: o.id, revision: o.revision })).status, 409);
  assert.deepEqual(app.db.prepare('SELECT * FROM orders WHERE id=?').get(o.id), before);
  // A lost success response can still be recovered after settlement.
  assert.deepEqual((await mutate('POST', url, body, 'one')).data, first.data);
});

test('KOT prints only deltas, cancellation corrections and controlled reprints', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 3, orderId: null, revision: 0 })).data;
  assert.equal((await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).status, 409);
  const buffers = [];
  const fake = net.createServer((s) => { const chunks = []; s.on('data', (d) => chunks.push(d)); s.on('end', () => buffers.push(Buffer.concat(chunks).toString('latin1'))); });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => fake.close(r)));
  assert.equal((await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1', kotPrinterPort: fake.address().port }, admin)).status, 200);
  const sent = await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision }, 'send-one');
  assert.equal(sent.status, 200); o = sent.data.order;
  assert.equal(o.revision, 2);
  assert.equal((await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: 1 }, 'send-one')).status, 200);
  await app.drainKitchen();
  assert.match(buffers[0], /ADD 3 x Veg Soup/);
  let jobs = (await call('GET', '/api/kot/jobs', undefined, admin)).data;
  assert.equal(jobs.length, 1); assert.equal(jobs[0].status, 'sent');
  const noChanges = await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  assert.equal(noChanges.data.jobId, null); o = noChanges.data.order;
  o = (await mutate('PATCH', `/api/order-items/${o.items[0].id}`, { qty: 1, reason: 'Guest cancelled two', orderId: o.id, revision: o.revision })).data;
  const correction = await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  assert.ok(correction.data.jobId);
  await app.drainKitchen();
  assert.match(buffers[1], /CANCEL 2 x Veg Soup/);
  await call('POST', `/api/tables/${tableId}/cancel`, { pin: '1234' });
  await app.drainKitchen();
  assert.match(buffers[2], /CANCEL 1 x Veg Soup/);
  assert.equal((await call('POST', '/api/kot/jobs/1/retry', {}, admin)).status, 400);
  assert.equal((await call('POST', '/api/kot/jobs/1/retry', { confirmed: true }, admin)).status, 200);
  await app.drainKitchen();
  assert.match(buffers[3], /KOT REPRINT/);
});

test('connection failures retry in order and interrupted printing becomes uncertain after restart', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  const unused = net.createServer();
  await new Promise((r) => unused.listen(0, '127.0.0.1', r));
  const port = unused.address().port;
  await new Promise((r) => unused.close(r));
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1', kotPrinterPort: port }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 })).data;
  o = (await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).data.order;
  await app.drainKitchen();
  let jobs = (await call('GET', '/api/kot/jobs', undefined, admin)).data;
  assert.equal(jobs[0].status, 'retrying'); assert.match(jobs[0].error, /Printer/);
  assert.equal(jobs[0].error_details.phase, 'connect');
  assert.equal(jobs[0].error_details.mayHavePrinted, false);
  assert.ok(jobs[0].next_attempt_at > Date.now());
  o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '102', qty: 1, orderId: o.id, revision: o.revision })).data;
  await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  await app.drainKitchen();
  jobs = (await call('GET', '/api/kot/jobs', undefined, admin)).data;
  assert.equal(jobs[0].status, 'pending'); assert.equal(jobs[1].attempts, 1);
  // Simulate a crash after the spooler claimed the first ticket.
  app.db.prepare("UPDATE kot_jobs SET status='printing' WHERE id=1").run();
  const file = app.db.prepare('PRAGMA database_list').get().file;
  const reopened = createApp({ dataDir: path.dirname(file), backupDir: path.join(path.dirname(file), 'backups') });
  assert.equal(reopened.db.prepare('SELECT status FROM kot_jobs WHERE id=1').get().status, 'uncertain');
  reopened.server.emit('close');
});

test('clearing an emptied order preserves history and queues kitchen cancellations', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1', kotPrinterPort: 9100 }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 2, orderId: null, revision: 0 })).data;
  o = (await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).data.order;
  const line = o.items[0].id;
  const removeBody = { orderId: o.id, revision: o.revision, reason: 'Guests left' };
  const removed = await mutate('DELETE', `/api/order-items/${line}`, removeBody, 'remove-once');
  assert.equal(removed.status, 200);
  assert.deepEqual((await mutate('DELETE', `/api/order-items/${line}`, removeBody, 'remove-once')).data, removed.data);
  const clear = await call('POST', `/api/tables/${tableId}/busy`, { busy: false });
  assert.equal(clear.status, 200);
  assert.equal(app.db.prepare('SELECT status FROM orders WHERE id=?').get(o.id).status, 'cancelled');
  const jobs = (await call('GET', '/api/kot/jobs', undefined, admin)).data;
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].ticket.changes[0].delta, -2);
  const activity = (await call('GET', `/api/activity?orderId=${o.id}`, undefined, admin)).data;
  assert.ok(activity.some((r) => r.action === 'Table cleared'));
});

test('settlement requires pending kitchen changes to be sent; cross-origin writes are rejected', async (t) => {
  const { call, admin, mutate, tableId } = await setup(t);
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1' }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 })).data;
  assert.equal((await call('POST', `/api/tables/${tableId}/settle`, {})).status, 409);
  await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  assert.equal((await call('POST', `/api/tables/${tableId}/settle`, {})).status, 200);
  assert.equal((await call('POST', '/api/login', { pin: '1234' }, { Origin: 'http://unrelated.example' })).status, 403);
});

test('ten devices sharing a table cannot silently overwrite concurrent changes', async (t) => {
  const { app, call, device, tableId } = await setup(t);
  const devices = [device];
  for (let i = 2; i <= 10; i++) {
    const r = await call('POST', '/api/devices/register', { name: `Phone ${i}`, secret: 'restaurant shared phrase' });
    assert.equal(r.status, 200);
    devices.push({ 'X-Device-Token': r.data.token });
  }
  const add = (headers, body, id) => call('POST', `/api/tables/${tableId}/items`, body, { ...headers, 'X-Request-ID': id });
  const results = await Promise.all(devices.map((d, i) => add(d, { code: '101', qty: 1, orderId: null, revision: 0 }, `concurrent-${i}`)));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 9);
  for (let i = 0; i < 10; i++) {
    if (results[i].status === 200) continue;
    const o = (await call('GET', `/api/tables/${tableId}/order`, undefined, devices[i])).data.order;
    assert.equal((await add(devices[i], { code: '101', qty: 1, orderId: o.id, revision: o.revision }, `reviewed-${i}`)).status, 200);
  }
  const order = (await call('GET', `/api/tables/${tableId}/order`)).data.order;
  assert.equal(order.items[0].qty, 10);
  assert.equal(order.revision, 10);
  assert.equal(app.db.prepare('SELECT COUNT(DISTINCT device_id) AS n FROM order_activity').get().n, 10);
});

test('moving a sent order informs the kitchen; verified paper output resumes a stalled queue', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1' }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 })).data;
  o = (await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).data.order;
  const floor = (await call('GET', '/api/floor')).data;
  const other = floor[1].tables[0];
  assert.equal((await call('POST', `/api/tables/${tableId}/move`, { toTableId: other.id })).status, 200);
  const jobs = (await call('GET', '/api/kot/jobs', undefined, admin)).data;
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].ticket.movedFrom, 'Main Hall / T1');
  assert.equal(jobs[0].ticket.table, other.name);
  assert.deepEqual(jobs[0].ticket.changes, []);
  app.db.prepare("UPDATE kot_jobs SET status='uncertain' WHERE id=1").run();
  assert.equal((await call('POST', '/api/kot/jobs/1/acknowledge', {}, admin)).status, 400);
  assert.equal((await call('POST', '/api/kot/jobs/1/acknowledge', { confirmed: true }, admin)).status, 200);
  assert.equal(app.db.prepare('SELECT status,attempts FROM kot_jobs WHERE id=1').get().status, 'sent');
  assert.equal(app.db.prepare('SELECT attempts FROM kot_jobs WHERE id=1').get().attempts, 0);
});

test('owner can configure a simple non-empty registration passphrase', async (t) => {
  const { call, admin, device } = await setup(t);
  assert.equal((await call('POST', '/api/devices/secret', { secret: '123' }, device)).status, 403);
  assert.equal((await call('POST', '/api/devices/secret', { secret: '   ' }, admin)).status, 400);
  assert.equal((await call('POST', '/api/devices/secret', { secret: '123' }, admin)).status, 200);
  assert.equal((await call('POST', '/api/devices/register', { secret: '123', name: 'Ravi' })).status, 200);
  assert.equal((await call('POST', '/api/devices/register', { secret: 'restaurant shared phrase', name: 'Sita' })).status, 401);
  assert.equal((await call('GET', '/api/mobile/bootstrap', undefined, device)).status, 200);
});

test('first order taker owns waiter attribution through edits, rename, move, billing and settlement', async (t) => {
  const { call, admin, mutate, tableId } = await setup(t);
  const { buildReceipt } = require('../server/escpos');
  await call('PUT', '/api/devices/1', { name: 'Ravi' }, admin);
  const second = await call('POST', '/api/devices/register', { secret: 'restaurant shared phrase', name: 'Sita' });
  const otherDevice = { 'X-Device-Token': second.data.token };
  const original = await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 }, 'first-order');
  assert.equal(original.status, 200);
  let o = original.data;
  assert.equal(o.waiter, 'Ravi');
  const beforeFloor = (await call('GET', '/api/floor')).data;
  assert.equal(beforeFloor[0].tables.find((x) => x.id === tableId).waiter, 'Ravi');
  // Renaming a registered phone must not rewrite an existing bill's attribution.
  await call('PUT', '/api/devices/1', { name: 'Ravi new phone name' }, admin);
  assert.deepEqual((await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 }, 'first-order')).data, original.data);
  o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '102', qty: 1, orderId: o.id, revision: o.revision, waiter: 'Sita' }, 'second-waiter', otherDevice)).data;
  assert.equal(o.waiter, 'Ravi');
  const to = beforeFloor[1].tables[0].id;
  assert.equal((await call('POST', `/api/tables/${tableId}/move`, { toTableId: to })).status, 200);
  const billed = (await call('POST', `/api/tables/${to}/bill`, {})).data;
  assert.equal(billed.waiter, 'Ravi');
  assert.equal(billed.hall_name, 'AC Hall');
  const settings = (await call('GET', '/api/settings')).data;
  for (const paperWidth of [58, 80]) {
    const slip = buildReceipt(billed, { ...settings, paperWidth }).toString('latin1');
    assert.match(slip, /Hall: AC Hall/);
    assert.match(slip, /Waiter: Ravi/);
  }
  const paid = await call('POST', `/api/tables/${to}/settle`, { paymentMode: 'Cash', waiter: 'Replacement' });
  assert.equal(paid.status, 200);
  assert.equal(paid.data.waiter, 'Ravi');
  assert.equal((await call('GET', `/api/bills/${paid.data.id}`, undefined, admin)).data.waiter, 'Ravi');
  const history = (await call('GET', `/api/activity?orderId=${o.id}`, undefined, admin)).data;
  assert.ok(history.some((r) => r.actor === 'Sita' && r.after.waiter === 'Ravi'));
  // Reusing the freed table starts a fresh waiter assignment.
  const next = await mutate('POST', `/api/tables/${to}/items`, { code: '101', qty: 1, orderId: null, revision: 0 }, 'new-table-order', otherDevice);
  assert.equal(next.data.waiter, 'Sita');
});

test('PC-started orders retain manual waiter entry when no mobile waiter was assigned', async (t) => {
  const { call, mutate, tableId } = await setup(t);
  let o = (await call('POST', `/api/tables/${tableId}/items`, { code: '101' })).data;
  assert.equal(o.waiter, '');
  o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '102', orderId: o.id, revision: o.revision })).data;
  assert.equal(o.waiter, '');
  const paid = await call('POST', `/api/tables/${tableId}/settle`, { paymentMode: 'Cash', waiter: 'Manual waiter' });
  assert.equal(paid.data.waiter, 'Manual waiter');
});

test('reason-free item changes remain audited and only sent items require kitchen corrections', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1' }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 2, orderId: null, revision: 0 })).data;
  const removedId = o.items[0].id;
  o = (await mutate('PATCH', `/api/order-items/${removedId}`, { qty: 1, orderId: o.id, revision: o.revision })).data;
  assert.equal(o.items[0].qty, 1);
  const removeBody = { orderId: o.id, revision: o.revision };
  const removed = await mutate('DELETE', `/api/order-items/${removedId}`, removeBody, 'delete-without-reason');
  assert.equal(removed.status, 200); o = removed.data;
  assert.deepEqual(o.items, []);
  assert.deepEqual((await mutate('DELETE', `/api/order-items/${removedId}`, removeBody, 'delete-without-reason')).data, removed.data);
  let kitchen = (await call('GET', `/api/tables/${tableId}/kot`)).data;
  assert.deepEqual(kitchen.changes, []);
  assert.deepEqual(kitchen.jobs, []);
  const activity = (await call('GET', `/api/activity?orderId=${o.id}`, undefined, admin)).data;
  assert.equal(activity[0].action, 'Item removed');
  assert.equal(activity[0].actor, 'Phone 1');
  assert.equal(activity[0].reason, '');
  assert.equal(activity[0].before.items[0].qty, 1);
  assert.deepEqual(activity[0].after.items, []);
  // A PC removal is also immediate and audited without an explanation.
  o = (await call('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 2 })).data;
  o = (await call('PATCH', `/api/order-items/${o.items[0].id}`, { qty: 0 })).data;
  assert.deepEqual(o.items, []);
  assert.equal(app.db.prepare('SELECT actor FROM order_activity ORDER BY id DESC LIMIT 1').get().actor, 'POS PC');
  // Items already queued for the kitchen still generate cancellation deltas.
  o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 2, orderId: o.id, revision: o.revision })).data;
  o = (await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).data.order;
  o = (await mutate('PATCH', `/api/order-items/${o.items[0].id}`, { qty: 0, orderId: o.id, revision: o.revision })).data;
  kitchen = (await call('GET', `/api/tables/${tableId}/kot`)).data;
  assert.equal(kitchen.changes[0].delta, -2);
  assert.equal((await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).status, 200);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM kot_jobs WHERE order_id=?').get(o.id).n, 2);
});

test('a safe connection retry resumes the queue automatically when the printer returns', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  const fake = net.createServer((s) => s.resume());
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = fake.address().port;
  await new Promise((r) => fake.close(r));
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1', kotPrinterPort: port }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 })).data;
  await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  await app.drainKitchen();
  let job = app.db.prepare('SELECT * FROM kot_jobs WHERE id=1').get();
  assert.equal(job.status, 'retrying'); assert.ok(job.next_attempt_at > Date.now());
  await app.drainKitchen();
  assert.equal(app.db.prepare('SELECT attempts FROM kot_jobs WHERE id=1').get().attempts, 1);
  await new Promise((r) => fake.listen(port, '127.0.0.1', r));
  t.after(() => new Promise((r) => fake.close(r)));
  app.db.prepare('UPDATE kot_jobs SET next_attempt_at=0 WHERE id=1').run();
  await app.drainKitchen();
  job = app.db.prepare('SELECT * FROM kot_jobs WHERE id=1').get();
  assert.equal(job.status, 'sent'); assert.equal(job.attempts, 2);
  assert.equal((await call('GET', '/api/kot/health')).data.blocked, null);
});

test('cancel releases blocked prints, cancels dependent deltas and preserves orders for resending', async (t) => {
  const { app, call, admin, device, mutate, tableId } = await setup(t);
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1' }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 })).data;
  o = (await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).data.order;
  o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: o.id, revision: o.revision })).data;
  await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  await call('POST', '/api/tables/2/items', { code: '102', qty: 1 });
  await call('POST', '/api/tables/2/kot', {});
  app.db.prepare("UPDATE kot_jobs SET status='failed',error='Printer timed out' WHERE id=1").run();
  assert.equal((await call('POST', '/api/kot/jobs/1/cancel', { confirmed: true }, device)).status, 403);
  assert.equal((await call('POST', '/api/kot/jobs/1/cancel', {}, admin)).status, 400);
  assert.equal((await call('POST', '/api/kot/jobs/999/cancel', { confirmed: true }, admin)).status, 404);
  const cancelled = await call('POST', '/api/kot/jobs/1/cancel', { confirmed: true }, admin);
  assert.deepEqual(cancelled.data.cancelled, [1, 2]);
  assert.deepEqual(app.db.prepare('SELECT status FROM kot_jobs ORDER BY id').all().map((j) => j.status), ['cancelled', 'cancelled', 'pending']);
  const current = (await call('GET', `/api/tables/${tableId}/order`)).data.order;
  assert.equal(current.status, 'open'); assert.equal(current.items[0].qty, 2);
  assert.equal((await call('GET', `/api/tables/${tableId}/kot`)).data.changes[0].delta, 2);
  const log = (await call('GET', `/api/activity?orderId=${o.id}`, undefined, admin)).data;
  assert.equal(log.filter((r) => r.action === 'Kitchen print cancelled').length, 2);
  const mock = t.mock.method(require('../server/printer'), 'print', async () => {});
  await app.drainKitchen();
  assert.equal(app.db.prepare('SELECT status FROM kot_jobs WHERE id=3').get().status, 'sent');
  assert.equal(mock.mock.callCount(), 1);
  assert.equal((await call('POST', '/api/kot/jobs/3/cancel', { confirmed: true }, admin)).status, 409);
});

test('clear all aborts an active print, empties the queue and allows later printing', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1' }, admin);
  let o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 })).data;
  o = (await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision })).data.order;
  await call('POST', '/api/tables/2/items', { code: '102', qty: 1 });
  await call('POST', '/api/tables/2/kot', {});
  let started, signal, count = 0;
  const ready = new Promise((r) => started = r);
  t.mock.method(require('../server/printer'), 'print', async (_, __, options) => {
    count++; if (count > 1) return;
    signal = options.signal; started();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled'), { code: 'ABORT_ERR' })), { once: true }));
  });
  const operation = app.drainKitchen(); await ready;
  assert.equal((await call('POST', '/api/kot/cancel', {}, admin)).status, 400);
  const result = await call('POST', '/api/kot/cancel', { confirmed: true }, admin);
  await operation;
  assert.deepEqual(result.data.cancelled, [1, 2]); assert.equal(signal.aborted, true);
  assert.deepEqual(app.db.prepare('SELECT status FROM kot_jobs ORDER BY id').all().map((r) => r.status), ['cancelled', 'cancelled']);
  const health = (await call('GET', '/api/kot/health')).data;
  assert.equal(health.waiting, 0); assert.equal(health.failed, 0); assert.equal(health.blocked, null);
  assert.equal((await call('GET', `/api/tables/${tableId}/order`)).data.order.items[0].qty, 1);
  const resend = await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  assert.equal(resend.status, 200); assert.equal(resend.data.jobId, 3);
  await app.drainKitchen();
  assert.equal(app.db.prepare('SELECT status FROM kot_jobs WHERE id=3').get().status, 'sent');
});

test('a possible partial transmission requires kitchen review instead of automatic retries', async (t) => {
  const { app, call, admin, mutate, tableId } = await setup(t);
  await call('PUT', '/api/settings', { kotEnabled: true, kotPrinterIp: '127.0.0.1' }, admin);
  const o = (await mutate('POST', `/api/tables/${tableId}/items`, { code: '101', qty: 1, orderId: null, revision: 0 })).data;
  await mutate('POST', `/api/tables/${tableId}/kot`, { orderId: o.id, revision: o.revision });
  const mock = t.mock.method(require('../server/printer'), 'print', async () => { throw Object.assign(new Error('Transmission timed out'), { code: 'ETIMEDOUT', phase: 'write', mayHavePrinted: true, bytesWritten: 100 }); });
  await app.drainKitchen(); await app.drainKitchen();
  const job = app.db.prepare('SELECT * FROM kot_jobs WHERE id=1').get();
  assert.equal(job.status, 'uncertain'); assert.equal(mock.mock.callCount(), 1);
  assert.equal(JSON.parse(job.error_details).bytesWritten, 100);
});
