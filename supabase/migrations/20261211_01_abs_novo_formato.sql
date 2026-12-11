-- =====================================================================
-- 20261211_01 — ABS (planilha do RH) no novo formato
-- =====================================================================
-- A planilha do RH mudou de formato (ver MODELO.xlsx): 12 colunas — OPS_ID,
-- COLABORADOR, UNIDADE, SETOR, TURNO, SITUACAO, GENERO, ADMISSAO,
-- EQUIPAMENTO, LIDER_EMAIL, BPO, CARGO.
--
-- O que deu errado na transição (21/10 a 08/12/2026): as abas foram
-- migrando com a UNIDADE escrita "SOC-SP8", e a sincronização, que
-- identificava a pessoa por (nome, SOC), criou 17.882 cadastros duplicados
-- em vez de atualizar os existentes — e todos sem OPS ID e sem líder, porque
-- os cabeçalhos OPS_ID e LIDER_EMAIL não eram reconhecidos. As assinaturas
-- continuaram presas aos cadastros antigos; as travas de segurança seguraram
-- as remoções.
--
-- Daqui em diante:
--   · a identidade da pessoa é o OPS ID (registro único, "o RG");
--     1º OPS ID — com o mesmo primeiro nome OU o mesmo último sobrenome, para
--        um OPS ID digitado errado num cadastro antigo não grudar as
--        assinaturas de uma pessoa em outra;
--     2º nome + SOC — só para cadastro SEM OPS ID no banco, ou cujo OPS ID
--        não está em nenhuma linha da planilha (OPS ID corrigido pelo RH);
--   · o cadastro existente é ATUALIZADO no lugar, nunca apagado e recriado:
--     assinaturas, inscrições na agenda, solicitações e o vínculo com o líder
--     continuam presos ao mesmo id;
--   · toda a sincronização é UMA transação (sincronizar_abs): ou acontece
--     inteira, ou nada muda. A Edge Function só baixa a planilha, grava as
--     linhas em abs_carga e chama a função.
--
-- Assinaturas de quem sai da base não são apagadas: ficam com
-- collaborator_id NULL e com o OPS ID, nome e SOC guardados na própria
-- assinatura (collaborator_opsid/_name/_soc), e a religação roda no fim de
-- toda sincronização — se a pessoa voltar à planilha, a assinatura volta
-- para ela.
--
-- Depois de aplicar esta migração e publicar a nova Edge Function, a
-- sincronização fica em modo 'simular' (só calcula e grava o relatório em
-- sync_locks.ultimo_relatorio). Para valer:
--   update public.sync_locks set modo = 'migrar' where id = 'gsheet_collaborators';
-- e "Sincronizar Sheets" na tela de Colaboradores (ou, no SQL Editor,
--   select public.sincronizar_abs(true, true);  — usa a última carga).
-- Depois de uma migração bem-sucedida a Edge Function volta o modo para
-- 'normal' sozinha, e as travas de segurança voltam a valer.

-- ── 1. Colunas novas ─────────────────────────────────────────────────
alter table public.collaborators add column if not exists situacao text;
comment on column public.collaborators.situacao is
  'Coluna SITUACAO da planilha do RH (Ativo, Férias, Sinergia, Onboarding...). Informativa — não entra em nenhuma regra.';

alter table public.sync_locks add column if not exists modo text not null default 'normal';
alter table public.sync_locks drop constraint if exists sync_locks_modo_check;
alter table public.sync_locks add constraint sync_locks_modo_check check (modo in ('normal', 'simular', 'migrar'));
comment on column public.sync_locks.modo is
  'normal: aplica, com as travas de segurança. simular: só calcula e grava o relatório. migrar: aplica SEM as travas, uma vez — a Edge Function volta para normal depois de um sucesso.';

alter table public.sync_locks add column if not exists ultimo_relatorio jsonb;
comment on column public.sync_locks.ultimo_relatorio is
  'Relatório completo da última sincronização (ou simulação) — devolvido por sincronizar_abs().';

-- ── 2. Carga da planilha ─────────────────────────────────────────────
-- Última leitura da planilha, como veio (só aparada). A Edge Function apaga
-- e regrava a cada execução; fica guardada para conferência no SQL Editor.
-- Tem nome de colaborador: RLS ligada e SEM política — só o service_role
-- (Edge Function) e o SQL Editor leem.
create table if not exists public.abs_carga (
  linha        integer primary key,
  opsid        text,
  nome         text,
  unidade      text,
  setor        text,
  turno        text,
  situacao     text,
  genero       text,
  admissao     date,
  equipamento  text,
  lider        text,
  bpo          text,
  cargo        text,
  carregado_em timestamptz not null default now()
);
comment on table public.abs_carga is
  'Última leitura da planilha do RH (ABS), gravada pela Edge Function sync-collaborators e consumida por sincronizar_abs().';
alter table public.abs_carga enable row level security;
revoke all on table public.abs_carga from public, anon, authenticated;
grant all on table public.abs_carga to service_role;

-- ── 3. Normalizações ─────────────────────────────────────────────────
-- Chave do OPS ID: só os dígitos, sem zeros à esquerda. "OPS123456",
-- "ops 123456" e "OPS0123456" viram a mesma chave. Valor sem número
-- ("SEM OPSID", "LIDER", "INATIVO" — existem no banco) vira NULL.
create or replace function public.abs_opsid_chave(p text)
returns text
language sql
immutable
parallel safe
as $$
  select case when length(d) >= 3 then d end
  from (select ltrim(regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g'), '0') as d) x
$$;

-- SOC: maiúsculo, sem o prefixo "SOC-" do formato de transição e sem zero
-- à esquerda no número ("SOC-SP08" → "SP8").
create or replace function public.abs_soc_normalizada(p text)
returns text
language sql
immutable
parallel safe
as $$
  select regexp_replace(
           regexp_replace(upper(trim(coalesce(p, ''))), '^SOC[[:space:]_-]*', ''),
           '^([A-Z]+)0+([0-9]+)$', '\1\2')
$$;

-- Dois nomes (já passados por normalize_person_name) podem ser da mesma
-- pessoa? Mesmo primeiro nome OU mesmo último sobrenome. É a trava contra
-- OPS ID trocado: o mesmo OPS ID com "JOAO ..." de um lado e "MARIA ..." do
-- outro não é a mesma pessoa.
create or replace function public.abs_nome_compativel(a text, b text)
returns boolean
language sql
immutable
parallel safe
as $$
  select coalesce(a, '') <> '' and coalesce(b, '') <> ''
     and (   split_part(a, ' ', 1) = split_part(b, ' ', 1)
          or regexp_replace(a, '^.* ', '') = regexp_replace(b, '^.* ', ''))
$$;

-- ── 4. Religação de assinaturas órfãs ────────────────────────────────
-- Mesma assinatura (nome, parâmetro, colunas e valores de situacao) da
-- versão de 20260916_02 — scripts/revincular_orfas.mjs continua
-- funcionando. Mudou a ordem dos critérios:
--   1º OPS ID guardado na assinatura → único colaborador com esse OPS ID,
--      com nome compatível (senão: 'opsid_diverge', fica órfã);
--   2º nome + SOC guardados na assinatura → único colaborador com esse nome
--      e SOC, desde que os dois OPS IDs (se existirem) não se contradigam.
-- O prefixo "SOC-" é ignorado dos dois lados.
create or replace function public.relink_orphan_trainings(p_aplicar boolean default false)
returns table (
  training_id          text,
  nome                 text,
  soc                  text,
  training_type        text,
  novo_collaborator_id uuid,
  situacao             text
)
language sql
as $$
  with
  pessoas as (
    select c.id,
           public.normalize_person_name(c.name) as nome_norm,
           public.abs_soc_normalizada(c.soc)    as soc_n,
           public.abs_opsid_chave(c.opsid)      as ops
    from public.collaborators c
    where coalesce(trim(c.name), '') <> ''
  ),
  por_ops as (
    select ops, count(*) as n, min(id::text)::uuid as id, min(nome_norm) as nome_norm
    from pessoas
    where ops is not null
    group by ops
  ),
  por_nome_soc as (
    select nome_norm, soc_n, count(*) as n, min(id::text)::uuid as id, min(ops) as ops
    from pessoas
    group by nome_norm, soc_n
  ),
  orfas as (
    select tc.id                                                        as tc_id,
           tc.collaborator_name                                         as nome,
           tc.training_type,
           public.normalize_person_name(tc.collaborator_name)          as nome_norm,
           nullif(public.abs_soc_normalizada(tc.collaborator_soc), '') as soc_n,
           public.abs_opsid_chave(tc.collaborator_opsid)               as ops
    from public.trainings_completed tc
    where tc.collaborator_id is null
  ),
  classificadas as (
    select o.tc_id, o.nome, o.soc_n, o.training_type,
      case
        when po.n = 1 and public.abs_nome_compativel(o.nome_norm, po.nome_norm) then po.id
        when po.n is null and o.soc_n is not null and pns.n = 1
         and not (o.ops is not null and pns.ops is not null and pns.ops <> o.ops) then pns.id
      end as novo_id,
      case
        when po.n = 1 and public.abs_nome_compativel(o.nome_norm, po.nome_norm) then 'religavel'
        when po.n > 1                                                       then 'ambiguo'
        when po.n = 1                                                       then 'opsid_diverge'
        when o.soc_n is null or o.nome_norm = '' or pns.n is null           then 'sem_par'
        when pns.n > 1                                                      then 'ambiguo'
        when o.ops is not null and pns.ops is not null and pns.ops <> o.ops then 'opsid_diverge'
        else                                                                     'religavel'
      end as situacao
    from orfas o
    left join por_ops po       on po.ops = o.ops
    left join por_nome_soc pns on pns.nome_norm = o.nome_norm and pns.soc_n = o.soc_n
  ),
  aplicadas as (
    update public.trainings_completed tc
       set collaborator_id = cl.novo_id
      from classificadas cl
     where p_aplicar
       and cl.novo_id is not null
       and tc.id = cl.tc_id
       and tc.collaborator_id is null
    returning tc.id
  )
  select tc_id::text, nome, soc_n, training_type, novo_id, situacao
  from classificadas;
$$;

comment on function public.relink_orphan_trainings(boolean) is
  'Religa assinaturas órfãs (collaborator_id NULL) pelo que ficou guardado nelas: 1º OPS ID (com nome compatível), 2º nome + SOC. p_aplicar=false só classifica; true grava. Chamada no fim de toda sincronização (sincronizar_abs) e por scripts/revincular_orfas.mjs. Única implementação — ver 20261211_01.';

revoke all on function public.relink_orphan_trainings(boolean) from public, anon, authenticated;
grant execute on function public.relink_orphan_trainings(boolean) to service_role;

-- ── 5. Sincronização ─────────────────────────────────────────────────
-- p_aplicar = false: só calcula e devolve o relatório (nada muda, a não ser
--   o relatório gravado em sync_locks.ultimo_relatorio).
-- p_ignorar_travas = true: não aplica as duas travas de segurança —
--   · planilha com menos da metade das pessoas da base → aborta tudo;
--   · unidade que perderia 300 cadastros ou mais → a remoção DELA é pulada.
--   Elas continuam calculadas e aparecem no relatório em travas_modo_normal.
create or replace function public.sincronizar_abs(
  p_aplicar        boolean default false,
  p_ignorar_travas boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c_proporcao_minima constant numeric := 0.5;
  c_limite_por_soc   constant integer := 300;

  v_linhas_carga  integer;
  v_carregada_em  timestamptz;
  v_pessoas       integer;
  v_base          integer;
  v_aborto        text;
  v_aplica        boolean;

  v_atualizados   integer := 0;
  v_inseridos     integer := 0;
  v_removidos     integer := 0;
  v_mesclados     integer := 0;
  v_ass_movidas   integer := 0;
  v_lideres       integer;
  v_orfas_antes   integer;
  v_orfas_depois  integer;
  v_religacao     jsonb;
  v_estimativa    jsonb;
  v_por_soc       jsonb;
  v_rel           jsonb;
begin
  if p_aplicar then
    -- Ninguém mais escreve em collaborators enquanto isto roda (segundos):
    -- o plano abaixo é calculado sobre a base de AGORA.
    lock table public.collaborators in share row exclusive mode;
  end if;

  select count(*), max(carregado_em) into v_linhas_carga, v_carregada_em from public.abs_carga;
  if v_linhas_carga = 0 then
    raise exception 'A carga da planilha (abs_carga) está vazia — rode a sincronização pela Edge Function, que baixa a planilha primeiro.';
  end if;

  -- ── Planilha, normalizada ──────────────────────────────────────────
  drop table if exists pg_temp.t_carga;
  create temp table t_carga on commit drop as
  select k.linha,
         upper(regexp_replace(trim(k.nome), '[[:space:]]+', ' ', 'g')) as nome,
         public.normalize_person_name(k.nome)                            as nome_norm,
         public.abs_soc_normalizada(k.unidade)                           as soc,
         public.abs_opsid_chave(k.opsid)                                 as ops,
         case when public.abs_opsid_chave(k.opsid) is not null
              then upper(regexp_replace(trim(k.opsid), '[[:space:]]+', '', 'g')) end as opsid,
         nullif(nullif(trim(k.setor), ''), '-')       as setor,
         nullif(nullif(trim(k.turno), ''), '-')       as turno,
         nullif(nullif(trim(k.situacao), ''), '-')    as situacao,
         nullif(nullif(trim(k.genero), ''), '-')      as genero,
         k.admissao,
         nullif(nullif(trim(k.equipamento), ''), '-') as equipamento,
         nullif(nullif(trim(k.lider), ''), '-')       as lider,
         nullif(nullif(trim(k.bpo), ''), '-')         as bpo,
         nullif(nullif(trim(k.cargo), ''), '-')       as cargo
  from public.abs_carga k
  where length(trim(coalesce(k.nome, ''))) >= 2;

  -- Uma linha por pessoa: o mesmo OPS ID duas vezes é a mesma pessoa (fica a
  -- primeira linha); sem OPS ID, o mesmo nome + SOC.
  drop table if exists pg_temp.t_plan;
  create temp table t_plan on commit drop as
  select distinct on (coalesce(c.ops, '#' || c.nome_norm || '|' || c.soc)) c.*
  from t_carga c
  order by coalesce(c.ops, '#' || c.nome_norm || '|' || c.soc), c.linha;
  create index on t_plan (linha);
  create index on t_plan (ops);
  create index on t_plan (nome_norm, soc);
  analyze t_plan;
  select count(*) into v_pessoas from t_plan;

  -- ── Base atual ─────────────────────────────────────────────────────
  drop table if exists pg_temp.t_db;
  create temp table t_db on commit drop as
  select c.id,
         c.name,
         c.soc                                     as soc_raw,
         c.created_at,
         public.abs_soc_normalizada(c.soc)         as soc,
         public.normalize_person_name(c.name)      as nome_norm,
         public.abs_opsid_chave(c.opsid)           as ops,
         coalesce(c.is_onboarding, false)          as onb,
         coalesce(c.is_leader, false)              as lider,
         upper(coalesce(c.role, '')) ~ '(LÍDER|LIDER|INSTRUTOR|COORDENADOR|GERENTE|SUPERVISOR)' as cargo_lider,
         upper(trim(coalesce(c.soc, ''))) ~ '^SOC[[:space:]_-]'                                  as soc_prefixo,
         coalesce(a.n, 0)                          as n_ass
  from public.collaborators c
  left join (select collaborator_id, count(*)::int as n
               from public.trainings_completed
              where collaborator_id is not null
              group by collaborator_id) a on a.collaborator_id = c.id;
  create index on t_db (id);
  create index on t_db (ops);
  create index on t_db (nome_norm, soc);
  analyze t_db;

  -- ── Quem é quem ────────────────────────────────────────────────────
  drop table if exists pg_temp.t_par;
  create temp table t_par (
    linha integer primary key,
    alvo  uuid not null unique,
    como  text not null
  ) on commit drop;

  -- 1º OPS ID. Os cadastros "SOC-..." da transição não entram: são
  -- duplicatas, juntadas ou removidas mais abaixo.
  insert into t_par (linha, alvo, como)
  select distinct on (p.linha) p.linha, d.id, 'opsid'
    from t_plan p
    join t_db d on d.ops = p.ops and not d.soc_prefixo
   where p.ops is not null
     and public.abs_nome_compativel(p.nome_norm, d.nome_norm)
   order by p.linha, (d.nome_norm = p.nome_norm) desc, d.lider desc, d.n_ass desc, d.onb, d.created_at
  on conflict do nothing;

  -- 2º nome + SOC: só cadastro sem OPS ID no banco, ou com um OPS ID que
  -- não aparece em nenhuma linha da planilha (corrigido pelo RH). E só se o
  -- nome + SOC apontar para um cadastro só.
  insert into t_par (linha, alvo, como)
  select p.linha, x.id,
         case when x.ops is not null and p.ops is not null then 'nome_soc_opsid_corrigido' else 'nome_soc' end
    from t_plan p
    join lateral (
      select d.id, d.ops, count(*) over () as n
        from t_db d
       where d.nome_norm = p.nome_norm
         and d.soc = p.soc
         and not d.soc_prefixo
         and not exists (select 1 from t_par m where m.alvo = d.id)
         and (d.ops is null or not exists (select 1 from t_plan q where q.ops = d.ops))
    ) x on x.n = 1
   where not exists (select 1 from t_par m where m.linha = p.linha)
   order by p.linha
  on conflict do nothing;
  analyze t_par;

  -- Outros cadastros da MESMA pessoa (mesmo OPS ID e nome, ou mesmo nome +
  -- SOC sem OPS ID — inclui o onboarding e a duplicata "SOC-...") são
  -- juntados ao cadastro escolhido. Líder nunca é apagado.
  drop table if exists pg_temp.t_juntar;
  create temp table t_juntar on commit drop as
  with cand as (
    select d.id as origem, m.alvo as destino
      from t_par m
      join t_db a on a.id = m.alvo
      join t_db d on d.nome_norm = a.nome_norm and d.id <> a.id
     where not d.lider
       and not exists (select 1 from t_par m2 where m2.alvo = d.id)
       and (   (a.ops is not null and d.ops = a.ops)
            or (d.ops is null and d.soc = a.soc))
  )
  select origem, min(destino::text)::uuid as destino
    from cand
   group by origem
  having count(*) = 1;
  create index on t_juntar (origem);

  -- Saem: quem não está na planilha. Onboarding, líder e cargo de liderança
  -- nunca saem por aqui (não vêm da planilha).
  drop table if exists pg_temp.t_remover;
  create temp table t_remover on commit drop as
  select d.id, d.soc, d.soc_prefixo, d.n_ass
    from t_db d
   where not exists (select 1 from t_par m where m.alvo = d.id)
     and not exists (select 1 from t_juntar j where j.origem = d.id)
     and not d.onb
     and not d.lider
     and not d.cargo_lider;
  create index on t_remover (id);

  -- ── Travas de segurança ────────────────────────────────────────────
  select count(*) into v_base
    from t_db
   where not onb and not lider and not cargo_lider and not soc_prefixo;

  if v_base > 0 and v_pessoas < v_base * c_proporcao_minima then
    v_aborto := format(
      'A planilha trouxe %s pessoas, menos da metade das %s que estão na base hoje. Isso costuma ser falha no download ou na própria planilha — nada foi aplicado.',
      v_pessoas, v_base);
  end if;

  drop table if exists pg_temp.t_travadas;
  create temp table t_travadas on commit drop as
  select soc, count(*)::int as n
    from t_remover
   where not soc_prefixo
   group by soc
  having count(*) >= c_limite_por_soc;

  -- Quem sai de fato (as duplicatas "SOC-..." saem sempre).
  drop table if exists pg_temp.t_sai;
  create temp table t_sai on commit drop as
  select r.*
    from t_remover r
   where p_ignorar_travas
      or r.soc_prefixo
      or not exists (select 1 from t_travadas t where t.soc = r.soc);
  create index on t_sai (id);

  -- ── Colisão de (nome, SOC) ─────────────────────────────────────────
  -- O banco não aceita dois cadastros com o mesmo nome na mesma SOC. Quem
  -- perde a disputa: o cadastro achado mantém o nome atual (o resto é
  -- atualizado); a pessoa nova não é inserida e vai para o relatório.
  drop table if exists pg_temp.t_fixos;
  create temp table t_fixos on commit drop as
  select d.name, d.soc_raw
    from t_db d
   where not exists (select 1 from t_par m where m.alvo = d.id)
     and not exists (select 1 from t_juntar j where j.origem = d.id)
     and not exists (select 1 from t_sai s where s.id = d.id);
  create index on t_fixos (name, soc_raw);

  drop table if exists pg_temp.t_destino;
  create temp table t_destino on commit drop as
  select p.linha, m.alvo, coalesce(m.como, 'novo') as como, p.nome, p.soc,
         false as manter_nome, false as pular
    from t_plan p
    left join t_par m on m.linha = p.linha;
  create index on t_destino (nome, soc);
  create index on t_destino (alvo);
  analyze t_destino;

  update t_destino t
     set manter_nome = (t.alvo is not null),
         pular       = (t.alvo is null)
   where exists (select 1 from t_fixos f where f.name = t.nome and f.soc_raw = t.soc)
      or exists (select 1 from t_destino o
                  where o.nome = t.nome and o.soc = t.soc and o.linha <> t.linha
                    and (   (o.alvo is not null and t.alvo is null)
                         or ((o.alvo is not null) = (t.alvo is not null) and o.linha < t.linha)));

  update t_destino t
     set manter_nome = (t.alvo is not null),
         pular       = (t.alvo is null)
   where not t.manter_nome and not t.pular
     and exists (select 1 from t_destino k join t_db d on d.id = k.alvo
                  where k.manter_nome and d.name = t.nome and d.soc_raw = t.soc);

  v_aplica := p_aplicar and (p_ignorar_travas or v_aborto is null);

  -- ── Aplicar ────────────────────────────────────────────────────────
  if v_aplica then
    select count(*) into v_orfas_antes from public.trainings_completed where collaborator_id is null;

    -- a) Assinaturas de quem vai ser juntado ou sair: OPS ID, nome e SOC
    --    atualizados na própria assinatura, antes de o vínculo mudar.
    update public.trainings_completed tc
       set collaborator_name  = c.name,
           collaborator_opsid = c.opsid,
           collaborator_soc   = c.soc
      from public.collaborators c
     where tc.collaborator_id = c.id
       and (   exists (select 1 from t_juntar j where j.origem = c.id)
            or exists (select 1 from t_sai s where s.id = c.id))
       and (   tc.collaborator_name  is distinct from c.name
            or tc.collaborator_opsid is distinct from c.opsid
            or tc.collaborator_soc   is distinct from c.soc);

    -- b) Juntar cadastros da mesma pessoa.
    update public.trainings_completed tc
       set collaborator_id = j.destino
      from t_juntar j
     where tc.collaborator_id = j.origem;
    get diagnostics v_ass_movidas = row_count;

    -- Inscrição repetida na mesma sessão (a do onboarding e a do cadastro da
    -- planilha, por exemplo): fica uma só — o índice único (schedule_id,
    -- collaborator_id, scheduled_date) derrubaria a transação inteira.
    delete from public.training_schedule_enrollments e
     using t_juntar j
     where e.collaborator_id = j.origem::text
       and exists (
         select 1
           from public.training_schedule_enrollments x
           left join t_juntar jx on x.collaborator_id = jx.origem::text
          where coalesce(jx.destino::text, x.collaborator_id) = j.destino::text
            and x.schedule_id = e.schedule_id
            and x.scheduled_date is not distinct from e.scheduled_date
            and x.id <> e.id
            and (jx.origem is null or x.id < e.id));

    update public.training_schedule_enrollments e
       set collaborator_id = j.destino::text
      from t_juntar j
     where e.collaborator_id = j.origem::text;

    update public.training_scheduling_request_collaborators r
       set collaborator_id = j.destino::text
      from t_juntar j
     where r.collaborator_id = j.origem::text;

    update public.collaborators c
       set leader_id = j.destino
      from t_juntar j
     where c.leader_id = j.origem;

    update public.collaborators d
       set email = o.email
      from t_juntar j
      join public.collaborators o on o.id = j.origem
     where d.id = j.destino
       and coalesce(trim(d.email), '') = ''
       and coalesce(trim(o.email), '') <> '';

    delete from public.collaborators c using t_juntar j where c.id = j.origem;
    get diagnostics v_mesclados = row_count;

    -- c) Quem saiu da planilha. As assinaturas ficam (collaborator_id NULL).
    delete from public.collaborators c using t_sai s where c.id = s.id;
    get diagnostics v_removidos = row_count;

    -- d) Atualizar no lugar. Fase 1: nome provisório e único para quem muda
    --    de nome/SOC, para duas trocas cruzadas não esbarrarem no índice
    --    único (name, soc) no meio do caminho.
    update public.collaborators c
       set name = '~' || c.id::text
      from t_destino t
     where t.alvo = c.id
       and not t.manter_nome
       and (c.name is distinct from t.nome or c.soc is distinct from t.soc);

    -- Fase 2: valores da planilha. Campo vazio na planilha não apaga o que
    -- já existe. Só grava quem mudou de fato.
    update public.collaborators c
       set name           = case when t.manter_nome then c.name else t.nome end,
           soc            = case when t.manter_nome then c.soc  else t.soc  end,
           opsid          = coalesce(p.opsid, c.opsid),
           sector         = coalesce(p.setor, c.sector),
           shift          = coalesce(p.turno, c.shift),
           role           = coalesce(p.cargo, c.role),
           gender         = coalesce(p.genero, c.gender),
           leader         = coalesce(p.lider, c.leader),
           admission_date = coalesce(p.admissao, c.admission_date),
           bpo            = coalesce(p.bpo, c.bpo),
           activity       = coalesce(p.equipamento, c.activity),
           situacao       = p.situacao,
           is_onboarding  = false
      from t_destino t
      join t_plan p on p.linha = t.linha
     where t.alvo = c.id
       and (   c.name like '~%'
            or c.opsid          is distinct from coalesce(p.opsid, c.opsid)
            or c.sector         is distinct from upper(coalesce(p.setor, c.sector))
            or c.shift          is distinct from upper(coalesce(p.turno, c.shift))
            or c.role           is distinct from upper(coalesce(p.cargo, c.role))
            or c.gender         is distinct from upper(coalesce(p.genero, c.gender))
            or c.leader         is distinct from upper(coalesce(p.lider, c.leader))
            or c.admission_date is distinct from coalesce(p.admissao, c.admission_date)
            or c.bpo            is distinct from upper(coalesce(p.bpo, c.bpo))
            or c.activity       is distinct from upper(coalesce(p.equipamento, c.activity))
            or c.situacao       is distinct from p.situacao
            or coalesce(c.is_onboarding, false));
    get diagnostics v_atualizados = row_count;

    -- e) Pessoas novas.
    insert into public.collaborators
      (name, soc, opsid, sector, shift, role, gender, leader, admission_date, bpo, activity, situacao, is_onboarding)
    select t.nome, t.soc, p.opsid, p.setor, p.turno, p.cargo, p.genero, p.lider, p.admissao, p.bpo, p.equipamento, p.situacao, false
      from t_destino t
      join t_plan p on p.linha = t.linha
     where t.alvo is null
       and not t.pular;
    get diagnostics v_inseridos = row_count;

    -- f) Religar órfãs (as de antes e as que acabaram de ficar órfãs).
    select coalesce(jsonb_object_agg(x.situacao, x.n), '{}'::jsonb) into v_religacao
      from (select r.situacao, count(*) as n
              from public.relink_orphan_trainings(true) r
             group by r.situacao) x;

    -- g) Vínculo com o líder (LIDER_EMAIL → e-mail do líder cadastrado).
    v_lideres := public.resolve_leader_links();

    select count(*) into v_orfas_depois from public.trainings_completed where collaborator_id is null;
  else
    -- Simulação: quantas órfãs (as de hoje + as que ficariam) achariam dono
    -- depois da sincronização — mesma regra da religação.
    with
    pop as (
      select p.nome_norm, p.soc, p.ops
        from t_destino t join t_plan p on p.linha = t.linha
       where not t.pular
      union all
      select d.nome_norm, d.soc, d.ops
        from t_db d
       where not exists (select 1 from t_par m where m.alvo = d.id)
         and not exists (select 1 from t_juntar j where j.origem = d.id)
         and not exists (select 1 from t_sai s where s.id = d.id)
    ),
    po  as (select ops, count(*) as n, min(nome_norm) as nome_norm from pop where ops is not null group by ops),
    pns as (select nome_norm, soc, count(*) as n, min(ops) as ops from pop group by nome_norm, soc),
    orf as (
      select public.normalize_person_name(tc.collaborator_name)          as nome_norm,
             nullif(public.abs_soc_normalizada(tc.collaborator_soc), '') as soc,
             public.abs_opsid_chave(tc.collaborator_opsid)               as ops,
             true                                                        as ja_orfa
        from public.trainings_completed tc
       where tc.collaborator_id is null
      union all
      select d.nome_norm, nullif(d.soc, ''), d.ops, false
        from t_sai s
        join t_db d on d.id = s.id
        join public.trainings_completed tc on tc.collaborator_id = s.id
    ),
    cls as (
      select o.ja_orfa,
             coalesce(
               (po.n = 1 and public.abs_nome_compativel(o.nome_norm, po.nome_norm))
               or (po.n is null and o.soc is not null and pns.n = 1
                   and not (o.ops is not null and pns.ops is not null and pns.ops <> o.ops)),
               false) as acha
        from orf o
        left join po  on po.ops = o.ops
        left join pns on pns.nome_norm = o.nome_norm and pns.soc = o.soc
    )
    select jsonb_build_object(
             'orfas_hoje',                  count(*) filter (where ja_orfa),
             'orfas_hoje_que_achariam_dono', count(*) filter (where ja_orfa and acha),
             'ficariam_orfas',              count(*) filter (where not ja_orfa),
             'ficariam_orfas_mas_achariam_dono', count(*) filter (where not ja_orfa and acha))
      into v_estimativa
      from cls;
  end if;

  -- ── Relatório ──────────────────────────────────────────────────────
  with
  plan as (
    select soc,
           count(*)                                                   as planilha,
           count(*) filter (where como = 'opsid')                     as por_opsid,
           count(*) filter (where como like 'nome_soc%')              as por_nome_soc,
           count(*) filter (where alvo is null and not pular)         as novos,
           count(*) filter (where pular or manter_nome)               as colisoes
      from t_destino group by soc
  ),
  rem as (
    select r.soc,
           count(*) filter (where not r.soc_prefixo and s.id is not null)              as saem,
           coalesce(sum(r.n_ass) filter (where s.id is not null), 0)                    as ass_sem_vinculo,
           count(*) filter (where s.id is null)                                         as travados,
           count(*) filter (where r.soc_prefixo)                                        as dup_soc
      from t_remover r left join t_sai s on s.id = r.id
     group by r.soc
  ),
  jun as (
    select d.soc,
           count(*) filter (where not d.soc_prefixo) as juntados,
           count(*) filter (where d.soc_prefixo)     as dup_soc
      from t_juntar j join t_db d on d.id = j.origem
     group by d.soc
  ),
  socs as (select soc from plan union select soc from rem union select soc from jun)
  select coalesce(jsonb_object_agg(coalesce(nullif(s.soc, ''), '(sem SOC)'), jsonb_build_object(
           'planilha',                 coalesce(plan.planilha, 0),
           'achados_por_opsid',        coalesce(plan.por_opsid, 0),
           'achados_por_nome_soc',     coalesce(plan.por_nome_soc, 0),
           'novos',                    coalesce(plan.novos, 0),
           'colisoes_de_nome',         coalesce(plan.colisoes, 0),
           'juntados',                 coalesce(jun.juntados, 0),
           'duplicatas_soc_removidas', coalesce(jun.dup_soc, 0) + coalesce(rem.dup_soc, 0),
           'saem',                     coalesce(rem.saem, 0),
           'assinaturas_sem_vinculo',  coalesce(rem.ass_sem_vinculo, 0),
           'remocao_travada',          coalesce(rem.travados, 0),
           'cadastrada_no_portal',     exists (select 1 from public.socs x where upper(trim(x.name)) = s.soc)
         )), '{}'::jsonb)
    into v_por_soc
    from socs s
    left join plan on plan.soc = s.soc
    left join rem  on rem.soc  = s.soc
    left join jun  on jun.soc  = s.soc;

  v_rel := jsonb_build_object(
    'modo',             case when not p_aplicar then 'simulacao'
                             when p_ignorar_travas then 'migracao' else 'normal' end,
    'aplicado',         v_aplica,
    'abortado',         case when not p_ignorar_travas then v_aborto end,
    'gerado_em',        now(),
    'planilha_lida_em', v_carregada_em,
    'planilha', jsonb_build_object(
      'linhas',           v_linhas_carga,
      'linhas_sem_nome',  v_linhas_carga - (select count(*) from t_carga),
      'linhas_repetidas', (select count(*) from t_carga) - v_pessoas,
      'pessoas',          v_pessoas,
      'sem_opsid',        (select count(*) from t_plan where ops is null)),
    'base_antes',       v_base,
    'pessoas', jsonb_build_object(
      'achadas_por_opsid',                    (select count(*) from t_par where como = 'opsid'),
      'achadas_por_nome_soc',                 (select count(*) from t_par where como = 'nome_soc'),
      'achadas_por_nome_soc_opsid_corrigido', (select count(*) from t_par where como = 'nome_soc_opsid_corrigido'),
      'novas',                                (select count(*) from t_destino where alvo is null and not pular),
      'juntadas',                             (select count(*) from t_juntar j join t_db d on d.id = j.origem where not d.soc_prefixo),
      'duplicatas_soc_removidas',             (select count(*) from t_juntar j join t_db d on d.id = j.origem where d.soc_prefixo)
                                            + (select count(*) from t_sai where soc_prefixo),
      'saem',                                 (select count(*) from t_sai where not soc_prefixo),
      'mantidas_por_trava',                   (select count(*) from t_remover r where not exists (select 1 from t_sai s where s.id = r.id)),
      'nome_mantido_por_colisao',             (select count(*) from t_destino where manter_nome),
      'nao_inseridas_por_colisao',            (select count(*) from t_destino where pular)),
    'assinaturas', jsonb_build_object(
      'em_cadastros_achados', (select coalesce(sum(d.n_ass), 0) from t_par m join t_db d on d.id = m.alvo),
      'movidas_ao_juntar',    (select coalesce(sum(d.n_ass), 0) from t_juntar j join t_db d on d.id = j.origem),
      'ficam_sem_vinculo',    (select coalesce(sum(n_ass), 0) from t_sai),
      'orfas_antes',          v_orfas_antes,
      'orfas_depois',         v_orfas_depois,
      'religacao',            v_religacao,
      'estimativa',           v_estimativa),
    'travas_modo_normal', jsonb_build_object(
      'aborto', v_aborto,
      'socs',   (select coalesce(jsonb_agg(jsonb_build_object('soc', soc, 'sairiam', n) order by n desc), '[]'::jsonb) from t_travadas)),
    -- Sem nome de pessoa: sync_locks é legível por qualquer usuário logado
    -- (política read_sync_locks). A linha da planilha basta para achar —
    -- select * from public.abs_carga where linha in (...) no SQL Editor.
    'colisoes_de_nome', (select coalesce(jsonb_agg(jsonb_build_object(
                                 'linha_planilha', t.linha, 'soc', t.soc,
                                 'o_que_aconteceu', case when t.pular then 'não inserida — já existe outra pessoa com esse nome nessa SOC'
                                                         else 'nome não atualizado — o novo nome já existe nessa SOC' end)
                                 order by t.soc, t.linha), '[]'::jsonb)
                           from (select * from t_destino where pular or manter_nome order by soc, linha limit 200) t),
    'socs_nao_cadastradas', (select coalesce(jsonb_object_agg(coalesce(nullif(x.soc, ''), '(sem SOC)'), x.n), '{}'::jsonb)
                               from (select p.soc, count(*) as n from t_plan p
                                      where not exists (select 1 from public.socs s where upper(trim(s.name)) = p.soc)
                                      group by p.soc) x),
    'alteracoes', case when v_aplica then jsonb_build_object(
      'atualizados',                   v_atualizados,
      'inseridos',                     v_inseridos,
      'removidos',                     v_removidos,
      'juntados',                      v_mesclados,
      'assinaturas_movidas_ao_juntar', v_ass_movidas,
      'vinculos_com_lider',            v_lideres) end,
    'por_soc', v_por_soc
  );

  update public.sync_locks set ultimo_relatorio = v_rel where id = 'gsheet_collaborators';
  return v_rel;
end;
$$;

comment on function public.sincronizar_abs(boolean, boolean) is
  'Sincroniza collaborators com a última carga da planilha do RH (abs_carga), numa transação só. Identidade: 1º OPS ID, 2º nome + SOC; atualiza no lugar. p_aplicar=false simula; p_ignorar_travas=true desliga as travas de segurança (migração). Devolve e grava o relatório em sync_locks.ultimo_relatorio. Ver 20261211_01.';

revoke all on function public.sincronizar_abs(boolean, boolean) from public, anon, authenticated;
grant execute on function public.sincronizar_abs(boolean, boolean) to service_role;

-- ── 6. Sorter no grupo ASM ───────────────────────────────────────────
-- No formato novo o pessoal do Sorter vem com SETOR = PROCESSAMENTO e
-- EQUIPAMENTO = "SORTER_CBS_AREA", "SORTER_PTL_AREA" ou "Sorter" (gravado
-- em collaborators.activity). Antes era "ASM | Chutes", "ASM - Looping C".
-- Os dois prefixos põem a pessoa no grupo ASM nas SOCs com sorter.
-- Espelho de collaboratorArea()/isAsmActivity() em src/lib/trainingRules.ts.
create or replace function public.collaborator_group_area(p_sector text, p_has_sorting boolean, p_activity text)
returns text
language sql
immutable
as $$
  select case
    when public.collaborator_macro_area(p_sector) = 'ASM' then
      case when coalesce(p_has_sorting, false) then 'ASM' else 'PROCESSAMENTO' end
    when coalesce(p_has_sorting, false)
     and public.collaborator_macro_area(p_sector) = 'PROCESSAMENTO'
     -- ~* (e não ~): o TypeScript usa /^(ASM\b|SORTER)/i, insensível a caixa.
     and p_activity ~* '^\s*(ASM([^A-Za-z0-9_]|$)|SORTER)' then 'ASM'
    else public.collaborator_macro_area(p_sector)
  end;
$$;

-- ── 7. OPS ID, nome e SOC atualizados em todas as assinaturas ligadas ──
-- O gatilho snapshot_collaborator_on_training só guarda esses dados na hora
-- da assinatura; 9.231 assinaturas estavam com o OPS ID vazio ou antigo
-- porque o OPS ID do colaborador foi preenchido depois. É com eles que a
-- religação acha o dono se o cadastro sair da base.
update public.trainings_completed tc
   set collaborator_name  = c.name,
       collaborator_opsid = c.opsid,
       collaborator_soc   = c.soc
  from public.collaborators c
 where tc.collaborator_id = c.id
   and (   tc.collaborator_name  is distinct from c.name
        or tc.collaborator_opsid is distinct from c.opsid
        or tc.collaborator_soc   is distinct from c.soc);

-- ── 8. Começa simulando ──────────────────────────────────────────────
-- Até alguém trocar para 'migrar', a sincronização (cron das 05h e botão)
-- só calcula e grava o relatório.
update public.sync_locks set modo = 'simular' where id = 'gsheet_collaborators';

select '✅ ABS no novo formato: publique a Edge Function sync-collaborators e sincronize (modo simular).' as status;
