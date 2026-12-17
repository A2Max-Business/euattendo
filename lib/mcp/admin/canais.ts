import { z } from "zod";

import {
  lerIdentidadesSociaisDeTeste,
  lerModoDeAcessoDaIa,
  lerNumerosDeTeste,
} from "@/lib/ai/elegibilidade/pre-go-live";
import { comIdempotencia } from "@/lib/api/idempotency";
import { audit } from "@/lib/audit";
import { ARCHIVED_AT, queryTolerantToMissingArchived } from "@/lib/channels/archived";
import { PROVIDERS_DE_MENSAGEM } from "@/lib/channels/capabilities";
import { prepararCanalAdministrativo, reconectarCanalSuave } from "@/lib/channels/sessao-admin";
import { createChannelSchema } from "@/lib/schemas/channels";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import { redigirConfiguracao } from "./mascaramento";
import {
  AdminConfirmationRequiredError,
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";

const uuid = z.string().uuid();

const CHANNEL_ADMIN_COLUMNS =
  "id, provider, display_name, phone_number, status, status_reason, last_health_check_at, last_status_change_at, daily_message_limit, is_warmup_complete, created_at, metadata";

function resumirMetadataDoCanal<T extends { metadata?: unknown }>(canal: T): T {
  const m = canal.metadata as Record<string, unknown> | null | undefined;
  return { ...canal, metadata: { disabled: m?.disabled === true } };
}

export function criarFerramentasLeituraCanais(auth: McpAuthResult): AdminToolDefinition[] {
  const listChannels: AdminToolDefinition<Record<string, never>> = {
    name: "crm_admin_list_channels",
    description:
      "Lista os canais de mensagem ativos da empresa autorizada e seus estados reais de conexão, sem expor credenciais ou identificadores internos de transporte.",
    inputSchema: {},
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (_input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const base = () =>
        ctx.supabase
          .from("channel_sessions")
          .select(CHANNEL_ADMIN_COLUMNS)
          .eq("organization_id", ctx.organizationId)
          .in("provider", [...PROVIDERS_DE_MENSAGEM]);

      const { data, error } = await queryTolerantToMissingArchived(
        () => base().is(ARCHIVED_AT, null).order("created_at", { ascending: true }),
        () => base().order("created_at", { ascending: true }),
      );
      if (error) throw new Error("Não foi possível listar os canais da organização.");
      const canais = (data ?? []).map((item) =>
        resumirMetadataDoCanal(item as unknown as { metadata?: unknown }),
      );
      return { channels: redigirConfiguracao(canais) };
    },
  };

  const getChannelAiAccess: AdminToolDefinition<{ id: z.ZodString }> = {
    name: "crm_admin_get_channel_ai_access",
    description:
      "Consulta o modo de acesso da IA de um canal da empresa autorizada (somente testadores ou público geral) e os identificadores de teste configurados.",
    inputSchema: { id: uuid },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data, error } = await ctx.supabase
        .from("channel_sessions")
        .select("id, metadata")
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.id)
        .is(ARCHIVED_AT, null)
        .maybeSingle();
      if (error) throw new Error("Não foi possível consultar o acesso da IA do canal.");
      if (!data) throw new AdminResourceNotFoundError("Canal não encontrado nesta organização.");
      return {
        channel_id: data.id,
        mode: lerModoDeAcessoDaIa(data.metadata),
        test_phone_numbers: lerNumerosDeTeste(data.metadata),
        test_social_identities: lerIdentidadesSociaisDeTeste(data.metadata),
      };
    },
  };

  return [listChannels, getChannelAiAccess] as unknown as AdminToolDefinition[];
}

export function criarFerramentasEscritaCanais(auth: McpAuthResult): AdminToolDefinition[] {
  const renameChannel: AdminToolDefinition<{ id: z.ZodString; display_name: z.ZodString }> = {
    name: "crm_admin_rename_channel",
    description:
      "Altera apenas o nome interno (display_name) de um canal da empresa autorizada, sem tocar no pareamento ou no provedor.",
    inputSchema: {
      id: uuid,
      display_name: z.string().trim().min(1).max(80),
    },
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const { data: before, error: readErr } = await ctx.supabase
        .from("channel_sessions")
        .select("display_name")
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.id)
        .is(ARCHIVED_AT, null)
        .maybeSingle();
      if (readErr) throw new Error("Não foi possível ler o canal.");
      if (!before) throw new AdminResourceNotFoundError("Canal não encontrado nesta organização.");

      const displayName = input.display_name.trim();
      if (before.display_name === displayName) {
        return { channel: { id: input.id, display_name: displayName } };
      }

      const { data, error } = await ctx.supabase
        .from("channel_sessions")
        .update({ display_name: displayName })
        .eq("organization_id", ctx.organizationId)
        .eq("id", input.id)
        .is(ARCHIVED_AT, null)
        .select("id, display_name")
        .maybeSingle();
      if (error || !data) throw new Error("Não foi possível renomear o canal.");

      void audit({
        action: "channel.renamed",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "channel_session",
        resourceId: input.id,
        requestId: ctx.requestId,
        metadata: {
          previous_display_name: before.display_name,
          display_name: displayName,
          via: "mcp_admin",
        },
      });

      return { channel: redigirConfiguracao(data) };
    },
  };

  const createChannel: AdminToolDefinition = {
    name: "crm_admin_create_channel",
    description:
      "Prepara uma nova conexão de canal na empresa autorizada com idempotência obrigatória (idempotency_key UUID). O pareamento do dispositivo permanece exclusivamente na interface web; nunca retorna códigos de pareamento ou credenciais.",
    inputSchema: {
      ...createChannelSchema.shape,
      idempotency_key: uuid,
    } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const idempotencyKey = uuid.parse(rawInput.idempotency_key);
      const parsed = createChannelSchema.safeParse({ display_name: rawInput.display_name });
      if (!parsed.success) {
        throw new AdminValidationError("Nome do canal inválido.");
      }

      const apelidoCanal = parsed.data.display_name;
      const desfecho = await comIdempotencia({
        db: ctx.supabase,
        organizationId: ctx.organizationId,
        endpoint: "mcp:crm_admin_create_channel",
        chave: idempotencyKey,
        corpo: { display_name: apelidoCanal ?? null },
        executar: async () => {
          const canal = await prepararCanalAdministrativo(ctx.supabase, {
            organizationId: ctx.organizationId,
            idempotencyKey,
            actorId: ctx.apiTokenId,
            requestId: ctx.requestId,
            displayName: parsed.data.display_name,
          });
          return { resposta: { channel: redigirConfiguracao(canal) }, status: 201 };
        },
      });

      if (desfecho.tipo === "conflito") {
        throw new AdminValidationError(
          "idempotency_conflict: esta idempotency_key já foi usada com outro corpo.",
        );
      }
      if (desfecho.tipo === "em_curso") {
        throw new AdminValidationError(
          "idempotency_in_progress: criação com esta idempotency_key já está em andamento.",
        );
      }

      return {
        ...desfecho.resposta,
        idempotency_replay: desfecho.tipo === "replay",
      };
    },
  };

  const reconnectChannel: AdminToolDefinition<{
    id: z.ZodString;
    force: z.ZodOptional<z.ZodBoolean>;
  }> = {
    name: "crm_admin_reconnect_channel",
    description:
      "Reconecta suavemente um canal da empresa autorizada sem descartar o pareamento. force=true descarta o pareamento anterior e exige confirmação humana verificável pelo servidor.",
    inputSchema: {
      id: uuid,
      force: z.boolean().optional(),
    },
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      if (input.force === true) {
        throw new AdminConfirmationRequiredError(
          "Reconectar com force=true descarta o pareamento atual e interrompe o atendimento; exige confirmação humana verificável pelo servidor.",
        );
      }
      const resultado = await reconectarCanalSuave(ctx.supabase, {
        organizationId: ctx.organizationId,
        channelId: input.id,
      });
      if (!resultado) {
        throw new AdminResourceNotFoundError("Canal não encontrado nesta organização.");
      }
      void audit({
        action: "channel.reconnected",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "channel_session",
        resourceId: input.id,
        requestId: ctx.requestId,
        metadata: { force: false, via: "mcp_admin" },
      });
      return { channel: redigirConfiguracao(resultado) };
    },
  };

  return [renameChannel, createChannel, reconnectChannel] as unknown as AdminToolDefinition[];
}
