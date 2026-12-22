import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/mcp/audit", () => ({ auditMcpToolCall: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/mcp/rate-limit", () => ({ verificarTetoMcp: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/channels/sessao-admin", () => ({
  prepararCanalAdministrativo: vi.fn().mockResolvedValue({
    id: "ch-novo-1",
    organization_id: "11111111-1111-4111-8111-111111111111",
    status: "SCAN_QR_CODE",
    display_name: "Canal Comercial",
    phone_number: null,
    status_reason: null,
    replay: false,
  }),
  reconectarCanalSuave: vi.fn().mockResolvedValue({ id: "ch-1", status: "WORKING" }),
}));
vi.mock("@/lib/webhooks/secrets", () => ({
  encryptRuleActionSecrets: vi.fn(async (_db: unknown, actions: unknown) => actions),
}));
vi.mock("@/lib/ai/agents/escopo", () => ({
  validarEscopoDaVersao: vi.fn().mockResolvedValue({ ok: true }),
  codigoDoEscopo: vi.fn(() => "invalid_scope"),
  mensagemDoEscopo: vi.fn(() => "Escopo inválido"),
}));
vi.mock("@/lib/ai/embeddings/chave", () => ({
  temChaveDeEmbedding: vi.fn().mockResolvedValue(false),
}));

import { temChaveDeEmbedding } from "@/lib/ai/embeddings/chave";
import { audit } from "@/lib/audit";
import { prepararCanalAdministrativo, reconectarCanalSuave } from "@/lib/channels/sessao-admin";
import { createAdminClient } from "@/lib/supabase/admin";
import { McpAuthError, validateBearerToken, type McpAuthResult } from "../auth";
import { createMcpServer } from "../server";
import type { McpContext } from "../types";
import {
  ADMIN_BLOCKED_CRITICAL_TOOLS,
  ADMIN_EXCLUDED_BY_POLICY_TOOLS,
  ADMIN_READ_TOOL_NAMES,
  ADMIN_WRITE_TOOL_NAMES,
  AdminConfirmationRequiredError,
  AdminResourceNotFoundError,
  AdminValidationError,
  createAdminReadTools,
  createAdminTools,
  createAdminWriteTools,
  ehReferenciaOpacaDeUrl,
  mascararSegredosEmTexto,
  referenciaOpacaDeUrl,
  restaurarUrlsESegredosDeAcoes,
} from "./index";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const TOKEN_ID = "33333333-3333-4333-8333-333333333333";
const CRIADOR_ID = "44444444-4444-4444-8444-444444444444";
const AGENT_ID = "55555555-5555-4555-8555-555555555555";
const VERSION_ID = "66666666-6666-4666-8666-666666666666";
const RULE_ID = "77777777-7777-4777-8777-777777777777";
const CHANNEL_ID = "88888888-8888-4888-8888-888888888888";
const PRODUCT_ID = "99999999-9999-4999-8999-999999999999";
const IDEMP_KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAINTEXT = "dsk_write_segredoteste1234567890";

async function autenticar(scopes: string[], rpcOk = true, orgId = ORG_A): Promise<McpAuthResult> {
  const tokenRow = {
    id: TOKEN_ID,
    organization_id: orgId,
    scopes,
    revoked_at: null,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    created_by: CRIADOR_ID,
    organizations: { status: "active" },
  };
  vi.mocked(createAdminClient).mockReturnValue({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: tokenRow, error: null }) }) }),
      update: () => ({ eq: () => ({ eq: () => ({ then: (f: (v: { error: null }) => unknown) => f({ error: null }) }) }) }),
    }),
    rpc: vi.fn().mockResolvedValue({ data: rpcOk, error: null }),
  } as never);
  return validateBearerToken(`Bearer ${PLAINTEXT}`, { portaDoMcp: true, permiteOrgSuspensa: true });
}

function nomesRegistrados(server: ReturnType<typeof createMcpServer>): string[] {
  return Object.keys((server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {});
}

async function chamarRegistrada(
  server: ReturnType<typeof createMcpServer>,
  nome: string,
  args: Record<string, unknown> = {},
) {
  const mapa = (server as unknown as {
    _registeredTools: Record<string, { handler: (a: Record<string, unknown>) => Promise<unknown> }>;
  })._registeredTools;
  return mapa[nome]!.handler(args);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("V2.2-A revisão — token exclusivamente config:read e mascaramento em textos livres", () => {
  it("token exclusivamente config:read descobre 17 admin read, 0 admin write e recusa ferramentas operacionais", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:read"], true);
    const server = createMcpServer(auth, "req-only-read");
    const nomes = nomesRegistrados(server);

    expect(nomes.filter((n) => n.startsWith("crm_admin_"))).toEqual([...ADMIN_READ_TOOL_NAMES]);
    for (const w of ADMIN_WRITE_TOOL_NAMES) expect(nomes).not.toContain(w);

    // Chamar ferramenta operacional exige mcp:read e falha com isError=true
    const opRes = (await chamarRegistrada(server, "crm_list_pipelines", {})) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(opRes.isError).toBe(true);
    expect(opRes.content[0]!.text).toContain("mcp:read");
  });

  it("mascara segredos presentes em textos livres (Bearer, dsk_, sk-, JWT e chave privada)", () => {
    const sujo =
      "Use Bearer abcdefghijklmnopqrstuvwx1234, token dsk_12345678_segredoforte123, " +
      "chave sk-proj-abcdefghijklmnopqrstuvwxyz123456 e jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
    const limpo = mascararSegredosEmTexto(sujo);
    expect(limpo).not.toMatch(/abcdefghijklmnopqrstuvwx1234|dsk_12345678|sk-proj-|eyJhbGci/);
    expect(limpo).toContain("[REDACTED]");
  });
});

describe("V2.2-B — descoberta por perfil e bloqueio de operações críticas", () => {
  it("token config:write descobre exatamente as 19 ferramentas de escrita segura; críticas e vedadas nunca são registradas", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const writeTools = createAdminWriteTools(auth);
    expect(writeTools.map((t) => t.name)).toEqual([...ADMIN_WRITE_TOOL_NAMES]);
    expect(writeTools).toHaveLength(19);

    const server = createMcpServer(auth, "req-write-only");
    const nomes = nomesRegistrados(server);
    for (const w of ADMIN_WRITE_TOOL_NAMES) expect(nomes).toContain(w);
    for (const r of ADMIN_READ_TOOL_NAMES) expect(nomes).not.toContain(r);
    for (const crit of ADMIN_BLOCKED_CRITICAL_TOOLS) expect(nomes).not.toContain(crit);
    for (const excl of ADMIN_EXCLUDED_BY_POLICY_TOOLS) expect(nomes).not.toContain(excl);
  });

  it("token config:read + config:write descobre 36 ferramentas administrativas (17 read + 19 write)", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:read", "config:write"], true);
    const todas = createAdminTools(auth);
    expect(todas).toHaveLength(36);
  });

  it("token só config:read é recusado ao chamar diretamente um handler de escrita (sem tocar no banco)", async () => {
    const authWrite = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const authReadOnly = await autenticar(["aud:mcp", "role:admin", "config:read"], true);
    const tool = createAdminWriteTools(authWrite).find((t) => t.name === "crm_admin_rename_channel")!;
    const from = vi.fn();
    const ctxReadOnly: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: authReadOnly.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: authReadOnly.scopes,
      configAutorizada: true,
      requestId: "req-escopo-insuf",
      supabase: { from } as unknown as McpContext["supabase"],
    };
    await expect(tool.handler({ id: CHANNEL_ID, display_name: "Novo" }, ctxReadOnly)).rejects.toBeInstanceOf(
      McpAuthError,
    );
    expect(from).not.toHaveBeenCalled();
  });

  it("revogação/rebaixamento (RPC false) bloqueia completamente escrita administrativa", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:read", "config:write"], false);
    expect(createAdminTools(auth)).toHaveLength(0);
  });
});

describe("V2.2-B — automações: preservação de URLs/segredos e bloqueio de ativação", () => {
  it("restaurarUrlsESegredosDeAcoes restaura URL real e segredo cifrado a partir da referência opaca e recusa referência desconhecida", () => {
    const urlReal = "https://hooks.parceiro.example/endpoint?k=1";
    const refOpaca = referenciaOpacaDeUrl(urlReal);
    expect(ehReferenciaOpacaDeUrl(refOpaca)).toBe(true);

    const existentes = [{ type: "call_webhook", url: urlReal, secret_encrypted: "enc_abc" }];
    const restauradas = restaurarUrlsESegredosDeAcoes(
      [{ type: "call_webhook", url: refOpaca }],
      existentes,
    ) as Array<Record<string, unknown>>;
    expect(restauradas[0]!.url).toBe(urlReal);
    expect(restauradas[0]!.secret_encrypted).toBe("enc_abc");

    expect(() =>
      restaurarUrlsESegredosDeAcoes(
        [{ type: "call_webhook", url: "https://mcp-config.invalid/url/0000" }],
        existentes,
      ),
    ).toThrow(AdminValidationError);
  });

  it("crm_admin_update_automation recusa is_active=true por exigir confirmação humana", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const tool = createAdminWriteTools(auth).find((t) => t.name === "crm_admin_update_automation")!;
    const from = vi.fn();
    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-auto-1",
      supabase: { from } as unknown as McpContext["supabase"],
    };
    await expect(
      tool.handler({ id: RULE_ID, patch: { is_active: true } }, ctx),
    ).rejects.toBeInstanceOf(AdminConfirmationRequiredError);
    expect(from).not.toHaveBeenCalled();
  });
});

describe("V2.2-B — agentes, canais, produtos e idempotência", () => {
  it("crm_admin_update_agent_draft recusa edição de versão publicada (imutabilidade)", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const tool = createAdminWriteTools(auth).find((t) => t.name === "crm_admin_update_agent_draft")!;
    const supabase = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { id: VERSION_ID, status: "published", agent_id: AGENT_ID, organization_id: ORG_A },
                  error: null,
                }),
              }),
            }),
          }),
        }),
      }),
    } as unknown as McpContext["supabase"];
    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-draft-1",
      supabase,
    };
    await expect(
      tool.handler({ agent_id: AGENT_ID, version_id: VERSION_ID, patch: { system_prompt: "Novo prompt valido com tamanho" } }, ctx),
    ).rejects.toBeInstanceOf(AdminValidationError);
  });

  it("crm_admin_reconnect_channel recusa force=true e executa reconexão suave sem force", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const tool = createAdminWriteTools(auth).find((t) => t.name === "crm_admin_reconnect_channel")!;
    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-rec-1",
      supabase: {} as McpContext["supabase"],
    };
    await expect(tool.handler({ id: CHANNEL_ID, force: true }, ctx)).rejects.toBeInstanceOf(
      AdminConfirmationRequiredError,
    );
    expect(reconectarCanalSuave).not.toHaveBeenCalled();

    const res = (await tool.handler({ id: CHANNEL_ID, force: false }, ctx)) as { channel: { id: string } };
    expect(res.channel.id).toBe("ch-1");
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "channel.reconnected", organizationId: ORG_A }));
  });

  it("crm_admin_create_channel aplica idempotência (execução única, replay com mesma chave e conflito com corpo diferente)", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const tool = createAdminWriteTools(auth).find((t) => t.name === "crm_admin_create_channel")!;

    let recibo: Record<string, unknown> | null = null;
    const supabase = {
      from: (tabela: string) => {
        if (tabela !== "idempotency_keys") throw new Error(`Tabela inesperada: ${tabela}`);
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.gt = () => chain;
        chain.maybeSingle = async () => ({ data: recibo, error: null });
        chain.insert = async (row: Record<string, unknown>) => {
          if (recibo) return { error: { code: "23505" } };
          recibo = { id: "idem-1", ...row };
          return { error: null };
        };
        chain.update = (patch: Record<string, unknown>) => {
          const upd: Record<string, unknown> = {};
          upd.eq = () => upd;
          upd.select = () => upd;
          upd.maybeSingle = async () => ({ data: null, error: null });
          upd.then = (resolve: (v: unknown) => unknown) => {
            if (recibo) recibo = { ...recibo, ...patch };
            return resolve({ error: null });
          };
          return upd;
        };
        return chain;
      },
    } as unknown as McpContext["supabase"];

    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-ch-1",
      supabase,
    };

    const primeira = (await tool.handler(
      { display_name: "Canal Comercial", idempotency_key: IDEMP_KEY },
      ctx,
    )) as { idempotency_replay: boolean };
    expect(primeira.idempotency_replay).toBe(false);
    expect(prepararCanalAdministrativo).toHaveBeenCalledTimes(1);

    const segunda = (await tool.handler(
      { display_name: "Canal Comercial", idempotency_key: IDEMP_KEY },
      ctx,
    )) as { idempotency_replay: boolean };
    expect(segunda.idempotency_replay).toBe(true);
    expect(prepararCanalAdministrativo).toHaveBeenCalledTimes(1);

    await expect(
      tool.handler({ display_name: "Outro Nome", idempotency_key: IDEMP_KEY }, ctx),
    ).rejects.toThrow(/idempotency_conflict/);
  });

  it("crm_admin_update_product permite desativação reversível (ativo=false) e recusa produto de outra organização", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const tool = createAdminWriteTools(auth).find((t) => t.name === "crm_admin_update_product")!;

    const supabaseOutroTenant = {
      from: () => ({
        select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
      }),
    } as unknown as McpContext["supabase"];
    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-prod-1",
      supabase: supabaseOutroTenant,
    };
    await expect(
      tool.handler({ id: PRODUCT_ID, patch: { ativo: false } }, ctx),
    ).rejects.toBeInstanceOf(AdminResourceNotFoundError);
  });
});

describe("V2.2-B correções — conhecimento, automações e produtos", () => {
  it("conhecimento: add_knowledge usa status='ready' sem 'pending', temChaveDeEmbedding(orgId) e emit_event", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const tool = createAdminWriteTools(auth).find((t) => t.name === "crm_admin_add_knowledge")!;
    const inserts: Array<{ tabela: string; payload: unknown }> = [];
    const rpc = vi.fn().mockResolvedValue({ data: "evt-1", error: null });
    const supabase = {
      from: (tabela: string) => {
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.insert = (payload: unknown) => {
          inserts.push({ tabela, payload });
          return {
            select: () => ({
              single: async () => ({
                data: {
                  id: "ks-1",
                  organization_id: ORG_A,
                  source_type: "faq",
                  name: "FAQ Entrega",
                  status: "ready",
                  last_index_status: null,
                  is_active: true,
                },
                error: null,
              }),
            }),
            then: (resolve: (v: unknown) => unknown) => resolve({ error: null }),
          };
        };
        return chain;
      },
      rpc,
    } as unknown as McpContext["supabase"];

    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-ks-add",
      supabase,
    };

    const res = (await tool.handler(
      {
        name: "FAQ Entrega",
        source_type: "faq",
        markdown_blob: "## Pergunta: Qual o prazo?\n## Resposta: 3 dias úteis.",
      },
      ctx,
    )) as { source: { status: string; last_index_status: null }; items_count: number };

    expect(res.source.status).toBe("ready");
    expect(res.source.last_index_status).toBeNull();
    expect(res.items_count).toBe(1);

    const ksInsert = inserts.find((i) => i.tabela === "ai_knowledge_sources")!
      .payload as Record<string, unknown>;
    expect(ksInsert.status).toBe("ready");
    expect(ksInsert).not.toHaveProperty("last_index_status");
    expect(ksInsert.ingested_at).toEqual(expect.any(String));

    const faqInsert = inserts.find((i) => i.tabela === "ai_faq_items")!
      .payload as Array<Record<string, unknown>>;
    expect(faqInsert[0]!.position).toBe(0);

    expect(temChaveDeEmbedding).toHaveBeenCalledWith(ORG_A);
    expect(rpc).toHaveBeenCalledWith(
      "emit_event",
      expect.objectContaining({
        p_event_type: "knowledge_source.updated",
        p_entity_id: "ks-1",
        p_organization_id: ORG_A,
      }),
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ai.knowledge_source_created", resourceId: "ks-1" }),
    );
  });

  it("conhecimento: update_knowledge e reindex_knowledge preservam last_index_status real e emitem evento", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const writeTools = createAdminWriteTools(auth);
    const updateTool = writeTools.find((t) => t.name === "crm_admin_update_knowledge")!;
    const reindexTool = writeTools.find((t) => t.name === "crm_admin_reindex_knowledge")!;

    const updates: Array<Record<string, unknown>> = [];
    const rpc = vi.fn().mockResolvedValue({ data: "evt-2", error: null });
    const sourceRow = {
      id: "11111111-1111-4111-8111-999999999999",
      agent_id: null,
      organization_id: ORG_A,
      source_type: "faq",
      name: "FAQ Original",
      status: "ready",
      last_index_status: null,
      is_active: true,
    };

    const supabase = {
      from: (tabela: string) => {
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.delete = () => chain;
        chain.maybeSingle = async () => ({ data: sourceRow, error: null });
        chain.single = async () => ({ data: sourceRow, error: null });
        chain.insert = async () => ({ error: null });
        chain.update = (patch: Record<string, unknown>) => {
          updates.push(patch);
          return chain;
        };
        chain.then = (resolve: (v: unknown) => unknown) => resolve({ error: null });
        if (tabela !== "ai_knowledge_sources" && tabela !== "ai_faq_items") {
          throw new Error(`Tabela inesperada: ${tabela}`);
        }
        return chain;
      },
      rpc,
    } as unknown as McpContext["supabase"];

    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-ks-upd",
      supabase,
    };

    await updateTool.handler(
      {
        id: sourceRow.id,
        patch: { items: [{ question: "P?", answer: "R." }] },
      },
      ctx,
    );
    expect(updates).toHaveLength(0);

    const reindexRes = (await reindexTool.handler({ id: sourceRow.id }, ctx)) as { queued: boolean };
    expect(reindexRes.queued).toBe(true);
    expect(updates).toEqual([{ last_index_error: null }]);
    expect(rpc).toHaveBeenCalledWith(
      "emit_event",
      expect.objectContaining({
        p_event_type: "knowledge_source.updated",
        p_entity_id: sourceRow.id,
      }),
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ai.knowledge_source_reindexed", resourceId: sourceRow.id }),
    );
  });

  it("automações: list, create e update não referenciam coluna inexistente description", async () => {
    const authAll = await autenticar(["aud:mcp", "role:admin", "config:read", "config:write"], true);
    const listTool = createAdminReadTools(authAll).find((t) => t.name === "crm_admin_list_automations")!;
    const createTool = createAdminWriteTools(authAll).find((t) => t.name === "crm_admin_create_automation")!;
    const updateTool = createAdminWriteTools(authAll).find((t) => t.name === "crm_admin_update_automation")!;

    const selects: string[] = [];
    const inserts: Array<Record<string, unknown>> = [];
    const updates: Array<Record<string, unknown>> = [];
    const ruleRow = {
      id: RULE_ID,
      organization_id: ORG_A,
      name: "Regra Teste",
      trigger_event: "lead.created",
      trigger_config: {},
      conditions: [],
      actions: [{ type: "add_tag", config: { tags: ["vip"] } }],
      is_active: false,
    };

    const supabase = {
      from: () => {
        const chain: Record<string, unknown> = {};
        chain.select = (cols: string) => {
          selects.push(cols);
          return chain;
        };
        chain.eq = () => chain;
        chain.order = () => chain;
        chain.maybeSingle = async () => ({ data: ruleRow, error: null });
        chain.single = async () => ({ data: ruleRow, error: null });
        chain.insert = (payload: Record<string, unknown>) => {
          inserts.push(payload);
          return chain;
        };
        chain.update = (payload: Record<string, unknown>) => {
          updates.push(payload);
          return chain;
        };
        chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: [ruleRow], error: null });
        return chain;
      },
    } as unknown as McpContext["supabase"];

    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: authAll.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: authAll.scopes,
      configAutorizada: true,
      requestId: "req-auto-cols",
      supabase,
    };

    await listTool.handler({}, ctx);
    await createTool.handler(
      {
        name: "Regra Teste",
        trigger_event: "lead.created",
        actions: [{ type: "add_tag", config: { tags: ["vip"] } }],
      },
      ctx,
    );
    await updateTool.handler({ id: RULE_ID, patch: { name: "Regra Renomeada", is_active: false } }, ctx);

    for (const cols of selects) {
      expect(cols).not.toMatch(/\bdescription\b/);
    }
    expect(inserts[0]).not.toHaveProperty("description");
    expect(inserts[0]!.conditions).toEqual([]);
    expect(inserts[0]!.is_active).toBe(false);
    expect(updates[0]).toEqual({ name: "Regra Renomeada", is_active: false });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "automation.rule_created" }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "automation.rule_updated" }));
  });

  it("produtos: create_product cria com codigo/nome/preco_cents, detalha falta de codigo e traduz 23505/fotos", async () => {
    const auth = await autenticar(["aud:mcp", "role:admin", "config:write"], true);
    const writeTools = createAdminWriteTools(auth);
    const createTool = writeTools.find((t) => t.name === "crm_admin_create_product")!;
    const updateTool = writeTools.find((t) => t.name === "crm_admin_update_product")!;

    expect(createTool.inputSchema).not.toHaveProperty("fotos");

    const inserts: Array<Record<string, unknown>> = [];
    let erroInsert: { code?: string; message: string } | null = null;

    const supabase = {
      from: (tabela: string) => {
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.maybeSingle = async () => {
          if (tabela === "organizations") return { data: { currency: "BRL", settings: {} }, error: null };
          return { data: { id: PRODUCT_ID }, error: null };
        };
        chain.insert = (payload: Record<string, unknown>) => {
          inserts.push(payload);
          return {
            select: () => ({
              single: async () =>
                erroInsert
                  ? { data: null, error: erroInsert }
                  : { data: { id: PRODUCT_ID, ...payload }, error: null },
            }),
          };
        };
        return chain;
      },
    } as unknown as McpContext["supabase"];

    const ctx: McpContext = {
      organizationId: ORG_A,
      role: "admin",
      actor: auth.actor,
      apiTokenId: TOKEN_ID,
      tokenScopes: auth.scopes,
      configAutorizada: true,
      requestId: "req-prod-create",
      supabase,
    };

    const res = (await createTool.handler(
      { codigo: "SKU-01", nome: "Produto Teste", preco_cents: 19900 },
      ctx,
    )) as { product: { codigo: string; moeda: string; origem: string } };

    expect(res.product.codigo).toBe("SKU-01");
    expect(res.product.moeda).toBe("BRL");
    expect(res.product.origem).toBe("manual");
    expect(inserts[0]!.organization_id).toBe(ORG_A);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "catalog_product.created" }));

    await expect(
      createTool.handler({ nome: "Sem Código", preco_cents: 1000 }, ctx),
    ).rejects.toThrow(/codigo:/);

    await expect(
      createTool.handler(
        { codigo: "SKU-02", nome: "Com Foto", preco_cents: 1000, fotos: ["https://exemplo.test/a.jpg"] },
        ctx,
      ),
    ).rejects.toThrow(AdminValidationError);

    await expect(
      updateTool.handler(
        { id: PRODUCT_ID, patch: { fotos: ["https://exemplo.test/a.jpg"] } },
        ctx,
      ),
    ).rejects.toThrow(AdminValidationError);

    erroInsert = { code: "23505", message: "duplicate key" };
    await expect(
      createTool.handler({ codigo: "SKU-01", nome: "Duplicado", preco_cents: 19900 }, ctx),
    ).rejects.toThrow(AdminValidationError);
  });
});
