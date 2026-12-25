#!/usr/bin/env node
// Atalho `fio`: abre o cliente Fio via Electron.
const { spawn } = require('child_process');
const path = require('path');
const electron = require('electron'); // em Node, retorna o caminho do executável
spawn(electron, [path.join(__dirname, '..'), ...process.argv.slice(2)], { stdio: 'inherit' })
  .on('exit', (code) => process.exit(code ?? 0));
