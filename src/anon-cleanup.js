'use strict';
// Perfis temporários do `fio --incognito` ficam em %TEMP%\fio-anon-<pid>-<6 chars>.
// Se o processo for morto à força o diretório sobra; na próxima inicialização ele é removido,
// exceto quando o PID dono ainda está vivo (outra instância anônima em execução).
const fs = require('fs'), os = require('os'), path = require('path');

const PREFIX = 'fio-anon-';
const dirPrefix = (pid) => `${PREFIX}${pid}-`;                       // para fs.mkdtempSync (+ 6 chars aleatórios)
const RE_PID = /^fio-anon-(\d+)-[A-Za-z0-9]{6}$/;
const RE_LEGACY = /^fio-anon-[A-Za-z0-9]{6}$/;                       // versões antigas, sem PID no nome

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }                          // sinal 0 = só testa existência
  catch (e) { return e.code === 'EPERM'; }                            // EPERM = existe, de outro usuário
}

// Remove órfãs. Só toca diretórios (nunca symlinks/arquivos) cujo nome bate EXATAMENTE com o padrão.
// PID reaproveitado por outro processo vivo => a pasta é mantida (erra para o lado seguro).
function cleanOrphans({ tmp = os.tmpdir(), isAlive = pidAlive, selfPid = process.pid, now = Date.now(), legacyMs = 3600e3 } = {}) {
  const res = { removed: [], kept: [], failed: [] };
  let names; try { names = fs.readdirSync(tmp); } catch { return res; }
  for (const name of names) {
    const mp = RE_PID.exec(name), legacy = !mp && RE_LEGACY.test(name);
    if (!mp && !legacy) continue;
    const p = path.join(tmp, name);
    let st; try { st = fs.lstatSync(p); } catch { continue; }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    const pid = mp ? Number(mp[1]) : 0;
    const inUse = mp ? (pid === selfPid || isAlive(pid)) : now - st.mtimeMs < legacyMs;
    if (inUse) { res.kept.push(name); continue; }
    try { fs.rmSync(p, { recursive: true, force: true }); res.removed.push(name); } catch { res.failed.push(name); }
  }
  return res;
}

module.exports = { dirPrefix, cleanOrphans, pidAlive };
