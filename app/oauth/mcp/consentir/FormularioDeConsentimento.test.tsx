/**
 * `mcp:write` libera ferramentas que ENVIAM ao cliente da empresa
 * (`crm_send_whatsapp_message`, `crm_send_material`). A tela de consentimento
 * tem de dizer isso quando oferece escrita — e não dizer quando não oferece.
 */
import { fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/i18n/IdiomaProvider", () => ({ useT: () => (texto: string) => texto }));

import { TEXTOS_MCP_OAUTH } from "@/lib/i18n/mcp-oauth";

import { FormularioDeConsentimento } from "./FormularioDeConsentimento";

const AVISO = "E enviar mensagens de WhatsApp e materiais diretamente aos seus clientes, em nome da empresa.";

function formulario(escritaOferecida: boolean) {
  return (
    <FormularioDeConsentimento
      pedido={{
        pedido_id: "a".repeat(64),
        response_type: "code",
        client_id: `dcc_${"a".repeat(32)}`,
        redirect_uri: "https://chatgpt.com/cb",
        code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        code_challenge_method: "S256",
      }}
      nomeDoAplicativo="ChatGPT"
      hostDeVolta="chatgpt.com"
      organizacoes={[{ id: "o1", nome: "Loja" }, { id: "o2", nome: "Filial" }]}
      oferecidos={escritaOferecida ? ["mcp:read","mcp:write","config:read","config:write"] : ["mcp:read"]}
      email="admin@loja.test"
    />
  );
}

function tela(escrita: boolean) {
  return renderToStaticMarkup(formulario(escrita));
}

describe("consentimento: o que 'Ler e alterar' permite", () => {
  it("com escrita oferecida, diz que o aplicativo poderá enviar mensagens e materiais aos clientes", () => {
    expect(tela(true)).toContain(AVISO);
  });

  it("só leitura não fala de envio", () => {
    expect(tela(false)).not.toContain("enviar mensagens");
  });

  it("exibe o risco e exige seleção explícita para cada permissão administrativa", () => {
    const raiz = document.createElement("div");
    raiz.innerHTML = tela(true);
    expect(raiz.textContent).toContain("afetar toda a equipe");
    expect([...raiz.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].map(i => [i.value, i.checked])).toEqual([
      ["mcp:read", true], ["mcp:write", true], ["config:read", false], ["config:write", false],
    ]);
    expect(tela(false)).not.toContain("administrativa");
  });

  it("trocar de empresa limpa a autorização administrativa", () => {
    const view = render(formulario(true));
    const escrita = view.getByRole("checkbox", {name: /Escrita administrativa/}) as HTMLInputElement;
    fireEvent.click(escrita);
    expect(escrita.checked).toBe(true);
    fireEvent.click(view.getByRole("radio", {name: "Filial"}));
    expect(escrita.checked).toBe(false);
    view.unmount();
  });

  it("o aviso tem tradução", () => {
    expect(TEXTOS_MCP_OAUTH[AVISO].es).toContain("enviar mensajes de WhatsApp");
  });
});
