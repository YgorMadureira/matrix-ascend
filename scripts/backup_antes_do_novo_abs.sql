-- =====================================================================
-- Backup antes da migração do ABS para o novo formato — 11/12/2026
-- =====================================================================
-- Rodar no SQL Editor do Supabase ANTES da migração 20261211_01.
-- Só cria cópias; não altera nada. Pode rodar de novo sem problema
-- (as tabelas que já existirem são mantidas como estão).
--
-- As cópias ficam no schema "backup", que a API do Supabase não publica
-- (só o "public" é exposto): têm nome de colaborador e não podem ser lidas
-- com a chave pública do site.
--
-- A imagem da rubrica (trainings_completed.signature_pdf_url, ~1,2 GB) NÃO
-- é copiada: a migração nunca apaga nem altera uma assinatura — no máximo
-- troca o collaborator_id dela. O que pode se perder numa migração é o
-- VÍNCULO (de quem é cada assinatura), e é isso que esta cópia guarda. A
-- imagem fica coberta pelo backup diário do próprio Supabase
-- (Database → Backups).
create schema if not exists backup;
revoke all on schema backup from public, anon, authenticated;

-- De quem é cada assinatura, com o OPS ID, nome e SOC guardados nela.
create table if not exists backup.assinaturas_vinculo_20261211 as
select id, collaborator_id, training_type, completed_at, created_at, registered_by, instructor_name,
       collaborator_name, collaborator_opsid, collaborator_soc
  from public.trainings_completed;

create table if not exists backup.collaborators_20261211 as
select * from public.collaborators;

create table if not exists backup.inscricoes_agenda_20261211 as
select * from public.training_schedule_enrollments;

create table if not exists backup.solicitacoes_colaboradores_20261211 as
select * from public.training_scheduling_request_collaborators;

create table if not exists backup.sync_locks_20261211 as
select * from public.sync_locks;

-- Conferência: as duas colunas de cada linha têm que bater.
select 'assinaturas' as tabela,
       (select count(*) from backup.assinaturas_vinculo_20261211) as no_backup,
       (select count(*) from public.trainings_completed)            as na_origem
union all
select 'assinaturas com dono',
       (select count(*) from backup.assinaturas_vinculo_20261211 where collaborator_id is not null),
       (select count(*) from public.trainings_completed where collaborator_id is not null)
union all
select 'colaboradores',
       (select count(*) from backup.collaborators_20261211),
       (select count(*) from public.collaborators)
union all
select 'inscrições na agenda',
       (select count(*) from backup.inscricoes_agenda_20261211),
       (select count(*) from public.training_schedule_enrollments)
union all
select 'solicitações',
       (select count(*) from backup.solicitacoes_colaboradores_20261211),
       (select count(*) from public.training_scheduling_request_collaborators);

-- Para desfazer o vínculo depois da migração, as tabelas acima têm tudo:
-- o id de cada colaborador de antes e, para cada assinatura, de quem ela era.
-- Quando não precisar mais (depois de conferir a migração):
--   drop schema backup cascade;
