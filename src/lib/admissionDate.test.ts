import { describe, it, expect } from 'vitest';
import {
  validarDataAdmissaoBr,
  validarDataAdmissaoIso,
  conferirDatasDaImportacao,
} from './admissionDate';

// "Hoje" fixo para os testes não dependerem do dia em que rodam.
const HOJE = new Date('2026-12-22T15:00:00Z');

describe('validarDataAdmissaoBr — texto da planilha/CSV', () => {
  it('aceita dd/mm/aaaa válido e devolve aaaa-mm-dd', () => {
    expect(validarDataAdmissaoBr('17/12/2026', HOJE)).toEqual({ ok: true, iso: '2026-12-17' });
  });

  it('aceita dia e mês com 1 dígito', () => {
    expect(validarDataAdmissaoBr('5/3/2025', HOJE)).toEqual({ ok: true, iso: '2025-03-05' });
  });

  it('vazio não é erro (quem chama decide)', () => {
    expect(validarDataAdmissaoBr('', HOJE)).toEqual({ ok: true, iso: null });
    expect(validarDataAdmissaoBr('   ', HOJE)).toEqual({ ok: true, iso: null });
    expect(validarDataAdmissaoBr(null, HOJE)).toEqual({ ok: true, iso: null });
  });

  it('recusa ano com 5 dígitos — o caso real de SP2 (20206)', () => {
    const r = validarDataAdmissaoBr('17/12/20206', HOJE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.motivo).toContain('5 dígito');
  });

  it('recusa ano com 2 dígitos', () => {
    expect(validarDataAdmissaoBr('17/12/26', HOJE).ok).toBe(false);
  });

  it('recusa dia que não existe (31/02, 29/02 fora de ano bissexto, 31/04)', () => {
    expect(validarDataAdmissaoBr('31/02/2026', HOJE).ok).toBe(false);
    expect(validarDataAdmissaoBr('29/02/2025', HOJE).ok).toBe(false);
    expect(validarDataAdmissaoBr('31/04/2026', HOJE).ok).toBe(false);
  });

  it('aceita 29/02 em ano bissexto', () => {
    expect(validarDataAdmissaoBr('29/02/2024', HOJE)).toEqual({ ok: true, iso: '2024-02-29' });
  });

  it('recusa mês 13 e dia 0', () => {
    expect(validarDataAdmissaoBr('10/13/2026', HOJE).ok).toBe(false);
    expect(validarDataAdmissaoBr('00/12/2026', HOJE).ok).toBe(false);
  });

  it('recusa mês e dia trocados quando o "mês" passa de 12 (12/17/2026)', () => {
    expect(validarDataAdmissaoBr('12/17/2026', HOJE).ok).toBe(false);
  });

  it('recusa formatos que não são dd/mm/aaaa', () => {
    for (const s of ['2026-12-17', '17-12-2026', '17.12.2026', '17/12', 'ontem', '17 /12/2026']) {
      const r = validarDataAdmissaoBr(s, HOJE);
      expect(r.ok, s).toBe(false);
    }
  });

  it('recusa ano antes de 1990 e depois do ano que vem', () => {
    expect(validarDataAdmissaoBr('01/01/1989', HOJE).ok).toBe(false);
    expect(validarDataAdmissaoBr('01/01/2028', HOJE).ok).toBe(false);
  });

  it('aceita até 90 dias no futuro e recusa depois disso', () => {
    // 22/12/2026 + 90 dias = 22/03/2027
    expect(validarDataAdmissaoBr('22/03/2027', HOJE).ok).toBe(true);
    expect(validarDataAdmissaoBr('23/03/2027', HOJE).ok).toBe(false);
  });

  it('ignora espaços nas pontas', () => {
    expect(validarDataAdmissaoBr('  17/12/2026  ', HOJE)).toEqual({ ok: true, iso: '2026-12-17' });
  });
});

describe('validarDataAdmissaoIso — campo de data do formulário', () => {
  it('aceita aaaa-mm-dd válido', () => {
    expect(validarDataAdmissaoIso('2026-12-17', HOJE)).toEqual({ ok: true, iso: '2026-12-17' });
  });

  it('vazio não é erro', () => {
    expect(validarDataAdmissaoIso('', HOJE)).toEqual({ ok: true, iso: null });
  });

  it('recusa ano com 5 dígitos digitado no campo (20206-12-17)', () => {
    const r = validarDataAdmissaoIso('20206-12-17', HOJE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.motivo).toContain('5 dígito');
  });

  it('recusa ano com 6 dígitos (o campo do navegador aceita até 275760)', () => {
    expect(validarDataAdmissaoIso('202612-12-17', HOJE).ok).toBe(false);
  });

  it('recusa ano 0202 (4 dígitos, mas fora do esperado)', () => {
    expect(validarDataAdmissaoIso('0202-12-17', HOJE).ok).toBe(false);
  });

  it('recusa texto que não é data', () => {
    expect(validarDataAdmissaoIso('17/12/2026', HOJE).ok).toBe(false);
  });
});

describe('conferirDatasDaImportacao — a lista inteira', () => {
  it('lista vazia de problemas quando todas as datas estão certas ou vazias', () => {
    const p = conferirDatasDaImportacao([
      { nome: 'ANA', dataBruta: '17/12/2026' },
      { nome: 'BRUNO', dataBruta: '' },
      { nome: 'CARLA', dataBruta: '01/06/2025' },
    ], HOJE);
    expect(p).toEqual([]);
  });

  it('devolve TODAS as linhas com problema, com a posição na lista', () => {
    const p = conferirDatasDaImportacao([
      { nome: 'ANA', dataBruta: '17/12/2026' },
      { nome: 'BRUNO', dataBruta: '17/12/20206' },
      { nome: 'CARLA', dataBruta: '01/06/2025' },
      { nome: 'DANI', dataBruta: '31/02/2026' },
    ], HOJE);
    expect(p.map(x => [x.registro, x.nome, x.valor])).toEqual([
      [2, 'BRUNO', '17/12/20206'],
      [4, 'DANI', '31/02/2026'],
    ]);
    expect(p.every(x => x.motivo.length > 0)).toBe(true);
  });
});
