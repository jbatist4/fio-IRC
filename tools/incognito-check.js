#!/usr/bin/env node
'use strict';
// Prova que `fio --incognito` não grava nada no diretório de dados "Fio".
//   node tools/incognito-check.js
// 1) snapshot do diretório; 2) controle: execução NORMAL (deve alterar); 3) execução --incognito (não pode alterar).
const { spawn, spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const electron = require('electron');          // em Node: caminho do executável
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dataDir = /^dados: (.+)$/m.exec(spawnSync(electron, [root, '--version'], { encoding: 'utf8' }).stdout || '')?.[1]?.trim();
if (!dataDir) { console.error('não consegui descobrir o diretório de dados (fio --version)'); process.exit(2); }

function snapshot(dir) {
  const out = new Map();
  (function walk(d) {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else { const s = fs.statSync(p); out.set(path.relative(dir, p), `${s.size}:${s.mtimeMs}`); }
    }
  })(dir);
  return out;
}
const diff = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k));
const anonDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('fio-anon-'));
const deadPid = () => new Promise((res) => { const c = spawn(process.execPath, ['-e', '0']); const p = c.pid; c.on('exit', () => res(p)); });

async function run(args, ms = 7000) {
  const child = spawn(electron, [root, ...args], { stdio: 'ignore' });
  let exited = false; child.on('exit', () => { exited = true; });
  await sleep(ms / 2);
  const tmpWhileRunning = anonDirs().length;
  await sleep(ms / 2);
  const aliveAtEnd = !exited;
  child.kill(); await sleep(1500);
  return { aliveAtEnd, tmpWhileRunning };
}

(async () => {
  console.log('diretório de dados:', dataDir);
  const before = snapshot(dataDir);
  const leftBefore = anonDirs().length;

  await run([]);                                   // controle
  const afterNormal = snapshot(dataDir);
  const ctl = diff(before, afterNormal);

  const r = await run(['--incognito']);
  const afterAnon = snapshot(dataDir);
  const anon = diff(afterNormal, afterAnon);

  console.log(`controle (execução normal) alterou ${ctl.length} arquivo(s) — ${ctl.length ? 'método detecta escrita' : 'ATENÇÃO: controle não detectou nada'}`);
  console.log(`--incognito: app ficou de pé: ${r.aliveAtEnd}; perfil temporário durante a execução: ${r.tmpWhileRunning}`);
  console.log(`--incognito alterou ${anon.length} arquivo(s) em ${dataDir}`);
  anon.forEach((k) => console.log('   ~', k));
  const leftAfter = anonDirs().length;
  const killed = anonDirs().filter((n) => /^fio-anon-\d+-/.test(n));
  console.log(`perfil do --incognito morto à força ficou em %TEMP%: ${leftAfter - leftBefore} (nome com PID: ${killed.length === leftAfter - leftBefore})`);

  // limpeza de órfãs na próxima inicialização: planta uma órfã (PID morto) e uma "viva" (este processo)
  const pid = await deadPid();
  const orphan = path.join(os.tmpdir(), `fio-anon-${pid}-Plant1`), live = path.join(os.tmpdir(), `fio-anon-${process.pid}-Plant2`);
  fs.mkdirSync(orphan); fs.mkdirSync(live);
  await run([], 6000);                                  // uma inicialização normal dispara a limpeza
  const orphanGone = !fs.existsSync(orphan), liveKept = fs.existsSync(live);
  const killedGone = killed.every((n) => !fs.existsSync(path.join(os.tmpdir(), n)));
  console.log(`limpeza na inicialização: órfã plantada removida=${orphanGone}; PID vivo mantido=${liveKept}; perfil do processo morto removido=${killedGone}`);
  fs.rmSync(live, { recursive: true, force: true });
  for (const n of anonDirs()) try { fs.rmSync(path.join(os.tmpdir(), n), { recursive: true, force: true }); } catch { /* ignora */ }
  const ok = ctl.length > 0 && r.aliveAtEnd && anon.length === 0 && orphanGone && liveKept && killedGone;
  console.log(ok ? 'OK: nada novo gravado no diretório Fio em modo anônimo' : 'FALHA');
  process.exit(ok ? 0 : 1);
})();
