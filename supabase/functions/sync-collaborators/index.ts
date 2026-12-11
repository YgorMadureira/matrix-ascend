// Edge Function: sync-collaborators
//
// Sincroniza a tabela `collaborators` com a planilha do RH (ABS) no Google
// Sheets. Roda de duas formas, ambas chamando este mesmo código:
//   1. Automaticamente às 05:00 (America/Sao_Paulo), via pg_cron
//   2. Manualmente, pelo botão "Sincronizar Sheets" — visível só para o master
//
// ⚠️ É uma operação GLOBAL: atinge todas as unidades numa tacada. Por isso
// a autorização aqui é master-ou-cron, e não "qualquer admin".
//
// Desde 11/12/2026 (planilha no formato novo — ver MODELO.xlsx e a migração
// 20261211_01) esta função só faz três coisas:
//   1. baixa a planilha e lê as colunas pelo NOME do cabeçalho;
//   2. grava as linhas, como vieram, em public.abs_carga;
//   3. chama public.sincronizar_abs(), que decide TUDO numa transação só —
//      quem é quem (1º OPS ID, 2º nome + SOC), quem é atualizado no lugar,
//      quem entra, quem sai, as travas de segurança, a religação de
//      assinaturas órfãs e o vínculo com os líderes. Ou acontece inteira, ou
//      nada muda.
//
// ⚠️ HISTÓRICO — as defesas que existem por causa de incidentes reais:
//   · 11/08/2026: uma versão anterior apagou 17.815 dos 18.716 colaboradores
//     porque decidia "quem está na planilha" pelo que o upsert conseguiu
//     gravar. Hoje a decisão é do banco, sobre a carga inteira, numa transação.
//   · 02/09/2026: a fonte de RJ2 dentro da planilha parou de trazer dados e
//     ~1.900 pessoas foram apagadas. Daí a trava por unidade (300 saídas).
//   · 21/10 a 08/12/2026: a planilha mudou de formato aos poucos ("SOC-SP8",
//     OPS_ID, LIDER_EMAIL) e a sincronização criou 17.882 duplicatas. Daí a
//     leitura por cabeçalho com checagem das colunas obrigatórias.
// As travas moram em sincronizar_abs(). O modo vem de sync_locks.modo:
//   · normal  — aplica, com as travas;
//   · simular — só calcula e grava o relatório (nada muda);
//   · migrar  — aplica SEM as travas, uma vez; volta para normal no sucesso.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import postgres from 'npm:postgres@3.4.5';
import { lerPlanilha } from './planilha.ts';

const GSHEET_URL = Deno.env.get('GSHEET_URL') ??
  'https://docs.google.com/spreadsheets/d/e/2PACX-1vQ0LwfzukkjRDLD-NqioPJoWmFv5FfeDfUdInkavetnDr7p-OhoB-sKvvXWqy6jilxBc4g8olgkOjsJ/pub?gid=0&single=true&output=csv';

const LOCK_ID = 'gsheet_collaborators';
const LOCK_STALE_MINUTES = 20;
const CHUNK = 1000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
};

type Modo = 'normal' | 'simular' | 'migrar';

const criarAdmin = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
type Admin = ReturnType<typeof criarAdmin>;

// Relatório devolvido por sincronizar_abs() — ver a migração 20261211_01.
// deno-lint-ignore no-explicit-any
type Relatorio = Record<string, any>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
}

/** Erro devolvido pelo Postgres (tem SQLSTATE), e não falha de conexão. */
// deno-lint-ignore no-explicit-any
const ehErroDoBanco = (e: any) => typeof e?.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code);

/**
 * Chama sincronizar_abs(). Pela conexão direta ao Postgres (SUPABASE_DB_URL),
 * porque a migração inteira pode passar dos 8 s que a API (PostgREST) dá
 * para uma consulta; se a conexão direta não estiver disponível, tenta pela
 * API. Em qualquer caso a carga já está gravada em abs_carga, e dá para rodar
 * a função no SQL Editor.
 */
async function rodarSincronizacao(
  admin: Admin,
  aplicar: boolean,
  ignorarTravas: boolean,
): Promise<Relatorio> {
  const dbUrl = Deno.env.get('SUPABASE_DB_URL');
  if (dbUrl) {
    const sql = postgres(dbUrl, { prepare: false, max: 1, connect_timeout: 15, idle_timeout: 5 });
    try {
      const resultado = await sql.begin(async (tx) => {
        await tx`set local statement_timeout = '600s'`;
        return await tx`select public.sincronizar_abs(${aplicar}, ${ignorarTravas}) as r`;
      });
      return resultado[0].r as Relatorio;
    } catch (e) {
      if (ehErroDoBanco(e)) throw e; // erro de verdade dentro da função: não repete
      console.warn('[sync] conexão direta indisponível, tentando pela API:', (e as Error)?.message);
    } finally {
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  }
  const { data, error } = await admin.rpc('sincronizar_abs', { p_aplicar: aplicar, p_ignorar_travas: ignorarTravas });
  if (error) {
    const tempo = /timeout|canceling statement/i.test(error.message)
      ? ` — a planilha já está carregada; rode no SQL Editor do Supabase: select public.sincronizar_abs(${aplicar}, ${ignorarTravas});`
      : '';
    throw new Error(error.message + tempo);
  }
  return data as Relatorio;
}

const n = (v: unknown) => (typeof v === 'number' ? v : 0);
const fmt = (v: unknown) => n(v).toLocaleString('pt-BR');

/** Resumo de uma linha, para o toast da tela e para sync_locks. */
function resumir(rel: Relatorio): string {
  const p = rel.pessoas ?? {};
  const a = rel.assinaturas ?? {};
  const religadas = n(a.religacao?.religavel);
  const travadas = (rel.travas_modo_normal?.socs ?? []) as { soc: string; sairiam: number }[];
  const partes = [
    `${fmt(rel.planilha?.pessoas)} pessoas na planilha`,
    `${fmt(p.achadas_por_opsid)} achadas pelo OPS ID`,
    `${fmt(n(p.achadas_por_nome_soc) + n(p.achadas_por_nome_soc_opsid_corrigido))} por nome + SOC`,
    `${fmt(p.novas)} novas`,
    `${fmt(p.saem)} saem (${fmt(a.ficam_sem_vinculo)} assinaturas ficam guardadas sem vínculo)`,
  ];
  if (n(p.duplicatas_soc_removidas)) partes.push(`${fmt(p.duplicatas_soc_removidas)} duplicatas "SOC-" removidas`);
  if (n(p.juntadas)) partes.push(`${fmt(p.juntadas)} cadastros duplicados juntados`);
  if (religadas) partes.push(`${fmt(religadas)} assinaturas religadas`);
  if (rel.modo === 'simulacao' && a.estimativa) {
    partes.push(`${fmt(a.estimativa.orfas_hoje_que_achariam_dono)} das ${fmt(a.estimativa.orfas_hoje)} órfãs de hoje achariam dono`);
  }
  if (n(p.nao_inseridas_por_colisao) || n(p.nome_mantido_por_colisao)) {
    partes.push(`${fmt(n(p.nao_inseridas_por_colisao) + n(p.nome_mantido_por_colisao))} nomes repetidos na mesma SOC (ver relatório)`);
  }
  if (rel.modo === 'normal' && n(p.mantidas_por_trava)) {
    partes.push(`${travadas.length} unidade(s) travada(s) por segurança (${travadas.map(t => t.soc).join(', ')})`);
  }
  return partes.join(', ');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });

  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = criarAdmin();

  // ── Quem pode disparar isto ─────────────────────────────────
  // Só dois chamadores legítimos:
  //   · o agendamento das 05h, que prova ser ele pelo header x-cron-secret
  //     (o MESMO valor na variável CRON_SECRET da função e no segredo
  //     cron_secret da Vault — ver a migração 20260921_01; a comparação com a
  //     service key nunca funcionou em produção e ficou só por compatibilidade);
  //   · um usuário com perfil master.
  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'Não autenticado.' }, 401);

  const cronSecret = Deno.env.get('CRON_SECRET');
  const headerSecret = req.headers.get('x-cron-secret');
  const ehCron =
    (!!cronSecret && !!headerSecret && headerSecret === cronSecret) ||
    token === serviceKey;

  if (!ehCron) {
    const { data: { user }, error: userErr } = await admin.auth.getUser(token);
    if (userErr || !user) return json({ error: 'Sessão inválida.' }, 401);

    const { data: perfil } = await admin
      .from('users_profiles')
      .select('role')
      .eq('id', user.id)
      .maybeSingle();

    if (perfil?.role?.toLowerCase().trim() !== 'master') {
      return json({
        error: 'Apenas o perfil master pode sincronizar. A sincronização afeta todas as unidades de uma vez.',
      }, 403);
    }
  }

  // ── Travas de execução ──────────────────────────────────────
  //   · disabled — bloqueio deliberado, sem prazo. Só um UPDATE explícito solta.
  //   · locked   — trava de concorrência de um sync em andamento, que expira
  //     sozinha em 20 min caso a função morra no meio.
  const { data: estado, error: estadoErr } = await admin
    .from('sync_locks')
    .select('disabled, disabled_reason, modo')
    .eq('id', LOCK_ID)
    .maybeSingle();

  if (estadoErr) return json({ error: 'Erro ao verificar trava: ' + estadoErr.message }, 500);
  if (estado?.disabled) {
    return json({
      skipped: true,
      disabled: true,
      reason: estado.disabled_reason || 'Sincronização desligada por um administrador.',
    });
  }
  const modo: Modo = estado?.modo === 'simular' || estado?.modo === 'migrar' ? estado.modo : 'normal';

  const staleBefore = new Date(Date.now() - LOCK_STALE_MINUTES * 60_000).toISOString();
  const { data: lockRow, error: lockErr } = await admin
    .from('sync_locks')
    .update({ locked: true, locked_at: new Date().toISOString() })
    .eq('id', LOCK_ID)
    .or(`locked.eq.false,locked_at.lt.${staleBefore}`)
    .select()
    .maybeSingle();

  if (lockErr) return json({ error: 'Erro ao verificar trava: ' + lockErr.message }, 500);
  if (!lockRow) return json({ skipped: true, reason: 'Já existe uma sincronização em andamento.' });

  try {
    // 1. Planilha
    const response = await fetch(GSHEET_URL);
    if (!response.ok) throw new Error('Falha ao buscar a planilha: HTTP ' + response.status);
    const linhas = lerPlanilha(await response.text());
    if (linhas.length === 0) throw new Error('Planilha vazia ou sem linhas — nada foi alterado.');

    // 2. Carga (substitui a anterior)
    const { error: limparErr } = await admin.from('abs_carga').delete().gte('linha', 0);
    if (limparErr) throw new Error('Não consegui limpar a carga anterior: ' + limparErr.message);
    for (let i = 0; i < linhas.length; i += CHUNK) {
      const { error } = await admin.from('abs_carga').insert(linhas.slice(i, i + CHUNK));
      if (error) throw new Error(`Não consegui gravar a carga da planilha (linhas ${i + 2} a ${i + CHUNK + 1}): ${error.message}. Nada foi alterado nos colaboradores.`);
    }

    // 3. Sincronização, no banco
    const aplicar = modo !== 'simular';
    const ignorarTravas = modo !== 'normal';
    const rel = await rodarSincronizacao(admin, aplicar, ignorarTravas);

    if (aplicar && !rel.aplicado) {
      // Trava de segurança no modo normal: nada mudou.
      throw new Error(rel.abortado ?? 'A sincronização não foi aplicada.');
    }

    const resumo = resumir(rel);

    if (modo === 'simular') {
      await registrarExecucao(admin, ehCron, true, 'SIMULAÇÃO (nada gravado): ' + resumo);
      // `skipped` + `reason`: a tela mostra isto como aviso, sem dizer que
      // sincronizou.
      return json({
        skipped: true,
        simulado: true,
        reason: 'SIMULAÇÃO — nada foi gravado. ' + resumo + '. Relatório completo em sync_locks.ultimo_relatorio.',
        relatorio: rel,
      });
    }

    if (modo === 'migrar') {
      // A migração sem travas vale UMA vez; daqui em diante as travas voltam.
      await admin.from('sync_locks').update({ modo: 'normal' }).eq('id', LOCK_ID);
    }

    await registrarExecucao(admin, ehCron, true, resumo);

    const alt = rel.alteracoes ?? {};
    const travadas = rel.modo === 'normal'
      ? ((rel.travas_modo_normal?.socs ?? []) as { soc: string; sairiam: number }[])
          .map(t => ({ soc: t.soc, wouldRemove: t.sairiam }))
      : [];
    return json({
      ok: true,
      modo: rel.modo,
      upserted: n(alt.atualizados) + n(alt.inseridos),
      removed: n(alt.removidos),
      relinked: n(rel.assinaturas?.religacao?.religavel),
      leaderLinks: alt.vinculos_com_lider,
      blockedSocs: travadas.length ? travadas : undefined,
      resumo,
      relatorio: rel,
      finishedAt: new Date().toISOString(),
    });
  } catch (err) {
    const motivo = err instanceof Error ? err.message : 'Erro inesperado.';
    // Registrar a falha é tão importante quanto o sucesso: sem isto, um cron
    // que dispara todo dia e quebra todo dia parece um cron que nunca rodou.
    await registrarExecucao(admin, ehCron, false, motivo);
    return json({ error: motivo }, 500);
  } finally {
    await admin.from('sync_locks').update({ locked: false }).eq('id', LOCK_ID);
  }
});

/**
 * Guarda quando a sincronização terminou, separando execução automática
 * (cron) de manual (botão da tela). Nunca derruba a sincronização.
 */
async function registrarExecucao(
  admin: Admin,
  ehCron: boolean,
  ok: boolean,
  resumo: string,
) {
  const agora = new Date().toISOString();
  const campos = ehCron
    ? { last_auto_run_at: agora, last_auto_ok: ok, last_auto_summary: resumo }
    : { last_manual_run_at: agora, last_manual_ok: ok, last_manual_summary: resumo };

  const { error } = await admin.from('sync_locks').update(campos).eq('id', LOCK_ID);
  if (error) console.error('[sync] não consegui registrar a execução:', error.message);
}
