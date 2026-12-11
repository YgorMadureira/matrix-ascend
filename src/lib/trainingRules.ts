// ============================================================
// Motor único de regras de treinamento — Recebimento, Processamento,
// Expedição, Tratativas e ASM.
//
// ⚠️ ESTE É O ÚNICO LUGAR ONDE A REGRA MORA.
// Dashboard, Colaboradores e Relatórios (cards, matriz, filtro de
// pendentes e exportação) chamam as funções daqui. Antes de 13/08/2026
// cada tela tinha a sua própria cópia da regra — eram SEIS — e a mesma
// unidade aparecia com 96%, 97,9% e 99,1% ao mesmo tempo, além de a
// exportação de pendentes trazer 2 pessoas onde a tela mostrava 17.
// Se precisar mudar a regra, mude AQUI e no espelho SQL
// (training_matches_collaborator / training_unlocks_area, ver
// supabase/migrations) — nunca dentro de uma tela.
//
// Regras (definidas e validadas com o time de operações):
//   1. "Onboarding" + "PTS" + "Com Sorter" → acende Receb+Proc+Exped+ASM
//   2. "Onboarding" + "PTS" (V3, Sem Sorter, "Novos Colaboradores PTS"...)
//      → acende Receb+Proc+Exped. As duas palavras contam em qualquer
//      posição do nome, e o código do documento é descartado antes da
//      comparação (senão o "PTS" de SPX_BR_PTS_SOC_031 acenderia áreas).
//      Exceção: "Onboarding Novos Colaboradores PTS" acende ASM TAMBÉM,
//      mas só nas SOCs com Sorter — por isso as funções daqui precisam
//      receber hasSorting: o que um nome credencia depende da unidade.
//   3. Qualquer outro "Onboarding ..." (People/HSE/Security/Qualidade/
//      Meio Ambiente) → treinamento administrativo, NÃO acende nada
//   3b. Onboarding de LÍDER ("Onboarding Liderança 2.0", "Onboarding
//      Líderes"...) → acende Receb+Proc+Exped, mas SÓ para quem é líder
//      (is_leader). Para os demais continua sendo a regra 3: nada. É o
//      "Onboarding PTS" dos líderes — por isso as funções daqui recebem
//      também isLeader. Ver isLeaderOnboarding.
//   4. "Treinamento Padrão SOC - <ÁREA>" onde <ÁREA> é exatamente uma
//      macro-área (Recebimento/Processamento/Expedição/Tratativas/ASM)
//      → acende aquela macro inteira
//   5. Qualquer outro treinamento → acende SOMENTE o micro de nome
//      equivalente (comparação tolerante a acento/caixa/código/versão)
//   6. Além de tudo acima, o master pode declarar em Configurações que um
//      treinamento PASSA A ou DEIXA DE cobrir uma área (tabela
//      training_area_rules) — as duas mãos, desde 28/09/2026. É retroativo:
//      aplica sobre todo o histórico de quem já assinou, não só quem assinar
//      depois. Ver definirRegrasDeArea() mais abaixo e src/lib/areaRules.ts.
//
// TRATATIVAS nunca é aceso por Onboarding — exige o "Treinamento Padrão
// SOC - Tratativas" (decisão de 13/08/2026).
// ============================================================

export type MacroArea = 'RECEBIMENTO' | 'PROCESSAMENTO' | 'EXPEDIÇÃO' | 'TRATATIVAS' | 'ASM';

export const CORE_HEALTH_AREAS: MacroArea[] = ['RECEBIMENTO', 'PROCESSAMENTO', 'EXPEDIÇÃO'];
export const OPERATIONAL_BASE_AREAS: MacroArea[] = ['RECEBIMENTO', 'PROCESSAMENTO', 'EXPEDIÇÃO', 'TRATATIVAS'];

/** Mínimo de micro-processos cadastrados para a SOC entrar no ranking de saúde. */
export const MIN_MICROS_FOR_HEALTH = 14;

export interface MicroTraining {
  name: string;
  macro_area: string;
}

export interface CollaboratorLite {
  id: string;
  sector?: string | null;
  role?: string | null;
  /** Usado só para achar quem faz Sorter dentro do setor Processamento — ver collaboratorArea(). */
  activity?: string | null;
  /** Líder tem o próprio caminho para "treinado" — ver isCollaboratorTrained(). */
  is_leader?: boolean;
}

// ============================================================
// Memória de cálculo
// ============================================================
// As funções daqui são puras, mas são chamadas MUITAS vezes com os mesmos
// textos. O ranking de saúde do Dashboard, com todas as unidades, faz perto
// de um milhão de perguntas "este treinamento conclui este micro?" — e cada
// uma normalizava de novo (acento, caixa, versão, código do documento) os
// mesmos ~60 nomes de treinamento e ~200 nomes de micro. Medido em
// 29/09/2026 com os dados reais: ~0,9 s de processador por abertura do
// Dashboard, travando a tela, e ~0,4 s a cada troca de filtro nos
// Relatórios.
//
// Guardar o resultado por texto de entrada não muda resposta nenhuma (a
// mesma entrada sempre dá a mesma saída) — só deixa de refazer a conta. O
// que depende da configuração da tela (training_area_rules) NÃO é guardado
// aqui: essa parte continua sendo consultada a cada chamada, então trocar
// as regras em Configurações vale na hora.
//
// O limite existe só por higiene: se um dia alguém passar textos
// arbitrários por aqui (nomes de pessoas, por exemplo), a memória esvazia
// em vez de crescer para sempre.
const LIMITE_MEMORIA = 5000;
const memoriaNormalizado = new Map<string, string>();
const memoriaSemVersao = new Map<string, string>();
const memoriaMacroArea = new Map<string, MacroArea | ''>();
const memoriaAreasSemSorter = new Map<string, readonly MacroArea[] | null>();
const memoriaAreasComSorter = new Map<string, readonly MacroArea[] | null>();

function guardar<V>(memoria: Map<string, V>, chave: string, valor: V): V {
  if (memoria.size >= LIMITE_MEMORIA) memoria.clear();
  memoria.set(chave, valor);
  return valor;
}

/** Remove acentos, caixa e pontuação — base de toda comparação de texto aqui. */
export function normalizeText(raw: string | null | undefined): string {
  const chave = raw || '';
  const pronto = memoriaNormalizado.get(chave);
  return pronto !== undefined ? pronto : guardar(memoriaNormalizado, chave, normalizarSemMemoria(chave));
}

function normalizarSemMemoria(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[_\-.,;:()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Remove sufixo de versão ("V3", "V.11", "VERSAO 2") e código de documento
 * ("SPX_BR_PTS_SOC_031") antes da comparação — permite que o nome do
 * treinamento "mude uma coisinha" (ex: V.11 → V.12) sem quebrar o match.
 */
function stripVersionAndCode(s: string): string {
  return s
    .replace(/\bV\s*\.?\s*\d+(\s*\.\d+)?\b/g, ' ')
    .replace(/\bVERSAO\s*\d+\b/g, ' ')
    .replace(/\bSPX\s+BR\s+PTS\s+SOC\s+\d+\b/g, ' ')
    .replace(/^\s*\d+\s+/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** normalizeText + stripVersionAndCode, lembrado — é a forma que as comparações por nome usam. */
function semVersao(raw: string | null | undefined): string {
  const chave = raw || '';
  const pronto = memoriaSemVersao.get(chave);
  return pronto !== undefined ? pronto : guardar(memoriaSemVersao, chave, stripVersionAndCode(normalizeText(chave)));
}

/** Normaliza o texto de uma macro-área (vindo de collaborators.sector ou soc_micro_trainings.macro_area). */
export function normalizeMacroArea(raw: string | null | undefined): MacroArea | '' {
  const chave = raw || '';
  const pronto = memoriaMacroArea.get(chave);
  return pronto !== undefined ? pronto : guardar(memoriaMacroArea, chave, calcularMacroArea(chave));
}

function calcularMacroArea(raw: string): MacroArea | '' {
  const u = normalizeText(raw);
  if (!u) return '';
  if (u.includes('RECEBIMENTO')) return 'RECEBIMENTO';
  if (u.includes('PROCESSAMENTO')) return 'PROCESSAMENTO';
  if (u.includes('EXPEDIC')) return 'EXPEDIÇÃO';
  if (u.includes('TRATATIVA')) return 'TRATATIVAS';
  if (u === 'ASM' || u.startsWith('ASM ') || u.endsWith(' ASM')) return 'ASM';
  return '';
}

/**
 * Quais macro-áreas inteiras um treinamento acende.
 * `null` = treinamento específico — cai no match por nome de micro (regra 5).
 * `[]`   = onboarding administrativo — não acende nada (regra 3).
 *
 * Só a regra EMBUTIDA — a configuração da tela entra por cima, em
 * treinamentoCredenciaArea. De fora, use areasUnlockedBy (logo abaixo).
 */
function calcularAreasEmbutidas(trainingType: string, hasSorting: boolean): MacroArea[] | null {
  const t = semVersao(trainingType);

  // "ONBOARDING" e "PTS" em QUALQUER posição, não a frase colada. O nome
  // real usado na operação é "Onboarding Novos Colaboradores PTS" (1.314
  // assinaturas) — com a exigência da frase contígua ele caía na regra 3
  // ("onboarding administrativo, não acende nada") e 852 pessoas apareciam
  // CERTIFICADO na tela de Colaboradores (que usa o espelho SQL, sempre
  // frouxo aqui) e PENDENTE nos Relatórios. SP2 mostrava 32,5% de um lado e
  // 77,9% do outro. Descoberto em 03/09/2026.
  //
  // A ordem importa: stripVersionAndCode já removeu o código do documento
  // acima, então o "PTS" de "SPX_BR_PTS_SOC_031" não chega aqui e um
  // "Onboarding <código>" continua não acendendo nada. O espelho SQL passou
  // a remover o código pelo mesmo motivo — ver strip_training_code.
  if (t.includes('ONBOARDING') && t.includes('PTS')) {
    if (t.includes('COM SORTER')) return ['RECEBIMENTO', 'PROCESSAMENTO', 'EXPEDIÇÃO', 'ASM'];
    // "Onboarding Novos Colaboradores PTS" é o nome que SP2 usa para o
    // onboarding completo (1.197 das 1.200 assinaturas de lá). Numa SOC com
    // Sorter ele cobre o ASM também — decisão de 03/09/2026.
    //
    // Só ESTE nome, e só com sorter. Generalizar para "qualquer Onboarding
    // PTS numa SOC com Sorter" acenderia ASM para as 986 assinaturas de
    // "Onboarding PTS V3" de RJ2, que usa "Com Sorter" explicitamente para
    // quem fez o treinamento do Sorter — seriam 986 ticks errados.
    if (hasSorting && t.includes('NOVOS COLABORADORES')) {
      return ['RECEBIMENTO', 'PROCESSAMENTO', 'EXPEDIÇÃO', 'ASM'];
    }
    return ['RECEBIMENTO', 'PROCESSAMENTO', 'EXPEDIÇÃO'];
  }
  if (t.includes('ONBOARDING')) return [];

  if (t.includes('TREINAMENTO PADRAO SOC')) {
    const suffix = t.split('TREINAMENTO PADRAO SOC').pop()!.trim();
    // Procura a palavra-chave DENTRO do sufixo, em vez de exigir que o
    // sufixo seja exatamente ela. O nome real usado na operação é
    // "06. Treinamento Padrão SOC - Sorter (ASM)" — com a comparação exata,
    // o sufixo virava "SORTER ASM", não batia com nada, e 1.474 assinaturas
    // de ASM não acendiam a área no Dashboard. A função equivalente no banco
    // (training_unlocks_area) sempre usou ILIKE '%asm%', então as duas
    // discordavam: o Relatório contava, o card de saúde não.
    //
    // Nenhuma das palavras é substring de outra ("PROCESSAMENTO" contém
    // "SAM", não "ASM"), então não há match cruzado. Um nome que cite duas
    // áreas acende as duas — que é o comportamento correto.
    const targets: [string, MacroArea][] = [
      ['RECEBIMENTO', 'RECEBIMENTO'],
      ['PROCESSAMENTO', 'PROCESSAMENTO'],
      ['EXPEDICAO', 'EXPEDIÇÃO'],
      ['TRATATIVAS', 'TRATATIVAS'],
      ['ASM', 'ASM'],
    ];
    const encontradas = targets.filter(([chave]) => suffix.includes(chave)).map(([, area]) => area);
    if (encontradas.length > 0) return encontradas;
  }

  return null;
}

/** calcularAreasEmbutidas lembrada por (treinamento, tem Sorter). Uso interno: devolve a lista guardada — não altere. */
function areasEmbutidas(trainingType: string, hasSorting: boolean): readonly MacroArea[] | null {
  const memoria = hasSorting ? memoriaAreasComSorter : memoriaAreasSemSorter;
  const chave = trainingType || '';
  if (memoria.has(chave)) return memoria.get(chave)!;
  return guardar(memoria, chave, calcularAreasEmbutidas(chave, hasSorting));
}

/**
 * Quais macro-áreas inteiras um treinamento acende pela regra embutida —
 * ver calcularAreasEmbutidas acima.
 *
 * Exportada (só leitura de fora) para a tela de Configurações mostrar, para
 * cada treinamento real, o que ele JÁ cobre pelas regras embutidas — sem
 * duplicar esta lógica numa segunda cópia na tela. Ver SettingsPage.tsx,
 * seção "Cobertura de Treinamentos por Área". Devolve uma cópia: quem
 * chama pode mexer na lista sem estragar a memória de cálculo.
 */
export function areasUnlockedBy(trainingType: string, hasSorting: boolean): MacroArea[] | null {
  const areas = areasEmbutidas(trainingType, hasSorting);
  return areas === null ? null : [...areas];
}

// ============================================================
// Regras configuradas na tela (tabela training_area_rules)
// ============================================================
// O master declara, em Configurações, que um treinamento PASSA A ou DEIXA DE
// credenciar uma área. As duas mãos existem desde 28/09/2026: até então só
// existia ADICIONA, e a única forma de tirar uma cobertura embutida no
// código (ex.: tirar Expedição do "Onboarding PTS V3") era editar
// trainingRules.ts e publicar — o próprio trabalho manual que esta tela
// existe para eliminar.
//
// ⚠️ ISTO É RETROATIVO, IGUAL AO ADICIONA JÁ SEMPRE FOI. Não existe "regra
// vigente na data em que a pessoa assinou" — uma assinatura é só um texto e
// uma data; o cálculo de "treinado?" sempre aplica a regra ATUAL sobre TODO
// o histórico da pessoa. Remover uma cobertura muda o status de quem já
// assinou no passado, na hora, não só de quem assinar dali para frente. A
// tela (SettingsPage.tsx) mostra o tamanho desse efeito antes de confirmar.
//
// Por que um registro de módulo e não um parâmetro: isto é configuração
// global do sistema, não dado de uma chamada. Passar por parâmetro obrigaria
// a mudar a assinatura de cinco funções e todos os pontos de chamada das
// telas — e alguém esqueceria um, que é exatamente como nascem as
// divergências. Quem carrega é carregarRegrasDeArea() (src/lib/areaRules.ts),
// chamado pelas telas antes de calcular.
//
// ⚠️ Teste que mexe nisto tem de limpar depois (ver definirRegrasDeArea no
// arquivo de testes).
let regrasAdicionadas = new Map<string, Set<MacroArea>>();
let regrasRemovidas = new Map<string, Set<MacroArea>>();

/**
 * Substitui as regras em memória. Chamado no carregamento das telas e nos
 * testes. `tipo` ausente ou diferente de 'REMOVE' é tratado como ADICIONA —
 * mantém compatível quem já chamava isto antes de a coluna existir.
 */
export function definirRegrasDeArea(regras: { training_name: string; area: string; tipo?: string }[]): void {
  const adicionadas = new Map<string, Set<MacroArea>>();
  const removidas = new Map<string, Set<MacroArea>>();
  for (const r of regras) {
    const chave = normalizeText(r.training_name);
    const area = normalizeMacroArea(r.area);
    if (!chave || !area) continue;
    const destino = normalizeText(r.tipo).startsWith('REMOV') ? removidas : adicionadas;
    if (!destino.has(chave)) destino.set(chave, new Set());
    destino.get(chave)!.add(area);
  }
  regrasAdicionadas = adicionadas;
  regrasRemovidas = removidas;
}

/** A configuração diz que este treinamento PASSA a credenciar esta área? */
function regraAdicionaArea(trainingType: string, area: MacroArea): boolean {
  return regrasAdicionadas.get(normalizeText(trainingType))?.has(area) ?? false;
}

/** A configuração diz que este treinamento DEIXA de credenciar esta área (mesmo que o motor embutido credencie)? */
function regraRemoveArea(trainingType: string, area: MacroArea): boolean {
  return regrasRemovidas.get(normalizeText(trainingType))?.has(area) ?? false;
}

/**
 * O que o onboarding de líder acende — só para quem é líder (regra 3b).
 * As mesmas três áreas do Onboarding PTS: Tratativas e ASM continuam
 * exigindo o treinamento próprio, para líder também.
 */
const AREAS_ONBOARDING_LIDER: readonly MacroArea[] = ['RECEBIMENTO', 'PROCESSAMENTO', 'EXPEDIÇÃO'];

/** Regra 3b: este treinamento acende esta área por ser onboarding de líder assinado por um líder? */
function onboardingDeLiderAcende(trainingType: string, area: MacroArea, isLeader: boolean): boolean {
  return isLeader && AREAS_ONBOARDING_LIDER.includes(area) && isLeaderOnboarding(trainingType);
}

/**
 * Este treinamento credencia esta área PARA ESTA PESSOA, já aplicando a
 * configuração da tela? REMOVE sempre vence — é um override explícito da
 * regra embutida (inclusive da 3b, a do líder), e o índice único
 * (training_name, area) da tabela impede que a mesma dupla tenha as duas ao
 * mesmo tempo, então não há ambiguidade de qual vale.
 *
 * isLeader só importa para a regra 3b; sem ele a resposta é a de qualquer
 * colaborador.
 */
function treinamentoCredenciaArea(trainingType: string, area: MacroArea, hasSorting: boolean, isLeader = false): boolean {
  if (regraRemoveArea(trainingType, area)) return false;
  if (regraAdicionaArea(trainingType, area)) return true;
  return (areasEmbutidas(trainingType, hasSorting) ?? []).includes(area)
    || onboardingDeLiderAcende(trainingType, area, isLeader);
}

/** Regra 5: match tolerante por nome, usado quando o treinamento é específico (não acende área inteira). */
function matchesMicroByName(trainingType: string, microName: string): boolean {
  const t = semVersao(trainingType);
  const m = semVersao(microName);
  if (!m) return false;
  return t.includes(m) || m.includes(t);
}

/**
 * Um treinamento específico conclui um micro-processo de uma macro-área?
 * hasSorting é da SOC do colaborador — ver areasUnlockedBy. isLeader é do
 * colaborador: o onboarding de líder acende a área inteira (e portanto os
 * micros dela) só para quem é líder — regra 3b.
 */
export function isMicroCompletedBy(
  trainingType: string,
  microName: string,
  macroArea: string,
  hasSorting: boolean,
  isLeader = false
): boolean {
  const area = normalizeMacroArea(macroArea) as MacroArea;
  // REMOVE encerra aqui, antes até da regra 5: se o master tirou esta área
  // deste treinamento, ele não credencia nada nela por nenhum caminho —
  // nem pela regra embutida, nem "coincidindo" com o nome de um micro.
  if (area && regraRemoveArea(trainingType, area)) return false;
  // ADICIONA é um OU a mais — inclusive para um treinamento específico,
  // que continua podendo casar pelo nome do micro (regra 5) logo abaixo.
  if (area && regraAdicionaArea(trainingType, area)) return true;
  // Área acesa pelo onboarding de líder acende os micros dela, exatamente
  // como o Onboarding PTS faz — senão a matriz de áreas mostraria ✓ e a de
  // micros ✗ para a mesma pessoa.
  if (area && onboardingDeLiderAcende(trainingType, area, isLeader)) return true;

  const areas = areasEmbutidas(trainingType, hasSorting);
  if (areas !== null) {
    return areas.includes(area);
  }
  return matchesMicroByName(trainingType, microName);
}

/** Quantos dos micros informados um colaborador concluiu, dado seu histórico de treinamentos. */
export function countCompletedMicros(
  trainingTypes: string[],
  micros: MicroTraining[],
  hasSorting: boolean,
  isLeader = false
): number {
  let count = 0;
  for (const micro of micros) {
    if (trainingTypes.some(t => isMicroCompletedBy(t, micro.name, micro.macro_area, hasSorting, isLeader))) count++;
  }
  return count;
}

/**
 * "Concluiu o treinamento padrão da área" — usado no card % Treinados,
 * na Matriz de Certificação e no gráfico Desempenho por SOC. Só conta
 * treinamentos que acendem a área INTEIRA (Onboarding PTS / Padrão SOC /
 * onboarding de líder para quem é líder), não certificados de
 * micro-processo específico.
 *
 * isLeader é do colaborador avaliado. Sem ele, a pergunta é "acende para
 * um colaborador comum?" — que é o que o espelho training_unlocks_area
 * responde.
 */
export function isAreaTrained(trainingTypes: string[], area: MacroArea, hasSorting: boolean, isLeader = false): boolean {
  return trainingTypes.some(t => treinamentoCredenciaArea(t, area, hasSorting, isLeader));
}

/** Áreas relevantes para o card "% Treinados" / Matriz / gráfico — ASM só entra se a SOC tem sorting. */
export function operationalAreas(hasSorting: boolean): MacroArea[] {
  return hasSorting ? [...OPERATIONAL_BASE_AREAS, 'ASM'] : OPERATIONAL_BASE_AREAS;
}

/**
 * Grupo de quem não está em nenhuma macro-área operacional — "Apoio",
 * "Almox", "EHA", setor em branco. Até 13/08/2026 essas pessoas eram
 * simplesmente ignoradas pelo Dashboard e pelos Relatórios (apareciam só
 * na tela de Colaboradores), o que inflava o percentual das duas telas.
 * Hoje entram na conta como um grupo próprio.
 */
export const OTHER_AREA = 'OUTROS' as const;
export type StatArea = MacroArea | typeof OTHER_AREA;

/**
 * activity começa identificando o Sorter? Formatos vistos nos dados reais:
 * "ASM | Chutes" (RJ2), "ASM - Looping C (Zona 1)" (SP8), "ASM Nível 1"
 * (SP2) — por isso a checagem é só o prefixo "ASM" seguido de fronteira de
 * palavra, tolerante ao separador que vier depois.
 *
 * No formato novo da planilha do RH (12/2026) a activity vem da coluna
 * EQUIPAMENTO, e o Sorter aparece como "SORTER_CBS_AREA", "SORTER_PTL_AREA"
 * ou "Sorter" — prefixo "SORTER", sem fronteira (o "_" é letra para o \b).
 * Espelho: public.collaborator_group_area() (migração 20261211_01).
 */
function isAsmActivity(activity: string | null | undefined): boolean {
  return /^(ASM\b|SORTER)/i.test((activity || '').trim());
}

/**
 * Em que grupo do relatório este colaborador cai — cada pessoa cai em
 * exatamente um.
 *
 * Duas coisas apontam alguém para ASM, e as duas são necessárias:
 *
 *  · o setor, quando o RH escreve "ASM" mesmo (1.494 pessoas em 03/09/2026,
 *    todas em SP2/SP8/RJ2). ⚠️ Até 02/09 NENHUMA linha tinha esse setor e
 *    este comentário dizia isso — o dado mudou desde então. Não confie na
 *    ausência dele;
 *  · a activity, para quem o RH deixou em "Processamento" mas trabalha no
 *    Sorter. Sem ela, essas pessoas caíam todas em PROCESSAMENTO e o card de
 *    ASM ficava 0/0 enquanto a matriz de certificação (que decide por
 *    treinamento, não por setor) mostrava os ticks acesos — o card e a matriz
 *    respondendo perguntas diferentes sem ninguém perceber (RJ2, 02/09/2026).
 *    Formatos reais: "ASM | Chutes" (RJ2), "ASM - Looping C" (SP8), "ASM
 *    Nível 1" (SP2). MG2 não marca activity, então lá não há como separar.
 *
 * Setor ASM numa SOC SEM sorter é contradição no dado (a unidade não tem
 * Sorter). Nesses casos a pessoa entra em PROCESSAMENTO — decisão de
 * 03/09/2026; antes caía em OUTROS, o que a tirava da área operacional e a
 * fazia ser cobrada por uma régua diferente da do banco. Hoje é 1 pessoa
 * (CE3), mas a regra vale para qualquer unidade nova sem sorter.
 */
export function collaboratorArea(
  sector: string | null | undefined,
  hasSorting: boolean,
  activity?: string | null
): StatArea {
  const area = normalizeMacroArea(sector);
  if (!area) return OTHER_AREA;
  if (area === 'ASM') return hasSorting ? 'ASM' : 'PROCESSAMENTO';
  if (hasSorting && area === 'PROCESSAMENTO' && isAsmActivity(activity)) return 'ASM';
  return area;
}

/**
 * Onboarding específico de líder: "Onboarding Liderança 2.0", "Onboarding
 * Líderes", "Onboarding de Líderes 3.0"... O nome tem "ONBOARDING" e uma
 * palavra que COMEÇA com "LIDER" (líder, líderes, liderança), em qualquer
 * posição — o mesmo critério da regra do PTS. normalizeText já cuida de
 * acento/caixa/pontuação.
 *
 * Até 13/10/2026 a regra exigia a frase "ONBOARDING LIDERES" colada, e o
 * nome que a operação passou a usar de verdade, "ONBOARDING LIDERANÇA 2.0"
 * (115 assinaturas em 7 unidades), não batia: 20 líderes que tinham
 * assinado apareciam pendentes — 15 só em MG2. Em 02/09 esse nome tinha
 * sido deixado de fora de propósito; o pedido de 13/10 inverteu a decisão.
 *
 * Começar com "LIDER" (e não só conter) deixa de fora palavras que apenas
 * contêm o trecho; e sem "ONBOARDING" não bate — "LIDERANÇA ATIVA - MIS
 * SCAN" (PR1) é treinamento específico, não onboarding.
 *
 * Espelho no banco: is_leader_onboarding() (migração 20261013_01).
 * Exportada pelo mesmo motivo de areasUnlockedBy — ver ali.
 */
export function isLeaderOnboarding(trainingType: string): boolean {
  const t = normalizeText(trainingType);
  return t.includes('ONBOARDING') && /(^|[^A-Z0-9])LIDER/.test(t);
}

/**
 * A PERGUNTA CANÔNICA: esta pessoa está treinada?
 *
 * Toda tela que precise responder isso — card do Dashboard, coluna de
 * status em Colaboradores, filtro e exportação de pendentes em
 * Relatórios — precisa chamar esta função, e nenhuma outra.
 *
 *  · Líder (is_leader) com o onboarding de líder ("Onboarding Liderança
 *    2.0", "Onboarding Líderes") → para ele, esse treinamento acende
 *    Recebimento, Processamento e Expedição (regra 3b), e daí em diante vale
 *    a mesma régua de todo mundo, logo abaixo. É um OU a mais: um líder que
 *    já esteja treinado por outra via (veio da operação, tem Onboarding PTS)
 *    continua contando também.
 *    Até 13/10/2026 era "treinado, ponto — não depende de setor" (decisão de
 *    02/09). A diferença prática é o líder de Tratativas ou de ASM: essas
 *    duas áreas nunca são acesas por onboarding, para líder também, então
 *    ele precisa do treinamento da área. Líder sem área operacional
 *    (Gestão, Inbound/Outbound, sem setor) continua treinado só com o
 *    onboarding de líder, pelo terceiro item.
 *  · Quem está numa macro-área operacional → precisa de um treinamento
 *    que acenda A ÁREA DELE. Ter feito o treinamento de outra área não
 *    conta (era o furo da exportação de pendentes: alguém do Recebimento
 *    que só fez o de Processamento saía como treinado). "A área dele" são
 *    duas: a do grupo em que ele é contado (que a activity pode ter
 *    promovido para ASM) E a do setor em que ele está cadastrado — as duas
 *    credenciam, ver o corpo da função.
 *  · Quem NÃO está numa macro-área operacional (Apoio, Almox, sem setor)
 *    → basta ter um treinamento que acenda qualquer área, porque o
 *    Onboarding PTS cobre todas elas (decisão de 13/08/2026). O onboarding
 *    de líder só entra aqui para quem é líder — sem is_leader ele é
 *    onboarding administrativo e não credencia ninguém (regra 3 do motor).
 */
export function isCollaboratorTrained(
  sector: string | null | undefined,
  trainingTypes: string[],
  hasSorting: boolean,
  activity?: string | null,
  isLeader?: boolean
): boolean {
  const lider = !!isLeader;
  const area = collaboratorArea(sector, hasSorting, activity);

  if (area !== OTHER_AREA) {
    if (isAreaTrained(trainingTypes, area, hasSorting, lider)) return true;

    // O treinamento do SETOR CADASTRADO sempre credencia.
    //
    // `area` acima pode ter sido promovida para ASM pela activity (ver
    // collaboratorArea). Essa promoção existe para a pessoa ser CONTADA no
    // grupo certo do relatório — ela nunca deveria ter passado a EXIGIR o
    // treinamento de ASM no lugar do treinamento do setor dela.
    //
    // Achado em SP2 em 16/09/2026: 10 líderes com setor "PROCESSAMENTO" e
    // activity "ASM" apareciam pendentes. O caso mais claro era uma líder
    // com os QUATRO treinamentos de área assinados (Recebimento,
    // Processamento, Expedição e Tratativas) marcada como pendente só por
    // não ter o "Sorter (ASM)". A regra era assimétrica: quem caía em
    // PROCESSAMENTO era aceito pelo treinamento de ASM (linha abaixo), mas
    // o contrário não valia.
    const sectorArea = normalizeMacroArea(sector);
    if (sectorArea && sectorArea !== area && isAreaTrained(trainingTypes, sectorArea, hasSorting, lider)) return true;

    // Exceção do Sorter, para quando activity não identificou a pessoa como
    // Sorter (área ficou PROCESSAMENTO mesmo assim — ex: MG2, que não marca
    // activity, ou um caso de digitação diferente). Nas SOCs com ASM, quem
    // trabalha no Sorter continua cadastrado com setor "Processamento", e o
    // treinamento dele chama-se "Treinamento Padrão SOC - Sorter (ASM)".
    // Sem esta linha, 968 pessoas de SP8/SP2 apareciam como pendentes tendo
    // assinado o treinamento certo. Espelhado no SQL em 20260813_05.
    if (area === 'PROCESSAMENTO' && isAreaTrained(trainingTypes, 'ASM', hasSorting, lider)) return true;
    return false;
  }

  // Fora das macro-áreas (Apoio, Almox, sem setor): basta acender QUALQUER
  // área. Diferente das outras duas funções, aqui a pergunta não é "credencia
  // ESTA área", é "credencia alguma" — por isso o cálculo é uma união
  // (embutidas + adicionadas) menos as removidas, e não um treinamentoCredenciaArea
  // por área. Tirar uma área não zera as outras que o mesmo treinamento ainda
  // credencia (ex.: tirar só Expedição do PTS V3 não afeta quem entra aqui
  // por causa dele — Recebimento e Processamento continuam de pé).
  return trainingTypes.some(t => {
    const chave = normalizeText(t);
    const adicionadas = regrasAdicionadas.get(chave);
    const removidas = regrasRemovidas.get(chave);
    // Para um líder, o onboarding de líder entra na conta das embutidas
    // (regra 3b) — é o que treina o líder de Gestão, Inbound/Outbound ou
    // sem setor, que não tem área operacional própria para ser cobrado.
    const doLider = lider && isLeaderOnboarding(t) ? AREAS_ONBOARDING_LIDER : [];
    const embutidas = [...(areasEmbutidas(t, hasSorting) ?? []), ...doLider];
    if (!adicionadas && !removidas) return embutidas.length > 0; // caminho comum: sem configuração nenhuma
    const efetivas = new Set(embutidas);
    if (adicionadas) for (const a of adicionadas) efetivas.add(a);
    if (removidas) for (const a of removidas) efetivas.delete(a);
    return efetivas.size > 0;
  });
}

/** Áreas relevantes para o Índice de Saúde — ASM só entra se a SOC tem sorting. */
export function healthAreas(hasSorting: boolean): MacroArea[] {
  return hasSorting ? [...CORE_HEALTH_AREAS, 'ASM'] : CORE_HEALTH_AREAS;
}

export interface SocHealthResult {
  /** false quando a SOC não cadastrou o mínimo de micros — não entra no ranking. */
  eligible: boolean;
  microCount: number;
  minRequired: number;
  missing: number;
  evaluatedCollaborators: number;
  healthPct: number;
}

/**
 * Índice de Saúde do SOC — média do percentual individual de conclusão.
 * N = micros cadastrados nas áreas relevantes (mínimo 14 para ser elegível).
 * individual% = micros concluídos ÷ N ; saúde = média dos individual%.
 */
export function calculateSocHealth(
  socMicros: MicroTraining[],
  collaborators: CollaboratorLite[],
  trainingsByCollabId: Map<string, string[]>,
  hasSorting: boolean
): SocHealthResult {
  const areas = healthAreas(hasSorting);
  const micros = socMicros.filter(m => areas.includes(normalizeMacroArea(m.macro_area) as MacroArea));
  const N = micros.length;

  if (N < MIN_MICROS_FOR_HEALTH) {
    return { eligible: false, microCount: N, minRequired: MIN_MICROS_FOR_HEALTH, missing: MIN_MICROS_FOR_HEALTH - N, evaluatedCollaborators: 0, healthPct: 0 };
  }

  const eligibleCollabs = collaborators.filter(c => areas.includes(normalizeMacroArea(c.sector || c.role) as MacroArea));
  if (eligibleCollabs.length === 0) {
    return { eligible: true, microCount: N, minRequired: MIN_MICROS_FOR_HEALTH, missing: 0, evaluatedCollaborators: 0, healthPct: 0 };
  }

  let sum = 0;
  for (const c of eligibleCollabs) {
    const types = trainingsByCollabId.get(c.id) || [];
    sum += (countCompletedMicros(types, micros, hasSorting, !!c.is_leader) / N) * 100;
  }

  return {
    eligible: true,
    microCount: N,
    minRequired: MIN_MICROS_FOR_HEALTH,
    missing: 0,
    evaluatedCollaborators: eligibleCollabs.length,
    healthPct: Number((sum / eligibleCollabs.length).toFixed(1)),
  };
}

export interface AreaTrainingStat {
  area: MacroArea;
  total: number;
  trained: number;
  pct: number;
}

/**
 * Estatística "% Treinados" por área operacional. Cada pessoa é avaliada
 * contra a área DELA, por isCollaboratorTrained. Não inclui quem está
 * fora das macro-áreas — para o número da unidade inteira use
 * calculateUnitStats, que é o que as telas mostram.
 */
export function calculateAreaStats(
  collaborators: CollaboratorLite[],
  trainingsByCollabId: Map<string, string[]>,
  hasSorting: boolean
): AreaTrainingStat[] {
  const areas = operationalAreas(hasSorting);
  return areas.map(area => {
    const areaCollabs = collaborators.filter(c => collaboratorArea(c.sector, hasSorting, c.activity) === area);
    const total = areaCollabs.length;
    const trained = areaCollabs.filter(c =>
      isCollaboratorTrained(c.sector, trainingsByCollabId.get(c.id) || [], hasSorting, c.activity, c.is_leader)
    ).length;
    return { area, total, trained, pct: total > 0 ? Number(((trained / total) * 100).toFixed(1)) : 0 };
  });
}

/** Agrega as AreaTrainingStat em um único percentual geral (soma/soma, não média das médias). */
export function calculateOverallTrainedPct(stats: { total: number; trained: number }[]): { total: number; trained: number; pct: number } {
  const total = stats.reduce((s, a) => s + a.total, 0);
  const trained = stats.reduce((s, a) => s + a.trained, 0);
  return { total, trained, pct: total > 0 ? Number(((trained / total) * 100).toFixed(1)) : 0 };
}

export interface UnitStats {
  /** Uma linha por área operacional + a linha OUTROS. Cada pessoa aparece em exatamente uma. */
  byArea: { area: StatArea; total: number; trained: number; pct: number }[];
  total: number;
  trained: number;
  pct: number;
}

/**
 * O NÚMERO OFICIAL DA UNIDADE — o mesmo em Dashboard, Colaboradores e
 * Relatórios. Toda pessoa da lista entra exatamente uma vez, inclusive
 * quem está em Apoio/Almox/sem setor (que cai no grupo OUTROS), então
 * `total` bate com o headcount informado e a soma das áreas fecha com o
 * geral — sem "pessoas invisíveis" como acontecia antes de 13/08/2026.
 */
export function calculateUnitStats(
  collaborators: CollaboratorLite[],
  trainingsByCollabId: Map<string, string[]>,
  hasSorting: boolean
): UnitStats {
  const areas: StatArea[] = [...operationalAreas(hasSorting), OTHER_AREA];
  const buckets = new Map<StatArea, { total: number; trained: number }>(
    areas.map(a => [a, { total: 0, trained: 0 }])
  );

  for (const c of collaborators) {
    const bucket = buckets.get(collaboratorArea(c.sector, hasSorting, c.activity));
    if (!bucket) continue;
    bucket.total++;
    if (isCollaboratorTrained(c.sector, trainingsByCollabId.get(c.id) || [], hasSorting, c.activity, c.is_leader)) bucket.trained++;
  }

  const byArea = areas.map(area => {
    const { total, trained } = buckets.get(area)!;
    return { area, total, trained, pct: total > 0 ? Number(((trained / total) * 100).toFixed(1)) : 0 };
  });

  return { byArea, ...calculateOverallTrainedPct(byArea) };
}
