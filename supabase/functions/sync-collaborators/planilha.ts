// Leitura da planilha do RH (ABS) — separada de index.ts para poder ser
// testada sem subir a função.
//
// As colunas são achadas pelo NOME do cabeçalho (acento, caixa e "_" não
// importam), nunca pela posição. O formato atual é o do MODELO.xlsx:
// OPS_ID, COLABORADOR, UNIDADE, SETOR, TURNO, SITUACAO, GENERO, ADMISSAO,
// EQUIPAMENTO, LIDER_EMAIL, BPO, CARGO. Os nomes do formato antigo
// continuam aceitos.

/** Uma linha da planilha, como vai para public.abs_carga. */
export interface LinhaCarga {
  linha: number;
  opsid: string | null;
  nome: string | null;
  unidade: string | null;
  setor: string | null;
  turno: string | null;
  situacao: string | null;
  genero: string | null;
  admissao: string | null;
  equipamento: string | null;
  lider: string | null;
  bpo: string | null;
  cargo: string | null;
}

type Campo = keyof Omit<LinhaCarga, 'linha'>;

/**
 * Parser de CSV que varre caractere a caractere.
 * Precisa ser assim: a planilha tem campos entre aspas COM QUEBRA DE LINHA
 * dentro (24 ocorrências em 11/08/2026). Uma versão anterior quebrava o
 * texto por \n antes de interpretar as aspas, e essas linhas viravam lixo.
 */
export function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; } // aspas escapada ""
        inQuotes = false; i++; continue;
      }
      cell += ch; i++; continue;
    }
    if (ch === '"') { inQuotes = true; i++; continue; }
    if (ch === sep) { row.push(cell.trim()); cell = ''; i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; i++; continue; }
    cell += ch; i++;
  }
  if (cell.length > 0 || row.length > 0) { row.push(cell.trim()); rows.push(row); }
  return rows;
}

/** "OPS_ID", "Ops Id" e "ops id" viram a mesma coisa; acento não importa. */
export const normalizeHeader = (s: string) =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[_\s]+/g, ' ').trim();

const limpo = (v: string | undefined): string | null => {
  const t = (v ?? '').trim();
  return t === '' || t === '-' ? null : t;
};

/** "15/03/2024" ou "5/3/2024" → "2024-03-15". Também aceita "2024-03-15". */
export function parseData(raw: string | null): string | null {
  if (!raw) return null;
  let iso: string | null = null;
  const br = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (br) iso = `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) iso = raw;
  if (!iso) return null;
  const d = new Date(iso + 'T00:00:00Z');
  return isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

// Nomes aceitos para cada coluna (o primeiro que existir no cabeçalho vale).
// O formato novo vem primeiro; os antigos ficam por segurança.
export const COLUNAS: Record<Campo, string[]> = {
  opsid:       ['ops id', 'opsid', 'matricula', 'id'],
  nome:        ['colaborador', 'nome', 'name', 'colaboradores'],
  unidade:     ['unidade', 'soc', 'unit'],
  setor:       ['setor', 'sector', 'area', 'departamento'],
  turno:       ['turno', 'shift', 'periodo'],
  situacao:    ['situacao', 'status'],
  genero:      ['genero', 'gender', 'sexo'],
  admissao:    ['admissao', 'data admissao', 'data de admissao', 'admission'],
  equipamento: ['equipamento', 'atividade', 'activity', 'funcao real'],
  lider:       ['lider email', 'email lider', 'lider', 'leader', 'gestor'],
  bpo:         ['bpo', 'empresa'],
  cargo:       ['cargo', 'role', 'funcao'],
};

// Sem estas três a carga não tem como identificar ninguém — melhor parar do
// que gravar uma base sem OPS ID (foi o que aconteceu entre 21/10 e 08/12/2026,
// quando o cabeçalho OPS_ID não era reconhecido).
export const OBRIGATORIAS: Campo[] = ['opsid', 'nome', 'unidade'];

export function lerPlanilha(rawText: string): LinhaCarga[] {
  let text = rawText;
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

  const firstBreak = text.indexOf('\n');
  const sep = text.slice(0, firstBreak === -1 ? text.length : firstBreak).includes(';') ? ';' : ',';
  const todas = parseCsv(text, sep);
  if (todas.length < 2) return [];

  const header = todas[0].map(normalizeHeader);
  const indice = {} as Record<Campo, number>;
  for (const [campo, nomes] of Object.entries(COLUNAS) as [Campo, string[]][]) {
    indice[campo] = nomes.map(nome => header.indexOf(normalizeHeader(nome))).find(i => i >= 0) ?? -1;
  }
  const faltando = OBRIGATORIAS.filter(c => indice[c] < 0);
  if (faltando.length) {
    throw new Error(
      `A planilha não tem a(s) coluna(s) ${faltando.join(', ')} — o formato mudou? ` +
      `Cabeçalho lido: ${todas[0].join(' | ')}. Nada foi alterado.`
    );
  }

  const linhas: LinhaCarga[] = [];
  todas.slice(1).forEach((cells, i) => {
    if (!cells.some(c => c !== '')) return;
    const campo = (c: Campo) => (indice[c] >= 0 ? limpo(cells[indice[c]]) : null);
    linhas.push({
      linha: i + 2, // a mesma numeração da planilha (linha 1 = cabeçalho)
      opsid: campo('opsid'),
      nome: campo('nome'),
      unidade: campo('unidade'),
      setor: campo('setor'),
      turno: campo('turno'),
      situacao: campo('situacao'),
      genero: campo('genero'),
      admissao: parseData(campo('admissao')),
      equipamento: campo('equipamento'),
      lider: campo('lider'),
      bpo: campo('bpo'),
      cargo: campo('cargo'),
    });
  });
  return linhas;
}
