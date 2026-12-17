/**
 * Guardas de descoberta e execução das ferramentas administrativas externas.
 *
 * Reutiliza integralmente a prova administrativa da V2.1.1:
 *   - `auth.configAutorizada === true`
 *   - `configuracaoConferida(...)` (WeakMap privado de `lib/mcp/auth.ts`,
 *     preenchido somente após `fn_mcp_oauth_config_autorizada` retornar `true`)
 *   - `exigeEscopoDoTokenDeIntegracao(ctx, escopo)`
 *
 * Agentes internos nunca possuem `configAutorizada` nem entrada no WeakMap e
 * portanto nunca descobrem nem conseguem executar ferramentas administrativas.
 */
import {
  ESCOPO_SO_MCP,
  McpAuthError,
  configuracaoConferida,
  ensureRole,
  ensureScope,
  type McpAuthResult,
} from "../auth";
import { exigeEscopoDoTokenDeIntegracao } from "../escopo-do-token";
import type { McpContext } from "../types";

import type { AdminScope } from "./tipos";

export function podeDescobrirFerramentaAdministrativa(
  auth: McpAuthResult,
  escopo: AdminScope,
  escopoAdicional?: "mcp:read" | "mcp:write",
): boolean {
  if (!auth.configAutorizada || auth.orgSuspensa) return false;
  if (auth.actor.type !== "api_token" || auth.actor.id !== auth.apiTokenId) return false;
  if (auth.role !== "admin") return false;
  if (!auth.scopes.includes(ESCOPO_SO_MCP) || !auth.scopes.includes(escopo)) return false;
  if (escopoAdicional && !auth.scopes.includes(escopoAdicional)) return false;
  return configuracaoConferida(auth.scopes, auth.organizationId, auth.apiTokenId, escopo);
}

export function exigirAutorizacaoAdministrativa(
  ctx: McpContext,
  auth: McpAuthResult,
  escopo: AdminScope,
  escopoAdicional?: "mcp:read" | "mcp:write",
): void {
  if (auth.orgSuspensa) {
    throw new McpAuthError(
      -32002,
      403,
      "Organization suspended: administrative tools are unavailable.",
      "org_suspended",
    );
  }
  if (
    ctx.contatoDoTurno ||
    ctx.organizationId !== auth.organizationId ||
    ctx.apiTokenId !== auth.apiTokenId
  ) {
    throw new McpAuthError(-32002, 403, "Administrative OAuth grant required.", "forbidden_role");
  }
  ensureRole(auth.role, "admin");
  exigeEscopoDoTokenDeIntegracao(ctx, escopo);
  if (escopoAdicional) {
    ensureScope(auth.scopes, escopoAdicional);
  }
}

export function redigirArgsAdministrativos(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const resumo: Record<string, unknown> = { fields: Object.keys(args) };
  for (const chave of ["id", "agent_id", "version_id", "surface", "include_archived", "pagina"]) {
    const valor = args[chave];
    if (typeof valor === "string" || typeof valor === "boolean" || typeof valor === "number") {
      resumo[chave] = valor;
    }
  }
  return resumo;
}
