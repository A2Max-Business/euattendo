import { z } from "zod";

import { mcpAgentDraftRecords } from "@/lib/ai/agents/create-draft";
import { codigoDoEscopo, mensagemDoEscopo, validarEscopoDaVersao } from "@/lib/ai/agents/escopo";
import { ehNomeDeAgenteRepetido, NOME_DE_AGENTE_EM_USO } from "@/lib/ai/agents/nome-repetido";
import {
  agentMcpCreateSchema,
  agentMcpPatchSchema,
  testRunSchema,
  versionCreateSchema,
  versionPatchSchema,
} from "@/lib/ai/agents/validation";
import { audit } from "@/lib/audit";
import { listarCanaisAtivosParaOpcoes } from "@/lib/channels/sessao-admin";
import { lerAmbiente } from "@/lib/instalacao/ambiente";
import { TOOL_CATALOG } from "@/lib/mcp/tools/catalog";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import { redigirConfiguracao } from "./mascaramento";
import {
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";

const uuid = z.string().uuid();

const AGENT_COLUMNS =
  "id, organization_id, name, description, model, system_prompt, is_active, is_default, kind, channel, priority, published_version_id, paused_at, operation_mode, operation_revision, archived_at, config, guardrails, active_kb_version_id, created_at, updated_at";

const AGENT_LIST_COLUMNS =
  AGENT_COLUMNS +
  ", versao_publicada:ai_agent_versions!ai_agents_published_version_id_fkey(provider, model)";

const VERSION_COLUMNS =
  "id, organization_id, agent_id, version_number, system_prompt, provider, model, credential_id, tool_ids, trigger_config, channel_session_id, max_steps, token_budget, cost_budget_cents, history_message_window, history_token_window, handoff_keywords, handoff_tool_enabled, handoff_legal_enabled, proposal_ai_draft_enabled, cases_enabled, split_messages, split_max_chars, followup, voz_enabled, voz_quando, operator_enabled, operator_model, operator_tool_ids, status, published_at, superseded_at, created_at, created_by, pipeline_ids, knowledge_source_ids, skill_names, image_vision_enabled, provisioning_origin, inbound_debounce_ms, reply_min_interval_ms";

export function criarFerramentasLeituraAgentes(auth: McpAuthResult): AdminToolDefinition[] {
  const listAgents: AdminToolDefinition<{ include_archived: z.ZodOptional<z.ZodBoolean> }> = {
    name: "crm_admin_list_agents",
    description:
      "Lista os agentes de IA da empresa autorizada para consulta e diagnóstico administrativo; não ativa nem altera atendimento.",
    inputSchema: { include_archived: z.boolean().optional() },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      let query = ctx.supabase
        .from("ai_agents")
        .select(AGENT_LIST_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .order("priority", { ascending: true })
        .order("created_at", { ascending: true });
      if (input.include_archived !== true) {
        query = query.is("archived_at", null);
      }
      const { data, error } = await query;
      if (error) throw new Error("Não foi possível listar os agentes da organização.");
      return { agents: redigirConfiguracao(data ?? []) };
    },
  };

  const getAgent: AdminToolDefinition<{ agent_id: z.ZodString }> = {
    name: "crm_admin_get_agent",
    description:
      "Consulta o cadastro e a configuração de um agente específico da empresa autorizada pelo UUID.",
    inputSchema: { agent_id: uuid },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data, error } = await ctx.supabase
        .from("ai_agents")
        .select(AGENT_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.agent_id)
        .maybeSingle();
      if (error) throw new Error("Não foi possível consultar o agente.");
      if (!data) throw new AdminResourceNotFoundError("Agente não encontrado nesta organização.");
      return { agent: redigirConfiguracao(data) };
    },
  };

  const listAgentVersions: AdminToolDefinition<{ agent_id: z.ZodString }> = {
    name: "crm_admin_list_agent_versions",
    description:
      "Lista as versões de um agente da empresa autorizada, distinguindo rascunho, publicada e substituída.",
    inputSchema: { agent_id: uuid },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data: agent, error: agentErr } = await ctx.supabase
        .from("ai_agents")
        .select("id")
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.agent_id)
        .maybeSingle();
      if (agentErr) throw new Error("Não foi possível validar o agente.");
      if (!agent) throw new AdminResourceNotFoundError("Agente não encontrado nesta organização.");

      const { data, error } = await ctx.supabase
        .from("ai_agent_versions")
        .select(VERSION_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .eq("agent_id", input.agent_id)
        .order("version_number", { ascending: false });
      if (error) throw new Error("Não foi possível listar as versões do agente.");
      return { versions: redigirConfiguracao(data ?? []) };
    },
  };

  const getAgentVersion: AdminToolDefinition<{
    agent_id: z.ZodString;
    version_id: z.ZodString;
  }> = {
    name: "crm_admin_get_agent_version",
    description:
      "Lê a configuração completa de uma versão de agente da empresa autorizada: instruções, ferramentas, canal, conhecimento e limites.",
    inputSchema: { agent_id: uuid, version_id: uuid },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data, error } = await ctx.supabase
        .from("ai_agent_versions")
        .select(VERSION_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .eq("agent_id", input.agent_id)
        .eq("id", input.version_id)
        .maybeSingle();
      if (error) throw new Error("Não foi possível consultar a versão do agente.");
      if (!data) {
        throw new AdminResourceNotFoundError("Versão de agente não encontrada nesta organização.");
      }
      return { version: redigirConfiguracao(data) };
    },
  };

  const getAgentOptions: AdminToolDefinition<Record<string, never>> = {
    name: "crm_admin_get_agent_options",
    description:
      "Consulta opções de configuração de agentes na empresa autorizada: canais ativos, referências de credenciais de IA (sem segredos), modelos ativos e ferramentas operacionais disponíveis aos agentes.",
    inputSchema: {},
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (_input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const [channels, credentials, models] = await Promise.all([
        listarCanaisAtivosParaOpcoes(ctx.supabase, ctx.organizationId),
        ctx.supabase
          .from("ai_provider_credentials_safe")
          .select("id, provider, label, validated_at")
          .eq("organization_id", ctx.organizationId),
        ctx.supabase
          .from("ai_models")
          .select("id, provider, model_id, display_name, supports_tools")
          .is("deprecated_at", null)
          .limit(2000),
      ]);
      if (channels.error || credentials.error || models.error) {
        throw new Error("Não foi possível consultar as opções de configuração de agentes.");
      }
      return {
        channels: redigirConfiguracao(channels.data ?? []),
        credentials: redigirConfiguracao(credentials.data ?? []),
        models: redigirConfiguracao(models.data ?? []),
        tools: TOOL_CATALOG.map((t) => ({
          id: t.name,
          description: t.explicacao,
          risk: t.risco,
        })),
      };
    },
  };

  return [
    listAgents,
    getAgent,
    listAgentVersions,
    getAgentVersion,
    getAgentOptions,
  ] as unknown as AdminToolDefinition[];
}

const skillNamesMcpSchema = z
  .array(z.string().trim().min(1).max(120))
  .max(100)
  .nullable()
  .optional();
const versionCreateMcpSchema = versionCreateSchema.extend({ skill_names: skillNamesMcpSchema });
const versionPatchMcpSchema = versionPatchSchema.extend({ skill_names: skillNamesMcpSchema });
const agentCreateMcpShape: z.ZodRawShape = {
  ...agentMcpCreateSchema.shape,
  version: versionCreateMcpSchema,
};
const testRunMcpShape: z.ZodRawShape = {
  agent_id: uuid,
  version_id: uuid,
  sample_message: testRunSchema.shape.sample_message,
  history: testRunSchema.shape.history,
  sample_contact: testRunSchema.shape.sample_contact,
  sample_tags: z.array(z.string().max(60)).max(20).optional(),
};

export function criarFerramentasEscritaAgentes(auth: McpAuthResult): AdminToolDefinition[] {
  const createAgent: AdminToolDefinition = {
    name: "crm_admin_create_agent",
    description:
      "Cria agente com primeira versão em RASCUNHO na empresa autorizada. Valida canal, funis, credencial e fontes; não publica nem ativa atendimento automático.",
    inputSchema: agentCreateMcpShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const parsed = agentMcpCreateSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AdminValidationError("Campos inválidos para criação do agente.");
      }
      const input = parsed.data;
      const escopo = await validarEscopoDaVersao(ctx.supabase, ctx.organizationId, input.version);
      if (!escopo.ok) {
        throw new AdminValidationError(`${codigoDoEscopo(escopo)}: ${mensagemDoEscopo(escopo)}`);
      }
      const records = mcpAgentDraftRecords({ orgId: ctx.organizationId, userId: "" }, input);
      const { data: agentRow, error: agentError } = await ctx.supabase
        .from("ai_agents")
        .insert({ ...records.agent, created_by: null })
        .select(AGENT_COLUMNS)
        .single();
      if (agentError || !agentRow) {
        if (ehNomeDeAgenteRepetido(agentError)) {
          throw new AdminValidationError(NOME_DE_AGENTE_EM_USO);
        }
        throw new Error("Não foi possível criar o agente.");
      }
      const { data: versionRow, error: versionError } = await ctx.supabase
        .from("ai_agent_versions")
        .insert({ ...records.version, created_by: null })
        .select(VERSION_COLUMNS)
        .single();
      if (versionError || !versionRow) {
        await ctx.supabase
          .from("ai_agents")
          .update({ archived_at: new Date().toISOString() })
          .eq("organization_id", ctx.organizationId)
          .eq("id", agentRow.id);
        throw new Error("Não foi possível criar a versão inicial em rascunho.");
      }

      void audit({
        action: "ai_agent.created",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "ai_agent",
        resourceId: agentRow.id,
        requestId: ctx.requestId,
        metadata: { kind: "mcp_agent", first_version_id: versionRow.id, via: "mcp_admin" },
      });

      return {
        agent: redigirConfiguracao(agentRow),
        version: redigirConfiguracao(versionRow),
      };
    },
  };

  const updateAgent: AdminToolDefinition = {
    name: "crm_admin_update_agent",
    description:
      "Edita nome, descrição e prioridade de um agente da empresa autorizada. Para alterar instruções, ferramentas, canal ou conhecimento, edite uma versão em rascunho.",
    inputSchema: { agent_id: uuid, patch: agentMcpPatchSchema } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const agentId = uuid.parse(rawInput.agent_id);
      const parsed = agentMcpPatchSchema.safeParse(rawInput.patch);
      if (!parsed.success || Object.keys(parsed.data).length === 0) {
        throw new AdminValidationError("Informe ao menos um campo válido para atualizar o agente.");
      }
      const { data: existente, error: readErr } = await ctx.supabase
        .from("ai_agents")
        .select("id")
        .eq("organization_id", ctx.organizationId)
        .eq("id", agentId)
        .is("archived_at", null)
        .maybeSingle();
      if (readErr) throw new Error("Não foi possível localizar o agente.");
      if (!existente) throw new AdminResourceNotFoundError("Agente não encontrado nesta organização.");

      const { data, error } = await ctx.supabase
        .from("ai_agents")
        .update(parsed.data)
        .eq("organization_id", ctx.organizationId)
        .eq("id", agentId)
        .select(AGENT_COLUMNS)
        .single();
      if (error || !data) {
        if (ehNomeDeAgenteRepetido(error)) {
          throw new AdminValidationError(NOME_DE_AGENTE_EM_USO);
        }
        throw new Error("Não foi possível atualizar o agente.");
      }

      void audit({
        action: "ai_agent.updated",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "ai_agent",
        resourceId: agentId,
        requestId: ctx.requestId,
        metadata: { fields: Object.keys(parsed.data), via: "mcp_admin" },
      });

      return { agent: redigirConfiguracao(data) };
    },
  };

  const createAgentVersion: AdminToolDefinition = {
    name: "crm_admin_create_agent_version",
    description:
      "Cria nova versão em RASCUNHO para um agente da empresa autorizada, sem substituir a versão publicada.",
    inputSchema: { agent_id: uuid, version: versionCreateMcpSchema } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const agentId = uuid.parse(rawInput.agent_id);
      const parsed = versionCreateSchema.safeParse(rawInput.version);
      if (!parsed.success) {
        throw new AdminValidationError("Campos inválidos para nova versão do agente.");
      }
      const v = parsed.data;
      const { data: agent } = await ctx.supabase
        .from("ai_agents")
        .select("id, archived_at")
        .eq("organization_id", ctx.organizationId)
        .eq("id", agentId)
        .maybeSingle();
      if (!agent || agent.archived_at) {
        throw new AdminResourceNotFoundError("Agente não encontrado nesta organização.");
      }
      if (v.credential_id === null && lerAmbiente().chavesDeProvedor[v.provider] !== true) {
        throw new AdminValidationError(
          `Esta instalação não possui chave de ${v.provider} no ambiente. Informe uma credencial cadastrada da organização.`,
        );
      }
      const escopo = await validarEscopoDaVersao(ctx.supabase, ctx.organizationId, {
        provider: v.provider,
        pipeline_ids: v.pipeline_ids,
        knowledge_source_ids: v.knowledge_source_ids,
        skill_names: v.skill_names,
        credential_id: v.credential_id,
        channel_session_id: v.channel_session_id,
      });
      if (!escopo.ok) {
        throw new AdminValidationError(`${codigoDoEscopo(escopo)}: ${mensagemDoEscopo(escopo)}`);
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        const { data: maxRow } = await ctx.supabase
          .from("ai_agent_versions")
          .select("version_number")
          .eq("organization_id", ctx.organizationId)
          .eq("agent_id", agentId)
          .order("version_number", { ascending: false })
          .limit(1)
          .maybeSingle();

        const nextNumber = ((maxRow as { version_number?: number } | null)?.version_number ?? 0) + 1;
        const { data, error } = await ctx.supabase
          .from("ai_agent_versions")
          .insert({
            organization_id: ctx.organizationId,
            agent_id: agentId,
            version_number: nextNumber,
            system_prompt: v.system_prompt,
            provider: v.provider,
            model: v.model,
            credential_id: v.credential_id,
            tool_ids: v.tool_ids,
            trigger_config: v.trigger_config ?? undefined,
            channel_session_id: v.channel_session_id,
            max_steps: v.max_steps,
            token_budget: v.token_budget,
            cost_budget_cents: v.cost_budget_cents,
            history_message_window: v.history_message_window,
            history_token_window: v.history_token_window,
            handoff_keywords: v.handoff_keywords,
            handoff_tool_enabled: v.handoff_tool_enabled,
            handoff_legal_enabled: v.handoff_legal_enabled,
            proposal_ai_draft_enabled: v.proposal_ai_draft_enabled,
            cases_enabled: v.cases_enabled,
            split_messages: v.split_messages,
            split_max_chars: v.split_max_chars,
            followup: v.followup,
            voz_enabled: v.voz_enabled,
            voz_quando: v.voz_quando,
            operator_enabled: v.operator_enabled,
            operator_model: v.operator_model,
            operator_tool_ids: v.operator_tool_ids,
            pipeline_ids: v.pipeline_ids,
            knowledge_source_ids: v.knowledge_source_ids,
            skill_names: v.skill_names,
            image_vision_enabled: v.image_vision_enabled,
            inbound_debounce_ms: v.inbound_debounce_ms,
            reply_min_interval_ms: v.reply_min_interval_ms,
            status: "draft",
            created_by: null,
          })
          .select(VERSION_COLUMNS)
          .single();

        if (!error && data) {
          void audit({
            action: "ai_agent.version_created",
            actorUserId: null,
            actorApiTokenId: ctx.apiTokenId,
            organizationId: ctx.organizationId,
            resourceType: "ai_agent_version",
            resourceId: data.id,
            requestId: ctx.requestId,
            metadata: { agent_id: agentId, version_number: nextNumber, via: "mcp_admin" },
          });
          return { version: redigirConfiguracao(data) };
        }
        if ((error as { code?: string } | null)?.code !== "23505") {
          throw new Error("Não foi possível criar a versão em rascunho.");
        }
      }
      throw new Error("Conflito de numeração ao criar versão do agente. Tente novamente.");
    },
  };

  const updateAgentDraft: AdminToolDefinition = {
    name: "crm_admin_update_agent_draft",
    description:
      "Edita exclusivamente uma versão em RASCUNHO (status='draft') de um agente da empresa autorizada. Versões publicadas são imutáveis; salvar não publica.",
    inputSchema: { agent_id: uuid, version_id: uuid, patch: versionPatchMcpSchema } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const agentId = uuid.parse(rawInput.agent_id);
      const versionId = uuid.parse(rawInput.version_id);
      const parsed = versionPatchSchema.safeParse(rawInput.patch);
      if (!parsed.success || Object.keys(parsed.data).length === 0) {
        throw new AdminValidationError("Informe ao menos um campo válido para atualizar o rascunho.");
      }
      const patch = parsed.data;
      const { data: existing } = await ctx.supabase
        .from("ai_agent_versions")
        .select("id, status, agent_id, organization_id, followup")
        .eq("organization_id", ctx.organizationId)
        .eq("agent_id", agentId)
        .eq("id", versionId)
        .maybeSingle();
      if (!existing) {
        throw new AdminResourceNotFoundError("Versão de agente não encontrada nesta organização.");
      }
      if (existing.status !== "draft") {
        throw new AdminValidationError("Apenas versões em rascunho ('draft') podem ser editadas.");
      }
      const escopo = await validarEscopoDaVersao(ctx.supabase, ctx.organizationId, {
        provider: patch.provider,
        credential_id: patch.credential_id,
        channel_session_id: patch.channel_session_id,
        pipeline_ids: patch.pipeline_ids,
        knowledge_source_ids: patch.knowledge_source_ids,
        skill_names: patch.skill_names,
      });
      if (!escopo.ok) {
        throw new AdminValidationError(`${codigoDoEscopo(escopo)}: ${mensagemDoEscopo(escopo)}`);
      }
      const update: Record<string, unknown> = { ...patch };
      if (patch.followup !== undefined) {
        const existingFollowup =
          existing.followup !== null &&
          typeof existing.followup === "object" &&
          !Array.isArray(existing.followup)
            ? existing.followup
            : {};
        update.followup = { ...existingFollowup, ...patch.followup };
      }

      const { data, error } = await ctx.supabase
        .from("ai_agent_versions")
        .update(update)
        .eq("organization_id", ctx.organizationId)
        .eq("agent_id", agentId)
        .eq("id", versionId)
        .select(VERSION_COLUMNS)
        .single();
      if (error || !data) throw new Error("Não foi possível atualizar o rascunho da versão.");

      void audit({
        action: "ai_agent.version_updated",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "ai_agent_version",
        resourceId: versionId,
        requestId: ctx.requestId,
        metadata: { agent_id: agentId, fields: Object.keys(patch), via: "mcp_admin" },
      });

      return { version: redigirConfiguracao(data) };
    },
  };

  const testAgentVersion: AdminToolDefinition = {
    name: "crm_admin_test_agent_version",
    description:
      "Executa prévia da versão no sandbox canônico, sem enviar mensagens reais. Não publica nem ativa o agente.",
    inputSchema: testRunMcpShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const agentId = uuid.parse(rawInput.agent_id);
      const versionId = uuid.parse(rawInput.version_id);
      const parsed = testRunSchema.safeParse({
        sample_message: rawInput.sample_message,
        sample_contact: rawInput.sample_contact,
        history: rawInput.history,
      });
      if (!parsed.success) {
        throw new AdminValidationError("Parâmetros inválidos para o teste da versão.");
      }
      const { testarVersaoDoAgente } = await import("@/lib/ai/agents/teste-da-versao");
      const resultado = await testarVersaoDoAgente(ctx.supabase, {
        orgId: ctx.organizationId,
        agentId,
        versionId,
        pedido: parsed.data,
        ator: { userId: null, apiTokenId: ctx.apiTokenId, requestId: ctx.requestId },
      });
      if (!resultado.ok) {
        if (resultado.status === 404) {
          throw new AdminResourceNotFoundError(resultado.mensagem);
        }
        throw new AdminValidationError(`${resultado.codigo}: ${resultado.mensagem}`);
      }
      return { test_result: redigirConfiguracao(resultado.data) };
    },
  };

  return [
    createAgent,
    updateAgent,
    createAgentVersion,
    updateAgentDraft,
    testAgentVersion,
  ] as unknown as AdminToolDefinition[];
}
