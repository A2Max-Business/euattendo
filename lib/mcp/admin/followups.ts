import { z } from "zod";

import { audit } from "@/lib/audit";
import { createFollowupFlowSchema, patchFollowupFlowSchema } from "@/lib/followup/api-schemas";
import { rascunhoDoFluxo } from "@/lib/followup/rascunho";
import { moduloLigado } from "@/lib/instalacao/modulos";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import { redigirConfiguracao } from "./mascaramento";
import {
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";

const uuid = z.string().uuid();

const LIST_COLUMNS =
  "id, name, status, active_version_id, handoff_policy, updated_at, trigger_kind:trigger_config->>kind";

const DETAIL_COLUMNS =
  "id, name, status, active_version_id, draft_graph, handoff_policy, send_when_assigned, trigger_config, surface, created_at, updated_at";

export function criarFerramentasLeituraFollowups(auth: McpAuthResult): AdminToolDefinition[] {
  const listFlows: AdminToolDefinition<{
    surface: z.ZodOptional<z.ZodEnum<{ followup: "followup"; atendimento: "atendimento" }>>;
  }> = {
    name: "crm_admin_list_followup_flows",
    description:
      "Lista os fluxos de acompanhamento (follow-up) da empresa autorizada e seus estados atuais.",
    inputSchema: { surface: z.enum(["followup", "atendimento"]).optional() },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const base = ctx.supabase
        .from("followup_flow_pointers")
        .select(LIST_COLUMNS)
        .eq("organization_id", ctx.organizationId);
      const { data, error } = await (
        input.surface === "atendimento"
          ? base.eq("surface", "atendimento")
          : base.neq("surface", "atendimento")
      ).order("updated_at", { ascending: false });
      if (error) throw new Error("Não foi possível listar os fluxos de acompanhamento.");
      return { flows: redigirConfiguracao(data ?? []) };
    },
  };

  const getFlow: AdminToolDefinition<{ id: z.ZodString }> = {
    name: "crm_admin_get_followup_flow",
    description:
      "Lê grafo, gatilho, política de handoff e histórico de versões de um fluxo de acompanhamento da empresa autorizada.",
    inputSchema: { id: uuid },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data, error } = await ctx.supabase
        .from("followup_flow_pointers")
        .select(DETAIL_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.id)
        .maybeSingle();
      if (error) throw new Error("Não foi possível consultar o fluxo de acompanhamento.");
      if (!data) {
        throw new AdminResourceNotFoundError("Fluxo de acompanhamento não encontrado nesta organização.");
      }

      const { data: versionRows, error: versionsErr } = await ctx.supabase
        .from("followup_flow_versions")
        .select("id, created_at")
        .eq("organization_id", ctx.organizationId)
        .eq("pointer_id", input.id)
        .order("created_at", { ascending: false });
      if (versionsErr) throw new Error("Não foi possível consultar as versões do fluxo.");

      const draftGraph = await rascunhoDoFluxo(
        ctx.supabase,
        data as unknown as { draft_graph: unknown; active_version_id: string | null },
        ctx.organizationId,
      );

      return {
        flow: redigirConfiguracao({
          ...(data as unknown as Record<string, unknown>),
          draft_graph: draftGraph,
          versions_count: versionRows?.length ?? 0,
          previous_version_id: versionRows?.[1]?.id ?? null,
        }),
      };
    },
  };

  return [listFlows, getFlow] as unknown as AdminToolDefinition[];
}

export function criarFerramentasEscritaFollowups(auth: McpAuthResult): AdminToolDefinition[] {
  const createFlow: AdminToolDefinition = {
    name: "crm_admin_create_followup_flow",
    description:
      "Cria fluxo de acompanhamento em RASCUNHO na empresa autorizada; não publica nem inicia envios automáticos.",
    inputSchema: createFollowupFlowSchema.shape as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const parsed = createFollowupFlowSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AdminValidationError("Campos inválidos para criação do fluxo de follow-up.");
      }
      if (
        parsed.data.surface === "atendimento" &&
        !(await moduloLigado(ctx.supabase, "fluxos_atendimento"))
      ) {
        throw new AdminResourceNotFoundError("Módulo de roteiros de atendimento desabilitado.");
      }
      const { data: created, error } = await ctx.supabase
        .from("followup_flow_pointers")
        .insert({
          organization_id: ctx.organizationId,
          name: parsed.data.name,
          status: "draft",
          ...(parsed.data.surface !== undefined ? { surface: parsed.data.surface } : {}),
        })
        .select(DETAIL_COLUMNS)
        .single();
      if (error || !created) {
        if ((error as { code?: string } | null)?.code === "23505") {
          throw new AdminValidationError("Já existe um fluxo com este nome nesta organização.");
        }
        throw new Error("Não foi possível criar o fluxo de acompanhamento.");
      }

      void audit({
        action: "followup_flow.created",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "followup_flow_pointer",
        resourceId: created.id,
        requestId: ctx.requestId,
        metadata: { name: parsed.data.name, via: "mcp_admin" },
      });

      return { flow: redigirConfiguracao(created) };
    },
  };

  const updateFlow: AdminToolDefinition = {
    name: "crm_admin_update_followup_flow",
    description:
      "Edita rascunho, grafo, gatilho, condições e política de handoff de um fluxo de acompanhamento da empresa autorizada; não publica.",
    inputSchema: { id: uuid, patch: patchFollowupFlowSchema } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const id = uuid.parse(rawInput.id);
      const parsed = patchFollowupFlowSchema.safeParse(rawInput.patch);
      if (!parsed.success || Object.keys(parsed.data).length === 0) {
        throw new AdminValidationError("Campos inválidos para atualização do fluxo de follow-up.");
      }

      const { data: existing } = await ctx.supabase
        .from("followup_flow_pointers")
        .select("id")
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .maybeSingle();
      if (!existing) {
        throw new AdminResourceNotFoundError("Fluxo de acompanhamento não encontrado nesta organização.");
      }

      const { data, error } = await ctx.supabase
        .from("followup_flow_pointers")
        .update(parsed.data)
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .select(DETAIL_COLUMNS)
        .single();
      if (error || !data) {
        if ((error as { code?: string } | null)?.code === "23505") {
          throw new AdminValidationError("Já existe outro fluxo com este nome nesta organização.");
        }
        throw new Error("Não foi possível atualizar o fluxo de acompanhamento.");
      }

      void audit({
        action: "followup_flow.updated",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "followup_flow_pointer",
        resourceId: id,
        requestId: ctx.requestId,
        metadata: { fields: Object.keys(parsed.data), via: "mcp_admin" },
      });

      return { flow: redigirConfiguracao(data) };
    },
  };

  return [createFlow, updateFlow] as unknown as AdminToolDefinition[];
}
