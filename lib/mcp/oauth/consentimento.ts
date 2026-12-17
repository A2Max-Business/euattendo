import { randomBytes } from "node:crypto";

import { origemPublica } from "./config";
import type { PedidoDeAutorizacao } from "./esquemas";
import { byteaDoHash, sha256 } from "./segredos";

// A URL carrega apenas um identificador público. O segredo do navegador nunca
// passa pela query, pelo formulário ou pelo banco. Cada aba tem seu próprio par.
function identificar(p: PedidoDeAutorizacao, segredo: string): string {
  return sha256(JSON.stringify([
    "mcp-consentimento-v1", segredo, p.response_type, p.client_id, p.redirect_uri,
    p.scope, p.state, p.resource, p.code_challenge, p.code_challenge_method,
  ])).toString("hex");
}

export function nomeDoCookie(id: string) {
  return (origemPublica().startsWith("https:") ? "__Host-" : "") + "mcp_consent_" + id;
}

export function iniciarConsentimento(p: PedidoDeAutorizacao) {
  const segredo = randomBytes(32).toString("base64url");
  const id = identificar(p, segredo);
  const seguro = origemPublica().startsWith("https:") ? "; Secure" : "";
  return {
    id,
    resumo: byteaDoHash(segredo + id),
    cookie: `${nomeDoCookie(id)}=${segredo}; Path=/; Max-Age=600; HttpOnly; SameSite=Strict${seguro}`,
  };
}

export function conferirConsentimento(
  p: PedidoDeAutorizacao & { pedido_id: string },
  segredo: string | undefined,
): string | null {
  if (!segredo || !/^[A-Za-z0-9_-]{43}$/.test(segredo) || identificar(p, segredo) !== p.pedido_id) return null;
  return byteaDoHash(segredo + p.pedido_id);
}
