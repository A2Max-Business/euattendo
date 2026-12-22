import { createHash } from "node:crypto";

const URL_REF_PREFIX = "https://mcp-config.invalid/url/";
const REDACTED = "[REDACTED]";

/**
 * Chaves cujo valor nunca deve sair em respostas administrativas MCP.
 * Inclui segredos, credenciais, headers de autenticação, links de aceite
 * com token e identificadores internos de sessão de transporte.
 */
const CHAVE_SENSIVEL =
  /(secret|password|passwd|authorization|api[_-]?key|private[_-]?key|encrypted|client_secret|token_hash|accept_url|session_name|pairing_code)/i;
const CHAVE_TOKEN_EXATA = /^(token|access_token|refresh_token|bearer)$/i;

/**
 * Padrões de segredos que podem aparecer acidentalmente dentro de textos livres
 * (ex.: prompts, descrições, notas, conteúdo de conhecimento).
 */
const PADROES_SEGREDO_TEXTO: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\b(?:dsk|dsr|dco|dcs)_[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-(?:proj-|live-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:sk_live|sk_test|pk_live|ghp|gho|github_pat|xoxb|xoxp)_[A-Za-z0-9_-]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

/** Referência opaca e determinística para URLs externas em configurações. */
export function referenciaOpacaDeUrl(url: string): string {
  return URL_REF_PREFIX + createHash("sha256").update(url).digest("hex");
}

export function ehReferenciaOpacaDeUrl(url: string): boolean {
  return url.startsWith(URL_REF_PREFIX);
}

/** Mascara padrões conhecidos de segredos dentro de textos livres. */
export function mascararSegredosEmTexto(texto: string): string {
  let resultado = texto;
  for (const padrao of PADROES_SEGREDO_TEXTO) {
    resultado = resultado.replace(padrao, REDACTED);
  }
  return resultado;
}

/**
 * Remove recursivamente chaves sensíveis, mascara URLs externas e redige
 * padrões de segredos em textos livres antes de retornar ao cliente MCP.
 */
export function redigirConfiguracao(valor: unknown): unknown {
  if (typeof valor === "string") {
    return mascararSegredosEmTexto(valor);
  }
  if (Array.isArray(valor)) {
    return valor.map(redigirConfiguracao);
  }
  if (valor === null || typeof valor !== "object") {
    return valor;
  }
  const entrada = Object.entries(valor as Record<string, unknown>);
  const saida: Record<string, unknown> = {};
  for (const [chave, item] of entrada) {
    if (CHAVE_SENSIVEL.test(chave) || CHAVE_TOKEN_EXATA.test(chave)) {
      continue;
    }
    if (chave === "url" && typeof item === "string") {
      saida[chave] = referenciaOpacaDeUrl(item);
      continue;
    }
    saida[chave] = redigirConfiguracao(item);
  }
  return saida;
}
