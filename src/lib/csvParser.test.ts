import { describe, it, expect } from 'vitest';
import {
  splitDelimitedLine,
  detectSeparator,
  normalizeHeaderText,
  parseDelimitedText,
  getField,
  parseBrDate,
  mapCollaboratorRow,
  mapLeaderRow,
  normalizarSoc,
  parseSpreadsheet,
} from './csvParser';
import * as XLSX from 'xlsx';

/** Monta um .xlsx em memória, como o que sai do Excel. */
function planilhaFake(matriz: unknown[][]): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(matriz), 'Plan1');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return buf;
}

describe('csvParser — splitDelimitedLine', () => {
  it('separa por vírgula respeitando aspas', () => {
    expect(splitDelimitedLine('a,b,c', ',')).toEqual(['a', 'b', 'c']);
    expect(splitDelimitedLine('"Silva, João",SP6,RECEBIMENTO', ',')).toEqual(['Silva, João', 'SP6', 'RECEBIMENTO']);
  });

  it('separa por ponto-e-vírgula quando esse é o separador', () => {
    expect(splitDelimitedLine('a;b;c', ';')).toEqual(['a', 'b', 'c']);
  });

  it('trata campos vazios entre delimitadores', () => {
    expect(splitDelimitedLine('a,,c', ',')).toEqual(['a', '', 'c']);
  });
});

describe('csvParser — detectSeparator', () => {
  it('detecta ; quando presente na primeira linha', () => {
    expect(detectSeparator('Nome;SOC;Setor')).toBe(';');
  });
  it('usa , como padrão', () => {
    expect(detectSeparator('Nome,SOC,Setor')).toBe(',');
  });
});

describe('csvParser — normalizeHeaderText', () => {
  it('remove acentos e baixa a caixa', () => {
    expect(normalizeHeaderText('Gênero')).toBe('genero');
    expect(normalizeHeaderText('Líder')).toBe('lider');
    expect(normalizeHeaderText('  Setor  ')).toBe('setor');
  });
});

// Casos extraídos da planilha real que causaram o incidente de 11/08/2026:
// campos entre aspas com quebra de linha dentro. A versão antiga do parser
// quebrava o texto por \n antes de olhar as aspas e destruía essas linhas.
describe('csvParser — campos com quebra de linha dentro de aspas (regressão do incidente)', () => {
  it('mantém a linha inteira quando o campo entre aspas tem \\n dentro', () => {
    const text = 'Colaborador,Ops ID,BPO,SOC\nMAYARA DOS SANTOS PAGINE,"Ops398312\n",GI Group,PR4';
    const { header, rows } = parseDelimitedText(text);
    expect(header).toEqual(['colaborador', 'ops id', 'bpo', 'soc']);
    expect(rows).toHaveLength(1);
    expect(rows[0][0]).toBe('MAYARA DOS SANTOS PAGINE');
    expect(rows[0][2]).toBe('GI Group');
    expect(rows[0][3]).toBe('PR4');
  });

  it('não deixa o nome absorver o resto da linha (o bug "Ops260982,SPX,AUXILIAR...")', () => {
    const text = 'Colaborador,Ops ID,BPO,Cargo,Desligado,SOC\n"\nFERNANDA GABRIELLE",Ops496065,RANDSTAD,AUXILIAR DE LOGISTICA,,SP6';
    const { rows } = parseDelimitedText(text);
    expect(rows).toHaveLength(1);
    expect(rows[0][0]).not.toContain(',');
    expect(rows[0][1]).toBe('Ops496065');
  });

  it('trata aspas escapadas ("") como aspas literal, sem quebrar o campo', () => {
    const text = 'Colaborador,Setor\n"MARIA ""LETICIA"" MORAES",PROCESSAMENTO';
    const { rows } = parseDelimitedText(text);
    expect(rows[0][0]).toBe('MARIA "LETICIA" MORAES');
    expect(rows[0][1]).toBe('PROCESSAMENTO');
  });

  it('todas as linhas mantêm a mesma contagem de colunas do cabeçalho', () => {
    const text = [
      'Colaborador,Ops ID,SOC',
      'ANA SILVA,Ops1,SP6',
      'BRUNO "O" COSTA,"Ops2\n",SP5',
      'CARLA LIMA,Ops3,SP8',
    ].join('\n');
    const { header, rows } = parseDelimitedText(text);
    expect(rows).toHaveLength(3);
    rows.forEach(r => expect(r).toHaveLength(header.length));
  });
});

describe('csvParser — parseDelimitedText', () => {
  it('separa cabeçalho normalizado e linhas de dados', () => {
    const text = 'Colaborador,SOC,Setor\nJoão Silva,SP6,RECEBIMENTO\nMaria Souza,SP5,PROCESSAMENTO';
    const { header, rows } = parseDelimitedText(text);
    expect(header).toEqual(['colaborador', 'soc', 'setor']);
    expect(rows).toEqual([
      ['João Silva', 'SP6', 'RECEBIMENTO'],
      ['Maria Souza', 'SP5', 'PROCESSAMENTO'],
    ]);
  });

  it('remove BOM do início do arquivo', () => {
    const text = '﻿Colaborador,SOC\nJoão,SP6';
    const { header } = parseDelimitedText(text);
    expect(header[0]).toBe('colaborador');
  });

  it('normaliza quebras de linha \\r\\n e ignora linhas em branco', () => {
    const text = 'Colaborador,SOC\r\nJoão,SP6\r\n\r\nMaria,SP5\r\n';
    const { rows } = parseDelimitedText(text);
    expect(rows).toHaveLength(2);
  });

  it('texto vazio devolve header e rows vazios', () => {
    expect(parseDelimitedText('')).toEqual({ header: [], rows: [] });
  });
});

describe('csvParser — getField', () => {
  const header = ['colaborador', 'soc', 'genero'];
  const cells = ['João Silva', 'SP6', 'M'];

  it('encontra pelo primeiro alias que existir no cabeçalho', () => {
    expect(getField(cells, header, ['nome', 'colaborador'])).toBe('João Silva');
  });

  it('tenta os aliases em ordem até achar um presente', () => {
    expect(getField(cells, header, ['unidade', 'soc'])).toBe('SP6');
  });

  it('devolve string vazia se nenhum alias existir', () => {
    expect(getField(cells, header, ['turno', 'shift'])).toBe('');
  });
});

describe('csvParser — parseBrDate', () => {
  it('converte dd/mm/yyyy para yyyy-mm-dd', () => {
    expect(parseBrDate('05/03/2026')).toBe('2026-03-05');
  });
  it('preenche zero à esquerda em dia/mês de um dígito', () => {
    expect(parseBrDate('5/3/2026')).toBe('2026-03-05');
  });
  it('devolve null para datas inválidas ou formato errado', () => {
    expect(parseBrDate('não é data')).toBeNull();
    expect(parseBrDate('2026-03-05')).toBeNull(); // já em ISO, sem "/"
    expect(parseBrDate('')).toBeNull();
  });
});

describe('csvParser — mapCollaboratorRow', () => {
  // Pedido de 03/09/2026: todo texto de conteúdo entra em MAIÚSCULO,
  // independente de como foi digitado na planilha de origem — o banco
  // também normaliza isso via trigger (20260903_02_normaliza_maiusculo),
  // isto aqui só evita caixa mista entre o upload e o próximo refetch.
  // opsid fica de fora: é um identificador, não "conteúdo".
  it('mapeia todas as colunas pelos aliases conhecidos, em MAIÚSCULO (exceto opsid)', () => {
    const header = ['colaborador', 'genero', 'cargo', 'soc', 'ops id', 'bpo', 'turno', 'setor', 'lider', 'atividade', 'data de admissao'];
    const cells = ['João Silva', 'M', 'AUXILIAR', 'sp06', '12345', 'Foco', 'T1', 'RECEBIMENTO', 'Maria Souza', 'CONFERENCIA', '05/03/2026'];
    const row = mapCollaboratorRow(cells, header);
    expect(row).toEqual({
      name: 'JOÃO SILVA',
      gender: 'M',
      role: 'AUXILIAR',
      soc: 'SP6', // sp06 -> maiúsculo e zero interno removido
      opsid: '12345',
      bpo: 'FOCO',
      shift: 'T1',
      sector: 'RECEBIMENTO',
      leader: 'MARIA SOUZA',
      activity: 'CONFERENCIA',
      admission_date: '2026-03-05',
    });
  });

  it('campos ausentes viram string vazia (ou null para a data)', () => {
    const header = ['colaborador'];
    const cells = ['João Silva'];
    const row = mapCollaboratorRow(cells, header);
    expect(row.soc).toBe('');
    expect(row.opsid).toBe('');
    expect(row.admission_date).toBeNull();
  });

  // Formato da planilha do RH a partir de 12/2026 (MODELO.xlsx). Entre 21/10
  // e 08/12/2026 OPS_ID e LIDER_EMAIL não eram reconhecidos e a unidade vinha
  // "SOC-SP8" — cada pessoa entrou duplicada, sem OPS ID e sem líder.
  it('lê o formato novo do RH: OPS_ID, LIDER_EMAIL, EQUIPAMENTO e UNIDADE com "SOC-"', () => {
    const header = ['ops_id', 'colaborador', 'unidade', 'setor', 'turno', 'situacao', 'genero', 'admissao', 'equipamento', 'lider_email', 'bpo', 'cargo'];
    const cells = ['OPS123456', 'Ana Souza', 'SOC-SP08', 'PROCESSAMENTO', 'T1', 'Ativo', 'FEMININO', '10/01/2024', 'SORTER_CBS_AREA', 'lider.um@shopee.com', 'SPX', 'AUXILIAR DE LOGISTICA I'];
    expect(mapCollaboratorRow(cells, header)).toEqual({
      name: 'ANA SOUZA',
      gender: 'FEMININO',
      role: 'AUXILIAR DE LOGISTICA I',
      soc: 'SP8',
      opsid: 'OPS123456',
      bpo: 'SPX',
      shift: 'T1',
      sector: 'PROCESSAMENTO',
      leader: 'LIDER.UM@SHOPEE.COM',
      activity: 'SORTER_CBS_AREA',
      admission_date: '2024-01-10',
    });
  });

  it('normalizarSoc: tira o prefixo "SOC-" e o zero à esquerda', () => {
    expect(normalizarSoc('SOC-SP8')).toBe('SP8');
    expect(normalizarSoc('soc sp08')).toBe('SP8');
    expect(normalizarSoc('SP10')).toBe('SP10');
    expect(normalizarSoc('SC1')).toBe('SC1');
  });
});

describe('csvParser — mapLeaderRow', () => {
  it('mapeia as colunas do modelo de líderes, em MAIÚSCULO (exceto e-mail)', () => {
    const header = ['nome', 'e-mail', 'setor', 'atividade', 'turno', 'gestor', 'soc'];
    const cells = ['Maria Souza', 'Maria.Souza@Shopee.com', 'RECEBIMENTO', 'Docas LH', 'T3', 'Carlos Lima', 'sp06'];
    expect(mapLeaderRow(cells, header)).toEqual({
      name: 'MARIA SOUZA',
      email: 'maria.souza@shopee.com', // e-mail sempre minúsculo: é a chave do vínculo com o time
      sector: 'RECEBIMENTO',
      activity: 'DOCAS LH',
      shift: 'T3',
      leader: 'CARLOS LIMA',
      soc: 'SP6',
    });
  });

  // O header chega aqui já normalizado por parseDelimitedText (sem acento,
  // minúsculo) — por isso o alias é 'lider' e não 'líder'.
  it('aceita "lider" como sinônimo de nome, em MAIÚSCULO, e campos ausentes viram vazio', () => {
    const row = mapLeaderRow(['Ana Paula'], ['lider']);
    expect(row.name).toBe('ANA PAULA');
    expect(row.email).toBe('');
    expect(row.soc).toBe('');
  });
});

// A importação só aceitava CSV. Quem baixava o modelo, abria no Excel e
// salvava (Excel salva .xlsx por padrão) recebia "arquivo não segue o
// modelo" — o arquivo seguia, o formato é que era outro.
describe('csvParser — parseSpreadsheet (Excel)', () => {
  it('lê cabeçalho e linhas de um .xlsx igual ao CSV', () => {
    const buf = planilhaFake([
      ['Gênero', 'Colaborador', 'Data de Admissão', 'BPO', 'Cargo', 'SOC'],
      ['FEMININO', 'ADRIANA ERICA SILVA', new Date(2026, 7, 25), 'GI Group', 'AUXILIAR DE LOGISTICA', 'SP2'],
    ]);
    const { header, rows } = parseSpreadsheet(buf);
    expect(header).toEqual(['genero', 'colaborador', 'data de admissao', 'bpo', 'cargo', 'soc']);
    expect(rows).toHaveLength(1);

    const linha = mapCollaboratorRow(rows[0], header);
    expect(linha.name).toBe('ADRIANA ERICA SILVA');
    expect(linha.soc).toBe('SP2');
    // Data do Excel chega como Date; sem a conversão para dd/mm/aaaa o
    // parseBrDate devolveria null e a admissão se perderia.
    expect(linha.admission_date).toBe('2026-08-25');
  });

  it('funciona também para a planilha de líderes', () => {
    const buf = planilhaFake([
      ['Nome', 'E-mail', 'Setor', 'Atividade', 'Turno', 'Gestor', 'SOC'],
      ['MARIA SOUZA', 'Maria.Souza@Shopee.com', 'RECEBIMENTO', 'Docas LH', 'T3', 'CARLOS LIMA', 'sp06'],
    ]);
    const { header, rows } = parseSpreadsheet(buf);
    const lider = mapLeaderRow(rows[0], header);
    expect(lider.email).toBe('maria.souza@shopee.com');
    expect(lider.soc).toBe('SP6');
  });

  // A biblioteca reconstrói a data em hora local e erra por milissegundos: uma
  // célula com 25/08 volta como 24/08 23:59:59.999. Sem o ajuste, o colaborador
  // entrava no sistema com a admissão um dia antes da real.
  it('não perde um dia quando a data volta com deriva de milissegundos', () => {
    for (const dia of [1, 15, 25, 28]) {
      const buf = planilhaFake([['Data de Admissão'], [new Date(2026, 7, dia)]]);
      const { header, rows } = parseSpreadsheet(buf);
      const esperado = '2026-08-' + String(dia).padStart(2, '0');
      expect(mapCollaboratorRow(rows[0], header).admission_date).toBe(esperado);
    }
  });

  // O ajuste é de 1 segundo de propósito: célula com hora de verdade mantém o dia.
  it('não arredonda células que têm hora real', () => {
    const buf = planilhaFake([['Data de Admissão'], [new Date(2026, 7, 25, 18, 30)]]);
    const { header, rows } = parseSpreadsheet(buf);
    expect(mapCollaboratorRow(rows[0], header).admission_date).toBe('2026-08-25');
  });
  it('planilha só com cabeçalho não devolve linha nenhuma', () => {
    const { header, rows } = parseSpreadsheet(planilhaFake([['Nome', 'SOC']]));
    expect(header).toEqual(['nome', 'soc']);
    expect(rows).toEqual([]);
  });

  it('célula vazia vira string vazia, não "undefined"', () => {
    const buf = planilhaFake([['Nome', 'SOC'], ['JOÃO', '']]);
    const { rows } = parseSpreadsheet(buf);
    expect(rows[0][1]).toBe('');
  });
});
