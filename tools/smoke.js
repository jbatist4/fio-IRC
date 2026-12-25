'use strict';
// Smoke test ponta a ponta: sobe o app Fio de verdade e o conecta ao mock em vários cenários.
//   npx electron tools/smoke.js            (sai com código ≠ 0 se algo falhar)
const electron = require('electron');
const { app, BrowserWindow } = electron;
const path = require('path'), fs = require('fs'), os = require('os');
const mock = require('./mock-irc.js');

process.env.FIO_TLS_INSECURE = '1';
// perfil descartável (não toca o diretório real do Fio); capturas para os asserts do modo anônimo
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'fio-smoke-ud-'));
app.setPath('userData', userData);
const opened = [];                                  // URLs que o main tentou abrir no navegador
electron.shell.openExternal = async (u) => { opened.push(u); };
const wireLog = [];                                 // linhas [wire] impressas pelo main
const origLog = console.log;
console.log = (...a) => { const l = a.join(' '); if (l.startsWith('[wire')) wireLog.push(l); else origLog(...a); };
const out = (...a) => origLog(...a);          // certificados do mock são autoassinados (só neste teste)
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); out(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ← ' + extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let win;
const ev = (js) => win.webContents.executeJavaScript(js);
const waitFor = async (js, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(js)) return true; await sleep(80); } return false; };

// conecta usando o mesmo caminho do diálogo (connect()) e devolve quando registrou ou caiu
async function run(mockOpts, cfg) {
  const m = await mock.start(mockOpts);
  const base = { nick: 'tester', host: '127.0.0.1', port: m.port, tls: !!mockOpts.tls, chans: ['#fio'], sasl: null };
  await ev(`connect(${JSON.stringify({ ...base, ...cfg })})`);
  await waitFor(`(()=>{const s=[...servers.values()].pop();return s.registered||/Desconectado|falhou|SASL: (PLAIN|EXTERNAL|mecanismo)|Não foi possível/.test(s.buffers.get('status').lines.map(l=>l.text).join(' '))})()`, 20000);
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
  check('PLAIN ok: AUTHENTICATE PLAIN → payload → 903 → CAP END → registro', wireHas(r.m, /^AUTHENTICATE PLAIN$/) && r.m.state.authOk === 1 && await r.q(`s.registered`), JSON.stringify(r.m.state) + ' ' + (await r.status()).slice(0, 200));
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

  // =====================================================================
  // Apoio (allowlist) + modo anônimo
  // =====================================================================
  const { validateSupportUrl } = require('../src/support.js');
  const good = ['https://ko-fi.com/fio', 'https://github.com/sponsors/fio', 'https://www.Ko-Fi.com/x', 'https://opencollective.com/fio'];
  const evil = ['http://ko-fi.com/x', 'javascript:alert(1)', 'https://ko-fi.com.evil.com/x', 'https://evilko-fi.com/x', 'https://u:p@ko-fi.com/x', 'https://ko-fi.com:8443/x', 'file:///c:/x', 'https://exemplo.org/a', ''];
  check('allowlist: aceita https de ko-fi/github/opencollective', good.every((u) => validateSupportUrl(u)));
  check('allowlist: rejeita http, js:, file:, lookalikes, userinfo, porta, domínio fora da lista', evil.every((u) => validateSupportUrl(u) === null), evil.filter((u) => validateSupportUrl(u)).join(' '));

  const sentinelsAnon = ['ANONNICKQ9', 'ANONCHANQ9', 'ANONMSGQ9', 'ANONDRAFTQ9', 'ANONSASLUSERQ9', 'ANONSASLPWQ9', 'ANONSRVPWQ9'];
  const scan = (dir, words) => {                       // procura os termos (utf8 e utf16le) em TODO arquivo do diretório
    const hits = new Set();
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        let buf; try { buf = fs.readFileSync(p); } catch { continue; }
        for (const w of words) if (buf.includes(Buffer.from(w, 'utf8')) || buf.includes(Buffer.from(w, 'utf16le'))) hits.add(w + ' em ' + path.relative(dir, p));
      }
    })(dir);
    return [...hits];
  };
  const flushAll = async () => { for (const w of BrowserWindow.getAllWindows()) await w.webContents.session.flushStorageData(); await sleep(800); };
  const submitForm = (e, v) => e(`(()=>{const f=document.querySelector('#connForm');for(const [k,x] of Object.entries(${JSON.stringify(v)})){if(f[k].type==='checkbox')f[k].checked=x;else f[k].value=x}f.sasl&&f.sasl.dispatchEvent(new Event('change'));f.requestSubmit()})()`);

  // ---- limpeza de perfis temporários órfãos (fio-anon-<pid>-xxxxxx)
  const { cleanOrphans, dirPrefix } = require('../src/anon-cleanup.js');
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'fio-smoke-sb-'));
  const dead = await new Promise((res) => { const c = require('child_process').spawn('node', ['-e', '0']); const pid = c.pid; c.on('exit', () => res(pid)); });
  const mk = (n, old) => { const p = path.join(sandbox, n); fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'x'), '1'); if (old) fs.utimesSync(p, new Date(Date.now() - 7200e3), new Date(Date.now() - 7200e3)); return p; };
  mk(`${dirPrefix(dead)}AbC123`);                       // PID morto → remove
  mk(`${dirPrefix(process.pid)}Zz9Zz9`);                 // PID vivo (este processo) → mantém
  mk(`${dirPrefix(4)}Live01`);                           // PID 4 (System) vivo/EPERM → mantém
  mk('fio-anon-LegOld', true); mk('fio-anon-LegNew');    // legado: antigo remove, recente mantém
  mk(`${dirPrefix(dead)}nope`);                          // nome fora do padrão (5 chars) → nunca toca
  mk('outra-pasta-qualquer');
  fs.writeFileSync(path.join(sandbox, `${dirPrefix(dead)}FILE01`), 'arquivo, não pasta');
  const cl = cleanOrphans({ tmp: sandbox });
  const left = fs.readdirSync(sandbox).sort();
  check('limpeza: remove órfã de PID morto e legado antigo', cl.removed.length === 2 && !left.includes(`${dirPrefix(dead)}AbC123`) && !left.includes('fio-anon-LegOld'), JSON.stringify(cl));
  check('limpeza: mantém PID vivo (próprio e de outro processo) e legado recente', left.includes(`${dirPrefix(process.pid)}Zz9Zz9`) && left.includes(`${dirPrefix(4)}Live01`) && left.includes('fio-anon-LegNew'), left.join(','));
  check('limpeza: ignora nomes fora do padrão e arquivos', left.includes(`${dirPrefix(dead)}nope`) && left.includes('outra-pasta-qualquer') && left.includes(`${dirPrefix(dead)}FILE01`), left.join(','));
  fs.rmSync(sandbox, { recursive: true, force: true });

  // controle: a janela NORMAL grava preferências (prova que o scan enxerga o que o Fio persiste)
  const mA = await mock.start({ sasl: 'none' }), mB = await mock.start({ sasl: 'none' });
  process.env.FIO_DEBUG_WIRE = '1';
  const wireBefore = wireLog.length;
  await submitForm(ev, { nick: 'CTRLNICKQ1', host: '127.0.0.1', port: mB.port, tls: false, chans: '#CTRLCHANQ1', sasl: '' });
  await waitFor(`[...servers.values()].pop().registered`);
  await flushAll();
  check('controle: janela normal persiste preferências (scan acha CTRLNICKQ1 em disco)', scan(userData, ['CTRLNICKQ1']).length > 0);
  check('controle: com FIO_DEBUG_WIRE a janela normal gera [wire] (com redação)', wireLog.length > wireBefore && !wireLog.some((l) => /AUTHENTICATE [A-Za-z0-9+/=]{8,}/.test(l)));

  const listPaths = (dir) => { const o = new Set(); (function w(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); o.add(path.relative(dir, p)); if (e.isDirectory()) w(p); } })(dir); return o; };
  const pathsBefore = listPaths(userData);

  // /incognito na janela normal abre OUTRA janela (isolada), mantendo a normal
  process.env.FIO_SUPPORT_URL = 'https://ko-fi.com/fio-test';
  await ev(`command('/incognito')`);
  await waitFor(`true`, 10); for (let i = 0; i < 40 && BrowserWindow.getAllWindows().length < 2; i++) await sleep(100);
  const anonWin = BrowserWindow.getAllWindows().find((w) => w !== win);
  check('/incognito abre uma segunda janela', !!anonWin);
  await sleep(1200);
  const ev2 = (js) => anonWin.webContents.executeJavaScript(js);
  check('janela anônima: INFO.incognito, indicador visível, título "Fio — anônimo"',
    (await ev2(`INCOG && !document.querySelector('#anon').classList.contains('hidden') && document.documentElement.dataset.incognito==='1'`)) && anonWin.getTitle() === 'Fio — anônimo', anonWin.getTitle());
  check('janela normal NÃO ganha indicador', await ev(`document.querySelector('#anon').classList.contains('hidden')`));
  check('aviso de limites na ativação (logs de servidor/bouncer, IP)', /logs do servidor\/bouncer/.test(await ev2(`document.body.innerText`)) && /IP/.test(await ev2(`document.body.innerText`)));

  // /about: link de apoio só via main + allowlist
  await ev2(`command('/about')`);
  check('/about mostra "gratuito", versão e link de apoio', /gratuito/.test(await ev2(`document.body.innerText`)) && (await ev2(`!!document.querySelector('a[data-support]')`)));
  check('link de apoio NÃO expõe URL no href (vai pelo IPC)', (await ev2(`document.querySelector('a[data-support]').getAttribute('href')`)) === '#');
  await ev2(`document.querySelector('a[data-support]').click()`); await sleep(300);
  check('clique abre exatamente a URL validada via shell.openExternal', JSON.stringify(opened) === JSON.stringify(['https://ko-fi.com/fio-test']), JSON.stringify(opened));
  for (const bad of ['http://ko-fi.com/x', 'https://evil.example/x', 'javascript:alert(1)']) { process.env.FIO_SUPPORT_URL = bad; await ev2(`window.irc.openSupport()`); }
  await sleep(300);
  check('URL inválida no ambiente nunca chega ao openExternal', opened.length === 1, JSON.stringify(opened));
  process.env.FIO_SUPPORT_URL = 'https://ko-fi.com/fio-test';

  // uso real na janela anônima, em paralelo com a normal (ids de conexão iguais não colidem)
  await submitForm(ev2, { nick: 'ANONNICKQ9', host: '127.0.0.1', port: mA.port, tls: false, chans: '#ANONCHANQ9', sasl: 'PLAIN', saslUser: 'ANONSASLUSERQ9', saslPass: 'ANONSASLPWQ9', pass: 'ANONSRVPWQ9' });
  await waitFor(`1`, 10); for (let i = 0; i < 40; i++) { if (await ev2(`[...servers.values()].some(s=>s.registered)`)) break; await sleep(100); }
  check('PLAIN sem TLS na janela anônima é bloqueado (não conecta)', mA.state.conns === 0 && /sem TLS enviaria/.test(await ev2(`document.body.innerText`)));
  await submitForm(ev2, { nick: 'ANONNICKQ9', host: '127.0.0.1', port: mA.port, tls: false, chans: '#ANONCHANQ9', sasl: '', saslUser: '', pass: 'ANONSRVPWQ9' });
  for (let i = 0; i < 50; i++) { if (await ev2(`[...servers.values()].some(s=>s.registered)`)) break; await sleep(100); }
  await ev2(`switchTo([...servers.values()].pop().id,'#anonchanq9'); document.querySelector('#input').value='ANONDRAFTQ9 rascunho'; command('ANONMSGQ9 mensagem')`); await sleep(400);
  check('isolamento: cada janela falou só com o seu mock (ids iguais, sockets distintos)', mA.state.conns === 1 && mB.state.conns >= 1 && mA.received.some((l) => /PRIVMSG #ANONCHANQ9 :ANONMSGQ9/i.test(l)) && !mB.received.some((l) => /ANON/.test(l)));
  check('storage da janela anônima vazio (fio.cfg/tema não gravados)', (await ev2(`localStorage.length===0 && sessionStorage.length===0 && store.get('fio.cfg')===null`)));
  check('/incognito status', (await ev2(`incognitoCommand('status'); document.body.innerText`)).includes('Modo anônimo: ativo'));
  await flushAll();
  const leaked = scan(userData, sentinelsAnon);
  check('nenhum termo da sessão anônima (nick, canal, mensagem, rascunho, SASL, senhas) gravado no diretório de dados', leaked.length === 0, leaked.join(' ; '));
  check('FIO_DEBUG_WIRE ligado: janela anônima não gera NENHUM [wire]', !wireLog.some((l) => /ANON/i.test(l)));

  // links: no modo anônimo o 1º clique só avisa; o 2º (mesmo link, ≤10s) abre no navegador do sistema
  await ev2(`addLine(curServer(), active.key, 'l-info', null, 'veja https://example.org/ANONLINKQ9')`);
  const before = opened.length;
  await ev2(`document.querySelector('a[href^="https://example.org/ANONLINKQ9"]').click()`); await sleep(300);
  check('anônimo: 1º clique no link NÃO abre o navegador e avisa', opened.length === before && /fora do modo anônimo/.test(await ev2(`document.body.innerText`)), JSON.stringify(opened));
  await ev2(`document.querySelector('a[href^="https://example.org/ANONLINKQ9"]').click()`); await sleep(300);
  check('anônimo: 2º clique abre exatamente aquele link', opened.length === before + 1 && opened[opened.length - 1] === 'https://example.org/ANONLINKQ9', JSON.stringify(opened));
  check('anônimo: título da janela genérico (sem nome de canal/rede)', anonWin.getTitle() === 'Fio — anônimo', anonWin.getTitle());
  await ev(`addLine(curServer(), active.key, 'l-info', null, 'normal https://example.org/NORMALQ9')`);
  const b2 = opened.length;
  await ev(`document.querySelector('a[href^="https://example.org/NORMALQ9"]').click()`); await sleep(300);
  check('janela normal: link abre direto (comportamento inalterado)', opened.length === b2 + 1, JSON.stringify(opened));

  // sair do modo: apaga memória, envia QUIT e fecha a janela
  const state = await ev2(`(()=>{incognitoCommand('off');return [servers.size,document.querySelector('#buffer').textContent.length,document.querySelector('#tree').textContent.length,document.body.innerText.includes('ANON')]})()`);
  check('/incognito off: servidores, buffers, árvore e texto limpos na hora', JSON.stringify(state) === JSON.stringify([0, 0, 0, false]), JSON.stringify(state));
  for (let i = 0; i < 40 && !anonWin.isDestroyed(); i++) await sleep(100);
  check('/incognito off: janela anônima fechou e a normal continua', anonWin.isDestroyed() && !win.isDestroyed());
  check('/incognito off: QUIT chegou ao servidor antes de fechar', mA.received.some((l) => /^QUIT/.test(l)));
  await flushAll();
  const novos = [...listPaths(userData)].filter((p) => !pathsBefore.has(p));
  out(`  (info) caminhos novos no diretório de dados durante a sessão anônima, com a janela normal aberta: ${novos.length ? novos.join(', ') : 'nenhum'}`);
  check('sem partição/perfil anônimo criado em disco (nenhum caminho Partitions/incognito novo)', !novos.some((p) => /partitions|incognito/i.test(p)), novos.join(', '));
  delete process.env.FIO_DEBUG_WIRE;
  await mA.close(); await mB.close();

  const bad = results.filter((x) => !x).length;
  out(`\n${results.length - bad}/${results.length} verificações OK${bad ? ` — ${bad} FALHA(S)` : ''}`);
  app.exit(bad ? 1 : 0);
})().catch((e) => { console.error('ERRO NO TESTE:', e); app.exit(2); });
