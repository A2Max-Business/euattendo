import { z } from "zod";

import { lerFunis } from "@/app/api/v1/pipelines/_funis";
import { listPipelinesHandler } from "@/app/api/v1/pipelines/_handler";
import { audit } from "@/lib/audit";
import {
  ETAPAS_INICIAIS,
  posicaoEntre,
  slugDeFunil,
  validarNomeDeFunil,
} from "@/lib/pipelines/pipeline-editing";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import { redigirConfiguracao } from "./mascaramento";
import {
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";

const uuid = z.string().uuid();

const createPipelineShape = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(280).nullable().optional(),
};

const updatePipelinePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(280).nullable().optional(),
    is_default: z.boolean().optional(),
    is_client_pipeline: z.boolean().optional(),
    depois_de: uuid.nullable().optional(),
  })
  .strict();

export function criarFerramentasLeituraFunis(auth: McpAuthResult): AdminToolDefinition[] {
  const listPipelines: AdminToolDefinition<Record<string, never>> = {
    name: "crm_admin_list_pipelines",
    description:
      "Lista os funis e etapas da empresa autorizada para consulta e diagnóstico administrativo.",
    inputSchema: {},
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (_input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { pipelines } = await listPipelinesHandler(ctx.supabase, {
        organization_id: ctx.organizationId,
        actor: ctx.actor,
        requestId: ctx.requestId,
      });
      return { pipelines: redigirConfiguracao(pipelines) };
    },
  };

  return [listPipelines] as unknown as AdminToolDefinition[];
}

export function criarFerramentasEscritaFunis(auth: McpAuthResult): AdminToolDefinition[] {
  const createPipeline: AdminToolDefinition<typeof createPipelineShape> = {
    name: "crm_admin_create_pipeline",
    description:
      "Cria um funil com etapas iniciais padrão na empresa autorizada, preservando unicidade de nome e slug.",
    inputSchema: createPipelineShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const name = input.name.trim();
      const description = input.description?.trim() || null;
      const funis = await lerFunis(ctx.supabase, ctx.organizationId);
      const veredito = validarNomeDeFunil(name, funis, null);
      if (!veredito.ok) throw new AdminValidationError(veredito.erro);

      const row = {
        organization_id: ctx.organizationId,
        name,
        description,
        slug: slugDeFunil(name, funis.map((f) => f.slug)),
        position: posicaoEntre(funis[funis.length - 1]?.position ?? null, null),
        is_default: funis.filter((f) => !f.is_archived).length === 0,
      };
      const { data: criado, error } = await ctx.supabase
        .from("crm_pipelines")
        .insert(row)
        .select("id, name, slug, description, position, is_default, is_client_pipeline")
        .single();
      if (error || !criado) {
        if ((error as { code?: string } | null)?.code === "23505") {
          throw new AdminValidationError(`Já existe um funil chamado «${name}».`);
        }
        throw new Error("Não foi possível criar o funil.");
      }

      const etapas = ETAPAS_INICIAIS.map((etapa, i) => ({
        organization_id: ctx.organizationId,
        pipeline_id: criado.id,
        name: etapa.name,
        slug: etapa.slug,
        position: (i + 1) * 1000,
        is_won: etapa.is_won,
        is_lost: etapa.is_lost,
      }));
      const { error: etapasErr } = await ctx.supabase.from("crm_stages").insert(etapas);
      if (etapasErr) {
        await ctx.supabase
          .from("crm_pipelines")
          .delete()
          .eq("organization_id", ctx.organizationId)
          .eq("id", criado.id);
        throw new Error("Não foi possível criar as etapas iniciais do funil. Nada foi salvo.");
      }

      void audit({
        action: "pipeline.created",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "crm_pipeline",
        resourceId: criado.id,
        requestId: ctx.requestId,
        metadata: { name, slug: row.slug, is_default: row.is_default, via: "mcp_admin" },
      });

      return { pipeline: redigirConfiguracao(criado) };
    },
  };

  const updatePipeline: AdminToolDefinition = {
    name: "crm_admin_update_pipeline",
    description:
      "Edita nome, descrição, ordem ou sinalização de funil padrão/clientes na empresa autorizada, preservando leads, etapas e histórico.",
    inputSchema: { id: uuid, patch: updatePipelinePatchSchema } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const id = uuid.parse(rawInput.id);
      const parsed = updatePipelinePatchSchema.safeParse(rawInput.patch);
      if (!parsed.success || Object.keys(parsed.data).length === 0) {
        throw new AdminValidationError("Informe ao menos um campo válido para atualizar o funil.");
      }
      const patch = parsed.data;
      const funis = await lerFunis(ctx.supabase, ctx.organizationId);
      const atual = funis.find((f) => f.id === id && !f.is_archived);
      if (!atual) throw new AdminResourceNotFoundError("Funil não encontrado nesta organização.");

      const update: Record<string, unknown> = {};
      if (patch.name !== undefined) {
        const veredito = validarNomeDeFunil(patch.name, funis, id);
        if (!veredito.ok) throw new AdminValidationError(veredito.erro);
        update.name = patch.name;
      }
      if (patch.description !== undefined) {
        update.description = patch.description?.trim() || null;
      }
      if (patch.is_default === true) {
        await ctx.supabase
          .from("crm_pipelines")
          .update({ is_default: false })
          .eq("organization_id", ctx.organizationId)
          .neq("id", id);
        update.is_default = true;
      } else if (patch.is_default === false && atual.is_default) {
        throw new AdminValidationError("Escolha outro funil como padrão em vez de remover o padrão atual.");
      }
      if (patch.is_client_pipeline !== undefined) {
        if (patch.is_client_pipeline) {
          await ctx.supabase
            .from("crm_pipelines")
            .update({ is_client_pipeline: false })
            .eq("organization_id", ctx.organizationId)
            .neq("id", id);
        }
        update.is_client_pipeline = patch.is_client_pipeline;
      }
      if (patch.depois_de !== undefined) {
        const ativos = funis.filter((f) => !f.is_archived && f.id !== id);
        if (patch.depois_de === null) {
          update.position = posicaoEntre(null, ativos[0]?.position ?? null);
        } else {
          const idx = ativos.findIndex((f) => f.id === patch.depois_de);
          if (idx < 0) {
            throw new AdminValidationError("O funil de referência 'depois_de' não pertence a esta organização.");
          }
          update.position = posicaoEntre(ativos[idx]!.position, ativos[idx + 1]?.position ?? null);
        }
      }

      const { data, error } = await ctx.supabase
        .from("crm_pipelines")
        .update(update)
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .select("id, name, slug, description, position, is_default, is_client_pipeline")
        .single();
      if (error || !data) throw new Error("Não foi possível atualizar o funil.");

      void audit({
        action: "pipeline.updated",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "crm_pipeline",
        resourceId: id,
        requestId: ctx.requestId,
        metadata: { fields: Object.keys(patch), via: "mcp_admin" },
      });

      return { pipeline: redigirConfiguracao(data) };
    },
  };

  return [createPipeline, updatePipeline] as unknown as AdminToolDefinition[];
}
