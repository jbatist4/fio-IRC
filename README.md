# Fio — cliente IRC

Cliente IRC desktop (Electron) com identidade de "linhas de fio": mensagens do mesmo autor ficam ligadas por um fio vertical, respostas (`nick: texto`) ganham um fio curvo até a mensagem original, e tudo é separado por hairlines de 1px.

## Uso
```
npm install
npm start          # ou: npx fio
```
Pacote: `fio-irc` (privado; o nome `fio` no npm pertence a outro projeto). Comando: `fio`.

## Comandos
`/help` lista todos. Novos: `/theme [auto|dark|light]`, `/about`.

## Tema
Tokens em [src/style.css](src/style.css) (`:root`): cores, espaçamentos (`--sp-*`), raio, espessura (`--hair`), larguras. Escuro é o padrão; claro e automático via `data-theme`.

## CTCP VERSION
`Fio <versão> (Electron <v>; <plataforma>) — fio-irc`

## Migração
Antes do rename o app era o protótipo "mirc-like". As configurações passam a usar a chave `fio.cfg` (lê a chave antiga `cfg` como fallback) e o diretório de dados do Electron agora é `Fio`. Se existir config no diretório antigo, basta reabrir o diálogo de conexão uma vez. Senhas nunca são salvas.

## IRCv3
- **CAP**: `CAP LS 302` → `CAP REQ` (um por capability) → `CAP END`. Pede `message-tags`, `server-time`, `echo-message`, `multi-prefix` (e `sasl` se configurado). Servidor sem CAP (421 ou silêncio por 8s) → registro IRC clássico.
- **Respostas**: `msgid` + `+draft/reply`. Botão ↩ na linha (ou Esc para cancelar). Sem `message-tags`, envia `nick: texto` e o recebimento usa a heurística das últimas 80 mensagens.
- **SASL** `PLAIN` e `EXTERNAL` (só com TLS; certificado cliente = .pem com cert + chave). PLAIN sem TLS é bloqueado antes de conectar. Se falhar e "Exigir SASL" estiver marcado (padrão), desconecta. Senhas nunca são salvas nem registradas.
- `FIO_DEBUG_WIRE=1` imprime o tráfego no console com segredos removidos. `FIO_TLS_INSECURE=1` aceita certificado autoassinado (**só para testes**).

## Testes
```
npm run mock -- --tls --sasl=PLAIN,EXTERNAL --account=alice:secret   # mock manual (veja tools/mock-irc.js)
npm run test:smoke                                                   # 42 verificações ponta a ponta
npx fio --version                                                    # identidade real: nome, versão, diretório de dados
```

## Fora de escopo por enquanto
DCC, logs em disco, reconexão automática, SCRAM, chathistory.
