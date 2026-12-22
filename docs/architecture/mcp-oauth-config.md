# Permissões administrativas do MCP

O cliente registrado inicia a conexão em `/api/mcp/oauth/authorize`. A página
`/oauth/mcp/consentir` mostra aplicativo, host, empresas administradas e permissões.
O POST de consentimento exige sessão administrativa na empresa escolhida, recusa
suporte e valida a seleção contra o pedido. Cancelar volta ao cliente com
`access_denied`. O administrador pode revogar a conexão em API Tokens.

```mermaid
flowchart LR
  Cliente --> Consentimento --> Codigo[Código PKCE] --> Concessao
  Concessao --> Token --> MCP
  Concessao --> Verificacao[Verificação de configuração]
  user_organizations --> Verificacao --> MCP
  Consentimento --> Auditoria
  Token --> Auditoria
```

Os quatro escopos são independentes. Escrita não concede leitura. O desafio HTTP 401 anuncia os quatro escopos suportados em paridade com os
metadados de descoberta; sem `scope` na autorização, o formulário continua
oferecendo somente os dois escopos operacionais.
O formato antigo `acesso` só seleciona permissões operacionais. Na autorização,
`openid` e `offline_access` podem acompanhar escopos reconhecidos, sem conceder
poderes. Seleções administrativas começam desmarcadas e são limpas ao trocar de empresa.

A troca e a renovação usam as funções da migration 9390 e o vínculo aceito,
ativo e administrativo da 9660. No refresh, omitir `scope` usa o consentimento
original. Um subconjunto reduz apenas o access token emitido. Por exemplo,
após reduzir para `mcp:read`, omitir o campo pode restaurar `config:read`
se concedido originalmente. Para reduzir permanentemente, revogue e reconecte.
Pedido vazio, desconhecido ou acima do teto falha sem emitir token.

Em cada requisição MCP com configuração OAuth, a RPC confere hash, organização,
titular, concessão e vínculo. Sem prova, os escopos administrativos ficam fora
do contexto MCP. Falha técnica da RPC interrompe a autenticação. A perda do
papel não antecipa a expiração dos poderes operacionais do token existente.
A renovação recusa o vínculo perdido. A auditoria registra decisões, emissão,
renovação e revogação sem armazenar os segredos apresentados.

O catálogo compartilhado com o agente continua limitado a escopos operacionais.
Não há ferramentas administrativas nesta etapa. A futura descoberta externa
deve exigir a mesma prova e o escopo exato verificados por
`exigeEscopoDoTokenDeIntegracao` na execução. Não há transferência de conversa
entre humano e IA neste fluxo de autorização.

## Evidências visuais

As capturas de tela da interface de consentimento OAuth produzidas pela suíte E2E
(`tests/e2e/mcp-oauth-chatgpt.spec.ts`) ficam versionadas em `evidence/mcp-oauth-chatgpt/`:

- `evidence/mcp-oauth-chatgpt/07-quatro-permissoes-desktop.png` — exibição das quatro permissões no desktop, com opções administrativas desmarcadas por padrão.
- `evidence/mcp-oauth-chatgpt/08-troca-org-e-mobile-390.png` — troca de organização e layout responsivo em largura `390px`.
- `evidence/mcp-oauth-chatgpt/09-cliente-antigo-sem-scope.png` — compatibilidade com cliente OAuth antigo sem escopos explícitos.
