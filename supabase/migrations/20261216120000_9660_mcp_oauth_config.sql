-- manifest: OAuth MCP aceita permissões administrativas explícitas e verifica o titular a cada acesso.
alter table public.mcp_oauth_codigos
  drop constraint if exists mcp_oauth_codigos_escopos_check,
  add constraint mcp_oauth_codigos_escopos_check
    check (cardinality(escopos) >= 1 and escopos <@ array['mcp:read', 'mcp:write', 'config:read', 'config:write']::text[]);

alter table public.mcp_oauth_concessoes
  drop constraint if exists mcp_oauth_concessoes_escopos_check,
  add constraint mcp_oauth_concessoes_escopos_check
    check (cardinality(escopos) >= 1 and escopos <@ array['mcp:read', 'mcp:write', 'config:read', 'config:write']::text[]);

-- Mesmo vínculo na troca, na renovação e no uso. Convite pendente não autoriza.
create or replace function public.fn_mcp_oauth_ainda_admin(p_user uuid, p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.user_organizations uo
     where uo.user_id = p_user and uo.organization_id = p_org
       and uo.role = 'admin' and uo.accepted_at is not null and uo.revoked_at is null
  );
$$;
revoke execute on function public.fn_mcp_oauth_ainda_admin(uuid, uuid) from public, anon, authenticated;
grant execute on function public.fn_mcp_oauth_ainda_admin(uuid, uuid) to service_role;

-- O hash também precisa coincidir após eventual rotação concorrente.
create or replace function public.fn_mcp_oauth_config_autorizada(p_org uuid, p_token uuid, p_hash bytea)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (
    select 1 from public.mcp_oauth_concessoes c
    join public.api_tokens t on t.id = c.api_token_id and t.organization_id = c.organization_id
     where c.organization_id = p_org and t.id = p_token and t.token_hash = p_hash
       and t.created_by = c.user_id and c.revogada_em is null
       and t.revoked_at is null and t.expires_at > now()
       and t.scopes @> '["aud:mcp","role:admin"]'::jsonb
       and t.scopes <@ (to_jsonb(c.escopos) || '["aud:mcp","role:admin"]'::jsonb)
       and public.fn_mcp_oauth_ainda_admin(c.user_id, c.organization_id)
  );
$$;
revoke execute on function public.fn_mcp_oauth_config_autorizada(uuid, uuid, bytea) from public, anon, authenticated;
grant execute on function public.fn_mcp_oauth_config_autorizada(uuid, uuid, bytea) to service_role;
