import { z } from "zod";

import { audit } from "@/lib/audit";
import {
  FAIXA_ALEM_DO_FIM,
  PRODUTOS_POR_PAGINA,
  filtroDaBuscaDoCatalogo,
  intervaloDaPagina,
} from "@/lib/catalogo/busca-da-tela";
import { moedaDaOrganizacao } from "@/lib/catalogo/moeda-da-org";
import { capacidadesDaOrganizacao } from "@/lib/organizacao/capacidades";
import {
  COLUNAS_DO_PRODUTO,
  produtoCreateSchema,
  produtoPatchSchema,
} from "@/lib/schemas/produtos";

import type { McpAuthResult } from "../auth";
import { exigirAutorizacaoAdministrativa, redigirArgsAdministrativos } from "./autorizacao";
import { redigirConfiguracao } from "./mascaramento";
import {
  AdminResourceNotFoundError,
  AdminValidationError,
  type AdminToolDefinition,
} from "./tipos";

const uuid = z.string().uuid();

export function criarFerramentasLeituraProdutos(auth: McpAuthResult): AdminToolDefinition[] {
  const listProducts: AdminToolDefinition<{
    busca: z.ZodOptional<z.ZodString>;
    pagina: z.ZodOptional<z.ZodNumber>;
  }> = {
    name: "crm_admin_list_products",
    description:
      "Lista produtos paginados do catálogo da empresa autorizada, com filtro opcional de busca.",
    inputSchema: {
      busca: z.string().max(120).optional(),
      pagina: z.number().int().min(1).max(1000).optional(),
    },
    category: "read",
    requiresRole: "admin",
    requiresScope: "config:read",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (input, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:read");
      const pagina = input.pagina ?? 1;
      const buscaBruta = input.busca?.trim() ?? "";
      const filtro = filtroDaBuscaDoCatalogo(buscaBruta || null);

      if (filtro === null && buscaBruta !== "") {
        return {
          products: [],
          meta: { total: 0, pagina, por_pagina: PRODUTOS_POR_PAGINA, has_more: false },
        };
      }

      let query = ctx.supabase
        .from("catalog_products")
        .select(COLUNAS_DO_PRODUTO, { count: "exact" })
        .eq("organization_id", ctx.organizationId);

      if (filtro) query = query.or(filtro);

      const { data, error, count } = await query
        .order("ativo", { ascending: false })
        .order("nome")
        .order("id")
        .range(...intervaloDaPagina(pagina));

      if (error?.code === FAIXA_ALEM_DO_FIM) {
        let contagem = ctx.supabase
          .from("catalog_products")
          .select("id", { count: "exact", head: true })
          .eq("organization_id", ctx.organizationId);
        if (filtro) contagem = contagem.or(filtro);
        const { count: totalReal } = await contagem;
        return {
          products: [],
          meta: {
            total: totalReal ?? 0,
            pagina,
            por_pagina: PRODUTOS_POR_PAGINA,
            has_more: false,
          },
        };
      }
      if (error) throw new Error("Não foi possível listar os produtos da organização.");

      const total = count ?? (data?.length ?? 0);
      return {
        products: redigirConfiguracao(data ?? []),
        meta: {
          total,
          pagina,
          por_pagina: PRODUTOS_POR_PAGINA,
          has_more: pagina * PRODUTOS_POR_PAGINA < total,
        },
      };
    },
  };

  return [listProducts] as unknown as AdminToolDefinition[];
}

const codigoMcpSchema = z.string().trim().min(1).max(60);
const { fotos: _fotosSchema, ...produtoCreateBaseShape } = produtoCreateSchema.shape;
const produtoCreateMcpShape: z.ZodRawShape = {
  ...produtoCreateBaseShape,
  codigo: codigoMcpSchema,
};
const produtoPatchMcpSchema = produtoPatchSchema
  .omit({ fotos: true })
  .extend({
    codigo: codigoMcpSchema.optional(),
  });

export function criarFerramentasEscritaProdutos(auth: McpAuthResult): AdminToolDefinition[] {
  const createProduct: AdminToolDefinition = {
    name: "crm_admin_create_product",
    description:
      "Cadastra produto no catálogo da empresa autorizada; exige codigo (SKU), nome e preco_cents (em centavos). A moeda é definida pela organização.",
    inputSchema: produtoCreateMcpShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const parsed = produtoCreateSchema.safeParse(rawInput);
      if (!parsed.success) {
        const detalhes = parsed.error.issues
          .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
          .join("; ");
        throw new AdminValidationError(`Dados inválidos para criação do produto: ${detalhes}`);
      }
      if (parsed.data.fotos !== undefined) {
        throw new AdminValidationError(
          "Upload de fotos por URL não está disponível via MCP; utilize o painel do catálogo.",
        );
      }
      if (
        parsed.data.capacidade &&
        !(await capacidadesDaOrganizacao(ctx.supabase, ctx.organizationId)).includes(
          "capacidade_do_produto",
        )
      ) {
        throw new AdminValidationError("A capacidade do produto está desligada nesta organização.");
      }
      const moeda = await moedaDaOrganizacao(ctx.supabase, ctx.organizationId);
      const { fotos: _fotos, ...campos } = parsed.data;

      const { data, error } = await ctx.supabase
        .from("catalog_products")
        .insert({
          ...campos,
          moeda,
          organization_id: ctx.organizationId,
          origem: "manual",
        })
        .select(COLUNAS_DO_PRODUTO)
        .single();
      if (error || !data) {
        const pgCode = (error as { code?: string } | null)?.code;
        if (pgCode === "23505") {
          throw new AdminValidationError("Já existe um produto com este código nesta organização.");
        }
        if (pgCode === "23514") {
          throw new AdminValidationError("Dados do produto violam uma restrição do catálogo.");
        }
        throw new Error("Não foi possível cadastrar o produto.");
      }

      void audit({
        action: "catalog_product.created",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "catalog_product",
        resourceId: data.id,
        requestId: ctx.requestId,
        metadata: { nome: data.nome, via: "mcp_admin" },
      });

      return { product: redigirConfiguracao(data) };
    },
  };

  const updateProduct: AdminToolDefinition = {
    name: "crm_admin_update_product",
    description:
      "Edita produto, preço, estoque ou disponibilidade (incluindo desativação reversível com ativo=false) no catálogo da empresa autorizada. Não realiza exclusão física.",
    inputSchema: { id: uuid, patch: produtoPatchMcpSchema } as z.ZodRawShape,
    category: "write",
    requiresRole: "admin",
    requiresScope: "config:write",
    redigirParaAuditoria: redigirArgsAdministrativos,
    handler: async (rawInput, ctx) => {
      exigirAutorizacaoAdministrativa(ctx, auth, "config:write");
      const id = uuid.parse(rawInput.id);
      const parsed = produtoPatchSchema.safeParse(rawInput.patch);
      if (!parsed.success) {
        const detalhes = parsed.error.issues
          .map((i) => `${i.path.join(".") || "patch"}: ${i.message}`)
          .join("; ");
        throw new AdminValidationError(`Dados inválidos para atualização do produto: ${detalhes}`);
      }
      const { fotos, ...campos } = parsed.data;
      if (fotos !== undefined) {
        throw new AdminValidationError(
          "Upload de fotos por URL não está disponível via MCP; utilize o painel do catálogo.",
        );
      }
      if (Object.keys(campos).length === 0) {
        throw new AdminValidationError("Dados inválidos para atualização do produto.");
      }
      if (
        campos.capacidade &&
        !(await capacidadesDaOrganizacao(ctx.supabase, ctx.organizationId)).includes(
          "capacidade_do_produto",
        )
      ) {
        throw new AdminValidationError("A capacidade do produto está desligada nesta organização.");
      }

      const { data: existente } = await ctx.supabase
        .from("catalog_products")
        .select("id")
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .maybeSingle();
      if (!existente) {
        throw new AdminResourceNotFoundError("Produto não encontrado nesta organização.");
      }

      const { data, error } = await ctx.supabase
        .from("catalog_products")
        .update(campos)
        .eq("organization_id", ctx.organizationId)
        .eq("id", id)
        .select(COLUNAS_DO_PRODUTO)
        .single();
      if (error || !data) {
        const pgCode = (error as { code?: string } | null)?.code;
        if (pgCode === "23505") {
          throw new AdminValidationError("Já existe outro produto com este código nesta organização.");
        }
        if (pgCode === "23514") {
          throw new AdminValidationError("Dados do produto violam uma restrição do catálogo.");
        }
        throw new Error("Não foi possível atualizar o produto.");
      }

      void audit({
        action: "catalog_product.updated",
        actorUserId: null,
        actorApiTokenId: ctx.apiTokenId,
        organizationId: ctx.organizationId,
        resourceType: "catalog_product",
        resourceId: id,
        requestId: ctx.requestId,
        metadata: { fields: Object.keys(campos), via: "mcp_admin" },
      });

      return { product: redigirConfiguracao(data) };
    },
  };

  return [createProduct, updateProduct] as unknown as AdminToolDefinition[];
}
