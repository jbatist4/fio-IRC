'use strict';
// ---------- Estado ----------
const servers = new Map(); // id -> server
let nextId = 1;
let active = { sid: null, key: 'status' };

const $ = (s) => document.querySelector(s);
const treeEl = $('#tree'), bufEl = $('#buffer'), nickEl = $('#nicklist'), topicEl = $('#topic'), inputEl = $('#input'), promptEl = $('#prompt'), chipEl = $('#replychip');

const { parseTags, parseCapList, escapeTag, b64, authChunks, saslPlain } = IRCV3;
const lc = (s) => s.toLowerCase();
const IRC_COLORS = ['#fff', '#000', '#00007f', '#009300', '#f00', '#7f0000', '#9c009c', '#fc7f00',
  '#ff0', '#00fc00', '#009393', '#0ff', '#0000fc', '#f0f', '#7f7f7f', '#d2d2d2'];

// ---------- Identidade ----------
const INFO = window.irc.info;
const INCOG = !!INFO.incognito;   // janela anônima: nada é lido nem gravado em armazenamento local
const store = { get: (k) => (INCOG ? null : localStorage.getItem(k)), set: (k, v) => { if (!INCOG) localStorage.setItem(k, v); } };
const WARN_LIMIT = 'Não impede logs do servidor/bouncer nem de outras pessoas no canal, e seu IP continua visível ao servidor.';
const CLIENT_VERSION = INFO.ctcp;   // montado no main: Fio <ver> (Electron <v>; <plataforma>) — fio-irc

// ---------- Utilidades ----------
function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function linkify(html) {
  return html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noreferrer">$1</a>');
}

// Converte códigos de formatação IRC (^B ^C ^_ ^] ^O ^V) em HTML
function formatToHtml(text) {
  let out = '', open = false;
  let st = { b: false, u: false, i: false, fg: null, bg: null, rev: false };
  const flush = () => {
    if (open) { out += '</span>'; open = false; }
    const css = [];
    if (st.b) css.push('font-weight:bold');
    if (st.u) css.push('text-decoration:underline');
    if (st.i) css.push('font-style:italic');
    let fg = st.fg, bg = st.bg;
    if (st.rev) [fg, bg] = [bg ?? 1, fg ?? 0];
    if (fg != null) css.push('color:' + IRC_COLORS[fg % 16]);
    if (bg != null) css.push('background:' + IRC_COLORS[bg % 16]);
    if (css.length) { out += `<span style="${css.join(';')}">`; open = true; }
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\x02') { st.b = !st.b; flush(); }
    else if (c === '\x1f') { st.u = !st.u; flush(); }
    else if (c === '\x1d') { st.i = !st.i; flush(); }
    else if (c === '\x16') { st.rev = !st.rev; flush(); }
    else if (c === '\x0f') { st = { b: false, u: false, i: false, fg: null, bg: null, rev: false }; flush(); }
    else if (c === '\x03') {
      const m = /^(\d{1,2})(?:,(\d{1,2}))?/.exec(text.slice(i + 1));
      if (m) { st.fg = +m[1]; if (m[2] != null) st.bg = +m[2]; i += m[0].length; }
      else { st.fg = null; st.bg = null; }
      flush();
    } else out += esc(c);
  }
  if (open) out += '</span>';
  return linkify(out);
}

function hue(n) {
  let h = 0; for (const c of n) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}
const ts = (d = new Date()) => { return `[${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}]`; };

// ---------- Servidores e buffers ----------
function newServer(cfg) {
  const s = {
    id: nextId++, cfg, nick: cfg.nick, connected: false, registered: false,
    prefixModes: 'ov', prefixSyms: '@+', chantypes: '#&', network: cfg.host,
    buffers: new Map(), autoJoin: cfg.chans || [], names: new Map(), cap: mkCap(), replyTo: null,
  };
  s.buffers.set('status', mkBuf('Status', 'status'));
  servers.set(s.id, s);
  return s;
}
function mkBuf(name, type) {
  return { name, type, lines: [], users: new Map(), topic: '', unread: 0, hl: false, joined: false };
}
function getBuf(s, name, type = 'query') {
  const k = lc(name);
  let b = s.buffers.get(k);
  if (!b) { b = mkBuf(name, type); s.buffers.set(k, b); renderTree(); }
  return b;
}
function isChan(s, t) { return s.chantypes.includes(t[0]); }

// Linhas de conversa: agrupadas por autor (fio vertical contínuo) e ligadas a respostas (fio curvo).
const GROUP_MS = 5 * 60 * 1000;
let lineSeq = 0;
const isTalk = (l) => /\bl-(msg|own|action|notice)\b/.test(l.cls || '');
const plain = (t) => t.replace(/\x03\d{0,2}(?:,\d{1,2})?|[\x02\x0f\x16\x1d\x1f]/g, '');

// "nick: texto" / "nick, texto" / "@nick texto" → procura a última fala desse nick no buffer
function findReply(b, text, who) {
  const m = /^@?([^\s:,]{1,32})[:,]?\s/.exec(plain(text));
  if (!m || lc(m[1]) === lc(who)) return null;
  for (let i = b.lines.length - 1, n = 0; i >= 0 && n < 80; i--, n++) {
    const l = b.lines[i];
    if (l.who && isTalk(l) && lc(l.who) === lc(m[1])) return l;
  }
  return null;
}

function addLine(s, key, cls, who, text, opts = {}) {
  const b = key === 'status' ? s.buffers.get('status') : getBuf(s, key, isChan(s, key) ? 'channel' : 'query');
  const when = opts.time && !isNaN(Date.parse(opts.time)) ? new Date(opts.time) : new Date();   // server-time
  const line = { id: ++lineSeq, at: when.getTime(), t: ts(when), cls, who, text, raw: opts.raw, msgid: opts.msgid };
  if (who && isTalk(line)) {
    const quote = (r) => ({ id: r.id, who: r.who, snippet: plain(r.text).slice(0, 70) });
    let r = null;
    if (opts.replyLineId) r = b.lines.find(l => l.id === opts.replyLineId);          // resposta local
    else if (opts.replyRef) {                                                          // +draft/reply=<msgid>
      for (let i = b.lines.length - 1; i >= 0 && !r; i--) if (b.lines[i].msgid === opts.replyRef) r = b.lines[i];
      if (!r) line.reply = { id: null, who: '…', snippet: 'mensagem anterior' };
    } else if (!s.cap.enabled.has('message-tags')) r = findReply(b, text, who);   // fallback "nick:" (80 últimas)
    if (r) line.reply = quote(r);
    const prev = b.lines[b.lines.length - 1];
    if (!line.reply && prev && isTalk(prev) && prev.who === who && !/l-action/.test(cls) && !/l-action/.test(prev.cls) &&
        line.at - prev.at < GROUP_MS) line.cont = true;
  }
  b.lines.push(line);
  if (b.lines.length > 2000) b.lines.shift();
  const isActive = active.sid === s.id && active.key === lc(key === 'status' ? 'status' : key);
  if (isActive) {
    const atBottom = bufEl.scrollHeight - bufEl.scrollTop - bufEl.clientHeight < 40;
    bufEl.appendChild(lineEl(line));
    if (atBottom) bufEl.scrollTop = bufEl.scrollHeight;
  } else if (opts.unread !== false) {
    b.unread++;
    if (opts.hl) { b.hl = true; b.mentions = (b.mentions || 0) + 1; }
    renderTree();
  }
}
function lineEl(l) {
  const d = document.createElement('div');
  const talk = isTalk(l);
  d.className = `line ${l.cls || ''} ${talk ? 'talk' : 'event'}${l.cont ? ' cont' : ''}${l.reply ? ' has-reply' : ''}`;
  d.dataset.id = l.id;
  let who = '';
  if (l.who && !l.cont) {
    const mark = /l-action/.test(l.cls) ? '✱ ' : '';
    const nm = /l-notice/.test(l.cls) ? `−${esc(l.who)}−` : esc(l.who);
    who = `<span class="nick-name" style="--h:${hue(l.who)}">${mark}${nm}</span>`;
  }
  const reply = l.reply
    ? `<a class="reply" data-ref="${l.reply.id}" style="--h:${hue(l.reply.who)}"><b>${esc(l.reply.who)}</b> ${esc(l.reply.snippet)}</a>` : '';
  d.innerHTML = `<span class="ts">${l.t.slice(1, -1)}</span><span class="who">${who}</span>` +
    `<span class="body">${reply}<span class="txt">${l.raw ? l.text : formatToHtml(l.text)}</span></span>` +
    (l.who && talk ? `<button class="rp" data-id="${l.id}" title="Responder" tabindex="-1">↩</button>` : '');
  return d;
}
function curServer() { return servers.get(active.sid); }
function curBuf() { const s = curServer(); return s && s.buffers.get(active.key); }
function say(s, key, text, cls = 'l-info', opts) { addLine(s, key, cls, null, text, opts); }
function statusMsg(s, text, cls = 'l-status') { say(s, 'status', text, cls); }

// ---------- Renderização da UI ----------
function renderTree() {
  treeEl.innerHTML = '';
  for (const s of servers.values()) {
    const net = document.createElement('div');
    net.className = 'net' + (s.local ? ' local' : s.connected ? '' : ' off');
    net.appendChild(node(s, 'status', s.network, 'server'));
    const kids = document.createElement('div');
    kids.className = 'kids';
    for (const [k, b] of s.buffers) if (k !== 'status') kids.appendChild(node(s, k, b.name, 'child'));
    net.appendChild(kids);
    treeEl.appendChild(net);
  }
}
function node(s, key, label, extra) {
  const b = s.buffers.get(key), isActive = active.sid === s.id && active.key === key;
  const off = s.local ? false : key === 'status' ? !s.connected : (!s.connected || (b.type === 'channel' && !b.joined));
  const d = document.createElement('div');
  d.className = `node ${extra}${isActive ? ' active' : ''}${b.hl ? ' hl' : b.unread ? ' unread' : ''}${off ? ' off' : ''}`;
  d.title = off ? 'Desconectado' : label;
  const dot = document.createElement('span'); dot.className = 'dot';
  const lbl = document.createElement('span'); lbl.className = 'lbl'; lbl.textContent = label;
  d.append(dot, lbl);
  if (!isActive && (b.hl ? b.mentions : b.unread)) {
    const c = document.createElement('span'); c.className = 'badge'; c.textContent = b.hl ? b.mentions : b.unread; d.append(c);
  }
  d.onclick = () => switchTo(s.id, key);
  d.oncontextmenu = (e) => { e.preventDefault(); if (key !== 'status') closeBuf(s, key); };
  return d;
}
function updateTitle() {
  if (INCOG) { document.title = 'Fio — anônimo'; return; }   // sem nome de canal/rede no título (visível a outros apps)
  const s = curServer(), b = curBuf();
  document.title = s && s.connected && b ? `${b.type === 'status' ? s.network : b.name} — Fio${INCOG ? ' (anônimo)' : ''}` : INCOG ? 'Fio — anônimo' : 'Fio — cliente IRC';
}
function switchTo(sid, key) {
  active = { sid, key };
  const b = curBuf();
  if (!b) return;
  b.unread = 0; b.hl = false; b.mentions = 0;
  renderTree(); renderBuffer(); renderNicks(); renderTopic(); updateTitle(); updateReplyChip();
  inputEl.focus();
}
function renderBuffer() {
  bufEl.innerHTML = '';
  const b = curBuf(); if (!b) return;
  const frag = document.createDocumentFragment();
  b.lines.forEach(l => frag.appendChild(lineEl(l)));
  bufEl.appendChild(frag);
  bufEl.scrollTop = bufEl.scrollHeight;
}
function renderTopic() {
  const b = curBuf(), s = curServer();
  topicEl.textContent = '';
  promptEl.textContent = s ? s.nick : '';
  if (!b || !s) return;
  if (b.type === 'channel') topicEl.innerHTML = `<b>${esc(b.name)}</b><span class="sep"></span><span class="tp">${formatToHtml(b.topic || 'sem tópico')}</span>`;
  else if (b.type === 'query') topicEl.innerHTML = `<b>${esc(b.name)}</b><span class="sep"></span><span class="tp">conversa privada</span>`;
  else topicEl.innerHTML = `<b>${esc(s.network)}</b><span class="sep"></span><span class="tp">${s.local ? 'cliente IRC' : 'você é ' + esc(s.nick)}</span>`;
  updateTitle();
}
function renderNicks() {
  nickEl.innerHTML = '';
  const s = curServer(), b = curBuf();
  if (!s || !b || b.type !== 'channel') return;
  const rank = (p) => { const i = s.prefixSyms.indexOf(p[0]); return p ? (i < 0 ? 99 : i) : 100; };
  const list = [...b.users].sort((a, c) => rank(a[1]) - rank(c[1]) || lc(a[0]).localeCompare(lc(c[0])));
  const hdr = document.createElement('div');
  hdr.className = 'pane-title'; hdr.textContent = `${list.length} ${list.length === 1 ? 'pessoa' : 'pessoas'}`;
  nickEl.appendChild(hdr);
  for (const [n, p] of list) {
    const d = document.createElement('div');
    d.className = 'nick'; d.style.setProperty('--h', hue(n));
    d.innerHTML = `<span class="pfx">${esc(p[0] || '')}</span><span class="nick-name">${esc(n)}</span>`;
    d.title = 'Duplo clique para conversa privada';
    d.ondblclick = () => { getBuf(s, n, 'query'); switchTo(s.id, lc(n)); };
    nickEl.appendChild(d);
  }
}

// ---------- Envio ----------
const send = (s, line) => window.irc.send(s.id, line);

function connect(cfg) {
  const s = newServer(cfg);
  renderTree(); switchTo(s.id, 'status');
  const err = cfg.sasl && saslPreflight(cfg);
  if (err) return statusMsg(s, 'SASL: ' + err, 'l-error');   // nada é enviado à rede
  window.irc.connect({ id: s.id, host: cfg.host, port: cfg.port, useTls: cfg.tls,
    certPath: cfg.sasl && cfg.sasl.mech === 'EXTERNAL' ? cfg.sasl.certPath : undefined });
}
function saslPreflight(cfg) {
  const { mech, user, certPath } = cfg.sasl;
  if (mech === 'PLAIN') {
    if (!cfg.tls) return 'PLAIN sem TLS enviaria a senha em texto puro. Ative SSL/TLS.';
    if (!user || !cfg.saslPass) return 'PLAIN exige conta e senha.';
  } else if (mech === 'EXTERNAL') {
    if (!cfg.tls) return 'EXTERNAL exige TLS (certificado cliente). Ative SSL/TLS.';
    if (!certPath) return 'EXTERNAL exige o caminho de um certificado cliente (.pem com cert + chave).';
  } else return `mecanismo não suportado: ${mech}`;
  return null;
}

// ---------- IRCv3: CAP LS 302 / REQ / END + SASL ----------
// Fluxo: CAP LS 302 → CAP REQ (um por capability) → [SASL] → CAP END.
// NICK/USER são enviados logo em seguida; o servidor segura o registro até o CAP END.
// Sem resposta ao CAP LS (421 ou silêncio) o registro IRC clássico simplesmente segue.
const CAP_TIMEOUT = 8000, SASL_TIMEOUT = 20000;
const CAP_ALIAS = { 'draft/message-tags-0.2': 'message-tags' };
function mkCap() { return { state: 'none', ls: new Map(), enabled: new Set(), pending: new Set(), timer: null }; }

function capInit(s) {
  const c = s.cap = mkCap();
  c.state = 'ls';
  send(s, 'CAP LS 302');
  c.timer = setTimeout(() => {
    if (c.state !== 'ls') return;
    statusMsg(s, 'Servidor não respondeu ao CAP LS; seguindo sem IRCv3.');
    if (s.cfg.sasl) saslFail(s, 'o servidor não respondeu à negociação de capabilities'); else capEnd(s);
  }, CAP_TIMEOUT);
}
function capEnd(s) {
  const c = s.cap;
  if (!c || c.state === 'done' || c.state === 'none') return;
  clearTimeout(c.timer); c.state = 'done';
  send(s, 'CAP END');
}
function handleCap(s, m) {
  const c = s.cap, p = m.params, sub = (p[1] || '').toUpperCase();
  if (sub === 'LS') {
    const more = p[2] === '*';                                   // resposta multilinha de 302
    for (const [k, v] of parseCapList(p[more ? 3 : 2])) c.ls.set(k, v);
    if (!more && c.state === 'ls') capNegotiate(s);
  } else if (sub === 'ACK' || sub === 'NAK') {
    for (const raw of (p[2] || '').split(' ').filter(Boolean)) {
      const name = raw.replace(/^[-~=]+/, ''), canon = CAP_ALIAS[name] || name;
      c.pending.delete(name);
      if (sub === 'ACK') { if (raw[0] === '-') c.enabled.delete(canon); else c.enabled.add(canon); }
      else if (name === 'sasl' && s.cfg.sasl) return void saslFail(s, 'o servidor recusou o recurso sasl');
    }
    if (c.state === 'req' && !c.pending.size) {
      if (s.cfg.sasl && c.enabled.has('sasl')) saslStart(s); else capEnd(s);
    }
  } else if (sub === 'NEW') { for (const [k, v] of parseCapList(p[2])) c.ls.set(k, v); }
  else if (sub === 'DEL') for (const k of parseCapList(p[2]).keys()) { c.ls.delete(k); c.enabled.delete(CAP_ALIAS[k] || k); }
}
function capNegotiate(s) {
  const c = s.cap, has = (n) => c.ls.has(n);
  if (s.cfg.sasl) {
    const offered = c.ls.get('sasl');
    if (!has('sasl')) return void saslFail(s, 'o servidor não oferece SASL');
    if (typeof offered === 'string' && !offered.toUpperCase().split(',').includes(s.cfg.sasl.mech))
      return void saslFail(s, `mecanismo ${s.cfg.sasl.mech} não suportado (servidor oferece: ${offered})`);
  }
  const want = [];
  if (has('message-tags')) want.push('message-tags'); else if (has('draft/message-tags-0.2')) want.push('draft/message-tags-0.2');
  for (const n of ['server-time', 'echo-message', 'multi-prefix']) if (has(n)) want.push(n);
  if (s.cfg.sasl) want.push('sasl');
  if (!want.length) return capEnd(s);
  c.state = 'req'; c.pending = new Set(want);
  for (const n of want) send(s, `CAP REQ :${n}`);
}

function saslStart(s) {
  const c = s.cap;
  c.state = 'sasl';
  send(s, 'AUTHENTICATE ' + s.cfg.sasl.mech);
  clearTimeout(c.timer);
  c.timer = setTimeout(() => saslFail(s, 'tempo esgotado aguardando o servidor'), SASL_TIMEOUT);
}
function handleAuthenticate(s, m) {
  if (s.cap.state !== 'sasl' || m.params[0] !== '+') return;
  const { mech, user } = s.cfg.sasl;
  const payload = mech === 'PLAIN' ? saslPlain(user, s.cfg.saslPass) : '';   // EXTERNAL: identidade vem do certificado TLS
  for (const chunk of authChunks(payload)) send(s, 'AUTHENTICATE ' + chunk);
  s.cfg.saslPass = null;                                                        // senha não fica em memória após o uso
}
// Falha de SASL: mensagem clara (sem credenciais) e, se exigido, desconecta (fail-closed).
function saslFail(s, reason) {
  const c = s.cap; clearTimeout(c.timer); s.cfg.saslPass = null;
  const required = s.cfg.sasl.required !== false;
  statusMsg(s, `SASL ${s.cfg.sasl.mech} falhou: ${reason}. ` +
    (required ? 'Conexão encerrada (SASL obrigatório).' : 'Continuando sem autenticação.'), 'l-error');
  if (required) { c.state = 'done'; send(s, 'QUIT :SASL falhou'); window.irc.disconnect(s.id); }
  else capEnd(s);
  return required;
}

// ---------- Envio de mensagens (com reply) ----------
// message-tags ativo + msgid conhecido → tag +draft/reply; senão fallback "nick: texto".
function sendMsg(s, target, text, replyTo) {
  let tags = '', out = text; const opts = {};
  if (replyTo) {
    opts.replyLineId = replyTo.id;
    if (s.cap.enabled.has('message-tags') && replyTo.msgid) tags = `@+draft/reply=${escapeTag(replyTo.msgid)} `;
    else out = `${replyTo.who}: ${text}`;
  }
  send(s, `${tags}PRIVMSG ${target} :${out}`);
  echoOwn(s, target, 'l-own', out, opts);
}
// Com echo-message o servidor devolve a própria mensagem (com msgid); sem ele, eco local.
function echoOwn(s, target, cls, text, opts) {
  if (!s.cap.enabled.has('echo-message')) addLine(s, target, cls, s.nick, text, opts);
}
function startReply(lineId) {
  const s = curServer(), b = curBuf(); if (!s || !b) return;
  const l = b.lines.find(x => x.id === lineId); if (!l || !l.who) return;
  s.replyTo = { id: l.id, who: l.who, msgid: l.msgid, key: active.key };
  updateReplyChip(); inputEl.focus();
}
function clearReply() { const s = curServer(); if (s) s.replyTo = null; updateReplyChip(); }
function updateReplyChip() {
  const s = curServer(), rt = s && s.replyTo && s.replyTo.key === active.key ? s.replyTo : null;
  chipEl.classList.toggle('hidden', !rt);
  chipEl.innerHTML = rt ? `↳ respondendo a <b style="--h:${hue(rt.who)}">${esc(rt.who)}</b> <span aria-hidden="true">✕</span>` : '';
}

// ---------- Protocolo ----------
function parse(line) {
  let tags = parseTags(''), prefix = '';
  if (line[0] === '@') { const sp = line.indexOf(' '); tags = parseTags(line.slice(1, sp)); line = line.slice(sp + 1).replace(/^ +/, ''); }
  if (line[0] === ':') { const sp = line.indexOf(' '); prefix = line.slice(1, sp); line = line.slice(sp + 1); }
  const params = [];
  while (line) {
    if (line[0] === ':') { params.push(line.slice(1)); break; }
    const sp = line.indexOf(' ');
    if (sp < 0) { params.push(line); break; }
    params.push(line.slice(0, sp)); line = line.slice(sp + 1).replace(/^ +/, '');
  }
  const cmd = (params.shift() || '').toUpperCase();
  const bang = prefix.indexOf('!');
  return { tags, prefix, nick: bang > 0 ? prefix.slice(0, bang) : prefix, userhost: bang > 0 ? prefix.slice(bang + 1) : '', cmd, params };
}

window.irc.onStatus((id, st, msg) => {
  const s = servers.get(id); if (!s) return;
  if (st === 'connected') {
    s.connected = true;
    capInit(s);                      // CAP LS 302 antes do registro; sem CAP, o registro segue normalmente
    if (s.cfg.pass) send(s, 'PASS ' + s.cfg.pass);
    send(s, 'NICK ' + s.cfg.nick);
    send(s, `USER ${s.cfg.nick} 0 * :${s.cfg.nick}`);
  }
  if (st === 'closed' || st === 'error') {
    if (st === 'closed') { clearTimeout(s.cap.timer); s.cap = mkCap(); s.cfg.saslPass = null; s.connected = false; s.registered = false; for (const b of s.buffers.values()) b.joined = false; }
    statusMsg(s, msg, 'l-error');
    for (const [k, b] of s.buffers) if (b.type === 'channel' && st === 'closed') say(s, k, 'Desconectado do servidor.', 'l-error');
  } else statusMsg(s, msg);
  renderTree(); renderTopic();
});

window.irc.onLine((id, line) => { const s = servers.get(id); if (s) handle(s, parse(line), line); });

function setPrefix(s, u, nick, p) { for (const b of s.buffers.values()) if (b.users.has(nick)) b.users.set(nick, p); }
function userKey(b, nick) { for (const k of b.users.keys()) if (lc(k) === lc(nick)) return k; return null; }

function handle(s, m, raw) {
  const p = m.params, me = lc(s.nick);
  switch (m.cmd) {
    case 'PING': return send(s, 'PONG :' + (p[0] || ''));
    case 'CAP': return handleCap(s, m);
    case 'AUTHENTICATE': return handleAuthenticate(s, m);
    case '900': return statusMsg(s, `SASL: autenticado como ${p[2]}`);
    case '903': statusMsg(s, 'SASL: autenticação concluída.'); clearTimeout(s.cap.timer); return capEnd(s);
    case '902': case '904': case '905': case '906': return void saslFail(s, p[1] || m.cmd);
    case '907': statusMsg(s, 'SASL: já autenticado.'); return capEnd(s);
    case '908': return statusMsg(s, 'SASL: mecanismos do servidor: ' + p[1]);
    case '421': if ((p[1] || '').toUpperCase() === 'CAP') {
        statusMsg(s, 'Servidor sem suporte a CAP (IRC clássico).');
        clearTimeout(s.cap.timer); s.cap.state = 'done';
        if (s.cfg.sasl) saslFail(s, 'o servidor não suporta CAP/SASL');
        return; }
      return statusMsg(s, p.slice(1).join(' '), 'l-error');
    case '001':
      clearTimeout(s.cap.timer); s.cap.state = 'done';   // registrado: negociação encerrada
      s.nick = p[0]; s.registered = true;
      statusMsg(s, p[1]);
      for (const c of s.autoJoin) send(s, 'JOIN ' + c);
      s.autoJoin = []; renderTopic(); return;
    case '005': {
      for (const t of p.slice(1, -1)) {
        const mm = /^PREFIX=\((.*)\)(.*)$/.exec(t);
        if (mm) { s.prefixModes = mm[1]; s.prefixSyms = mm[2]; }
        const ct = /^CHANTYPES=(.*)$/.exec(t); if (ct) s.chantypes = ct[1];
        const nw = /^NETWORK=(.*)$/.exec(t); if (nw) { s.network = nw[1]; renderTree(); updateTitle(); }
      }
      return statusMsg(s, p.slice(1, -1).join(' '));
    }
    case 'NICK': {
      const nn = p[0];
      if (lc(m.nick) === me) { s.nick = nn; renderTopic(); }
      for (const [k, b] of s.buffers) {
        const uk = userKey(b, m.nick);
        if (uk) { const pre = b.users.get(uk); b.users.delete(uk); b.users.set(nn, pre); say(s, k, `${m.nick} agora é conhecido como ${nn}`); }
      }
      return renderNicks();
    }
    case 'JOIN': {
      const ch = p[0];
      const b = getBuf(s, ch, 'channel'); b.type = 'channel';
      if (lc(m.nick) === me) { b.joined = true; b.users.clear(); switchTo(s.id, lc(ch)); say(s, ch, `Entrou em ${ch}`, 'l-join'); }
      else { b.users.set(m.nick, ''); say(s, ch, `${m.nick} (${m.userhost}) entrou em ${ch}`, 'l-join', { unread: false }); }
      return renderNicks();
    }
    case 'PART': {
      const ch = p[0], b = getBuf(s, ch, 'channel');
      if (lc(m.nick) === me) { b.joined = false; b.users.clear(); say(s, ch, `Você saiu de ${ch}`, 'l-part'); }
      else { const k = userKey(b, m.nick); if (k) b.users.delete(k); say(s, ch, `${m.nick} saiu de ${ch}${p[1] ? ' (' + p[1] + ')' : ''}`, 'l-part', { unread: false }); }
      return renderNicks();
    }
    case 'KICK': {
      const ch = p[0], b = getBuf(s, ch, 'channel');
      const k = userKey(b, p[1]); if (k) b.users.delete(k);
      if (lc(p[1]) === me) b.joined = false;
      say(s, ch, `${p[1]} foi expulso por ${m.nick} (${p[2] || ''})`, 'l-kick');
      return renderNicks();
    }
    case 'QUIT':
      for (const [k, b] of s.buffers) {
        const uk = userKey(b, m.nick);
        if (uk) { b.users.delete(uk); say(s, k, `${m.nick} saiu do IRC (${p[0] || ''})`, 'l-quit', { unread: false }); }
      }
      return renderNicks();
    case 'TOPIC': { const b = getBuf(s, p[0], 'channel'); b.topic = p[1]; say(s, p[0], `${m.nick} mudou o tópico para: ${p[1]}`); return renderTopic(); }
    case '332': { const b = getBuf(s, p[1], 'channel'); b.topic = p[2]; say(s, p[1], `Tópico: ${p[2]}`); return renderTopic(); }
    case '353': {
      const b = getBuf(s, p[2], 'channel'); b.type = 'channel';
      for (const tok of p[3].split(' ').filter(Boolean)) {
        let pre = '', n = tok;
        while (n && s.prefixSyms.includes(n[0])) { pre += n[0]; n = n.slice(1); }
        b.users.set(n, pre);
      }
      return;
    }
    case '366': return renderNicks();
    case 'MODE': {
      const tgt = p[0];
      if (!isChan(s, tgt)) return statusMsg(s, `Modo ${tgt}: ${p.slice(1).join(' ')}`);
      const b = getBuf(s, tgt, 'channel');
      let adding = true, ai = 2;
      for (const c of p[1]) {
        if (c === '+') adding = true; else if (c === '-') adding = false;
        else {
          const pi = s.prefixModes.indexOf(c);
          if (pi >= 0) {
            const target = p[ai++], uk = userKey(b, target);
            if (uk) {
              let pre = b.users.get(uk); const sym = s.prefixSyms[pi];
              pre = adding ? (pre.includes(sym) ? pre : [...pre + sym].sort((x, y) => s.prefixSyms.indexOf(x) - s.prefixSyms.indexOf(y)).join(''))
                : pre.replace(sym, '');
              b.users.set(uk, pre);
            }
          } else if ('bkl'.includes(c) && (adding || c === 'b')) ai++;
        }
      }
      say(s, tgt, `${m.nick} define modo: ${p.slice(1).join(' ')}`);
      return renderNicks();
    }
    case 'PRIVMSG': case 'NOTICE': return handleMsg(s, m);
    case '433': statusMsg(s, `Nick ${p[1]} já está em uso.`, 'l-error');
      if (!s.registered) { s.cfg.nick += '_'; send(s, 'NICK ' + s.cfg.nick); } return;
    case '311': return statusMsg(s, `${p[1]} é ${p[2]}@${p[3]} * ${p[5]}`);
    case '312': return statusMsg(s, `${p[1]} usa servidor ${p[2]} (${p[3]})`);
    case '317': return statusMsg(s, `${p[1]} ocioso há ${p[2]}s`);
    case '319': return statusMsg(s, `${p[1]} está em: ${p[2]}`);
    case '322': return statusMsg(s, `${p[1]} (${p[2]}) ${p[3]}`);
    case 'ERROR': return statusMsg(s, 'ERRO: ' + p[0], 'l-error');
    default:
      if (/^[45]\d\d$/.test(m.cmd)) return statusMsg(s, p.slice(1).join(' '), 'l-error');
      if (/^\d+$/.test(m.cmd)) return statusMsg(s, p.slice(1).join(' '));
  }
}

function handleMsg(s, m) {
  const [target, textRaw] = m.params;
  let text = textRaw || '';
  const isNotice = m.cmd === 'NOTICE';
  const toMe = lc(target) === lc(s.nick);
  const own = lc(m.nick) === lc(s.nick);               // eco do servidor (echo-message)
  const tg = { msgid: m.tags.msgid, time: m.tags.time, replyRef: m.tags['+draft/reply'] || m.tags['+reply'] };
  const key = toMe ? (m.prefix.includes('.') && !m.userhost ? 'status' : m.nick) : target;
  const ctcp = /^\x01([^ \x01]+)(?: ?(.*?))?\x01?$/.exec(text);
  if (ctcp) {
    const [, c, arg] = ctcp, C = c.toUpperCase();
    if (C === 'ACTION') {
      const hl = lc(arg).includes(lc(s.nick));
      return addLine(s, key, 'l-action' + (hl && !own ? ' l-hl' : ''), m.nick, arg, { hl: (hl || toMe) && !own, ...tg });
    }
    if (isNotice) return statusMsg(s, `Resposta CTCP ${C} de ${m.nick}: ${arg}`);
    statusMsg(s, `CTCP ${C} de ${m.nick}`);
    const reply = { VERSION: CLIENT_VERSION, PING: arg, TIME: new Date().toString(), CLIENTINFO: 'ACTION VERSION PING TIME' }[C];
    if (reply !== undefined) send(s, `NOTICE ${m.nick} :\x01${C} ${reply}\x01`);
    return;
  }
  if (isNotice) {
    const k = (toMe && m.userhost) ? 'status' : key;
    return addLine(s, k, 'l-notice', m.nick, text, { hl: false, msgid: tg.msgid, time: tg.time });
  }
  const hl = !toMe && !own && new RegExp('\\b' + s.nick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(text);
  addLine(s, key, own ? 'l-own' : 'l-msg' + (hl ? ' l-hl' : ''), m.nick, text, { hl: (hl || toMe) && !own, ...tg });
}

// ---------- Comandos ----------
function closeBuf(s, key) {
  const b = s.buffers.get(key); if (!b) return;
  if (b.type === 'channel' && b.joined) send(s, 'PART ' + b.name);
  s.buffers.delete(key);
  if (active.sid === s.id && active.key === key) switchTo(s.id, 'status'); else renderTree();
}

function command(line) {
  const s = curServer(), b = curBuf();
  if (!line.startsWith('/') || line.startsWith('//')) {
    if (line.startsWith('//')) line = line.slice(1);
    if (!s || !b || b.type === 'status') return s && statusMsg(s, 'Não é possível falar na janela de status. Use /msg ou /join.', 'l-error');
    if (!s.registered) return statusMsg(s, 'Não conectado.', 'l-error');
    const rt = s.replyTo && s.replyTo.key === active.key ? s.replyTo : null;
    s.replyTo = null; updateReplyChip();
    return sendMsg(s, b.name, line, rt);
  }
  const [cmdRaw, ...rest] = line.slice(1).split(' ');
  const cmd = cmdRaw.toLowerCase(), arg = rest.join(' ');
  if (cmd === 'server') {
    const a = rest.filter(x => !x.startsWith('-')), tls = rest.includes('-t') || a[1] === '6697';
    if (!a[0]) return;
    const last = JSON.parse(loadCfg() || '{}');
    return connect({ nick: last.nick || 'Guest' + (Math.random() * 999 | 0), host: a[0], port: +a[1] || (tls ? 6697 : 6667), tls, chans: [] });
  }
  if (cmd === 'theme') return setTheme(rest[0] || 'auto');
  if (cmd === 'about') return showAbout();
  if (cmd === 'incognito' || cmd === 'anon') return incognitoCommand((rest[0] || '').toLowerCase());
  if (!s) return;
  const need = () => { if (!s.registered) { statusMsg(s, 'Não conectado.', 'l-error'); return false; } return true; };
  switch (cmd) {
    case 'join': case 'j': if (need()) arg.split(',').forEach(c => send(s, 'JOIN ' + (isChan(s, c.trim()) ? c.trim() : '#' + c.trim()))); break;
    case 'part': case 'leave': if (need()) send(s, `PART ${rest[0] || b.name}${rest.length > 1 ? ' :' + rest.slice(1).join(' ') : ''}`); break;
    case 'close': if (b.type !== 'status') closeBuf(s, active.key); break;
    case 'msg': case 'm': { if (!need()) break; const t = rest[0], txt = rest.slice(1).join(' ');
      sendMsg(s, t, txt, null); break; }
    case 'query': case 'q': { const t = rest[0]; if (!t) break; getBuf(s, t, 'query'); switchTo(s.id, lc(t));
      if (rest.length > 1 && need()) { sendMsg(s, t, rest.slice(1).join(' '), null); } break; }
    case 'notice': if (need()) { send(s, `NOTICE ${rest[0]} :${rest.slice(1).join(' ')}`); statusMsg(s, `-> -${rest[0]}- ${rest.slice(1).join(' ')}`, 'l-notice'); } break;
    case 'me': case 'action': if (need() && b.type !== 'status') { send(s, `PRIVMSG ${b.name} :\x01ACTION ${arg}\x01`); echoOwn(s, b.name, 'l-action', arg, {}); } break;
    case 'nick': if (arg) send(s, 'NICK ' + rest[0]); break;
    case 'topic': if (need()) send(s, arg ? `TOPIC ${b.name} :${arg}` : `TOPIC ${b.name}`); break;
    case 'kick': if (need()) send(s, `KICK ${b.name} ${rest[0]} :${rest.slice(1).join(' ') || rest[0]}`); break;
    case 'mode': if (need()) send(s, 'MODE ' + (arg || b.name)); break;
    case 'op': case 'deop': case 'voice': case 'devoice': if (need()) {
      const f = { op: '+o', deop: '-o', voice: '+v', devoice: '-v' }[cmd]; send(s, `MODE ${b.name} ${f} ${rest[0]}`); } break;
    case 'whois': case 'w': if (need()) send(s, 'WHOIS ' + rest[0]); break;
    case 'list': if (need()) send(s, 'LIST ' + arg); break;
    case 'away': if (need()) send(s, 'AWAY' + (arg ? ' :' + arg : '')); break;
    case 'ctcp': if (need()) send(s, `PRIVMSG ${rest[0]} :\x01${rest[1].toUpperCase()} ${rest.slice(2).join(' ')}\x01`); break;
    case 'raw': case 'quote': send(s, arg); break;
    case 'clear': b.lines = []; renderBuffer(); break;
    case 'quit': case 'disconnect': send(s, 'QUIT :' + (arg || 'Saindo')); window.irc.disconnect(s.id); break;
    case 'help': ['Comandos: /server host [porta] [-t], /join, /part, /msg, /query, /me, /nick, /topic, /kick,',
      '/op /deop /voice /devoice, /mode, /whois, /list, /away, /ctcp, /notice, /raw, /clear, /close, /theme [auto|dark|light], /about, /incognito, /quit',
      'Cores IRC: Ctrl+K (cor), Ctrl+B (negrito), Ctrl+U (sublinhado), Ctrl+O (reset). Tab completa nicks.',
      'Clique direito em um item da árvore para fechá-lo; duplo clique em um nick abre privado.'].forEach(l => statusMsg(s, l, 'l-info')); break;
    default: statusMsg(s, `Comando desconhecido: /${cmd}`, 'l-error');
  }
}

// ---------- Entrada ----------
const history = []; let hIdx = 0;
inputEl.addEventListener('keydown', (e) => {
  if (e.ctrlKey && 'bukoi'.includes(e.key.toLowerCase()) && e.key.length === 1) {
    e.preventDefault();
    const code = { b: '\x02', u: '\x1f', k: '\x03', o: '\x0f', i: '\x1d' }[e.key.toLowerCase()];
    const st = inputEl.selectionStart; inputEl.setRangeText(code, st, inputEl.selectionEnd, 'end'); return;
  }
  if (e.key === 'Escape') return clearReply();
  if (e.key === 'Enter') {
    const v = inputEl.value; inputEl.value = '';
    if (!v.trim()) return;
    history.push(v); hIdx = history.length;
    v.split('\n').forEach(command);
  } else if (e.key === 'ArrowUp') { if (hIdx > 0) inputEl.value = history[--hIdx]; e.preventDefault(); }
  else if (e.key === 'ArrowDown') { inputEl.value = hIdx < history.length - 1 ? history[++hIdx] : (hIdx = history.length, ''); e.preventDefault(); }
  else if (e.key === 'Tab') {
    e.preventDefault();
    const b = curBuf(); if (!b) return;
    const pos = inputEl.selectionStart, before = inputEl.value.slice(0, pos);
    const m = /(\S+)$/.exec(before); if (!m) return;
    const hits = [...b.users.keys(), ...(b.type === 'query' ? [b.name] : [])].filter(n => lc(n).startsWith(lc(m[1]))).sort();
    if (!hits.length) return;
    const nick = hits[0] + (before.length === m[1].length ? ': ' : ' ');
    inputEl.setRangeText(nick, pos - m[1].length, pos, 'end');
  }
});

// ---------- /about e modo anônimo ----------
function showAbout() {
  const s = curServer(), k = active.key, info = (x, o) => say(s, k, x, 'l-info', o);
  info(CLIENT_VERSION);
  info('Fio é gratuito.');
  if (INFO.support) {       // URL já validada no main (https + allowlist)
    const u = new URL(INFO.support);
    info(`Apoiar o Fio (opcional): <a href="#" data-support="1">${esc(u.host + u.pathname.replace(/\/$/, ''))}</a>`, { raw: true });
  }
  info(INCOG ? `Modo anônimo ativo: nada é gravado neste computador. ${WARN_LIMIT}`
             : `/incognito abre uma janela sem gravação local (logs, preferências, cache e armazenamento só em memória). ${WARN_LIMIT}`);
}
function incognitoCommand(arg) {
  const s = curServer(), info = (x) => say(s, active.key, x, 'l-info');
  if (arg === 'status') return info(INCOG ? 'Modo anônimo: ativo.' : 'Modo anônimo: inativo.');
  if (!INCOG) {
    if (arg === 'off') return info('Esta janela não está em modo anônimo.');
    window.irc.openIncognito();
    return info('Janela anônima aberta; esta continua normal.');
  }
  if (arg === 'on') return info('Modo anônimo já ativo. Use /incognito off para sair.');
  wipeAll();                                    // sair do modo = apagar tudo e fechar a janela
  setTimeout(() => window.irc.closeWindow(), 200);   // dá tempo de os QUIT saírem
}
// Zera credenciais, buffers e listas em memória (ao sair do modo ou fechar a janela anônima).
function wipeAll() {
  for (const s of servers.values()) {
    if (s.connected) send(s, 'QUIT');
    clearTimeout(s.cap.timer); s.cfg.saslPass = null; s.cfg.pass = null; s.replyTo = null;
    for (const b of s.buffers.values()) { b.lines.length = 0; b.users.clear(); b.topic = ''; }
    s.buffers.clear();
  }
  servers.clear();
  for (const el of [bufEl, nickEl, topicEl, treeEl, promptEl, chipEl]) el.textContent = '';   // prompt mostrava o apelido
  inputEl.value = ''; chipEl.classList.add('hidden');
}
window.irc.onAbout(showAbout);
if (INCOG) {
  document.documentElement.dataset.incognito = '1';
  $('#anon').classList.remove('hidden');
  window.addEventListener('beforeunload', wipeAll);
}

// ---------- Config (chave nova + fallback para a antiga) ----------
function loadCfg() { return store.get('fio.cfg') || store.get('cfg') || '{}'; }

// ---------- Diálogo de conexão ----------
const dlg = $('#dialog'), form = $('#connForm');
// mostra só os campos relevantes ao mecanismo SASL escolhido
function syncSasl() {
  const m = form.sasl.value;
  form.querySelector('.sasl-user').classList.toggle('hidden', !m);
  form.querySelector('.sasl-pass').classList.toggle('hidden', m !== 'PLAIN');
  form.querySelector('.sasl-cert').classList.toggle('hidden', m !== 'EXTERNAL');
  form.querySelector('.sasl-req').classList.toggle('hidden', !m);
}
form.sasl.onchange = syncSasl;
function openDialog() {
  const c = JSON.parse(loadCfg() || '{}');
  form.nick.value = c.nick || 'Guest' + (Math.random() * 999 | 0);
  form.host.value = c.host || 'irc.libera.chat';
  form.port.value = c.port || 6697; form.tls.checked = c.tls !== false;
  form.chans.value = c.chans || '';
  const sc = c.sasl || {};
  form.sasl.value = sc.mech || ''; form.saslUser.value = sc.user || ''; form.certPath.value = sc.certPath || '';
  form.saslReq.checked = sc.required !== false; form.saslPass.value = ''; syncSasl();
  dlg.classList.remove('hidden'); form.nick.focus();
}
form.onsubmit = (e) => {
  e.preventDefault();
  const c = { nick: form.nick.value.trim(), host: form.host.value.trim(), port: +form.port.value || 6667,
    tls: form.tls.checked, chans: form.chans.value };
  const mech = form.sasl.value;
  c.sasl = mech ? { mech, user: form.saslUser.value.trim() || c.nick, certPath: form.certPath.value.trim(), required: form.saslReq.checked } : null;
  store.set('fio.cfg', JSON.stringify(c)); // senhas (servidor e SASL) propositalmente não são salvas; no-op no modo anônimo
  dlg.classList.add('hidden');
  connect({ ...c, pass: form.pass.value, saslPass: form.saslPass.value, chans: c.chans.split(/[,\s]+/).filter(Boolean) });
  form.pass.value = ''; form.saslPass.value = '';
};
chipEl.onclick = clearReply;
$('#dlgCancel').onclick = () => dlg.classList.add('hidden');
$('#btnConnect').onclick = openDialog;
$('#btnDisconnect').onclick = () => { const s = curServer(); if (s) command('/quit'); };
$('#btnJoin').onclick = () => { inputEl.value = '/join #'; inputEl.focus(); };
bufEl.addEventListener('click', (e) => {
  const rp = e.target.closest('.rp'); if (rp) return startReply(+rp.dataset.id);
  const a = e.target.closest('a'); if (!a) return;
  e.preventDefault();
  if (a.dataset.support) return window.irc.openSupport();   // o main abre só a URL validada (https + allowlist)
  if (a.dataset.ref) {   // (vazio quando a mensagem citada não está no buffer) // salta para a mensagem original e a destaca
    const el = bufEl.querySelector('[data-id="' + a.dataset.ref + '"]');
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200); }
  } else if (/^https?:/.test(a.href)) openLink(a.href);
});

// No modo anônimo, abrir um link entrega a URL ao navegador do sistema (histórico fora do Fio):
// o primeiro clique só avisa; um segundo clique no mesmo link em 10s abre.
let pendingLink = null, pendingTimer = null;
function openLink(href) {
  if (INCOG && pendingLink !== href) {
    pendingLink = href; clearTimeout(pendingTimer); pendingTimer = setTimeout(() => { pendingLink = null; }, 10000);
    return say(curServer(), active.key, 'Este link abre no navegador do sistema, fora do modo anônimo (fica no histórico dele). Clique de novo em até 10s para abrir.', 'l-info');
  }
  pendingLink = null; window.open(href);
}

// ---------- Tema ----------
const THEMES = ['auto', 'dark', 'light'];
function setTheme(t) {
  if (!THEMES.includes(t)) t = 'auto';
  document.documentElement.dataset.theme = t;
  store.set('fio.theme', t);
  $('#btnTheme').textContent = { auto: 'Tema: auto', dark: 'Tema: escuro', light: 'Tema: claro' }[t];
}
$('#btnTheme').onclick = () => setTheme(THEMES[(THEMES.indexOf(document.documentElement.dataset.theme) + 1) % 3]);
setTheme(store.get('fio.theme') || 'dark');

// Servidor local "Fio": lugar para /about, avisos e o estado vazio (não conecta a nada).
const home = newServer({ nick: '', host: 'Fio', port: 0, tls: false, chans: [] });
home.local = true; home.network = 'Fio';
renderTree(); switchTo(home.id, 'status');
statusMsg(home, 'Bem-vindo ao Fio. Digite /help para ver os comandos.', 'l-info');
if (INCOG) statusMsg(home, `Modo anônimo: nada é gravado neste computador (sem logs, preferências, cache ou armazenamento em disco). ${WARN_LIMIT}`, 'l-info');
openDialog();
