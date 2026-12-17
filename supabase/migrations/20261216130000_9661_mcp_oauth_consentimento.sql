-- manifest: Vincula o consentimento ao pedido OAuth original por dez minutos e impede reuso entre réplicas.
-- Antes da escolha da empresa, só existe o resumo do pedido e do segredo do navegador.
create schema if not exists private;
create table if not exists private.mcp_oauth_consentimentos (
  resumo bytea primary key check (octet_length(resumo) = 32),
  expira_em timestamptz not null default (clock_timestamp() + interval '10 minutes'),
  usado_em timestamptz
);
create index if not exists mcp_oauth_consentimentos_expira_idx
  on private.mcp_oauth_consentimentos (expira_em);
alter table private.mcp_oauth_consentimentos enable row level security;
revoke all on private.mcp_oauth_consentimentos from public, anon, authenticated;

create or replace function public.fn_mcp_oauth_iniciar_consentimento(p_resumo bytea)
returns void language sql security definer set search_path = '' as $$
  insert into private.mcp_oauth_consentimentos (resumo) values (p_resumo);
$$;
revoke execute on function public.fn_mcp_oauth_iniciar_consentimento(bytea) from public, anon, authenticated;
grant execute on function public.fn_mcp_oauth_iniciar_consentimento(bytea) to service_role;

create or replace function public.fn_mcp_oauth_consumir_consentimento(p_resumo bytea)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update private.mcp_oauth_consentimentos set usado_em = clock_timestamp()
   where resumo = p_resumo and usado_em is null and expira_em > clock_timestamp();
  return found;
end;
$$;
revoke execute on function public.fn_mcp_oauth_consumir_consentimento(bytea) from public, anon, authenticated;
grant execute on function public.fn_mcp_oauth_consumir_consentimento(bytea) to service_role;

create or replace function public.fn_mcp_oauth_podar()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_total integer := 0;
  v_n integer;
begin
  delete from private.mcp_oauth_consentimentos where expira_em <= now();
  get diagnostics v_n = row_count; v_total := v_total + v_n;

  delete from public.mcp_oauth_codigos where expira_em < now() - interval '1 day';
  get diagnostics v_n = row_count; v_total := v_total + v_n;

  delete from public.mcp_oauth_concessoes
   where (revogada_em is not null and revogada_em < now() - interval '30 days')
      or refresh_expira_em < now() - interval '30 days';
  get diagnostics v_n = row_count; v_total := v_total + v_n;

  delete from public.mcp_oauth_clientes cl
   where ((cl.ultimo_uso_em is null and cl.created_at < now() - interval '24 hours')
          or cl.ultimo_uso_em < now() - interval '180 days')
     and not exists (select 1 from public.mcp_oauth_concessoes c where c.cliente_id = cl.id);
  get diagnostics v_n = row_count; v_total := v_total + v_n;

  return v_total;
end;
$$;

revoke execute on function public.fn_mcp_oauth_podar() from public, anon, authenticated;
grant execute on function public.fn_mcp_oauth_podar() to service_role;
