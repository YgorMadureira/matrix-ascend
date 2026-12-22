// ============================================================
// Trava da DATA DE ADMISSÃO — cadastro unitário e importação em massa.
//
// Por que existe: até 22/12/2026 a data passava por parseBrDate, que só
// conferia se o JavaScript conseguia "entender" o texto. O JavaScript entende
// demais: "17/12/20206" virava o ano 20206 (61 cadastros de SP2 entraram
// assim), "31/02/2026" virava 02/03 sem aviso, e um formato que ele não
// entendia ("2026-12-17", "17-12-2026") era descartado em silêncio — no
// onboarding a pessoa entrava com a data de HOJE, uma data falsa com cara
// de certa.
//
// Regra (formato da tela: dia/mês/ano):
//   · exatamente dd/mm/aaaa — dia e mês com 1 ou 2 dígitos, ano com 4;
//   · a data precisa existir no calendário (31/02 e 29/02 fora de ano
//     bissexto são recusados);
//   · ano entre ANO_MINIMO e o ano que vem, e no máximo DIAS_FUTURO_MAX dias
//     à frente de hoje (o onboarding pode ser cadastrado antes do 1º dia).
//
// Vazio NÃO é erro aqui: quem chama decide (o onboarding assume hoje, como
// sempre fez). A trava é contra data PREENCHIDA errada.
// ============================================================

export const ANO_MINIMO = 1990;
export const DIAS_FUTURO_MAX = 90;

export type ResultadoData =
  | { ok: true; iso: string | null }
  | { ok: false; motivo: string };

function pad2(n: number) {
  return String(n).padStart(2, '0');
}

/** "Hoje" no fuso de Brasília, como aaaa-mm-dd — a régua do limite futuro. */
function hojeBrasilIso(agora: Date): string {
  const brasil = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
  return brasil.toISOString().slice(0, 10);
}

function somarDiasIso(iso: string, dias: number): string {
  const [a, m, d] = iso.split('-').map(Number);
  const t = Date.UTC(a, m - 1, d) + dias * 24 * 60 * 60 * 1000;
  return new Date(t).toISOString().slice(0, 10);
}

function isoParaBr(iso: string): string {
  const [a, m, d] = iso.split('-');
  return `${d}/${m}/${a}`;
}

/** A data existe no calendário? Feito em UTC para o fuso não mudar o dia. */
function dataExiste(ano: number, mes: number, dia: number): boolean {
  if (mes < 1 || mes > 12 || dia < 1) return false;
  const t = new Date(Date.UTC(ano, mes - 1, dia));
  return t.getUTCFullYear() === ano && t.getUTCMonth() === mes - 1 && t.getUTCDate() === dia;
}

/** Confere ano, existência e limites. Uso interno: os dois formatos de entrada caem aqui. */
function validarPartes(ano: number, mes: number, dia: number, agora: Date): ResultadoData {
  if (mes < 1 || mes > 12) return { ok: false, motivo: `mês ${mes} não existe` };
  if (!dataExiste(ano, mes, dia)) return { ok: false, motivo: `o dia ${dia} não existe em ${pad2(mes)}/${ano}` };

  const anoMaximo = Number(hojeBrasilIso(agora).slice(0, 4)) + 1;
  if (ano < ANO_MINIMO || ano > anoMaximo) {
    return { ok: false, motivo: `ano ${ano} fora do esperado (${ANO_MINIMO} a ${anoMaximo})` };
  }

  const iso = `${ano}-${pad2(mes)}-${pad2(dia)}`;
  const limite = somarDiasIso(hojeBrasilIso(agora), DIAS_FUTURO_MAX);
  if (iso > limite) {
    return { ok: false, motivo: `data mais de ${DIAS_FUTURO_MAX} dias no futuro (limite ${isoParaBr(limite)})` };
  }
  return { ok: true, iso };
}

/**
 * Texto da planilha/CSV ("17/12/2026") → aaaa-mm-dd.
 * Vazio → { ok: true, iso: null }.
 */
export function validarDataAdmissaoBr(raw: string | null | undefined, agora: Date = new Date()): ResultadoData {
  const texto = (raw ?? '').trim();
  if (!texto) return { ok: true, iso: null };

  const m = /^(\d{1,2})\/(\d{1,2})\/(\d+)$/.exec(texto);
  if (!m) return { ok: false, motivo: 'formato diferente de dd/mm/aaaa' };
  if (m[3].length !== 4) return { ok: false, motivo: `o ano tem ${m[3].length} dígito(s) — deve ter 4` };

  return validarPartes(Number(m[3]), Number(m[2]), Number(m[1]), agora);
}

/**
 * Valor do campo de data do formulário (input type="date" devolve
 * aaaa-mm-dd, mas aceita digitar ano com 5 ou 6 dígitos) → aaaa-mm-dd.
 * Vazio → { ok: true, iso: null }.
 */
export function validarDataAdmissaoIso(valor: string | null | undefined, agora: Date = new Date()): ResultadoData {
  const texto = (valor ?? '').trim();
  if (!texto) return { ok: true, iso: null };

  const m = /^(\d+)-(\d{2})-(\d{2})$/.exec(texto);
  if (!m) return { ok: false, motivo: 'data incompleta ou inválida' };
  if (m[1].length !== 4) return { ok: false, motivo: `o ano tem ${m[1].length} dígito(s) — deve ter 4` };

  return validarPartes(Number(m[1]), Number(m[2]), Number(m[3]), agora);
}

/** Uma linha com data errada, para o aviso que bloqueia o envio. */
export interface ProblemaData {
  /** Posição na lista enviada (1 = primeira pessoa), ou null no cadastro unitário. */
  registro: number | null;
  nome: string;
  valor: string;
  motivo: string;
}

/**
 * Confere as datas de uma importação inteira. Se houver QUALQUER problema,
 * quem chama não envia nada — por isso a função devolve todos de uma vez,
 * para a pessoa corrigir o arquivo numa passada só.
 */
export function conferirDatasDaImportacao(
  linhas: { nome: string; dataBruta: string }[],
  agora: Date = new Date()
): ProblemaData[] {
  const problemas: ProblemaData[] = [];
  linhas.forEach((l, i) => {
    const r = validarDataAdmissaoBr(l.dataBruta, agora);
    if (!r.ok) problemas.push({ registro: i + 1, nome: l.nome, valor: l.dataBruta.trim(), motivo: r.motivo });
  });
  return problemas;
}
