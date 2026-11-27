import { api, state, esc, toast, toastErr, modal, confirmBox, loadSettings } from './api.js';

function activityHtml(rows) {
  return rows.length ? rows.map((r) => {
    const describe = (o) => o?.items ? `${o.status}: ${o.items.map((i) => `${i.code} ${i.name} × ${i.qty}`).join(', ')}; discount ${o.discount_pct}%; waiter ${o.waiter || '—'}${o.table_name ? `; table ${o.hall_name}/${o.table_name}` : ''}` : JSON.stringify(o);
    return `<details class="panel"><summary>#${r.id} · ${esc(r.created_at)} · ${esc(r.actor)} · Order #${r.order_id || '-'} · ${esc(r.action)}</summary>
      <p>Reason: ${esc(r.reason || '—')}</p><p>Before: ${esc(describe(r.before))}</p><p>After: ${esc(describe(r.after))}</p></details>`;
  }).join('') : '<p>No activity recorded.</p>';
}
function activityViewer(el, orderId) {
  let alive = true, cursor = null, loading = false;
  el.innerHTML = `<button class="btn" data-refresh>Refresh</button><div data-list></div><button class="btn hidden" data-older>Load older activity</button>`;
  const load = async (older = false) => {
    if (loading) return;
    loading = true;
    try {
      const params = new URLSearchParams();
      if (orderId) params.set('orderId', orderId);
      if (older && cursor) params.set('before', cursor);
      const rows = await api('GET', `/api/activity?${params}`);
      if (!alive) return;
      const list = el.querySelector('[data-list]');
      if (!older) list.innerHTML = '';
      list.insertAdjacentHTML('beforeend', activityHtml(rows));
      cursor = rows.at(-1)?.id || null;
      el.querySelector('[data-older]').classList.toggle('hidden', rows.length < 500);
    } catch (e) { if (alive) toastErr(e); }
    finally { loading = false; }
  };
  el.querySelector('[data-refresh]').onclick = () => load();
  el.querySelector('[data-older]').onclick = () => load(true);
  load();
  return () => { alive = false; };
}
export async function showActivity(id) {
  let cleanup;
  await modal(`Order #${id} history`, (body, close) => {
    body.innerHTML = '<div data-history></div><button class="btn" data-close>Close</button>';
    cleanup = activityViewer(body.querySelector('[data-history]'), id);
    body.querySelector('[data-close]').onclick = close;
  });
  cleanup?.();
}
export function activityTab(el) {
  el.innerHTML = '<h2>Order activity</h2><p>Activity identifies each registered waiter/device name. History begins when this version is installed.</p><div data-history></div>';
  return activityViewer(el.querySelector('[data-history]'));
}
export function devicesTab(el) {
  let alive = true;
  el.innerHTML = `<form class="panel"><h2>Mobile registration</h2><p>Set a shared passphrase, then enter the PC IP, port and a unique waiter name in the Android app. The first device to start a table's order supplies its waiter name. Changing this passphrase does not revoke registered devices.</p>
    <label class="field">New passphrase<input name="secret" type="password" maxlength="200" required autocomplete="new-password"></label><button class="btn btn-primary">Save phrase</button></form>
    <div class="panel"><h2>Registered devices</h2><button class="btn" data-refresh>Refresh</button><div data-list></div></div>`;
  el.querySelector('form').onsubmit = async (e) => { e.preventDefault(); try { await api('POST', '/api/devices/secret', { secret: e.target.elements.secret.value }); e.target.reset(); toast('Registration phrase saved'); } catch (err) { toastErr(err); } };
  const load = async () => {
    try {
      const rows = await api('GET', '/api/devices'); if (!alive) return;
      const list = el.querySelector('[data-list]');
      list.innerHTML = `<table class="data"><thead><tr><th>Device</th><th>Last seen</th><th>Status</th><th></th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.last_seen || 'Never')}</td><td>${r.revoked_at ? 'Revoked' : 'Active'}</td><td><button class="btn" data-rename="${r.id}">Rename</button> ${!r.revoked_at ? `<button class="btn btn-danger" data-revoke="${r.id}">Revoke</button>` : ''}</td></tr>`).join('')}</tbody></table>`;
      list.querySelectorAll('[data-revoke]').forEach((b) => b.onclick = async () => {
        if (!(await confirmBox('Revoke this device? It will need a new registration and unique name.', { danger: true }))) return;
        try { await api('DELETE', `/api/devices/${b.dataset.revoke}`); await load(); } catch (e) { toastErr(e); }
      });
      list.querySelectorAll('[data-rename]').forEach((b) => b.onclick = async () => {
        const row = rows.find((r) => r.id === Number(b.dataset.rename));
        const name = await modal('Rename device', (body, close) => {
          body.innerHTML = `<form><label class="field">Unique name<input maxlength="50" required value="${esc(row.name)}"></label><button class="btn">Save</button></form>`;
          body.querySelector('form').onsubmit = (e) => { e.preventDefault(); close(body.querySelector('input').value); };
        });
        if (!name) return;
        try { await api('PUT', `/api/devices/${row.id}`, { name }); await load(); } catch (e) { toastErr(e); }
      });
    } catch (e) { if (alive) toastErr(e); }
  };
  el.querySelector('[data-refresh]').onclick = load;
  load(); return () => { alive = false; };
}
export function kitchenTab(el) {
  let alive = true;
  const s = state.settings;
  el.innerHTML = `<form class="panel"><h2>Wi-Fi kitchen printer</h2><p>ESC/POS TCP printer on the restaurant network. Reserve its IP on the router. This is separate from the USB bill printer.</p>
    <label class="check"><input type="checkbox" name="enabled" ${s.kotEnabled ? 'checked' : ''}> Enable kitchen printing</label>
    <label class="field">Printer IP<input name="ip" value="${esc(s.kotPrinterIp)}"></label>
    <label class="field">TCP port<input name="port" type="number" min="1" max="65535" value="${s.kotPrinterPort}"></label>
    <label class="field">Paper width<select name="width"><option value="80">80 mm</option><option value="58" ${Number(s.kotPaperWidth) === 58 ? 'selected' : ''}>58 mm</option></select></label>
    <label class="check"><input type="checkbox" name="cut" ${s.kotAutoCut ? 'checked' : ''}> Auto-cut</label>
    <button class="btn btn-primary">Save</button> <button type="button" class="btn" data-test>Test saved settings</button></form>
    <div class="panel"><h2>Kitchen ticket queue</h2><p>“Sent” means data was transmitted, not that paper was verified. Failed/uncertain tickets pause later tickets. Check the kitchen before retrying. Retries are marked REPRINT.</p><button class="btn" data-refresh>Refresh</button><div data-list></div></div>`;
  el.querySelector('form').onsubmit = async (e) => {
    e.preventDefault(); const f = e.target.elements;
    try { await api('PUT', '/api/settings', { kotEnabled: f.enabled.checked, kotPrinterIp: f.ip.value, kotPrinterPort: Number(f.port.value), kotPaperWidth: Number(f.width.value), kotAutoCut: f.cut.checked }); await loadSettings(); toast('Kitchen printer saved'); } catch (e) { toastErr(e); }
  };
  el.querySelector('[data-test]').onclick = async () => { try { await api('POST', '/api/kot/test'); toast('Kitchen test transmitted'); } catch (e) { toastErr(e); } };
  const load = async () => {
    try {
      const rows = await api('GET', '/api/kot/jobs'); if (!alive) return;
      const list = el.querySelector('[data-list]');
      list.innerHTML = rows.map((r) => `<details class="panel"><summary>KOT #${r.id} · ${esc(r.ticket.hall)} / ${esc(r.ticket.table)} · ${esc(r.status)} · ${esc(r.created_at)}</summary>
        <p>${esc(r.error)}</p><p>${esc(r.ticket.actor)}</p>${r.ticket.changes.map((i) => `<p>${i.delta > 0 ? 'ADD' : 'CANCEL'} ${Math.abs(i.delta)} × ${esc(i.name)}</p>`).join('')}
        ${['failed', 'uncertain'].includes(r.status) ? `<button class="btn" data-ack="${r.id}">Already printed — confirm paper output</button>` : ''}
        ${['failed', 'uncertain', 'sent'].includes(r.status) ? `<button class="btn" data-retry="${r.id}">Reprint after kitchen check</button>` : ''}</details>`).join('') || '<p>No tickets yet.</p>';
      list.querySelectorAll('[data-ack]').forEach((b) => b.onclick = async () => {
        if (!(await confirmBox('Confirm you have physically verified this ticket printed in the kitchen. This resumes the queue without printing it again.', { okText: 'Paper output verified' }))) return;
        try { await api('POST', `/api/kot/jobs/${b.dataset.ack}/acknowledge`, { confirmed: true }); await load(); } catch (e) { toastErr(e); }
      });
      list.querySelectorAll('[data-retry]').forEach((b) => b.onclick = async () => {
        if (!(await confirmBox('Have you checked the kitchen? This may print a duplicate ticket.', { okText: 'Kitchen checked — reprint' }))) return;
        try { await api('POST', `/api/kot/jobs/${b.dataset.retry}/retry`, { confirmed: true }); await load(); } catch (e) { toastErr(e); }
      });
    } catch (e) { if (alive) toastErr(e); }
  };
  el.querySelector('[data-refresh]').onclick = load;
  load(); const timer = setInterval(load, 5000);
  return () => { alive = false; clearInterval(timer); };
}
