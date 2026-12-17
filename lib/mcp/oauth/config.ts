/**
 * OAuth 2.1 do MCP do CRM — endereços, escopos e prazos.
 *
 * O CRM é o servidor de autorização do PRÓPRIO recurso (`/api/mcp`), seguindo a
 * especificação de autorização do MCP: metadados do recurso (RFC 9728), do
 * servidor (RFC 8414), registro dinâmico (RFC 7591), código com PKCE S256 e
 * rotação de refresh token. Existe porque o ChatGPT (e outros clientes) não
 * deixa colar um `Authorization: Bearer dsk_…` — só oferece OAuth ou "sem
 * autenticação" — e chave na URL é proibida (anti-pattern 12).
 *
 * A ORIGEM vem de `NEXT_PUBLIC_APP_URL`, nunca do `Host` da requisição: o
 * `issuer` e o `resource` são o que o cliente confere, e um cabeçalho forjado
 * não pode escolher para onde o consentimento aponta. Instalação com
 * `NEXT_PUBLIC_APP_URL` errado anuncia endereços errados — e o cliente recusa,
 * em vez de conectar no lugar errado.
 */
import { env } from "@/lib/env";

export const OPERACIONAIS = ["mcp:read", "mcp:write"] as const;
export const ESCOPOS_MCP = [...OPERACIONAIS, "config:read", "config:write"] as const;
export type EscopoMcp = (typeof ESCOPOS_MCP)[number];

/** Prazos, em segundos. */
export const PRAZOS = {
  /** Código de autorização: uso único, o suficiente para o redirecionamento. */
  codigo: 5 * 60,
  /** Access token (`dsk_…`): curto, porque é o que viaja em toda chamada. */
  acesso: 60 * 60,
  /** Refresh token: renovado a cada uso; conexão parada 60 dias pede novo consentimento. */
  refresh: 60 * 24 * 60 * 60,
} as const;

export interface EnderecosOAuth {
  issuer: string;
  recurso: string;
  autorizacao: string;
  token: string;
  registro: string;
  revogacao: string;
  metadadosDoRecurso: string;
  metadadosDoServidor: string;
}

/** Origem pública da instalação (`https://crm.exemplo.com`), sem barra no fim. */
export function origemPublica(): string {
  return new URL(env.NEXT_PUBLIC_APP_URL).origin;
}

export function enderecosOAuth(origem: string = origemPublica()): EnderecosOAuth {
  return {
    issuer: origem,
    recurso: `${origem}/api/mcp`,
    autorizacao: `${origem}/api/mcp/oauth/authorize`,
    token: `${origem}/api/mcp/oauth/token`,
    registro: `${origem}/api/mcp/oauth/register`,
    revogacao: `${origem}/api/mcp/oauth/revoke`,
    metadadosDoRecurso: `${origem}/.well-known/oauth-protected-resource`,
    metadadosDoServidor: `${origem}/.well-known/oauth-authorization-server`,
  };
}

/** null = ausente. Lista vazia = pedido inválido, nunca usar o padrão. */
export function escoposPedidos(scope: string | null | undefined): EscopoMcp[] | null {
  if (scope == null) return null;
  const pedidos = new Set(scope.trim().split(/\s+/));
  const conhecidos = ESCOPOS_MCP.filter((e) => pedidos.has(e));
  return conhecidos.length === pedidos.size ? conhecidos : [];
}

/** Clientes antigos incluem estes auxiliares na autorização. Nunca são permissões. */
export function escoposOferecidos(scope?: string): EscopoMcp[] {
  const filtrado = scope?.split(/\s+/).filter(s => s !== "openid" && s !== "offline_access").join(" ");
  return escoposPedidos(filtrado) ?? [...OPERACIONAIS];
}

/** O recurso pedido (RFC 8707) é este MCP? Ausente vale: o recurso é implícito. */
export function recursoConfere(pedido: string | null | undefined, recurso: string): boolean {
  if (!pedido) return true;
  return pedido.replace(/\/+$/, "") === recurso.replace(/\/+$/, "");
}
