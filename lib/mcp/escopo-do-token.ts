/**
 * ESCOPO EXTRA QUE SÓ UM TOKEN DE INTEGRAÇÃO PAGA.
 *
 * `requiresScope` (`lib/mcp/types.ts`) só conhece `mcp:read`/`mcp:write`, e o
 * runtime do agente nativo monta `ctx` SEM `tokenScopes` (`lib/ai/runtime/agent.ts`)
 * — é assim que as tools distinguem "um token de fora chamando" de "o agente da
 * casa operando o turno". Esta função usa exatamente essa diferença:
 *
 *   • `config:read` e `config:write` sempre exigem concessão OAuth revalidada,
 *     inclusive se o chamador não forneceu tokenScopes. Nos demais casos:
 *   • `ctx.tokenScopes === undefined` → runtime interno; a checagem não se aplica
 *     (o poder do agente já é limitado por `requiresRole` e pelo catálogo ligado
 *     na tela);
 *   • `ctx.tokenScopes` presente → token externo (`/api/mcp` sempre preenche,
 *     `lib/mcp/server.ts`); sem o escopo, a chamada fecha em 403 nomeado.
 *
 * O precedente é `lib/mcp/media-derived-read.ts`, que faz a mesma distinção para
 * `messages:derived:read`. Não se usa `actor.type` porque token com escopo
 * `actor:ai_agent` vira `ai_agent` (`deriveActor`) e passaria batido.
 */
import type { McpContext } from "./types";
import { configuracaoConferida, McpAuthError } from "./auth";

export function exigeEscopoDoTokenDeIntegracao(
  ctx: Pick<McpContext, "tokenScopes"> & Partial<Pick<McpContext, "configAutorizada" | "actor" | "role" | "organizationId" | "apiTokenId">>,
  escopo: string,
): void {
  if (escopo === "config:read" || escopo === "config:write") {
    if (ctx.configAutorizada && ctx.actor?.type === "api_token" && ctx.role === "admin" &&
        ctx.actor.id === ctx.apiTokenId && ctx.tokenScopes?.includes("aud:mcp") &&
        ctx.tokenScopes.includes(escopo) &&
        configuracaoConferida(ctx.tokenScopes, ctx.organizationId, ctx.apiTokenId, escopo)) return;
    throw new McpAuthError(-32002, 403, "Administrative OAuth grant required.", "forbidden_role");
  }
  if (ctx.tokenScopes === undefined) return;
  if (ctx.tokenScopes.includes(escopo)) return;
  throw new McpAuthError(
    -32002,
    403,
    `Token missing required scope '${escopo}'.`,
    "forbidden_role",
  );
}
