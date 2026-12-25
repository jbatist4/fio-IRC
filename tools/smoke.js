'use strict';
// Smoke test ponta a ponta: sobe o app Fio de verdade e o conecta ao mock em vários cenários.
//   npx electron tools/smoke.js            (sai com código ≠ 0 se algo falhar)
const { app, BrowserWindow } = require('electron');
const path = require('path');
const mock = require('./mock-irc.js');

process.env.FIO_TLS_INSECURE = '1';          // certificados do mock são autoassinados (só neste teste)
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ← ' + extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let win;
const ev = (js) => win.webContents.executeJavaScript(js);
const waitFor = async (js, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(js)) return true; await sleep(80); } return false; };

// conecta usando o mesmo caminho do diálogo (connect()) e devolve quando registrou ou caiu
async function run(mockOpts, cfg) {
  const m = await mock.start(mockOpts);
  const base = { nick: 'tester', host: '127.0.0.1', port: m.port, tls: !!mockOpts.tls, chans: ['#fio'], sasl: null };
  await ev(`connect(${JSON.stringify({ ...base, ...cfg })})`);
  await waitFor(`(()=>{const s=[...servers.values()].pop();return s.registered||/Desconectado|falhou|SASL: |Não foi possível/.test(s.buffers.get('status').lines.map(l=>l.text).join(' '))})()`);
  await sleep(600);
  const S = `[...servers.values()].pop()`;
  const q = (expr) => ev(`(()=>{const s=${S};return ${expr}})()`);
  return { m, q, status: () => q(`s.buffers.get('status').lines.map(l=>l.text).join('\\n')`), close: () => m.close() };
}
const wireHas = (m, re) => m.received.some((l) => re.test(l));

(async () => {
  await app.whenReady();
  require('../src/main.js');
  await sleep(1200);
  win = BrowserWindow.getAllWindows()[0];
  console.log(`app: ${app.getName()} ${app.getVersion()} — userData=${app.getPath('userData')}\n`);

  // ---- Rename / storage
  // (nome/diretório de dados/versão reais: `npx fio --version`; aqui o appPath é tools/)
  check('título inicial "Fio — cliente IRC"', win.getTitle() === 'Fio — cliente IRC', win.getTitle());
  await ev(`localStorage.removeItem('fio.cfg'); localStorage.setItem('cfg', JSON.stringify({nick:'legado',host:'velho.example',port:6667}))`);
  check('fio.cfg ausente → lê chave antiga "cfg"', (await ev(`JSON.parse(loadCfg()).nick`)) === 'legado');
  await ev(`openDialog()`);
  check('diálogo preenchido pelo fallback', (await ev(`form.nick.value+'@'+form.host.value`)) === 'legado@velho.example');
  await ev(`dlg.classList.add('hidden'); localStorage.setItem('fio.cfg', JSON.stringify({nick:'novo'}))`);
  check('fio.cfg tem prioridade sobre "cfg"', (await ev(`JSON.parse(loadCfg()).nick`)) === 'novo');
  await ev(`localStorage.removeItem('cfg'); localStorage.removeItem('fio.cfg')`);

  // ---- Etapa 0: servidor clássico (sem CAP) + CTCP VERSION
  let r = await run({ cap: false }, {});
  check('sem CAP: registra normalmente (fallback)', await r.q(`s.registered`));
  check('sem CAP: enviou CAP LS 302 e recebeu 421 sem quebrar', wireHas(r.m, /^CAP LS 302$/) && (await r.status()).includes('sem suporte a CAP'));
  check('sem CAP: nenhum CAP END/REQ enviado', !wireHas(r.m, /^CAP (END|REQ)/));
  check('sem CAP: entrou em #fio', await r.q(`s.buffers.get('#fio')?.joined`));
  await sleep(300);
  const ver = r.m.state.ctcpVersion;
  check('CTCP VERSION íntegro: Fio <ver> (Electron 33.x; win32) — fio-irc',
    ver === `Fio ${app.getVersion()} (Electron ${process.versions.electron}; ${process.platform}) — fio-irc` && /^Fio \d+\.\d+\.\d+ \(Electron 33\.\d+\.\d+; win32\) — fio-irc$/.test(ver), ver);
  check('sem tags: reply por heurística "nick:" (joao → maria)', await r.q(`s.buffers.get('#fio').lines.some(l=>l.who==='joao'&&l.reply&&l.reply.who==='maria')`));
  await r.close();

  // ---- Etapa 1+2: CAP + message-tags (msgid / +draft/reply / server-time / echo / multi-prefix)
  r = await run({ sasl: 'none' }, {});
  const w = r.m.received;
  check('CAP: ordem LS 302 → REQ… → END antes do registro', w.indexOf('CAP LS 302') === 0 && w.findIndex((l) => l === 'CAP END') > w.findIndex((l) => l.startsWith('CAP REQ')));
  check('CAP: pediu message-tags, server-time, echo-message, multi-prefix', ['message-tags', 'server-time', 'echo-message', 'multi-prefix'].every((c) => wireHas(r.m, new RegExp(`^CAP REQ :${c}$`))));
  check('CAP: não pediu sasl sem configuração', !wireHas(r.m, /CAP REQ :sasl/));
  check('CAP: capabilities ativas no cliente', await r.q(`['message-tags','server-time','echo-message','multi-prefix'].every(c=>s.cap.enabled.has(c))`));
  check('multi-prefix: maria tem @+', await r.q(`s.buffers.get('#fio').users.get('maria')==='@+'`));
  check('msgid armazenado nas linhas', await r.q(`s.buffers.get('#fio').lines.filter(l=>l.msgid).length>=4`));
  check('+draft/reply resolve para a mensagem de maria pelo msgid', await r.q(`(()=>{const b=s.buffers.get('#fio');const j=b.lines.find(l=>l.who==='joao');const m1=b.lines.find(l=>l.who==='maria');return j.reply&&j.reply.id===m1.id})()`));
  check('sem tag "nick:" NÃO vira reply quando message-tags está ativo', await r.q(`!s.buffers.get('#fio').lines.find(l=>l.who==='carla').reply`));
  check('server-time usado no horário da linha', await r.q(`/^\\d\\d:\\d\\d$/.test(document.querySelector('.line .ts').textContent)`));
  // responder: clica ↩ na fala da maria e envia
  await ev(`switchTo(${await r.q('s.id')}, '#fio')`);
  await ev(`startReply(${await r.q(`s.buffers.get('#fio').lines.find(l=>l.who==='maria').id`)})`);
  check('chip de resposta visível', await ev(`!document.querySelector('#replychip').classList.contains('hidden')`));
  await ev(`command('respondendo por tag')`); await sleep(400);
  check('envio usa @+draft/reply=<msgid>', wireHas(r.m, /^@\+draft\/reply=m\d+ PRIVMSG #fio :respondendo por tag$/), r.m.received.slice(-2).join(' | '));
  check('echo-message: eco do servidor vira linha própria com reply', await r.q(`(()=>{const l=s.buffers.get('#fio').lines.filter(x=>x.cls.includes('l-own')).pop();return l&&l.reply&&l.reply.who==='maria'&&l.msgid})()`));
  check('echo-message: sem duplicar a linha própria', await r.q(`s.buffers.get('#fio').lines.filter(l=>l.text==='respondendo por tag').length===1`));
  check('chip some depois do envio', await ev(`document.querySelector('#replychip').classList.contains('hidden')`));
  await r.close();

  // servidor com CAP mas SEM message-tags → fallback "nick: " no envio e heurística no recebimento
  r = await run({ caps: ['server-time'], sasl: 'none' }, {});
  await ev(`switchTo(${await r.q('s.id')}, '#fio')`);
  await ev(`startReply(${await r.q(`s.buffers.get('#fio').lines.find(l=>l.who==='maria').id`)})`); await ev(`command('oi')`); await sleep(300);
  check('sem message-tags: envio com prefixo "maria: oi"', wireHas(r.m, /^PRIVMSG #fio :maria: oi$/), r.m.received.slice(-2).join(' | '));
  check('sem message-tags: heurística liga o reply recebido', await r.q(`s.buffers.get('#fio').lines.some(l=>l.who==='joao'&&l.reply)`));
  await r.close();

  // ---- Etapa 3: SASL
  const dump = (r) => r.q(`JSON.stringify([...s.buffers.values()].map(b=>b.lines.map(l=>l.text)))+JSON.stringify(s.cfg)+document.body.innerText`);
  const b64pw = Buffer.from('\0alice\0alice\0secret').toString('base64').slice(0, 12);

  r = await run({ tls: true }, { sasl: { mech: 'PLAIN', user: 'alice', required: true }, saslPass: 'secret' });
  check('PLAIN ok: AUTHENTICATE PLAIN → payload → 903 → CAP END → registro', wireHas(r.m, /^AUTHENTICATE PLAIN$/) && r.m.state.authOk === 1 && await r.q(`s.registered`));
  check('PLAIN ok: CAP END só depois do 903', r.m.received.indexOf('CAP END') > r.m.received.findIndex((l) => l.startsWith('AUTHENTICATE ') && l !== 'AUTHENTICATE PLAIN'));
  check('PLAIN ok: statusMsg informa autenticação', /autenticado como alice/.test(await r.status()));
  const txt = await dump(r);
  check('PLAIN ok: senha não aparece em buffers/config/DOM', !txt.includes('secret') && !txt.includes(b64pw), 'vazou');
  check('PLAIN ok: senha limpa da memória após uso', await r.q(`s.cfg.saslPass===null`));
  check('mock redige o payload nos logs', !r.m.log.some((e) => e.line.includes(b64pw)));
  await r.close();

  r = await run({ tls: true }, { sasl: { mech: 'PLAIN', user: 'alice', required: true }, saslPass: 'zzWRONGzz' });
  const st = await r.status();
  check('PLAIN falha: mensagem clara e conexão encerrada (obrigatório)', /SASL PLAIN falhou: .*Conexão encerrada/.test(st) && !(await r.q(`s.registered`)) && !(await r.q(`s.connected`)), st);
  check('PLAIN falha: senha errada não vaza', !(await dump(r)).includes('zzWRONGzz'));
  check('PLAIN falha: QUIT enviado', wireHas(r.m, /^QUIT /));
  await r.close();

  r = await run({ tls: true }, { sasl: { mech: 'PLAIN', user: 'alice', required: false }, saslPass: 'zzWRONGzz' });
  check('PLAIN falha + opcional: segue sem autenticar e registra', await r.q(`s.registered`) && /Continuando sem autenticação/.test(await r.status()));
  await r.close();

  r = await run({ tls: true, sasl: 'none' }, { sasl: { mech: 'PLAIN', user: 'alice', required: true }, saslPass: 'secret' });
  check('servidor sem SASL + obrigatório: erro claro', /não oferece SASL/.test(await r.status()) && !(await r.q(`s.registered`)));
  await r.close();

  r = await run({ tls: true, sasl: 'EXTERNAL' }, { sasl: { mech: 'PLAIN', user: 'alice', required: true }, saslPass: 'secret' });
  check('mecanismo não oferecido: erro claro', /PLAIN não suportado/.test(await r.status()));
  await r.close();

  r = await run({ cap: false }, { tls: false, sasl: { mech: 'PLAIN', user: 'alice', required: true }, saslPass: 'secret' });
  check('PLAIN sem TLS: bloqueado antes de conectar (senha nunca sai)', /sem TLS enviaria a senha/.test(await r.status()) && r.m.state.conns === 0);
  await r.close();

  r = await run({ cap: false }, { tls: false, sasl: { mech: 'EXTERNAL', certPath: 'x.pem', required: true } });
  check('EXTERNAL sem TLS: bloqueado antes de conectar', /EXTERNAL exige TLS/.test(await r.status()) && r.m.state.conns === 0);
  await r.close();

  r = await run({ tls: true }, { sasl: { mech: 'EXTERNAL', certPath: 'Z:/nao/existe.pem', required: true } });
  check('EXTERNAL com certificado ilegível: erro claro', /Não foi possível ler o certificado cliente/.test(await r.status()));
  await r.close();

  // EXTERNAL de verdade: precisa do .pem gerado pelo mock (cliente)
  const mm = await mock.start({ tls: true });
  await ev(`connect(${JSON.stringify({ nick: 'tester', host: '127.0.0.1', port: mm.port, tls: true, chans: ['#fio'], sasl: { mech: 'EXTERNAL', certPath: mm.clientPem, required: true } })})`);
  await waitFor(`[...servers.values()].pop().registered`); await sleep(300);
  check('EXTERNAL via TLS com certificado cliente: autenticado', mm.state.authOk === 1 && await ev(`[...servers.values()].pop().registered`) && wireHas(mm, /^AUTHENTICATE EXTERNAL$/) && wireHas(mm, /^AUTHENTICATE \+$/), JSON.stringify(mm.state));
  await mm.close();

  const bad = results.filter((x) => !x).length;
  console.log(`\n${results.length - bad}/${results.length} verificações OK${bad ? ` — ${bad} FALHA(S)` : ''}`);
  app.exit(bad ? 1 : 0);
})().catch((e) => { console.error('ERRO NO TESTE:', e); app.exit(2); });
