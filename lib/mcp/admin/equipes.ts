import { listarTime } from "@/lib/operacao/marcadores-e-time";
import { statusConvite, type ConviteDeTime } from "@/lib/team/convites";
import { nomesDosAtendentesCom } from "@/lib/users/nome-do-atendente";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import { redigirConfiguracao } from "./mascaramento";
import type { AdminToolDefinition } from "./tipos";

const INVITE_COLUMNS =
  "id, organization_id, email, role, interface_settings, invited_by, inviter_name, email_dispatched, created_at, last_sent_at, resend_count, expires_at, accepted_at, revoked_at";

export function criarFerramentasLeituraEquipes(auth: McpAuthResult): AdminToolDefinition[] {
  const listInvites: AdminToolDefinition<Record<string, never>> = {
    name: "crm_admin_list_invites",
    description:
      "Consulta os convites da equipe da empresa autorizada e seus estados (pendente, aceito, expirado ou revogado), sem expor links ou tokens de aceite.",
    inputSchema: {},
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (_input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const { data: rows, error } = await ctx.supabase
        .from("team_invites")
        .select(INVITE_COLUMNS)
        .eq("organization_id", ctx.organizationId)
        .order("created_at", { ascending: false });
      if (error) throw new Error("Não foi possível listar os convites da equipe.");

      const now = Date.now();
      const invites = ((rows ?? []) as ConviteDeTime[]).map((row) => ({
        id: row.id,
        organization_id: row.organization_id,
        email: row.email,
        role: row.role,
        inviter_name: row.inviter_name,
        email_dispatched: row.email_dispatched,
        created_at: row.created_at,
        last_sent_at: row.last_sent_at,
        resend_count: row.resend_count,
        expires_at: row.expires_at,
        accepted_at: row.accepted_at,
        revoked_at: row.revoked_at,
        status: statusConvite(row, now),
      }));
      return { invites: redigirConfiguracao(invites) };
    },
  };

  const listTeamMembers: AdminToolDefinition<Record<string, never>> = {
    name: "crm_admin_list_team_members",
    description:
      "Lista os membros da equipe da empresa autorizada com papel e nome, seguindo minimização de dados (sem e-mail pessoal ou credenciais).",
    inputSchema: {},
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (_input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const time = await listarTime({
        supabase: ctx.supabase,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        requestId: ctx.requestId,
      });
      const nomes = await nomesDosAtendentesCom(
        ctx.supabase,
        ctx.organizationId,
        time.map((p) => p.user_id),
      );
      return {
        members: redigirConfiguracao(
          time.map((p) => ({
            ...p,
            nome: nomes.get(p.user_id) ?? null,
          })),
        ),
      };
    },
  };

  return [listInvites, listTeamMembers] as unknown as AdminToolDefinition[];
}
