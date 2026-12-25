#!/usr/bin/env node
'use strict';
// Servidor IRC de mentira para testar o Fio (IRCv3, SASL, TLS). Uso:
//   node tools/mock-irc.js [--port=6667] [--tls] [--no-cap] [--caps=a,b,c]
//                          [--sasl=PLAIN,EXTERNAL|none] [--account=alice:secret]
// Também exporta start(opts) para os testes automatizados (tools/smoke.js).
const net = require('net'), tls = require('tls'), fs = require('fs'), os = require('os'), path = require('path');
const cp = require('child_process');
const { redactWire } = require('../src/ircv3.js');

const ALL_CAPS = ['message-tags', 'server-time', 'echo-message', 'multi-prefix', 'sasl'];

// Certificados autoassinados (servidor + cliente) gerados via openssl, só para teste.
function genCerts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fio-mock-'));
  const mk = (n) => cp.execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', `/CN=${n}`, '-keyout', path.join(dir, n + '.key'), '-out', path.join(dir, n + '.crt')], { stdio: 'ignore' });
  mk('server'); mk('client');
  const read = (f) => fs.readFileSync(path.join(dir, f));
  const clientPem = path.join(dir, 'client.pem');
  fs.writeFileSync(clientPem, Buffer.concat([read('client.crt'), read('client.key')]));
  return { dir, key: read('server.key'), cert: read('server.crt'), clientPem };
}

async function start(o = {}) {
  const opts = { port: 0, tls: false, cap: true, caps: ALL_CAPS, sasl: 'PLAIN,EXTERNAL', account: { user: 'alice', pass: 'secret' }, quiet: true, ...o };
  const saslMechs = opts.sasl && opts.sasl !== 'none' ? opts.sasl.split(',') : [];
  const caps = opts.caps.filter((c) => c !== 'sasl' || saslMechs.length);
  const certs = opts.tls ? genCerts() : null;
  const log = [];          // { dir, line } com redação de segredos
  const received = [];     // linhas cruas recebidas (para asserts dos testes)
  const state = { ctcpVersion: null, authOk: 0, authFail: 0, conns: 0 };
  let seq = 0;

  const onConn = (sock) => {
    state.conns++;
    sock.setEncoding('utf8');
    const st = { nick: null, user: false, capNeg: false, enabled: new Set(), registered: false, auth: null, buf: '' };
    const raw = (l) => { log.push({ dir: '>>', line: redactWire(l) }); if (!opts.quiet) console.log('>>', redactWire(l)); if (!sock.destroyed) sock.write(l + '\r\n'); };
    const S = ':mock.irc';
    const nick = () => st.nick || '*';
    // tags de saída conforme as capabilities negociadas
    const tagStr = (extra = {}) => {
      const t = {};
      if (st.enabled.has('message-tags')) { t.msgid = 'm' + (++seq); Object.assign(t, extra); }
      if (st.enabled.has('server-time')) t.time = new Date().toISOString();
      const e = Object.entries(t).map(([k, v]) => `${k}=${v}`).join(';');
      return e ? `@${e} ` : '';
    };
    const bot = (who, chan, text, extra) => raw(`${tagStr(extra)}:${who}!u@h PRIVMSG ${chan} :${text}`);

    const tryRegister = () => {
      if (st.registered || st.capNeg || !st.nick || !st.user) return;
      st.registered = true;
      raw(`${S} 001 ${st.nick} :Bem-vindo ao MockNet`);
      raw(`${S} 005 ${st.nick} NETWORK=MockNet PREFIX=(ov)@+ CHANTYPES=# :are supported by this server`);
      raw(`:probe!p@h PRIVMSG ${st.nick} :\x01VERSION\x01`);
    };
    const authDone = (ok, account) => {
      if (ok) {
        state.authOk++;
        raw(`${S} 900 ${nick()} ${nick()}!u@h ${account} :You are now logged in as ${account}`);
        raw(`${S} 903 ${nick()} :SASL authentication successful`);
      } else { state.authFail++; raw(`${S} 904 ${nick()} :SASL authentication failed`); }
      st.auth = null;
    };

    const handle = (line) => {
      received.push(line); log.push({ dir: '<<', line: redactWire(line) });
      if (!opts.quiet) console.log('<<', redactWire(line));
      let rest = line, tags = '';
      if (rest[0] === '@') { const i = rest.indexOf(' '); tags = rest.slice(1, i); rest = rest.slice(i + 1); }
      const ti = rest.indexOf(' :');
      const trailing = ti >= 0 ? rest.slice(ti + 2) : null;
      const parts = (ti >= 0 ? rest.slice(0, ti) : rest).split(' ');
      const cmd = parts.shift().toUpperCase();
      switch (cmd) {
        case 'CAP': {
          if (!opts.cap) return raw(`${S} 421 ${nick()} CAP :Unknown command`);
          const sub = (parts[0] || '').toUpperCase();
          if (sub === 'LS') {
            st.capNeg = true;
            const plain = caps.filter((c) => c !== 'sasl');
            const v302 = parts[1] === '302';
            if (v302 && caps.includes('sasl')) {            // exercita a resposta multilinha (LS *)
              raw(`${S} CAP ${nick()} LS * :${plain.join(' ')}`);
              raw(`${S} CAP ${nick()} LS :sasl=${saslMechs.join(',')}`);
            } else raw(`${S} CAP ${nick()} LS :${caps.map((c) => (c === 'sasl' && v302 ? `sasl=${saslMechs.join(',')}` : c)).join(' ')}`);
          } else if (sub === 'REQ') {
            const want = (trailing || parts[1] || '').split(' ').filter(Boolean);
            if (want.every((c) => caps.includes(c))) { want.forEach((c) => st.enabled.add(c)); raw(`${S} CAP ${nick()} ACK :${want.join(' ')}`); }
            else raw(`${S} CAP ${nick()} NAK :${want.join(' ')}`);
          } else if (sub === 'END') { st.capNeg = false; tryRegister(); }
          return;
        }
        case 'NICK': st.nick = parts[0] || trailing; return tryRegister();
        case 'USER': st.user = true; return tryRegister();
        case 'PING': return raw(`${S} PONG mock.irc :${parts[0] || trailing || ''}`);
        case 'AUTHENTICATE': {
          const arg = parts[0];
          if (!st.auth) {
            if (!saslMechs.includes(arg)) { raw(`${S} 908 ${nick()} ${saslMechs.join(',')} :are available SASL mechanisms`); return authDone(false); }
            st.auth = { mech: arg, buf: '' }; return raw('AUTHENTICATE +');
          }
          if (arg === '*') { st.auth = null; return raw(`${S} 906 ${nick()} :SASL authentication aborted`); }
          st.auth.buf += arg === '+' ? '' : arg;
          if (arg.length === 400) return;                      // mais pedaços a caminho
          if (st.auth.mech === 'PLAIN') {
            const [, user, pass] = Buffer.from(st.auth.buf, 'base64').toString('utf8').split('\0');
            const a = opts.account;
            return authDone(!!a && user === a.user && pass === a.pass, user);
          }
          const cert = sock.encrypted && sock.getPeerCertificate && sock.getPeerCertificate();   // EXTERNAL
          return authDone(!!(cert && cert.subject), cert && cert.subject ? cert.subject.CN : '');
        }
        case 'JOIN': {
          const c = parts[0];
          raw(`:${nick()}!u@h JOIN ${c}`);
          raw(`${S} 332 ${nick()} ${c} :Canal de teste do MockNet`);
          raw(`${S} 353 ${nick()} = ${c} :${nick()} ${st.enabled.has('multi-prefix') ? '@+maria' : '@maria'} joao carla`);
          raw(`${S} 366 ${nick()} ${c} :End of /NAMES list.`);
          setTimeout(() => {   // roteiro determinístico: msgids m1.. quando message-tags está ativo
            bot('maria', c, 'Bom dia, alguém testou o build novo?');
            bot('maria', c, 'Subi o build 42 agora há pouco.');
            const ref = st.enabled.has('message-tags') ? 'm' + (seq - 1) : null;   // msgid da 1ª fala da maria
            if (ref) bot('joao', c, 'Testei aqui e funcionou.', { '+draft/reply': ref });
            else bot('joao', c, 'maria: testei aqui e funcionou.');
            bot('carla', c, 'maria: valeu pelo build!');
          }, 60);
          return;
        }
        case 'PRIVMSG': {
          const target = parts[0];
          if (!st.enabled.has('echo-message')) return;
          const client = {};                                   // relaya tags de cliente (+...) e devolve com msgid
          for (const kv of tags.split(';')) if (kv[0] === '+') { const [k, v] = kv.split('='); client[k] = v; }
          return raw(`${tagStr(client)}:${nick()}!u@h PRIVMSG ${target} :${trailing}`);
        }
        case 'NOTICE': {
          const m = /^\x01VERSION (.*?)\x01?$/.exec(trailing || '');
          if (m) state.ctcpVersion = m[1];
          return;
        }
        case 'QUIT': raw('ERROR :Closing link'); return sock.end();
      }
    };
    sock.on('data', (d) => {
      st.buf += d;
      let i;
      while ((i = st.buf.search(/\r?\n/)) >= 0) { const l = st.buf.slice(0, i); st.buf = st.buf.slice(st.buf[i] === '\r' ? i + 2 : i + 1); if (l) handle(l); }
    });
    sock.on('error', () => {});
  };

  const server = opts.tls
    ? tls.createServer({ key: certs.key, cert: certs.cert, requestCert: true, rejectUnauthorized: false }, onConn)
    : net.createServer(onConn);
  await new Promise((r) => server.listen(opts.port, '127.0.0.1', r));
  return {
    port: server.address().port, log, received, state, clientPem: certs && certs.clientPem,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections && server.closeAllConnections(); setTimeout(r, 200); }),
  };
}

module.exports = { start };

if (require.main === module) {
  const a = Object.fromEntries(process.argv.slice(2).map((x) => { const [k, v] = x.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
  const o = { port: +a.port || 6667, tls: !!a.tls, cap: !a['no-cap'], quiet: false };
  if (a.caps) o.caps = a.caps.split(',');
  if (a.sasl) o.sasl = a.sasl;
  if (a.account) { const [user, pass] = a.account.split(':'); o.account = { user, pass }; }
  start(o).then((m) => {
    console.log(`Mock IRC em 127.0.0.1:${m.port}${o.tls ? ' (TLS)' : ''} — cap=${o.cap} sasl=${o.sasl || 'PLAIN,EXTERNAL'}`);
    if (m.clientPem) console.log('Certificado cliente para EXTERNAL:', m.clientPem);
  });
}
