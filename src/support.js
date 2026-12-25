'use strict';
// Link opcional de apoio ao projeto (o Fio é gratuito). Só é aberto no navegador do sistema
// se for https:// e o domínio estiver na allowlist abaixo. O renderer nunca informa a URL:
// ele só pede "abrir apoio" e o main usa a constante validada.

// Preencha com o seu canal global (GitHub Sponsors, Ko-fi, Open Collective, Liberapay...).
// Vazio = nenhum link aparece em /about nem no menu.
const SUPPORT_URL = '';

const ALLOWED_HOSTS = [
  'github.com', 'ko-fi.com', 'opencollective.com', 'liberapay.com', 'patreon.com', 'buymeacoffee.com',
];

// Retorna a URL normalizada se for segura; senão null.
function validateSupportUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password || u.port) return null;               // sem credenciais embutidas / portas exóticas
  const host = u.hostname.toLowerCase();
  const ok = ALLOWED_HOSTS.some((h) => host === h || host.endsWith('.' + h));   // "evilko-fi.com" não passa
  return ok ? u.href : null;
}

// FIO_SUPPORT_URL permite empacotadores/forks trocarem o canal — passa pela mesma validação.
const supportUrl = () => validateSupportUrl(process.env.FIO_SUPPORT_URL || SUPPORT_URL);

module.exports = { ALLOWED_HOSTS, validateSupportUrl, supportUrl };
