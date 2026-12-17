'use strict';
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const RAW_PRINT_SCRIPT = path.join(__dirname, '..', 'scripts', 'raw-print.ps1');

function sendToNetworkPrinter(buffer, host, port = 9100, timeoutMs = 15000, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (!host) return reject(new Error('Printer IP address is not configured'));
    const started = Date.now();
    const socket = new net.Socket();
    let phase = 'connect', submitted = false, finished = false, settled = false, deadline, completion;
    const details = () => ({ host, port: Number(port) || 9100, phase, mayHavePrinted: submitted,
      bytesWritten: socket.bytesWritten, elapsedMs: Date.now() - started });
    const settle = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline); clearTimeout(completion);
      signal?.removeEventListener('abort', abort);
      const diagnostic = details();
      socket.destroy();
      if (error) { Object.assign(error, diagnostic); reject(error); }
      else resolve(diagnostic);
    };
    const abort = () => settle(Object.assign(new Error(`Printer ${host}:${port}: print operation cancelled`), { code: 'ABORT_ERR' }));
    const armDeadline = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => settle(Object.assign(new Error(`Printer ${host}:${port}: ${phase === 'connect' ? 'connection' : 'transmission'} timed out after ${timeoutMs / 1000}s${submitted ? '; paper output is unknown' : '; no ticket data sent'}`), { code: 'ETIMEDOUT' })), timeoutMs);
    };
    socket.on('error', (e) => settle(Object.assign(new Error(`Printer ${host}:${port}: ${e.message}`), { code: e.code })));
    socket.on('connect', () => {
      if (settled) return;
      phase = 'write'; submitted = true; armDeadline();
      socket.end(buffer);
    });
    socket.on('finish', () => {
      if (settled) return;
      finished = true;
      clearTimeout(deadline);
      // Raw printers need not close their half of the socket after accepting a ticket.
      // Allow immediate errors to arrive, then finish without waiting for the printer's FIN.
      completion = setTimeout(() => settle(), 100);
    });
    socket.on('close', () => {
      if (settled) return;
      if (finished) settle();
      else settle(Object.assign(new Error(`Printer ${host}:${port}: connection closed before transmission completed`), { code: 'ECONNRESET' }));
    });
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    armDeadline();
    try { socket.connect({ host, port: Number(port) || 9100 }); }
    catch (e) { settle(Object.assign(new Error(`Printer ${host}:${port}: ${e.message}`), { code: e.code })); }
  });
}

function sendToWindowsPrinter(buffer, printerName) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('Windows printing is only available on Windows'));
    if (!printerName) return reject(new Error('Windows printer name is not configured'));
    const tmp = path.join(os.tmpdir(), `pos-print-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
    fs.writeFileSync(tmp, buffer);
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', RAW_PRINT_SCRIPT, '-PrinterName', printerName, '-Path', tmp],
      { windowsHide: true, timeout: 30000 },
      (err, stdout, stderr) => {
        fs.unlink(tmp, () => {});
        if (err) return reject(new Error((stderr || stdout || err.message).trim()));
        resolve();
      }
    );
  });
}

async function print(buffer, settings, { signal } = {}) {
  const copies = Math.max(1, Math.min(5, Number(settings.printCopies) || 1));
  for (let i = 0; i < copies; i++) {
    if (settings.printerMode === 'network') await sendToNetworkPrinter(buffer, settings.printerIp, settings.printerPort, settings.networkTimeoutMs || 15000, { signal });
    else if (settings.printerMode === 'windows') await sendToWindowsPrinter(buffer, settings.printerName);
    else throw new Error('Printer mode is "browser" - printing is done from the browser');
  }
}

// Returns installed Windows printers with port/driver details. Receipt printers on USB are listed first;
// virtual printers (PDF, XPS, OneNote, Fax) are flagged so the UI can de-emphasise them.
function listWindowsPrinters() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    const ps = 'Get-CimInstance Win32_Printer | Select-Object Name, PortName, DriverName, Default, WorkOffline | ConvertTo-Json -Compress';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
      if (err || !stdout.trim()) return resolve([]);
      let rows;
      try { rows = JSON.parse(stdout); } catch { return resolve([]); }
      if (!Array.isArray(rows)) rows = [rows];
      const list = rows.map((p) => {
        const name = String(p.Name || ''), port = String(p.PortName || ''), driver = String(p.DriverName || '');
        const text = `${name} ${driver}`;
        const virtual = /PORTPROMPT|^nul:?$|SHRFAX|^FILE:|XPS|OneNote|PDF|Fax|AnyDesk/i.test(`${port} ${text}`) && !/^USB/i.test(port);
        const receipt = !virtual && (/^USB/i.test(port) || /POS|receipt|thermal|TM-|XP-|RP\d|\b(58|80)\s?mm|\bLS[- ]?\d/i.test(text));
        return { name, port, driver, isDefault: !!p.Default, offline: !!p.WorkOffline, virtual, receipt };
      });
      list.sort((a, b) => (b.receipt - a.receipt) || (a.virtual - b.virtual) || a.name.localeCompare(b.name));
      resolve(list);
    });
  });
}

module.exports = { print, listWindowsPrinters, sendToNetworkPrinter };
