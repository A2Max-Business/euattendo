import { z } from "zod";

import { lerConteudoDoMaterial } from "@/lib/ai/knowledge/conteudo-do-material";
import { STATUS_DO_MATERIAL_CONSULTAVEL } from "@/lib/ai/knowledge/estado-do-material";
import { temChaveDeEmbedding } from "@/lib/ai/embeddings/chave";
import { parseFaqMarkdown } from "@/lib/ai/rag/ingest/faq";
import { canonizarTipoDeFonte } from "@/lib/ai/rag/tipos-de-fonte";
import { audit } from "@/lib/audit";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import { redigirConfiguracao } from "./mascaramento";
import {
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";

const uuid = z.string().uuid();

const KNOWLEDGE_COLUMNS =
  "id, agent_id, organization_id, source_type, name, status, last_index_status, last_index_error, last_indexed_at, chunks_count, is_active, source_metadata, active_kb_version_id, ingested_at, created_at, updated_at";

const faqItemSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  answer: z.string().trim().min(1).max(10000),
  tags: z.array(z.string().max(60)).max(20).optional().default([]),
  locale: z.string().max(16).optional().default("pt-BR"),
});

export function criarFerramentasLeituraConhecimento(auth: McpAuthResult): AdminToolDefinition[] {
  const listKnowledge: AdminToolDefinition<Record<string, never>> = {
    name: "crm_admin_list_knowledge",
    description:
      "Lista as fontes de conhecimento da empresa autorizada e o estado real de indexação (last_index_status e chunks_count).",
    inputSchema: {},
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (_input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data, error } = await ctx.supabase
        .from("ai_knowledge_sources")
        .select(KNOWLEDGE_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .order("created_at", { ascending: false });
      if (error) throw new Error("Não foi possível listar as fontes de conhecimento.");
      return { sources: redigirConfiguracao(data ?? []) };
    },
  };

  const getKnowledge: AdminToolDefinition<{ id: z.ZodString }> = {
    name: "crm_admin_get_knowledge",
    description:
      "Lê metadados, estado de indexação e itens FAQ de uma fonte de conhecimento da empresa autorizada.",
    inputSchema: { id: uuid },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data: fonte, error } = await ctx.supabase
        .from("ai_knowledge_sources")
        .select(KNOWLEDGE_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.id)
        .maybeSingle();
      if (error) throw new Error("Não foi possível consultar a fonte de conhecimento.");
      if (!fonte) {
        throw new AdminResourceNotFoundError("Material não encontrado nesta organização.");
      }

      const { data: itens, error: faqErr } = await ctx.supabase
        .from("ai_faq_items")
        .select("question, answer, tags, locale, position")
        .eq("organization_id", ctx.organizationId)
        .eq("knowledge_source_id", input.id)
        .order("position", { ascending: true });
      if (faqErr) throw new Error("Não foi possível consultar os itens da fonte de conhecimento.");

      return {
        source: redigirConfiguracao({
          ...(fonte as unknown as Record<string, unknown>),
          items: itens ?? [],
        }),
      };
    },
  };

  const readKnowledgeContent: AdminToolDefinition<{ id: z.ZodString }> = {
    name: "crm_admin_read_knowledge_content",
    description:
      "Lê o conteúdo legível de um material de conhecimento da empresa autorizada, sem executar busca semântica.",
    inputSchema: { id: uuid },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const leitura = await lerConteudoDoMaterial(ctx.supabase, {
        orgId: ctx.organizationId,
        sourceId: input.id,
      });
      if (!leitura.ok) {
        if (leitura.falha === "nao_encontrado") {
          throw new AdminResourceNotFoundError("Material não encontrado nesta organização.");
        }
        throw new Error("Não foi possível ler o conteúdo do material.");
      }
      return { material: redigirConfiguracao(leitura.material) };
    },
  };

  return [listKnowledge, getKnowledge, readKnowledgeContent] as unknown as AdminToolDefinition[];
}

export function criarFerramentasEscritaConhecimento(auth: McpAuthResult): AdminToolDefinition[] {
  const addKnowledge: AdminToolDefinition = {
    name: "crm_admin_add_knowledge",
    description:
      "Cadastra texto de treinamento (documento) ou FAQ na base de conhecimento da empresa autorizada. Para FAQ, informe pares '## Pergunta:' e '## Resposta:'. Não executa exclusão física.",
    inputSchema: {
      name: z.string().trim().min(2).max(120),
      source_type: z.enum(["documento", "faq"]),
      markdown_blob: z.string().trim().min(1).max(100_000),
    } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const name = z.string().trim().min(2).max(120).parse(rawInput.name);
      const sourceType = z.enum(["documento", "faq"]).parse(rawInput.source_type);
      const markdownBlob = z.string().trim().min(1).max(100_000).parse(rawInput.markdown_blob);

      const faqItems = sourceType === "faq" ? parseFaqMarkdown(markdownBlob) : [];
      if (sourceType === "faq" && faqItems.length === 0) {
        throw new AdminValidationError(
          "Nenhum par de FAQ reconhecido. Use cabeçalhos '## Pergunta:' e '## Resposta:'.",
        );
      }

      const metadata =
        sourceType === "documento"
          ? { content_text: markdownBlob, origin: "mcp_admin" }
          : { origin: "mcp_admin", items_count: faqItems.length };

      const { data: fonte, error: insErr } = await ctx.supabase
        .from("ai_knowledge_sources")
        .insert({
          organization_id: ctx.organizationId,
          name,
          source_type: sourceType,
          status: STATUS_DO_MATERIAL_CONSULTAVEL,
          is_active: true,
          source_metadata: metadata,
          ingested_at: new Date().toISOString(),
        })
        .select(KNOWLEDGE_COLUMNS)
        .single();
      if (insErr || !fonte) {
        if ((insErr as { code?: string } | null)?.code === "23505") {
          throw new AdminValidationError(`Já existe um material chamado «${name}».`);
        }
        throw new Error("Não foi possível cadastrar o material de conhecimento.");
      }

      if (sourceType === "faq" && faqItems.length > 0) {
        const rows = faqItems.map((item, idx) => ({
          organization_id: ctx.organizationId,
          knowledge_source_id: fonte.id,
          question: item.question,
          answer: item.answer,
          tags: item.tags ?? [],
          locale: item.locale ?? "pt-BR",
          position: idx,
        }));
        const { error: faqErr } = await ctx.supabase.from("ai_faq_items").insert(rows);
        if (faqErr) {
          await ctx.supabase
            .from("ai_knowledge_sources")
            .update({ status: "archived", is_active: false })
            .eq("organization_id", ctx.organizationId)
            .eq("id", fonte.id);
          throw new Error("Não foi possível gravar os itens de FAQ.");
        }
      }

      await ctx.supabase.rpc("emit_event" as never, {
        p_event_type: "knowledge_source.updated",
        p_entity_kind: "ai_knowledge_source",
        p_entity_id: fonte.id,
        p_payload: {
          knowledge_source_id: fonte.id,
          agent_id: null,
          source_type: sourceType,
        },
        p_organization_id: ctx.organizationId,
      } as never);

      const indexacaoHabilitada = await temChaveDeEmbedding(ctx.organizationId);
      void audit({
        action: "ai.knowledge_source_created",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "ai_knowledge_source",
        resourceId: fonte.id,
        requestId: ctx.requestId,
        metadata: { source_type: sourceType, items_count: faqItems.length, via: "mcp_admin" },
      });

      return {
        source: redigirConfiguracao(fonte),
        items_count: faqItems.length,
        indexing_enabled: indexacaoHabilitada,
      };
    },
  };

  const updateKnowledge: AdminToolDefinition = {
    name: "crm_admin_update_knowledge",
    description:
      "Renomeia uma fonte de conhecimento ou substitui os pares de FAQ da empresa autorizada, preservando associações com agentes.",
    inputSchema: {
      id: uuid,
      patch: z
        .object({
          name: z.string().trim().min(2).max(120).optional(),
          items: z.array(faqItemSchema).optional(),
        })
        .strict(),
    } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const id = uuid.parse(rawInput.id);
      const patch = z
        .object({
          name: z.string().trim().min(2).max(120).optional(),
          items: z.array(faqItemSchema).optional(),
        })
        .strict()
        .parse(rawInput.patch);
      if (patch.name === undefined && patch.items === undefined) {
        throw new AdminValidationError("Informe 'name' e/ou 'items' para atualizar o material.");
      }

      const { data: existente } = await ctx.supabase
        .from("ai_knowledge_sources")
        .select("id, agent_id, source_type")
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .maybeSingle();
      if (!existente) {
        throw new AdminResourceNotFoundError("Material não encontrado nesta organização.");
      }

      const ksRow = existente as {
        id: string;
        agent_id: string | null;
        source_type: string;
      };

      if (patch.items !== undefined && canonizarTipoDeFonte(ksRow.source_type) !== "faq") {
        throw new AdminValidationError("Substituição de itens de FAQ só se aplica a materiais do tipo faq.");
      }

      if (patch.items !== undefined) {
        const { error: delErr } = await ctx.supabase
          .from("ai_faq_items")
          .delete()
          .eq("organization_id", ctx.organizationId)
          .eq("knowledge_source_id", id);
        if (delErr) throw new Error("Não foi possível atualizar os itens de FAQ.");
        if (patch.items.length > 0) {
          const { error: insErr } = await ctx.supabase.from("ai_faq_items").insert(
            patch.items.map((item, idx) => ({
              organization_id: ctx.organizationId,
              knowledge_source_id: id,
              question: item.question,
              answer: item.answer,
              tags: item.tags,
              locale: item.locale,
              position: idx,
            })),
          );
          if (insErr) throw new Error("Não foi possível gravar os novos itens de FAQ.");
        }
      }

      const updateCols: Record<string, unknown> = {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
      };

      let updated: unknown = null;
      let updErr: { message?: string; code?: string } | null = null;
      if (Object.keys(updateCols).length > 0) {
        const res = await ctx.supabase
          .from("ai_knowledge_sources")
          .update(updateCols)
          .eq("organization_id", ctx.organizationId)
          .eq("id", id)
          .select(KNOWLEDGE_COLUMNS)
          .single();
        updated = res.data;
        updErr = res.error;
      } else {
        const res = await ctx.supabase
          .from("ai_knowledge_sources")
          .select(KNOWLEDGE_COLUMNS)
          .eq("organization_id", ctx.organizationId)
          .eq("id", id)
          .single();
        updated = res.data;
        updErr = res.error;
      }

      if (updErr || !updated) {
        if (updErr?.code === "23505") {
          throw new AdminValidationError(`Já existe um material chamado «${patch.name}».`);
        }
        throw new Error("Não foi possível atualizar a fonte de conhecimento.");
      }

      await ctx.supabase.rpc("emit_event" as never, {
        p_event_type: "knowledge_source.updated",
        p_entity_kind: "ai_knowledge_source",
        p_entity_id: id,
        p_payload: {
          knowledge_source_id: id,
          agent_id: ksRow.agent_id,
          source_type: ksRow.source_type,
        },
        p_organization_id: ctx.organizationId,
      } as never);

      void audit({
        action: "ai.knowledge_source_updated",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "ai_knowledge_source",
        resourceId: id,
        requestId: ctx.requestId,
        metadata: {
          renamed: patch.name !== undefined,
          items_replaced: patch.items !== undefined ? patch.items.length : null,
          via: "mcp_admin",
        },
      });

      return { source: redigirConfiguracao(updated) };
    },
  };

  const reindexKnowledge: AdminToolDefinition<{ id: z.ZodString }> = {
    name: "crm_admin_reindex_knowledge",
    description:
      "Solicita reindexação assíncrona de uma fonte de conhecimento ativa da empresa autorizada.",
    inputSchema: { id: uuid },
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const { data: existente } = await ctx.supabase
        .from("ai_knowledge_sources")
        .select("id, agent_id, source_type, status, is_active")
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.id)
        .maybeSingle();
      if (!existente) {
        throw new AdminResourceNotFoundError("Material não encontrado nesta organização.");
      }
      const ksRow = existente as {
        id: string;
        agent_id: string | null;
        source_type: string;
        status: string;
        is_active: boolean;
      };
      if (!ksRow.is_active || ksRow.status === "archived") {
        throw new AdminValidationError("Não é possível reindexar um material arquivado.");
      }

      const { data, error } = await ctx.supabase
        .from("ai_knowledge_sources")
        .update({ last_index_error: null })
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.id)
        .select(KNOWLEDGE_COLUMNS)
        .single();
      if (error || !data) throw new Error("Não foi possível solicitar a reindexação.");

      const { error: emitErr } = await ctx.supabase.rpc("emit_event" as never, {
        p_event_type: "knowledge_source.updated",
        p_entity_kind: "ai_knowledge_source",
        p_entity_id: input.id,
        p_payload: {
          knowledge_source_id: input.id,
          agent_id: ksRow.agent_id,
          source_type: ksRow.source_type,
          triggered_by: "manual_reindex",
        },
        p_organization_id: ctx.organizationId,
      } as never);
      if (emitErr) throw new Error("Não foi possível solicitar a reindexação.");

      void audit({
        action: "ai.knowledge_source_reindexed",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "ai_knowledge_source",
        resourceId: input.id,
        requestId: ctx.requestId,
        metadata: { via: "mcp_admin" },
      });

      return { source: redigirConfiguracao(data), queued: true };
    },
  };

  return [addKnowledge, updateKnowledge, reindexKnowledge] as unknown as AdminToolDefinition[];
}
