const { app, BrowserWindow, ipcMain, shell, Menu } = require('electron');
const net = require('net');
const tls = require('tls');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { redactWire } = require('./ircv3.js');
const { supportUrl } = require('./support.js');
const { dirPrefix, cleanOrphans } = require('./anon-cleanup.js');

app.setName('Fio');
// Fonte única da identidade: usada no CTCP VERSION e em `fio --version`.
const clientVersion = () => `Fio ${app.getVersion()} (Electron ${process.versions.electron}; ${process.platform}) — fio-irc`;

// ---------- Modo anônimo ----------
// `fio --incognito`: o processo inteiro usa um perfil temporário (apagado ao sair) e nada é
// gravado no diretório de dados "Fio". Em runtime, `/incognito` abre uma janela com sessão
// só em memória (partição sem "persist:"), isolada da janela normal.
const START_INCOGNITO = process.argv.includes('--incognito');
let anonDir = null;
if (START_INCOGNITO) {
  anonDir = fs.mkdtempSync(path.join(os.tmpdir(), dirPrefix(process.pid)));   // PID no nome: permite limpar órfãs
  app.setPath('userData', anonDir);
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
  app.on('quit', () => { try { fs.rmSync(anonDir, { recursive: true, force: true }); } catch { /* melhor esforço */ } });
}

if (process.argv.includes('--version')) {            // fio --version
  console.log(clientVersion());
  console.log(`dados: ${app.getPath('userData')}`);
  app.exit(0);
}

// ---------- Janelas e conexões (isoladas por janela) ----------
const wins = new Map();   // webContents.id -> { win, incognito }
const conns = new Map(); // `${wcId}:${id}` -> socket

// FIO_DEBUG_WIRE=1 imprime o tráfego no console, sempre com segredos removidos.
// Em janela anônima o diagnóstico de rede é desligado por completo.
const wire = (wc, id, dir, line) => {
  const w = wins.get(wc.id);
  if (process.env.FIO_DEBUG_WIRE === '1' && w && !w.incognito) console.log(`[wire ${id}] ${dir} ${redactWire(line)}`);
};
const emit = (wc, ch, ...a) => { if (!wc.isDestroyed()) wc.send(ch, ...a); };

let anonSeq = 0;
function createWindow(incognito = false) {
  const win = new BrowserWindow({
    width: 1180, height: 740, minWidth: 720, minHeight: 420, backgroundColor: '#0f1115',
    title: incognito ? 'Fio — anônimo' : 'Fio — cliente IRC',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
      // partição sem "persist:" = sessão em memória (sem cache, cookies ou localStorage em disco)
      ...(incognito ? { partition: `fio-incognito-${process.pid}-${++anonSeq}` } : {}),
    },
  });
  if (incognito) win.webContents.session.setSpellCheckerEnabled(false);   // nada do que se digita passa pelo corretor
  const wc = win.webContents, id = wc.id;
  wins.set(id, { win, incognito });
  win.setMenuBarVisibility(false);
  wc.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.on('closed', () => {
    wins.delete(id);
    for (const [k, s] of conns) if (k.startsWith(id + ':')) { s.destroy(); conns.delete(k); }   // fecha sockets da janela
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  return win;
}
const senderWin = (e) => (wins.get(e.sender.id) || {}).win;

ipcMain.on('app:info', (e) => {
  const w = wins.get(e.sender.id);
  e.returnValue = {
    version: app.getVersion(), electron: process.versions.electron, platform: process.platform, ctcp: clientVersion(),
    incognito: !!(w && w.incognito), support: supportUrl(),
  };
});
ipcMain.on('app:open-incognito', () => createWindow(true));
ipcMain.on('app:close-window', (e) => { const w = senderWin(e); if (w) w.close(); });
// O renderer não escolhe a URL: abre-se somente a constante validada (https + allowlist).
const openSupport = () => { const u = supportUrl(); if (u) shell.openExternal(u); };
ipcMain.on('app:open-support', openSupport);

ipcMain.on('irc:connect', (e, { id, host, port, useTls, certPath }) => {
  const wc = e.sender, key = `${wc.id}:${id}`;
  const old = conns.get(key);
  if (old) old.destroy();
  emit(wc, 'irc:status', id, 'connecting', `Conectando a ${host}:${port}${useTls ? ' (TLS)' : ''}...`);
  let sock;
  if (useTls) {
    const o = { host, port };
    if (!net.isIP(host)) o.servername = host;
    // Somente para desenvolvimento/testes com certificados autoassinados:
    if (process.env.FIO_TLS_INSECURE === '1') { o.rejectUnauthorized = false; emit(wc, 'irc:status', id, 'info', 'AVISO: FIO_TLS_INSECURE=1 — certificado do servidor NÃO verificado.'); }
    if (certPath) { // certificado cliente (PEM com cert + chave) para SASL EXTERNAL
      try { const pem = fs.readFileSync(certPath); o.cert = pem; o.key = pem; }
      catch (err) { emit(wc, 'irc:status', id, 'error', `Não foi possível ler o certificado cliente (${err.code || 'erro'}).`); return; }
    }
    sock = tls.connect(o);
  } else sock = net.connect({ host, port });
  sock.setEncoding('utf8');
  conns.set(key, sock);
  let buf = '';
  sock.on(useTls ? 'secureConnect' : 'connect', () => emit(wc, 'irc:status', id, 'connected', 'Conectado.'));
  sock.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.search(/\r?\n/)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(buf[i] === '\r' ? i + 2 : i + 1);
      if (line) { wire(wc, id, '<<', line); emit(wc, 'irc:line', id, line); }
    }
  });
  sock.on('error', err => emit(wc, 'irc:status', id, 'error', err.message));
  sock.on('close', () => { if (conns.get(key) === sock) conns.delete(key); emit(wc, 'irc:status', id, 'closed', 'Desconectado.'); });
});

ipcMain.on('irc:send', (e, id, line) => {
  const s = conns.get(`${e.sender.id}:${id}`);
  if (!s || s.destroyed) return;
  const out = String(line).replace(/[\r\n]+/g, ' ');
  wire(e.sender, id, '>>', out);
  s.write(out + '\r\n');
});
ipcMain.on('irc:disconnect', (e, id) => {
  const s = conns.get(`${e.sender.id}:${id}`);
  if (s) { s.end(); setTimeout(() => s.destroy(), 2000); }
});

// ---------- Menu (oculto; Alt mostra) ----------
function buildMenu() {
  const about = () => { const w = BrowserWindow.getFocusedWindow(); if (w) w.webContents.send('ui:about'); };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Fio', submenu: [{ label: 'Nova janela anônima', click: () => createWindow(true) }, { type: 'separator' }, { role: 'quit', label: 'Sair' }] },
    { label: 'Editar', role: 'editMenu' },
    { label: 'Ajuda', submenu: [
      { label: 'Sobre o Fio', click: about },
      ...(supportUrl() ? [{ label: 'Apoiar o Fio (gratuito, opcional)…', click: openSupport }] : []),
    ] },
  ]));
}

app.whenReady().then(() => {
  try { cleanOrphans(); } catch { /* melhor esforço: pastas fio-anon-* de execuções mortas à força */ }
  buildMenu(); createWindow(START_INCOGNITO);
});
app.on('window-all-closed', () => app.quit());
