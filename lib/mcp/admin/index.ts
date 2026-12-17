/**
 * Catálogo administrativo externo (V2.2-A leitura + V2.2-B escrita segura).
 *
 * Separado fisicamente do catálogo operacional (`lib/mcp/tools/index.ts`).
 * Nunca importado pelo runtime de agentes internos (`lib/ai/runtime/*`).
 * Consumido exclusivamente por `lib/mcp/server.ts` na porta HTTP `/api/mcp`.
 *
 * Operações críticas (publicação, pausa, arquivamento, desativação de fluxos,
 * liberação pública de IA em canal, alteração de papéis/membros) permanecem
 * BLOQUEADAS e NÃO registradas até a implementação de um fluxo de confirmação
 * humana verificável pelo servidor.
 */
import type { McpAuthResult } from "../auth";
import {
  criarFerramentasEscritaAgentes,
  criarFerramentasLeituraAgentes,
} from "./agentes";
import { podeDescobrirFerramentaAdministrativa } from "./autorizacao";
import {
  criarFerramentasEscritaAutomacoes,
  criarFerramentasLeituraAutomacoes,
} from "./automacoes";
import {
  criarFerramentasEscritaCanais,
  criarFerramentasLeituraCanais,
} from "./canais";
import {
  criarFerramentasEscritaConhecimento,
  criarFerramentasLeituraConhecimento,
} from "./conhecimento";
import { criarFerramentasLeituraEquipes } from "./equipes";
import {
  criarFerramentasEscritaFollowups,
  criarFerramentasLeituraFollowups,
} from "./followups";
import {
  criarFerramentasEscritaFunis,
  criarFerramentasLeituraFunis,
} from "./funis";
import {
  criarFerramentasEscritaProdutos,
  criarFerramentasLeituraProdutos,
} from "./produtos";
import type { AdminToolDefinition } from "./tipos";

export const ADMIN_READ_TOOL_NAMES = [
  // Agentes (5)
  "crm_admin_list_agents",
  "crm_admin_get_agent",
  "crm_admin_list_agent_versions",
  "crm_admin_get_agent_version",
  "crm_admin_get_agent_options",
  // Funis (1)
  "crm_admin_list_pipelines",
  // Conhecimento (3)
  "crm_admin_list_knowledge",
  "crm_admin_get_knowledge",
  "crm_admin_read_knowledge_content",
  // Follow-ups (2)
  "crm_admin_list_followup_flows",
  "crm_admin_get_followup_flow",
  // Automações (1)
  "crm_admin_list_automations",
  // Canais (2)
  "crm_admin_list_channels",
  "crm_admin_get_channel_ai_access",
  // Produtos (1)
  "crm_admin_list_products",
  // Equipes (2)
  "crm_admin_list_invites",
  "crm_admin_list_team_members",
] as const;

export const ADMIN_WRITE_TOOL_NAMES = [
  // Agentes — rascunho, edição e teste sandbox (5)
  "crm_admin_create_agent",
  "crm_admin_update_agent",
  "crm_admin_create_agent_version",
  "crm_admin_update_agent_draft",
  "crm_admin_test_agent_version",
  // Funis — criação e edição (2)
  "crm_admin_create_pipeline",
  "crm_admin_update_pipeline",
  // Conhecimento — cadastro, atualização e reindexação (3)
  "crm_admin_add_knowledge",
  "crm_admin_update_knowledge",
  "crm_admin_reindex_knowledge",
  // Follow-ups — rascunho e edição (2)
  "crm_admin_create_followup_flow",
  "crm_admin_update_followup_flow",
  // Automações — criação pausada e edição segura/desativação (2)
  "crm_admin_create_automation",
  "crm_admin_update_automation",
  // Produtos — criação e edição/desativação reversível (2)
  "crm_admin_create_product",
  "crm_admin_update_product",
  // Canais — renomear, criar idempotente e reconectar suave (3)
  "crm_admin_rename_channel",
  "crm_admin_create_channel",
  "crm_admin_reconnect_channel",
] as const;

/**
 * Ferramentas críticas mantidas explicitamente BLOQUEADAS (não registradas)
 * até existir mecanismo de confirmação humana verificável pelo servidor.
 */
export const ADMIN_BLOCKED_CRITICAL_TOOLS = [
  "crm_admin_publish_agent",
  "crm_admin_pause_agent",
  "crm_admin_archive_agent",
  "crm_admin_archive_pipeline",
  "crm_admin_archive_knowledge",
  "crm_admin_publish_followup_flow",
  "crm_admin_disable_followup_flow",
  "crm_admin_rollback_followup_flow",
  "crm_admin_set_channel_disabled",
  "crm_admin_set_channel_ai_access",
  "crm_admin_invite_members",
  "crm_admin_change_member_role",
  "crm_admin_revoke_member",
  "crm_admin_reactivate_member",
] as const;

/** Ferramentas vedadas por política nesta etapa (exclusão definitiva / código sensível). */
export const ADMIN_EXCLUDED_BY_POLICY_TOOLS = [
  "crm_admin_delete_automation",
  "crm_admin_delete_product",
  "crm_admin_get_pairing_code",
] as const;

/** Monta apenas as ferramentas de leitura administrativa autorizadas. */
export function createAdminReadTools(auth: McpAuthResult): AdminToolDefinition[] {
  if (!podeDescobrirFerramentaAdministrativa(auth, "config:read")) {
    return [];
  }
  const leitura: AdminToolDefinition[] = [
    ...criarFerramentasLeituraAgentes(auth),
    ...criarFerramentasLeituraFunis(auth),
    ...criarFerramentasLeituraConhecimento(auth),
    ...criarFerramentasLeituraFollowups(auth),
    ...criarFerramentasLeituraAutomacoes(auth),
    ...criarFerramentasLeituraCanais(auth),
    ...criarFerramentasLeituraProdutos(auth),
    ...criarFerramentasLeituraEquipes(auth),
  ];
  return leitura.filter((tool) =>
    podeDescobrirFerramentaAdministrativa(auth, tool.requiresScope, tool.additionalScope),
  );
}

/** Monta apenas as ferramentas de escrita administrativa seguras autorizadas. */
export function createAdminWriteTools(auth: McpAuthResult): AdminToolDefinition[] {
  if (!podeDescobrirFerramentaAdministrativa(auth, "config:write")) {
    return [];
  }
  const escrita: AdminToolDefinition[] = [
    ...criarFerramentasEscritaAgentes(auth),
    ...criarFerramentasEscritaFunis(auth),
    ...criarFerramentasEscritaConhecimento(auth),
    ...criarFerramentasEscritaFollowups(auth),
    ...criarFerramentasEscritaAutomacoes(auth),
    ...criarFerramentasEscritaProdutos(auth),
    ...criarFerramentasEscritaCanais(auth),
  ];
  return escrita.filter((tool) =>
    podeDescobrirFerramentaAdministrativa(auth, tool.requiresScope, tool.additionalScope),
  );
}

/**
 * Monta todas as ferramentas administrativas autorizadas para esta requisição
 * (`config:read` e/ou `config:write`, conforme prova validada pela V2.1.1).
 */
export function createAdminTools(auth: McpAuthResult): AdminToolDefinition[] {
  return [...createAdminReadTools(auth), ...createAdminWriteTools(auth)];
}

export {
  AdminConfirmationRequiredError,
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";
export {
  exigirAutorizacaoAdministrativa,
  podeDescobrirFerramentaAdministrativa,
} from "./autorizacao";
export {
  ehReferenciaOpacaDeUrl,
  mascararSegredosEmTexto,
  redigirConfiguracao,
  referenciaOpacaDeUrl,
} from "./mascaramento";
export { restaurarUrlsESegredosDeAcoes } from "./automacoes";
