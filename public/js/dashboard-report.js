import { esc } from './api.js';

// Snapshot the rendered dashboard so charts, expanded categories and numbers match the screen.
export function dashboardReportHtml(dashboard, data, settings, topCategory = '') {
  const snapshot = dashboard.cloneNode(true);
  snapshot.querySelectorAll('.dash-period, .dash-tools, .top-cats, button').forEach((el) => el.remove());
  snapshot.querySelectorAll('.cat-row b').forEach((el) => { el.textContent = el.textContent.replace(/^[▾▸]\s*/, ''); });
  snapshot.querySelectorAll('.ph .muted').forEach((el) => {
    if (el.textContent.includes('Click a category')) el.textContent = 'Amounts after discount, before GST.';
  });
  const top = snapshot.querySelector('.top');
  if (top) top.insertAdjacentHTML('afterbegin', `<p class="muted">${esc(topCategory ? `Category: ${topCategory}` : 'All categories')}</p>`);
  const period = data.from === data.to ? data.from : `${data.from} to ${data.to}`;
  const generated = new Date().toLocaleString('en-IN');
  return `<!doctype html><html><head><meta charset="utf-8">
    <title>${esc(settings.restaurantName)} — Dashboard report — ${esc(period)}</title>
    <link rel="stylesheet" href="/css/app.css">
    <style>
      @page { size: A4 landscape; margin: 12mm; }
      :root { color-scheme: light; }
      html, body { height: auto; overflow: visible; background: #fff; }
      body { display: block; margin: 0; padding: 0; color: #111827; font-size: 11px; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
      .report-heading { border-bottom: 2px solid #111827; padding-bottom: 8px; margin-bottom: 10px; }
      .report-heading h1 { margin: 0 0 4px; font-size: 21px; }
      .report-heading h2 { font-size: 15px; margin: 0 0 6px; }
      .report-heading p { margin: 3px 0; }
      .dash { padding: 0; display: block; }
      .kpis { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; margin-bottom: 12px; break-inside: avoid; }
      .kpis .card { padding: 9px; box-shadow: none; }
      .kpis .card .v { font-size: 18px; }
      .dash-grid { display: block; column-count: auto; }
      .dash-grid > .panel { width: 100%; margin: 0 0 12px; padding: 10px; box-shadow: none; break-inside: avoid; }
      .ph { margin-bottom: 6px; }
      .ph h3 { font-size: 14px; }
      .ph .muted, .legend-list, .data, .hbar { font-size: 11px; }
      svg.chart { max-height: 48mm; width: 100%; }
      svg.donut { width: 125px; height: 125px; }
      .cat-wrap { grid-template-columns: 260px minmax(0, 1fr); gap: 12px; }
      .data td, .data th { padding: 5px 7px; }
      table { width: 100%; table-layout: auto; }
      thead { display: table-header-group; }
      tr, svg, .hbar, .donut-wrap { break-inside: avoid; }
      .hb-l { overflow: visible; white-space: normal; }
      .chart-empty { padding: 12px 0; }
      .cat-row { cursor: default; }
      .report-footer { margin-top: 12px; color: #4b5563; font-size: 10px; }
    </style></head><body>
    <header class="report-heading"><h1>${esc(settings.restaurantName || 'Restaurant POS')}</h1><h2>Dashboard sales report</h2>
      ${settings.addressLine1 || settings.addressLine2 ? `<p>${esc([settings.addressLine1, settings.addressLine2].filter(Boolean).join(', '))}</p>` : ''}
      <p><b>Period:</b> ${esc(period)}</p><p><b>Generated:</b> ${esc(generated)}</p></header>
    ${snapshot.outerHTML}
    <p class="report-footer">Sales figures cover paid bills in the selected period. Cancelled orders are shown separately. Category expansion and the top-items category match the dashboard at printing.</p>
    </body></html>`;
}
