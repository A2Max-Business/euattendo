import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/mcp/audit", () => ({ auditMcpToolCall: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/mcp/rate-limit", () => ({ verificarTetoMcp: vi.fn().mockResolvedValue(undefined) }));

import { createAdminClient } from "@/lib/supabase/admin";
import { auditMcpToolCall } from "../audit";
import { McpAuthError, validateBearerToken, type McpAuthResult } from "../auth";
import { createMcpServer } from "../server";
import { allTools } from "../tools";
import { TOOL_CATALOG } from "../tools/catalog";
import type { McpContext } from "../types";
import {
  ADMIN_READ_TOOL_NAMES,
  AdminResourceNotFoundError,
  createAdminReadTools,
  ehReferenciaOpacaDeUrl,
  redigirConfiguracao,
} from "./index";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const TOKEN_ID = "33333333-3333-4333-8333-333333333333";
const CRIADOR_ID = "44444444-4444-4444-8444-444444444444";
const AGENT_ID_A = "55555555-5555-4555-8555-555555555555";
const AGENT_ID_B = "66666666-6666-4666-8666-666666666666";
const VERSION_ID_B = "77777777-7777-4777-8777-777777777777";
const CHANNEL_ID_B = "88888888-8888-4888-8888-888888888888";
const KNOWLEDGE_ID_B = "99999999-9999-4999-8999-999999999999";
const FLOW_ID_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAINTEXT = "dsk_admin_segredoteste1234567890";

async function autenticarToken(
  scopes: string[],
  rpcAutorizado: boolean,
  orgId = ORG_A,
  orgStatus = "active",
): Promise<McpAuthResult> {
  const tokenRow = {
    id: TOKEN_ID,
    organization_id: orgId,
    scopes,
    revoked_at: null,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    created_by: CRIADOR_ID,
    organizations: { status: orgStatus },
  };
  const fakeAdmin = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: tokenRow, error: null }),
        }),
      }),
      update: () => ({
        eq: () => ({
          eq: () => ({
            then: (fn: (v: { error: null }) => unknown) => fn({ error: null }),
          }),
        }),
      }),
    }),
    rpc: vi.fn().mockResolvedValue({ data: rpcAutorizado, error: null }),
  };
  vi.mocked(createAdminClient).mockReturnValue(fakeAdmin as never);
  return validateBearerToken(`Bearer ${PLAINTEXT}`, {
    portaDoMcp: true,
    permiteOrgSuspensa: true,
  });
}

function criarFakeSupabasePorTabela(
  tabelas: Record<string, { data: unknown; error?: { message: string; code?: string } | null; count?: number | null }>,
) {
  const chamadas: Array<{ tabela: string; filtros: Array<[string, string, unknown]> }> = [];
  const from = vi.fn((tabela: string) => {
    const registro = { tabela, filtros: [] as Array<[string, string, unknown]> };
    chamadas.push(registro);
    const resposta = tabelas[tabela] ?? { data: [], error: null, count: 0 };
    const builder: Record<string, unknown> = {};
    for (const op of ["select", "eq", "neq", "is", "in", "or", "order", "limit", "range"]) {
      builder[op] = (...args: unknown[]) => {
        if (op === "eq" || op === "neq" || op === "is" || op === "in") {
          registro.filtros.push([op, String(args[0]), args[1]]);
        }
        return builder;
      };
    }
    builder.maybeSingle = async () => {
      const dados = resposta.data;
      if (Array.isArray(dados)) {
        const orgFiltro = registro.filtros.find(([op, col]) => op === "eq" && col === "organization_id")?.[2];
        const idFiltro = registro.filtros.find(([op, col]) => op === "eq" && col === "id")?.[2];
        const achado = dados.find((item) => {
          const r = item as Record<string, unknown>;
          if (orgFiltro && r.organization_id && r.organization_id !== orgFiltro) return false;
          if (idFiltro && r.id !== idFiltro) return false;
          return true;
        });
        return { data: achado ?? null, error: resposta.error ?? null };
      }
      return { data: dados, error: resposta.error ?? null };
    };
    builder.then = (resolve: (v: unknown) => unknown) =>
      resolve({
        data: resposta.data,
        error: resposta.error ?? null,
        count: resposta.count ?? (Array.isArray(resposta.data) ? resposta.data.length : null),
      });
    return builder;
  });
  return { supabase: { from } as unknown as McpContext["supabase"], from, chamadas };
}

function nomesRegistrados(server: ReturnType<typeof createMcpServer>): string[] {
  const interno = server as unknown as { _registeredTools?: Record<string, unknown> };
  return Object.keys(interno._registeredTools ?? {});
}

async function chamarRegistrada(
  server: ReturnType<typeof createMcpServer>,
  nome: string,
  args: Record<string, unknown> = {},
) {
  const interno = server as unknown as {
    _registeredTools: Record<string, { handler: (a: Record<string, unknown>) => Promise<unknown> }>;
  };
  return interno._registeredTools[nome]!.handler(args);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("V2.2-A — descoberta e isolamento do catálogo administrativo", () => {
  it("token operacional (mcp:read + mcp:write) não descobre nenhuma ferramenta administrativa", async () => {
    const auth = await autenticarToken(["aud:mcp", "role:admin", "mcp:read", "mcp:write"], true);
    expect(createAdminReadTools(auth)).toHaveLength(0);

    const server = createMcpServer(auth, "req-op-1");
    const nomes = nomesRegistrados(server);
    expect(nomes.some((n) => n.startsWith("crm_admin_"))).toBe(false);
    // Ferramentas operacionais seguem registradas normalmente
    expect(nomes).toContain("crm_list_pipelines");
    expect(nomes).toContain("crm_search_contacts");
  });

  it("token OAuth válido com config:read descobre exatamente as 17 ferramentas de leitura administrativa", async () => {
    const auth = await autenticarToken(["aud:mcp", "role:admin", "config:read"], true);
    const adminTools = createAdminReadTools(auth);
    expect(adminTools.map((t) => t.name)).toEqual([...ADMIN_READ_TOOL_NAMES]);
    expect(adminTools).toHaveLength(17);
    expect(adminTools.every((t) => t.category === "read" && t.requiresScope === "config:read")).toBe(true);

    const server = createMcpServer(auth, "req-adm-1");
    const nomes = nomesRegistrados(server);
    for (const nome of ADMIN_READ_TOOL_NAMES) {
      expect(nomes).toContain(nome);
    }
  });

  it("agentes internos (allTools e TOOL_CATALOG) não recebem nenhuma ferramenta administrativa", () => {
    expect(allTools.some((t) => t.name.startsWith("crm_admin_"))).toBe(false);
    expect(TOOL_CATALOG.some((t) => t.name.startsWith("crm_admin_"))).toBe(false);
  });

  it("revogação ou perda do papel administrativo (RPC false) impede descoberta e execução", async () => {
    const authRebaixado = await autenticarToken(["aud:mcp", "role:admin", "config:read"], false);
    expect(authRebaixado.configAutorizada).toBeUndefined();
    expect(authRebaixado.scopes).not.toContain("config:read");
    expect(createAdminReadTools(authRebaixado)).toHaveLength(0);

    const server = createMcpServer(authRebaixado, "req-rev-1");
    expect(nomesRegistrados(server).some((n) => n.startsWith("crm_admin_"))).toBe(false);
  });

  it("organização suspensa não descobre nem executa ferramentas administrativas", async () => {
    const authSuspensa = await autenticarToken(
      ["aud:mcp", "role:admin", "config:read"],
      true,
      ORG_A,
      "suspended",
    );
    expect(createAdminReadTools(authSuspensa)).toHaveLength(0);
  });

  it("nenhuma ferramenta administrativa aceita organization_id como parâmetro do cliente", async () => {
    const auth = await autenticarToken(["aud:mcp", "role:admin", "config:read"], true);
    for (const tool of createAdminReadTools(auth)) {
      expect(Object.keys(tool.inputSchema), tool.name).not.toContain("organization_id");
    }
  });
});

describe("V2.2-A — chamadas diretas não contornam autorização nem tocam no banco", () => {
  it("contexto forjado (JSON clone, sem WeakMap, org trocada ou contatoDoTurno) falha antes de consultar o banco", async () => {
    const auth = await autenticarToken(["aud:mcp", "role:admin", "config:read"], true);
    const listAgents = createAdminReadTools(auth).find((t) => t.name === "crm_admin_list_agents")!;
    const { supabase, from } = criarFakeSupabasePorTabela({});

    const ctxValido: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-dir-1",
      supabase,
    };

    const tentativasInvalidas: McpContext[] = [
      // Clone JSON perde a identidade no WeakMap
      { ...ctxValido, tokenScopes: [...auth.scopes] },
      // Troca de organização no contexto
      { ...ctxValido, organizationId: ORG_B },
      // Turno de agente interno
      { ...ctxValido, contatoDoTurno: { id: "c-1", nome: "Teste" } as never },
      // Contexto de agente interno sem tokenScopes
      { ...ctxValido, tokenScopes: undefined, configAutorizada: undefined },
    ];

    for (const ctxInvalido of tentativasInvalidas) {
      await expect(listAgents.handler({}, ctxInvalido)).rejects.toBeInstanceOf(McpAuthError);
    }
    expect(from).not.toHaveBeenCalled();
  });
});

describe("V2.2-A — isolamento entre organizações (cross-tenant)", () => {
  it("identificadores pertencentes a outra organização são recusados com AdminResourceNotFoundError", async () => {
    const auth = await autenticarToken(["aud:mcp", "role:admin", "config:read"], true, ORG_A);
    const tools = new Map(createAdminReadTools(auth).map((t) => [t.name, t]));
    const { supabase, chamadas } = criarFakeSupabasePorTabela({
      ai_agents: { data: [{ id: AGENT_ID_B, organization_id: ORG_B, name: "Agente B" }] },
      ai_agent_versions: { data: [{ id: VERSION_ID_B, agent_id: AGENT_ID_B, organization_id: ORG_B }] },
      ai_knowledge_sources: { data: [{ id: KNOWLEDGE_ID_B, organization_id: ORG_B, name: "Base B" }] },
      followup_flow_pointers: { data: [{ id: FLOW_ID_B, organization_id: ORG_B, name: "Fluxo B" }] },
      channel_sessions: { data: [{ id: CHANNEL_ID_B, organization_id: ORG_B, metadata: {} }] },
    });

    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-iso-1",
      supabase,
    };

    await expect(tools.get("crm_admin_get_agent")!.handler({ agent_id: AGENT_ID_B }, ctx)).rejects.toBeInstanceOf(
      AdminResourceNotFoundError,
    );
    await expect(
      tools.get("crm_admin_list_agent_versions")!.handler({ agent_id: AGENT_ID_B }, ctx),
    ).rejects.toBeInstanceOf(AdminResourceNotFoundError);
    await expect(
      tools.get("crm_admin_get_agent_version")!.handler({ agent_id: AGENT_ID_B, version_id: VERSION_ID_B }, ctx),
    ).rejects.toBeInstanceOf(AdminResourceNotFoundError);
    await expect(tools.get("crm_admin_get_knowledge")!.handler({ id: KNOWLEDGE_ID_B }, ctx)).rejects.toBeInstanceOf(
      AdminResourceNotFoundError,
    );
    await expect(
      tools.get("crm_admin_get_followup_flow")!.handler({ id: FLOW_ID_B }, ctx),
    ).rejects.toBeInstanceOf(AdminResourceNotFoundError);
    await expect(
      tools.get("crm_admin_get_channel_ai_access")!.handler({ id: CHANNEL_ID_B }, ctx),
    ).rejects.toBeInstanceOf(AdminResourceNotFoundError);

    // Todas as consultas ao banco filtraram explicitamente organization_id = ORG_A
    expect(chamadas.length).toBeGreaterThanOrEqual(6);
    for (const c of chamadas) {
      expect(c.filtros).toContainEqual(["eq", "organization_id", ORG_A]);
    }
  });
});

describe("V2.2-A — mascaramento de segredos e auditoria", () => {
  it("redigirConfiguracao remove segredos/tokens e mascara URLs como referência opaca", () => {
    const entrada = {
      name: "Regra webhook",
      secret: "super-secreto",
      api_key: "sk_live_123",
      authorization: "Bearer xyz",
      token: "tok_abc",
      accept_url: "https://app.test/team/accept-invite/segredo123",
      actions: [
        {
          type: "call_webhook",
          url: "https://hooks.externo.example/segredo?k=1",
          webhook_secret_encrypted: "cipher",
          headers: { Authorization: "Bearer privado" },
        },
      ],
    };
    const saida = redigirConfiguracao(entrada) as Record<string, unknown>;
    const texto = JSON.stringify(saida);
    expect(texto).not.toMatch(/super-secreto|sk_live_123|Bearer xyz|tok_abc|segredo123|hooks\.externo\.example|cipher|privado/);
    const acao = (saida.actions as Array<Record<string, unknown>>)[0]!;
    expect(ehReferenciaOpacaDeUrl(String(acao.url))).toBe(true);
  });

  it("crm_admin_list_invites nunca devolve accept_url nem token de convite", async () => {
    const auth = await autenticarToken(["aud:mcp", "role:admin", "config:read"], true, ORG_A);
    const tool = createAdminReadTools(auth).find((t) => t.name === "crm_admin_list_invites")!;
    const { supabase } = criarFakeSupabasePorTabela({
      team_invites: {
        data: [
          {
            id: "inv-1",
            organization_id: ORG_A,
            email: "convidado@empresa.test",
            role: "agent",
            inviter_name: "Admin",
            email_dispatched: true,
            created_at: new Date().toISOString(),
            last_sent_at: new Date().toISOString(),
            resend_count: 0,
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
            accepted_at: null,
            revoked_at: null,
            token: "segredo-do-convite",
          },
        ],
      },
    });
    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-inv-1",
      supabase,
    };
    const res = await tool.handler({}, ctx);
    const texto = JSON.stringify(res);
    expect(texto).not.toContain("accept_url");
    expect(texto).not.toContain("segredo-do-convite");
    expect(texto).toContain('"status":"pendente"');
  });

  it("execução via createMcpServer audita organização, ator, operação e omite segredos", async () => {
    const auth = await autenticarToken(["aud:mcp", "role:admin", "config:read"], true, ORG_A);
    const { supabase } = criarFakeSupabasePorTabela({
      ai_agents: {
        data: [
          {
            id: AGENT_ID_A,
            organization_id: ORG_A,
            name: "Agente Comercial",
            config: { api_key: "segredo-nunca-retornar" },
          },
        ],
      },
    });
    vi.mocked(createAdminClient).mockReturnValue(supabase as never);

    const server = createMcpServer(auth, "req-aud-1");
    const resposta = (await chamarRegistrada(server, "crm_admin_get_agent", {
      agent_id: AGENT_ID_A,
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(resposta.isError).toBeUndefined();
    expect(resposta.content[0]!.text).toContain("Agente Comercial");
    expect(resposta.content[0]!.text).not.toContain("segredo-nunca-retornar");
    expect(auditMcpToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "crm_admin_get_agent",
        success: true,
        args: { fields: ["agent_id"], agent_id: AGENT_ID_A },
        ctx: expect.objectContaining({
          organizationId: ORG_A,
          actor: auth.actor,
          apiTokenId: TOKEN_ID,
          requestId: "req-aud-1",
        }),
      }),
    );
  });
});
