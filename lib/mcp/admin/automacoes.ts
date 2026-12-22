import { z } from "zod";

import { audit } from "@/lib/audit";
import {
  acoesDePerdaSemMotivo,
  lerEtapasDasAcoes,
  mensagemDaEtapaDePerdaSemMotivo,
} from "@/lib/automation/motivo-da-perda-na-acao";
import { createAutomationRuleSchema, updateAutomationRuleSchema } from "@/lib/schemas";
import {
  acoesQueFechamLaco,
  conditionSchema,
  MENSAGEM_DO_LACO_DE_LEAD,
} from "@/lib/schemas/webhooks";
import { encryptRuleActionSecrets } from "@/lib/webhooks/secrets";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import {
  ehReferenciaOpacaDeUrl,
  redigirConfiguracao,
  referenciaOpacaDeUrl,
} from "./mascaramento";
import {
  AdminConfirmationRequiredError,
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";

const uuid = z.string().uuid();

const AUTOMATION_COLUMNS =
  "id, organization_id, name, trigger_event, trigger_config, conditions, actions, is_active, created_at, updated_at";

/**
 * Restaura URLs reais a partir de referências opacas (`mcp-config.invalid`)
 * e preserva segredos cifrados existentes da MESMA regra durante edições
 * parciais. Nunca grava uma referência opaca no banco.
 */
export function restaurarUrlsESegredosDeAcoes(
  novasAcoes: unknown[],
  acoesExistentes: unknown[],
): unknown[] {
  const mapaUrls = new Map<string, string>();
  const segredosPorUrl = new Map<string, Record<string, unknown>>();

  for (const item of acoesExistentes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const acao = item as Record<string, unknown>;
    if (typeof acao.url === "string" && !ehReferenciaOpacaDeUrl(acao.url)) {
      const ref = referenciaOpacaDeUrl(acao.url);
      mapaUrls.set(ref, acao.url);
      const preservados: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(acao)) {
        if (/(secret|authorization|api[_-]?key|encrypted)/i.test(k) && v !== undefined) {
          preservados[k] = v;
        }
      }
      if (Object.keys(preservados).length > 0) {
        segredosPorUrl.set(acao.url, preservados);
      }
    }
  }

  return novasAcoes.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const acao = { ...(item as Record<string, unknown>) };
    if (typeof acao.url === "string" && ehReferenciaOpacaDeUrl(acao.url)) {
      const real = mapaUrls.get(acao.url);
      if (!real) {
        throw new AdminValidationError(
          "Referência opaca de URL não corresponde a nenhuma URL existente desta regra.",
        );
      }
      acao.url = real;
      const preservados = segredosPorUrl.get(real);
      if (preservados) {
        for (const [k, v] of Object.entries(preservados)) {
          if (acao[k] === undefined) acao[k] = v;
        }
      }
    }
    return acao;
  });
}

export function criarFerramentasLeituraAutomacoes(auth: McpAuthResult): AdminToolDefinition[] {
  const listAutomations: AdminToolDefinition<Record<string, never>> = {
    name: "crm_admin_list_automations",
    description:
      "Lê gatilhos, condições e ações das regras de automação da empresa autorizada, omitindo segredos e mascarando URLs externas como referências opacas mcp-config.invalid.",
    inputSchema: {},
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (_input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data, error } = await ctx.supabase
        .from("automation_rules")
        .select(AUTOMATION_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .order("created_at", { ascending: false });
      if (error) throw new Error("Não foi possível listar as regras de automação.");
      return { automations: redigirConfiguracao(data ?? []) };
    },
  };

  return [listAutomations] as unknown as AdminToolDefinition[];
}

const automationActionMcpSchema = z.object({
  type: z.string().min(1).max(80),
  config: z.record(z.string(), z.unknown()),
});
const automationConditionsMcpSchema = z.union([
  z.array(conditionSchema),
  z.object({ all: z.array(conditionSchema) }).strict(),
  z.object({ any: z.array(conditionSchema) }).strict(),
]);
const createAutomationMcpShape: z.ZodRawShape = {
  ...createAutomationRuleSchema.shape,
  conditions: automationConditionsMcpSchema.default([]),
  actions: z.array(automationActionMcpSchema).min(1).max(10),
};
const updateAutomationMcpSchema = z.object({
  name: updateAutomationRuleSchema.shape.name,
  trigger_event: updateAutomationRuleSchema.shape.trigger_event,
  conditions: automationConditionsMcpSchema.optional(),
  actions: z.array(automationActionMcpSchema).min(1).max(10).optional(),
  trigger_config: updateAutomationRuleSchema.shape.trigger_config,
  is_active: updateAutomationRuleSchema.shape.is_active,
});

export function criarFerramentasEscritaAutomacoes(auth: McpAuthResult): AdminToolDefinition[] {
  const createAutomation: AdminToolDefinition = {
    name: "crm_admin_create_automation",
    description:
      "Cria regra de automação SEMPRE DESATIVADA (is_active=false) na empresa autorizada. Cifra segredos de webhook e valida referências da organização.",
    inputSchema: createAutomationMcpShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const parsed = createAutomationRuleSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AdminValidationError("Dados inválidos para criação da regra de automação.");
      }

      const webhookSourceId = parsed.data.trigger_config?.webhook_source_id;
      if (typeof webhookSourceId === "string") {
        const { data: source, error: sourceErr } = await ctx.supabase
          .from("webhook_sources")
          .select("id")
          .eq("organization_id", ctx.organizationId)
          .eq("id", webhookSourceId)
          .maybeSingle();
        if (sourceErr) throw new Error("Não foi possível validar a fonte de webhook.");
        if (!source) {
          throw new AdminValidationError("A fonte de webhook informada não pertence a esta organização.");
        }
      }

      const etapas = await lerEtapasDasAcoes(ctx.supabase, ctx.organizationId, parsed.data.actions);
      if ("erro" in etapas) throw new Error(etapas.erro);
      const semMotivo = acoesDePerdaSemMotivo(parsed.data.actions, etapas.etapas);
      if (semMotivo.length > 0) {
        throw new AdminValidationError(
          mensagemDaEtapaDePerdaSemMotivo(semMotivo.map((a) => a.etapa), "pt-BR"),
        );
      }

      const safeActions = await encryptRuleActionSecrets(ctx.supabase, parsed.data.actions);
      if (safeActions === null) {
        throw new AdminValidationError(
          "Chave de cifra de segredos de webhook indisponível nesta instalação.",
        );
      }

      const { data, error } = await ctx.supabase
        .from("automation_rules")
        .insert({
          organization_id: ctx.organizationId,
          name: parsed.data.name,
          trigger_event: parsed.data.trigger_event,
          trigger_config: parsed.data.trigger_config ?? {},
          conditions: parsed.data.conditions ?? [],
          actions: safeActions,
          is_active: false,
        })
        .select(AUTOMATION_COLUMNS)
        .single();
      if (error || !data) throw new Error("Não foi possível criar a regra de automação.");

      void audit({
        action: "automation.rule_created",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "automation_rule",
        resourceId: data.id,
        requestId: ctx.requestId,
        metadata: { trigger_event: parsed.data.trigger_event, is_active: false, via: "mcp_admin" },
      });

      return { automation: redigirConfiguracao(data) };
    },
  };

  const updateAutomation: AdminToolDefinition = {
    name: "crm_admin_update_automation",
    description:
      "Edita regra de automação existente na empresa autorizada ou a desativa (is_active=false), preservando URLs reais (via referências opacas mcp-config.invalid) e segredos cifrados. Ativar (is_active=true) exige confirmação humana verificável pelo servidor.",
    inputSchema: { id: uuid, patch: updateAutomationMcpSchema } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const id = uuid.parse(rawInput.id);
      const parsed = updateAutomationRuleSchema.safeParse(rawInput.patch);
      if (!parsed.success || Object.keys(parsed.data).length === 0) {
        throw new AdminValidationError("Dados inválidos para atualização da regra de automação.");
      }

      if (parsed.data.is_active === true) {
        throw new AdminConfirmationRequiredError(
          "Ativar uma regra de automação (is_active=true) altera a operação em tempo real e exige confirmação humana verificável pelo servidor.",
        );
      }

      const { data: existing, error: fetchErr } = await ctx.supabase
        .from("automation_rules")
        .select("id, trigger_event, trigger_config, actions, conditions, is_active")
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .maybeSingle();
      if (fetchErr) throw new Error("Não foi possível consultar a regra de automação.");
      if (!existing) {
        throw new AdminResourceNotFoundError("Regra de automação não encontrada nesta organização.");
      }

      const webhookSourceId = parsed.data.trigger_config?.webhook_source_id;
      if (typeof webhookSourceId === "string") {
        const { data: source, error: sourceErr } = await ctx.supabase
          .from("webhook_sources")
          .select("id")
          .eq("organization_id", ctx.organizationId)
          .eq("id", webhookSourceId)
          .maybeSingle();
        if (sourceErr) throw new Error("Não foi possível validar a fonte de webhook.");
        if (!source) {
          throw new AdminValidationError("A fonte de webhook informada não pertence a esta organização.");
        }
      }

      const gravada = existing as {
        trigger_event: string;
        actions: unknown[] | null;
      };

      let actionsFinais: unknown[] | undefined;
      if (parsed.data.actions !== undefined) {
        const restauradas = restaurarUrlsESegredosDeAcoes(
          parsed.data.actions,
          Array.isArray(gravada.actions) ? gravada.actions : [],
        );
        if (
          acoesQueFechamLaco(
            parsed.data.trigger_event ?? gravada.trigger_event,
            restauradas as { type: string }[],
          ).length > 0
        ) {
          throw new AdminValidationError(MENSAGEM_DO_LACO_DE_LEAD);
        }
        const etapas = await lerEtapasDasAcoes(
          ctx.supabase,
          ctx.organizationId,
          restauradas as typeof parsed.data.actions,
        );
        if ("erro" in etapas) throw new Error(etapas.erro);
        const semMotivo = acoesDePerdaSemMotivo(
          restauradas as typeof parsed.data.actions,
          etapas.etapas,
        );
        if (semMotivo.length > 0) {
          throw new AdminValidationError(
            mensagemDaEtapaDePerdaSemMotivo(semMotivo.map((a) => a.etapa), "pt-BR"),
          );
        }
        const cifradas = await encryptRuleActionSecrets(
          ctx.supabase,
          restauradas as typeof parsed.data.actions,
        );
        if (cifradas === null) {
          throw new AdminValidationError(
            "Chave de cifra de segredos de webhook indisponível nesta instalação.",
          );
        }
        actionsFinais = cifradas;
      } else if (
        parsed.data.trigger_event !== undefined &&
        acoesQueFechamLaco(
          parsed.data.trigger_event,
          (gravada.actions ?? []) as { type: string }[],
        ).length > 0
      ) {
        throw new AdminValidationError(MENSAGEM_DO_LACO_DE_LEAD);
      }

      const updatePayload: Record<string, unknown> = {
        ...parsed.data,
        ...(actionsFinais !== undefined ? { actions: actionsFinais } : {}),
      };
      const { data, error } = await ctx.supabase
        .from("automation_rules")
        .update(updatePayload)
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .select(AUTOMATION_COLUMNS)
        .single();
      if (error || !data) throw new Error("Não foi possível atualizar a regra de automação.");

      void audit({
        action: "automation.rule_updated",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "automation_rule",
        resourceId: id,
        requestId: ctx.requestId,
        metadata: { fields: Object.keys(parsed.data), via: "mcp_admin" },
      });

      return { automation: redigirConfiguracao(data) };
    },
  };

  return [createAutomation, updateAutomation] as unknown as AdminToolDefinition[];
}
