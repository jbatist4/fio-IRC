'use strict';
// Helpers puros de IRCv3 (sem acesso a DOM/IPC). Carregado no renderer (global IRCV3)
// e no main/testes via require().
(function (root) {
  const ESC = { ':': ';', s: ' ', r: '\r', n: '\n', '\\': '\\' };

  // message-tags: "a=b;+vendor/key=v\sx;flag" → { a:'b', '+vendor/key':'v x', flag:'' }
  function parseTags(str) {
    const out = Object.create(null);
    if (!str) return out;
    for (const part of str.split(';')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const key = eq < 0 ? part : part.slice(0, eq);
      if (!key) continue;
      out[key] = eq < 0 ? '' : part.slice(eq + 1).replace(/\\(.?)/g, (_, c) => (c in ESC ? ESC[c] : c));
    }
    return out;
  }
  function escapeTag(v) {
    return String(v).replace(/[; \r\n\\]/g, (c) => ({ ';': '\\:', ' ': '\\s', '\r': '\\r', '\n': '\\n', '\\': '\\\\' }[c]));
  }

  // "a b=1,2 c" → Map { a→true, b→'1,2', c→true }
  function parseCapList(str) {
    const m = new Map();
    for (const tok of (str || '').split(' ')) {
      if (!tok) continue;
      const eq = tok.indexOf('=');
      m.set(eq < 0 ? tok : tok.slice(0, eq), eq < 0 ? true : tok.slice(eq + 1));
    }
    return m;
  }

  function b64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  // SASL: payload em pedaços de 400; vazio = "+"; múltiplo exato de 400 termina com "+"
  function authChunks(payload) {
    if (!payload) return ['+'];
    const out = [];
    for (let i = 0; i < payload.length; i += 400) out.push(payload.slice(i, i + 400));
    if (payload.length % 400 === 0) out.push('+');
    return out;
  }
  const saslPlain = (user, pass) => b64(`${user}\0${user}\0${pass}`);

  // Remove segredos de uma linha IRC antes de qualquer log/diagnóstico.
  function redactWire(line) {
    return String(line)
      .replace(/^((?:@\S+ )?AUTHENTICATE )(?!(?:PLAIN|EXTERNAL|SCRAM-[\w-]+|\+|\*)$).+$/i, '$1***')
      .replace(/^((?:@\S+ )?(?:PASS|OPER)\b)(.*)$/i, (_, a, b) => a + (b ? ' ***' : ''))
      .replace(/^((?:@\S+ )?(?:PRIVMSG|NOTICE) +(?:NickServ|ChanServ|AuthServ|NS|CS|Q)\b[^:]*:\s*(?:IDENTIFY|LOGIN|AUTH|REGISTER|GROUP|GHOST|RECOVER|RELEASE)\b).*$/i, '$1 ***');
  }

  const api = { parseTags, escapeTag, parseCapList, b64, authChunks, saslPlain, redactWire };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.IRCV3 = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
