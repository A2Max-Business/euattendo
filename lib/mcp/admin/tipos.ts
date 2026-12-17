import type { z } from "zod";

import type { McpContext } from "../types";

export type AdminScope = "config:read" | "config:write";

/**
 * Definição de ferramenta administrativa externa.
 * Nunca é exportada pelo catálogo operacional (`lib/mcp/tools/index.ts`) nem
 * exposta ao runtime de agentes internos.
 */
export interface AdminToolDefinition<
  TShape extends z.ZodRawShape = z.ZodRawShape,
> {
  name: string;
  description: string;
  inputSchema: TShape;
  category: "read" | "write";
  requiresRole: "admin";
  requiresScope: AdminScope;
  /** Escopo operacional adicional quando a operação exigir. */
  additionalScope?: "mcp:read" | "mcp:write";
  redigirParaAuditoria?: (args: Record<string, unknown>) => Record<string, unknown>;
  handler: (
    input: z.infer<z.ZodObject<TShape>>,
    ctx: McpContext,
  ) => Promise<unknown>;
}

/**
 * Erro controlado para recurso não encontrado ou pertencente a outra organização.
 * Mantém a mesma mensagem nos dois casos para não vazar existência cross-tenant.
 */
export class AdminResourceNotFoundError extends Error {
  constructor(message = "Recurso não encontrado nesta organização.") {
    super(message);
    this.name = "AdminResourceNotFoundError";
  }
}

/** Erro de validação de domínio/regras de negócio em escrita administrativa. */
export class AdminValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminValidationError";
  }
}

/**
 * Operação crítica bloqueada por exigir confirmação humana verificável pelo
 * servidor (nunca satisfeita por um booleano enviado pelo modelo).
 */
export class AdminConfirmationRequiredError extends Error {
  constructor(
    message = "Esta operação crítica exige confirmação humana verificável pelo servidor e permanece bloqueada até a habilitação do fluxo de aprovação.",
  ) {
    super(message);
    this.name = "AdminConfirmationRequiredError";
  }
}
