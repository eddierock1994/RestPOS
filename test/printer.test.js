'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { sendToNetworkPrinter } = require('../server/printer');

async function fakePrinter(t, handler) {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (s) => {
    sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); handler(s);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r)); });
  return server.address().port;
}

test('a raw printer that accepts bytes but leaves its socket open does not cause a false timeout', async (t) => {
  let received = Buffer.alloc(0), ended;
  const complete = new Promise((r) => ended = r);
  const port = await fakePrinter(t, (s) => { s.on('data', (b) => { received = Buffer.concat([received, b]); }); s.on('end', ended); });
  await sendToNetworkPrinter(Buffer.from('KOT #123\n'), '127.0.0.1', port, 500);
  await complete;
  assert.equal(received.toString(), 'KOT #123\n');
});

test('a refused connection reports that no ticket bytes were submitted', async (t) => {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  await assert.rejects(sendToNetworkPrinter(Buffer.from('KOT'), '127.0.0.1', port, 500), (e) => {
    assert.equal(e.phase, 'connect'); assert.equal(e.code, 'ECONNREFUSED');
    assert.equal(e.mayHavePrinted, false); assert.equal(e.bytesWritten, 0); return true;
  });
});

test('a stalled transmission has a bounded timeout and is not safe to automatically reprint', async (t) => {
  const port = await fakePrinter(t, (s) => s.pause());
  await assert.rejects(sendToNetworkPrinter(Buffer.alloc(32 * 1024 * 1024), '127.0.0.1', port, 80), (e) => {
    assert.equal(e.code, 'ETIMEDOUT'); assert.equal(e.phase, 'write'); assert.equal(e.mayHavePrinted, true); return true;
  });
});

test('an active print connection can be cancelled immediately', async (t) => {
  let connected;
  const ready = new Promise((r) => connected = r);
  const port = await fakePrinter(t, (s) => { s.once('data', () => { s.pause(); connected(); }); });
  const controller = new AbortController();
  const operation = sendToNetworkPrinter(Buffer.alloc(32 * 1024 * 1024), '127.0.0.1', port, 10000, { signal: controller.signal });
  const rejected = assert.rejects(operation, (e) => { assert.equal(e.code, 'ABORT_ERR'); assert.equal(e.mayHavePrinted, true); return true; });
  await ready; controller.abort(); await rejected;
});

test('a previously cancelled operation never connects to the printer', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(sendToNetworkPrinter(Buffer.from('KOT'), '127.0.0.1', 9100, 1000, { signal: controller.signal }), (e) => {
    assert.equal(e.code, 'ABORT_ERR'); assert.equal(e.mayHavePrinted, false); return true;
  });
});
