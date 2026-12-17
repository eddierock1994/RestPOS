'use strict';
// Device pairing, durable kitchen tickets and immutable application-level order history.
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const dbm = require('./db');
const printer = require('./printer');
const { EscPos } = require('./escpos');
const fail = (status, message) => Object.assign(new Error(message), { status });
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

function buildKot(ticket, settings, duplicate = false) {
  const p = new EscPos(Number(settings.kotPaperWidth) === 58 ? 32 : 48);
  p.align('center').bold(true).line(duplicate ? 'KOT REPRINT - CHECK BEFORE COOKING' : 'KITCHEN ORDER TICKET');
  p.line(`KOT #${ticket.id}`).line(ticket.restaurant).align('left');
  p.line(`${ticket.hall} / ${ticket.table}`);
  if (ticket.movedFrom) p.bold(true).line(`MOVED FROM ${ticket.movedFrom}`).bold(false);
  p.line(`Order #${ticket.orderId} | ${ticket.actor}`).line(ticket.at).rule();
  for (const i of ticket.changes) p.bold(true).line(`${i.delta > 0 ? 'ADD' : 'CANCEL'} ${Math.abs(i.delta)} x ${i.name}`).bold(false).line(`  Code: ${i.code}`);
  if (ticket.reason) p.line(`Reason: ${ticket.reason}`);
  p.rule().feed(3);
  if (settings.kotAutoCut) p.cut();
  return p.build();
}

function createMobile({ db, tx, getSettings, putSetting, requireAdmin, orderView, getTable, openOrderStmt }) {
  let stopped = false, working = false, activePrint = null;
  // A crash after transmitting bytes is ambiguous: never blindly print it again.
  db.prepare("UPDATE kot_jobs SET status='uncertain', error='Server restarted during printing; check kitchen before retrying' WHERE status='printing'").run();
  const snapshot = (id) => {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    return o ? { ...o, items: db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY id').all(id) } : null;
  };
  const record = (orderId, req, action, reason, before, after) => {
    db.prepare('INSERT INTO order_activity(order_id,device_id,actor,action,reason,before_json,after_json) VALUES (?,?,?,?,?,?,?)')
      .run(orderId, req.device?.id || null, req.device?.name || 'POS PC', action, reason || '', JSON.stringify(before), JSON.stringify(after));
  };
  const text = (v, name, max = 80) => {
    const s = String(v ?? '').trim();
    if (!s || s.length > max) throw fail(400, `${name} is required (maximum ${max} characters)`);
    return s;
  };
  function authenticate(req) {
    const supplied = req.headers['x-device-token'];
    if (supplied) {
      req.device = db.prepare('SELECT id,name FROM devices WHERE token_hash=? AND revoked_at IS NULL').get(hash(String(supplied)));
      if (!req.device) throw fail(401, 'Device registration is invalid or revoked');
      db.prepare("UPDATE devices SET last_seen=datetime('now','localtime') WHERE id=?").run(req.device.id);
    }
  }
  function authorize(req, pathname) {
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) throw fail(403, 'Cross-origin requests are not allowed');
    authenticate(req);
    if (req.device) {
      const allowed = (req.method === 'GET' && /^\/api\/(mobile\/bootstrap|floor|tables\/\d+\/order|tables\/\d+\/kot)$/.test(pathname)) ||
        (req.method === 'POST' && /^\/api\/tables\/\d+\/(items|kot)$/.test(pathname)) ||
        (['PATCH', 'DELETE'].includes(req.method) && /^\/api\/order-items\/\d+$/.test(pathname));
      if (!allowed) throw fail(403, 'This device can only take orders and send kitchen tickets');
      return;
    }
    if (pathname === '/api/devices/register') return;
    // The POS's own browser remains usable without a login. Remote browsers require admin auth.
    const addr = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr) && pathname !== '/api/login') requireAdmin(req);
  }
  function differences(order) {
    const last = db.prepare("SELECT snapshot,ticket FROM kot_jobs WHERE order_id=? AND status<>'cancelled' ORDER BY id DESC LIMIT 1").get(order.id);
    const previous = last ? JSON.parse(last.snapshot) : [];
    const current = order.status === 'cancelled' ? [] : order.items;
    const changes = [];
    for (const id of new Set([...previous, ...current].map((i) => i.id))) {
      const before = previous.find((i) => i.id === id), after = current.find((i) => i.id === id);
      const delta = Math.round(((after?.qty || 0) - (before?.qty || 0)) * 10000) / 10000;
      if (delta) changes.push({ id, code: (after || before).code, name: (after || before).name, delta });
    }
    const oldTicket = last && JSON.parse(last.ticket);
    const movedFrom = oldTicket && (oldTicket.hall !== order.hall_name || oldTicket.table !== order.table_name) ? `${oldTicket.hall} / ${oldTicket.table}` : null;
    return { current, changes, movedFrom };
  }
  function enqueue(order, req, reason = '') {
    const settings = getSettings();
    if (!settings.kotEnabled) throw fail(409, 'Configure and enable the kitchen printer first');
    const { current, changes, movedFrom } = differences(order);
    if (!changes.length && !movedFrom) return null;
    const ticket = { restaurant: settings.restaurantName, orderId: order.id, hall: order.hall_name, table: order.table_name,
      actor: req.device?.name || 'POS PC', at: new Date().toLocaleString('en-IN'), reason, changes, movedFrom };
    const id = Number(db.prepare('INSERT INTO kot_jobs(order_id,ticket,snapshot) VALUES (?,?,?)').run(order.id, JSON.stringify(ticket), JSON.stringify(current)).lastInsertRowid);
    ticket.id = id;
    db.prepare('UPDATE kot_jobs SET ticket=? WHERE id=?').run(JSON.stringify(ticket), id);
    record(order.id, req, 'Kitchen ticket queued', reason, null, ticket);
    return id;
  }
  async function drain() {
    if (working || stopped) return;
    working = true;
    try {
      const job = db.prepare("SELECT * FROM kot_jobs WHERE status IN ('pending','retrying','failed','uncertain','printing') ORDER BY id LIMIT 1").get();
      if (!job) return;
      if (!['pending', 'retrying'].includes(job.status) || job.next_attempt_at > Date.now()) return;
      const settings = getSettings();
      if (!settings.kotEnabled) return;
      // Keep the oldest unresolved ticket first, including while it waits for a safe retry.
      db.prepare("UPDATE kot_jobs SET status='printing', attempts=attempts+1 WHERE id=?").run(job.id);
      const controller = new AbortController();
      activePrint = { id: job.id, controller };
      try {
        await printer.print(buildKot(JSON.parse(job.ticket), settings, job.attempts > 0 && job.status !== 'retrying'), { printerMode: 'network', printerIp: settings.kotPrinterIp,
          printerPort: settings.kotPrinterPort, networkTimeoutMs: settings.kotTimeoutSeconds * 1000, printCopies: 1 }, { signal: controller.signal });
        if (stopped) return;
        // Cancellation can interrupt an active write; never overwrite its terminal state.
        const changed = db.prepare("UPDATE kot_jobs SET status='sent', error='', next_attempt_at=0, sent_at=datetime('now','localtime') WHERE id=? AND status='printing'").run(job.id).changes;
        if (changed && job.attempts) record(job.order_id, {}, 'Kitchen printer recovered', '', null, { jobId: job.id, attempts: job.attempts + 1 });
      } catch (e) {
        if (stopped || db.prepare('SELECT status FROM kot_jobs WHERE id=?').get(job.id)?.status !== 'printing') return;
        const detail = { code: e.code || '', phase: e.phase || 'unknown', mayHavePrinted: e.mayHavePrinted !== false,
          bytesWritten: e.bytesWritten || 0, printerIp: settings.kotPrinterIp, printerPort: settings.kotPrinterPort,
          elapsedMs: e.elapsedMs || 0, at: new Date().toISOString() };
        const safeRetry = e.mayHavePrinted === false && ['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN'].includes(e.code);
        const status = safeRetry ? 'retrying' : detail.mayHavePrinted ? 'uncertain' : 'failed';
        const nextAttempt = safeRetry ? Date.now() + Math.min(30000, 2000 * 2 ** Math.min(job.attempts, 4)) : 0;
        db.prepare('UPDATE kot_jobs SET status=?, error=?, next_attempt_at=?, error_details=? WHERE id=?').run(status, e.message, nextAttempt, JSON.stringify(detail), job.id);
        // Persist the first diagnostic; repeated safe retries do not flood the activity view.
        if (!job.attempts || status !== 'retrying') record(job.order_id, {}, 'Kitchen printer error', e.message, null, { jobId: job.id, status, ...detail });
      }
    } finally { activePrint = null; working = false; }
  }
  const timer = setInterval(() => drain().catch(console.error), 1000);
  timer.unref();
  const jobs = (orderId) => {
    // Never hide an older blocking failure behind the recent-ticket limit.
    const where = orderId ? 'WHERE order_id=?' : "WHERE id IN (SELECT id FROM kot_jobs ORDER BY id DESC LIMIT 200) OR status IN ('pending','retrying','failed','uncertain','printing')";
    return db.prepare(`SELECT id,order_id,status,error,attempts,created_at,sent_at,next_attempt_at,error_details,ticket FROM kot_jobs ${where} ORDER BY id DESC ${orderId ? 'LIMIT 200' : ''}`)
      .all(...(orderId ? [orderId] : [])).map((j) => ({ ...j, ticket: JSON.parse(j.ticket), error_details: JSON.parse(j.error_details) }));
  };

  function queueHealth() {
    const counts = db.prepare("SELECT SUM(status IN ('failed','uncertain')) AS failed, SUM(status IN ('pending','retrying','printing')) AS waiting FROM kot_jobs").get();
    const head = db.prepare("SELECT id,status,error,next_attempt_at FROM kot_jobs WHERE status IN ('pending','retrying','failed','uncertain','printing') ORDER BY id LIMIT 1").get();
    return { failed: counts.failed || 0, waiting: counts.waiting || 0, blocked: head && ['retrying','failed','uncertain'].includes(head.status) ? head : null };
  }

  function cancelPrints(req, body, id = null) {
    return tx(() => {
      if (body.confirmed !== true) throw fail(400, 'Confirm cancellation after checking the kitchen');
      const target = id === null ? null : db.prepare('SELECT * FROM kot_jobs WHERE id=?').get(id);
      if (id !== null && !target) throw fail(404, 'Ticket not found');
      if (target && ['sent','cancelled'].includes(target.status)) throw fail(409, 'Ticket is already sent or cancelled');
      // A later delta for this order depends on this ticket, so cancel those waiting deltas too.
      const pending = db.prepare(`SELECT * FROM kot_jobs WHERE status IN ('pending','retrying','failed','uncertain','printing') ${target ? 'AND order_id=? AND id>=?' : ''} ORDER BY id`)
        .all(...(target ? [target.order_id, target.id] : []));
      for (const job of pending) {
        db.prepare("UPDATE kot_jobs SET status='cancelled', next_attempt_at=0, error='Print job cancelled by admin; order retained' WHERE id=?").run(job.id);
        record(job.order_id, req, 'Kitchen print cancelled', 'Order retained; resend to kitchen if needed', { jobId: job.id, status: job.status }, { jobId: job.id, status: 'cancelled' });
      }
      if (activePrint && pending.some((j) => j.id === activePrint.id)) activePrint.controller.abort();
      return { ok: true, cancelled: pending.map((j) => j.id) };
    });
  }

  function wrap(method, pattern, handler) {
    const mutates = (method !== 'GET') && (/^\/api\/tables\/:id\/(items|order|busy|bill|settle|cancel|move|kot)$/.test(pattern) || pattern === '/api/order-items/:id');
    if (!mutates) return handler;
    return (ctx) => tx(() => {
      const { req, body, params } = ctx;
      let order = pattern === '/api/order-items/:id'
        ? db.prepare('SELECT o.* FROM orders o JOIN order_items oi ON oi.order_id=o.id WHERE oi.id=?').get(params.id)
        : openOrderStmt.get(params.id);
      let requestId, fingerprint;
      if (req.device) {
        requestId = text(req.headers['x-request-id'], 'Request ID', 100);
        fingerprint = hash(JSON.stringify({ method, pattern, params, body }));
        const cached = db.prepare('SELECT * FROM device_requests WHERE device_id=? AND request_id=?').get(req.device.id, requestId);
        if (cached) {
          if (cached.fingerprint !== fingerprint) throw fail(409, 'Request ID was already used for a different operation');
          return JSON.parse(cached.response);
        }
        if (!Object.hasOwn(body, 'orderId') || !Number.isInteger(body.revision)) throw fail(400, 'Order ID and revision are required');
        if ((order?.id || null) !== body.orderId || (order?.revision || 0) !== body.revision) throw fail(409, 'Order changed on another device. Refresh before trying again.');
      }
      if (order && order.status !== 'open') throw fail(409, 'Closed orders cannot be edited');
      if (!req.device && Object.hasOwn(body, 'revision') && ((order?.id || null) !== body.orderId || (order?.revision || 0) !== body.revision)) {
        throw fail(409, 'Order changed on another device. Refresh before trying again.');
      }
      if (pattern.endsWith('/settle') && order && getSettings().kotEnabled && differences(snapshot(order.id)).changes.length) {
        throw fail(409, 'Send pending kitchen changes before settling this bill');
      }
      const before = order ? snapshot(order.id) : null;
      const reason = String(body.reason || '').trim();
      if (reason.length > 300) throw fail(400, 'Reason is too long');
      const result = handler(ctx);
      const id = order?.id || result?.id;
      if (id && snapshot(id)) {
        db.prepare('UPDATE orders SET revision=revision+1 WHERE id=?').run(id);
        const after = snapshot(id);
        const action = pattern === '/api/order-items/:id' ? (method === 'DELETE' || Number(body.qty) === 0 ? 'Item removed' : 'Quantity changed') : {
          items: 'Items added', order: 'Discount changed', busy: body.busy ? 'Table occupied' : 'Table cleared', bill: 'Bill generated',
          settle: 'Bill paid', cancel: 'Order cancelled', move: 'Order moved', kot: 'Kitchen changes submitted',
        }[pattern.split('/').pop()];
        record(id, req, action, reason, before, after);
        if (pattern.endsWith('/move') && getSettings().kotEnabled && differences(after).movedFrom) enqueue(after, req, 'Table moved');
        if (after.status === 'cancelled' && getSettings().kotEnabled) enqueue(after, req, reason || after.status);
        if (result?.items) result.revision = after.revision;
        if (result?.order) result.order.revision = after.revision;
      }
      if (req.device) db.prepare('INSERT INTO device_requests(device_id,request_id,fingerprint,response) VALUES (?,?,?,?)')
        .run(req.device.id, requestId, fingerprint, JSON.stringify(result));
      return result;
    });
  }

  const attempts = new Map();
  function register(route) {
    route('POST', '/api/devices/register', ({ req, body }) => {
      const key = req.socket.remoteAddress;
      const now = Date.now(), old = attempts.get(key);
      const a = old && old.until > now ? old : { count: 0, until: now + 60000 };
      if (a.count >= 10) throw fail(429, 'Too many registration attempts. Try again in a minute.');
      a.count++; attempts.set(key, a);
      for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
      const stored = db.prepare("SELECT value FROM settings WHERE key='deviceSecret'").get();
      if (!stored || !dbm.verifyPin(String(body.secret || ''), JSON.parse(stored.value))) throw fail(401, 'Incorrect registration phrase or registration is not configured');
      const name = text(body.name, 'Unique device name', 50);
      if (db.prepare('SELECT 1 FROM devices WHERE name=?').get(name)) throw fail(409, 'Device name already exists. Choose another name.');
      const token = crypto.randomBytes(32).toString('hex');
      const id = Number(db.prepare('INSERT INTO devices(name,token_hash) VALUES (?,?)').run(name, hash(token)).lastInsertRowid);
      return { token, device: { id, name } };
    });
    route('GET', '/api/mobile/bootstrap', ({ req }) => {
      if (!req.device) throw fail(401, 'Register this device first');
      const s = getSettings();
      return { device: req.device, settings: { restaurantName: s.restaurantName, currencySymbol: s.currencySymbol, kotEnabled: s.kotEnabled },
        halls: db.prepare('SELECT * FROM halls ORDER BY sort_order,id').all(), menu: db.prepare('SELECT * FROM menu_items ORDER BY category,code').all() };
    });
    route('GET', '/api/devices', ({ req }) => { requireAdmin(req); return db.prepare('SELECT id,name,created_at,last_seen,revoked_at FROM devices ORDER BY id').all(); });
    route('POST', '/api/devices/secret', ({ req, body }) => {
      requireAdmin(req);
      const secret = text(body.secret, 'Passphrase', 200);
      putSetting.run('deviceSecret', JSON.stringify(dbm.hashPin(secret)));
      return { ok: true };
    });
    route('PUT', '/api/devices/:id', ({ req, params, body }) => {
      requireAdmin(req);
      const name = text(body.name, 'Unique device name', 50);
      if (db.prepare('SELECT 1 FROM devices WHERE name=? AND id<>?').get(name, params.id)) throw fail(409, 'Device name already exists');
      if (!db.prepare('UPDATE devices SET name=? WHERE id=?').run(name, params.id).changes) throw fail(404, 'Device not found');
      return { ok: true };
    });
    route('DELETE', '/api/devices/:id', ({ req, params }) => {
      requireAdmin(req);
      if (!db.prepare("UPDATE devices SET revoked_at=datetime('now','localtime') WHERE id=?").run(params.id).changes) throw fail(404, 'Device not found');
      return { ok: true };
    });
    route('POST', '/api/tables/:id/kot', ({ req, params, body }) => {
      const table = getTable(params.id), order = openOrderStmt.get(table.id);
      if (!order) throw fail(409, 'There is no open order');
      const id = enqueue(snapshot(order.id), req, String(body.reason || ''));
      return { jobId: id, order: orderView(order), message: id ? 'Kitchen ticket queued' : 'No unsent changes' };
    });
    route('GET', '/api/tables/:id/kot', ({ params }) => {
      const table = getTable(params.id), order = openOrderStmt.get(table.id);
      return { jobs: order ? jobs(order.id) : [], changes: order ? differences(snapshot(order.id)).changes : [] };
    });
    route('GET', '/api/activity', ({ req, query }) => {
      requireAdmin(req);
      const id = Number(query.orderId) || null;
      const cursor = Number(query.before) || Number.MAX_SAFE_INTEGER;
      return db.prepare(`SELECT * FROM order_activity WHERE id < ? ${id ? 'AND order_id=?' : ''} ORDER BY id DESC LIMIT 500`).all(cursor, ...(id ? [id] : []))
        .map(({ before_json, after_json, ...r }) => ({ ...r, before: JSON.parse(before_json), after: JSON.parse(after_json) }));
    });
    route('GET', '/api/kot/health', queueHealth);
    route('GET', '/api/kot/jobs', ({ req }) => { requireAdmin(req); return jobs(); });
    route('POST', '/api/kot/cancel', ({ req, body }) => { requireAdmin(req); return cancelPrints(req, body); });
    route('POST', '/api/kot/jobs/:id/cancel', ({ req, params, body }) => { requireAdmin(req); return cancelPrints(req, body, params.id); });
    route('POST', '/api/kot/jobs/:id/acknowledge', ({ req, params, body }) => {
      requireAdmin(req);
      return tx(() => {
        const job = db.prepare('SELECT * FROM kot_jobs WHERE id=?').get(params.id);
        if (!job) throw fail(404, 'Ticket not found');
        if (!['failed', 'uncertain', 'retrying'].includes(job.status)) throw fail(409, 'Only failed, retrying or uncertain tickets need confirmation');
        if (body.confirmed !== true) throw fail(400, 'Confirm the ticket physically printed in the kitchen');
        db.prepare("UPDATE kot_jobs SET status='sent',error='',next_attempt_at=0,sent_at=datetime('now','localtime') WHERE id=?").run(job.id);
        record(job.order_id, req, 'Kitchen print verified', 'Admin verified paper output in the kitchen', { status: job.status }, { jobId: job.id });
        return { ok: true };
      });
    });
    route('POST', '/api/kot/jobs/:id/retry', ({ req, params, body }) => {
      requireAdmin(req);
      return tx(() => {
        const job = db.prepare('SELECT * FROM kot_jobs WHERE id=?').get(params.id);
        if (!job) throw fail(404, 'Ticket not found');
        if (!['failed', 'uncertain', 'retrying', 'sent'].includes(job.status)) throw fail(409, 'Ticket is already pending, printing or cancelled');
        if (body.confirmed !== true) throw fail(400, 'Confirm that the kitchen has been checked before reprinting');
        db.prepare("UPDATE kot_jobs SET status='pending',error='',next_attempt_at=0 WHERE id=?").run(job.id);
        record(job.order_id, req, 'Kitchen ticket reprint', 'Kitchen checked before reprint', { status: job.status }, { jobId: job.id });
        return { ok: true };
      });
    });
    route('POST', '/api/kot/test', async ({ req }) => {
      requireAdmin(req);
      const settings = getSettings();
      await printer.print(buildKot({ id: 'TEST', restaurant: settings.restaurantName, hall: 'TEST', table: 'TEST', orderId: 'TEST', actor: 'POS PC', at: new Date().toLocaleString(), changes: [{ name: 'TEST ONLY - DO NOT PREPARE', code: '-', delta: 1 }] }, settings),
        { printerMode: 'network', printerIp: settings.kotPrinterIp, printerPort: settings.kotPrinterPort, networkTimeoutMs: settings.kotTimeoutSeconds * 1000, printCopies: 1 });
      return { ok: true };
    });
  }
  return { authorize, wrap, register, stop: () => { stopped = true; clearInterval(timer); activePrint?.controller.abort(); }, drain };
}

function validateKitchen(s) {
  s.kotEnabled = !!s.kotEnabled;
  s.kotAutoCut = !!s.kotAutoCut;
  s.kotPaperWidth = Number(s.kotPaperWidth) === 58 ? 58 : 80;
  s.kotPrinterIp = String(s.kotPrinterIp || '').trim();
  s.kotPrinterPort = Number(s.kotPrinterPort);
  s.kotTimeoutSeconds = Number(s.kotTimeoutSeconds);
  if (!Number.isInteger(s.kotTimeoutSeconds) || s.kotTimeoutSeconds < 1 || s.kotTimeoutSeconds > 60) throw fail(400, 'Kitchen printer timeout must be 1–60 seconds');
  if (!Number.isInteger(s.kotPrinterPort) || s.kotPrinterPort < 1 || s.kotPrinterPort > 65535) throw fail(400, 'Invalid kitchen printer port');
  if (s.kotEnabled && !isIP(s.kotPrinterIp)) throw fail(400, 'Enter a valid kitchen printer IP address');
}
module.exports = { createMobile, validateKitchen, buildKot };
