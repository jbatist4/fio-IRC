# Fio — cliente IRC

Cliente IRC desktop (Electron) com identidade de "linhas de fio": mensagens do mesmo autor ficam ligadas por um fio vertical, respostas (`nick: texto`) ganham um fio curvo até a mensagem original, e tudo é separado por hairlines de 1px.

## Uso
```
npm install
npm start          # ou: npx fio
```
Pacote: `fio-irc` (privado; o nome `fio` no npm pertence a outro projeto). Comando: `fio`.

## Apoiar o Fio
O Fio é **gratuito**; apoiar é totalmente opcional. Se quiser ajudar, use um dos canais globais configurados em [.github/FUNDING.yml](.github/FUNDING.yml) (GitHub Sponsors, Ko-fi, Open Collective, Liberapay…). O link também aparece em `/about` e em Ajuda → Apoiar o Fio quando `SUPPORT_URL` estiver preenchida em [src/support.js](src/support.js); ele só abre no navegador se for `https://` e de um domínio da allowlist.

## Comandos
`/help` lista todos. Novos: `/theme [auto|dark|light]`, `/about`, `/incognito` (`/anon`).

## Tema
Tokens em [src/style.css](src/style.css) (`:root`): cores, espaçamentos (`--sp-*`), raio, espessura (`--hair`), larguras. Escuro é o padrão; claro e automático via `data-theme`.

## CTCP VERSION
`Fio <versão> (Electron <v>; <plataforma>) — fio-irc`

## Migração
Antes do rename o app era o protótipo "mirc-like". As configurações passam a usar a chave `fio.cfg` (lê a chave antiga `cfg` como fallback) e o diretório de dados do Electron agora é `Fio`. Se existir config no diretório antigo, basta reabrir o diálogo de conexão uma vez. Senhas nunca são salvas.

## Modo anônimo
`/incognito` (ou `/anon`) abre uma **janela anônima** (indicador "anônimo" e fio tracejado na barra superior); `/incognito off` nela, ou fechá-la, apaga tudo e sai do modo. Nessa janela: sessão do Electron só em memória (sem cache, cookies ou armazenamento em disco), nada vai para `fio.cfg` (redes, apelido, canais, tema), sem logs/diagnóstico de rede (`FIO_DEBUG_WIRE` é ignorado), senhas e SASL zerados da memória e buffers limpos ao sair. `fio --incognito` inicia o app inteiro assim, com um perfil temporário apagado ao encerrar.

Detalhes: o título da janela anônima é sempre genérico (sem nome de canal/rede); links só abrem no navegador do sistema no **segundo clique** (o primeiro avisa que o histórico do navegador está fora do modo anônimo); corretor ortográfico desligado. Perfis temporários de `--incognito` (`%TEMP%\fio-anon-<pid>-xxxxxx`) deixados por um encerramento forçado são removidos na próxima inicialização, ignorando os de PIDs ainda ativos.

**O que o modo anônimo NÃO faz:** não impede logs do servidor ou de bouncer, nem de outras pessoas no canal, e **não esconde seu IP** do servidor. Também não controla o que o sistema faz fora do app: área de transferência, memória swap/hibernação e antivírus/EDR. Com a janela normal aberta, a janela anônima compartilha o processo e o diretório de dados com ela (mas usa sessão só em memória); para isolamento total use `fio --incognito`.

## IRCv3
- **CAP**: `CAP LS 302` → `CAP REQ` (um por capability) → `CAP END`. Pede `message-tags`, `server-time`, `echo-message`, `multi-prefix` (e `sasl` se configurado). Servidor sem CAP (421 ou silêncio por 8s) → registro IRC clássico.
- **Respostas**: `msgid` + `+draft/reply`. Botão ↩ na linha (ou Esc para cancelar). Sem `message-tags`, envia `nick: texto` e o recebimento usa a heurística das últimas 80 mensagens.
- **SASL** `PLAIN` e `EXTERNAL` (só com TLS; certificado cliente = .pem com cert + chave). PLAIN sem TLS é bloqueado antes de conectar. Se falhar e "Exigir SASL" estiver marcado (padrão), desconecta. Senhas nunca são salvas nem registradas.
- `FIO_DEBUG_WIRE=1` imprime o tráfego no console com segredos removidos. `FIO_TLS_INSECURE=1` aceita certificado autoassinado (**só para testes**).

## Testes
```
npm run mock -- --tls --sasl=PLAIN,EXTERNAL --account=alice:secret   # mock manual (veja tools/mock-irc.js)
npm run test:smoke                                                   # 71 verificações ponta a ponta (IRCv3, SASL, apoio, modo anônimo)
npm run test:incognito                                               # prova que `fio --incognito` não grava nada no diretório Fio e que órfãs em %TEMP% são limpas
npx fio --version                                                    # identidade real: nome, versão, diretório de dados
```

## Fora de escopo por enquanto
DCC, logs em disco, reconexão automática, SCRAM, chathistory.
