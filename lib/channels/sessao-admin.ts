import type { SupabaseClient } from "@supabase/supabase-js";

import { connectWahaChannel } from "@/lib/channels/connect-waha";
import { getWahaClient } from "@/lib/waha/client";

export interface CanalSeguroResumo {
  id: string;
  organization_id: string;
  status: string;
  display_name: string | null;
  phone_number: string | null;
  status_reason: string | null;
  replay: boolean;
}

/**
 * Fronteira neutra em `lib/channels/` para criação idempotente de canal pelo
 * catálogo administrativo MCP. Nunca retorna nome de sessão de transporte,
 * QR code, código de pareamento ou credenciais.
 */
export async function prepararCanalAdministrativo(
  supabase: SupabaseClient,
  args: {
    organizationId: string;
    idempotencyKey: string;
    actorId: string;
    requestId: string;
    displayName?: string;
  },
): Promise<CanalSeguroResumo> {
  const waha = getWahaClient();
  if (!waha) {
    throw new Error(
      "O WhatsApp (WAHA) não está configurado neste ambiente: faltam WAHA_API_BASE_URL e/ou WAHA_API_KEY.",
    );
  }
  const { channel, replay } = await connectWahaChannel(
    supabase,
    supabase,
    waha,
    {
      organizationId: args.organizationId,
      idempotencyKey: args.idempotencyKey,
      userId: args.actorId,
      requestId: args.requestId,
      displayName: args.displayName,
    },
  );
  const apelido = channel.display_name;
  return {
    id: channel.id,
    organization_id: channel.organization_id,
    status: channel.status,
    display_name: apelido ?? null,
    phone_number: channel.phone_number ?? null,
    status_reason: channel.status_reason ?? null,
    replay,
  };
}

/** Lista resumo seguro de canais ativos para opções de configuração de agentes. */
export async function listarCanaisAtivosParaOpcoes(
  supabase: SupabaseClient,
  organizationId: string,
) {
  return supabase
    .from("channel_sessions")
    .select("id, display_name, status")
    .eq("organization_id", organizationId)
    .is("archived_at", null);
}

/**
 * Reconexão suave (sem descartar pareamento) de um canal já existente da
 * organização. Nunca expõe credenciais ou códigos de pareamento.
 */
export async function reconectarCanalSuave(
  supabase: SupabaseClient,
  args: { organizationId: string; channelId: string },
): Promise<{ id: string; status: string } | null> {
  const { data: canal, error } = await supabase
    .from("channel_sessions")
    .select("id, waha_session_name, status")
    .eq("organization_id", args.organizationId)
    .eq("id", args.channelId)
    .is("archived_at", null)
    .maybeSingle();
  if (error) throw new Error("Não foi possível consultar o canal para reconexão.");
  if (!canal) return null;
  if (!canal.waha_session_name) {
    throw new Error("Este canal não possui sessão de transporte configurada.");
  }
  const client = getWahaClient();
  if (!client) {
    throw new Error(
      "O WhatsApp (WAHA) não está configurado neste ambiente: faltam WAHA_API_BASE_URL e/ou WAHA_API_KEY.",
    );
  }
  await client.startExistingSession(canal.waha_session_name);
  return { id: canal.id, status: canal.status };
}
