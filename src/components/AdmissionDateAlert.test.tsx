import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AdmissionDateAlert } from './AdmissionDateAlert';

const problemas = [
  { registro: 2, nome: 'BRUNO SILVA', valor: '17/12/20206', motivo: 'o ano tem 5 dígito(s) — deve ter 4' },
  { registro: 4, nome: 'DANIELA SOUZA', valor: '31/02/2026', motivo: 'o dia 31 não existe em 02/2026' },
];

describe('AdmissionDateAlert', () => {
  it('fica fechado quando não há problemas', () => {
    render(<AdmissionDateAlert problemas={[]} origem="arquivo" onClose={() => {}} />);
    expect(screen.queryByText(/revise as datas de admissão/i)).toBeNull();
  });

  it('importação: avisa que nada foi enviado e lista cada linha', () => {
    render(<AdmissionDateAlert problemas={problemas} origem="arquivo" onClose={() => {}} />);
    expect(screen.getByText(/revise as datas de admissão/i)).toBeTruthy();
    expect(screen.getByText(/Nenhuma informação foi enviada/i)).toBeTruthy();
    expect(screen.getByText(/2 registros estão com a data errada/i)).toBeTruthy();
    expect(screen.getByText('BRUNO SILVA')).toBeTruthy();
    expect(screen.getByText('17/12/20206')).toBeTruthy();
    expect(screen.getByText('DANIELA SOUZA')).toBeTruthy();
    expect(screen.getByText('31/02/2026')).toBeTruthy();
  });

  it('formulário: avisa que o cadastro não foi salvo', () => {
    render(<AdmissionDateAlert problemas={[{ ...problemas[0], registro: null }]} origem="formulario" onClose={() => {}} />);
    expect(screen.getByText(/O cadastro não foi salvo/i)).toBeTruthy();
    expect(screen.queryByText(/Nenhuma informação foi enviada/i)).toBeNull();
  });

  it('o botão fecha o aviso', () => {
    const onClose = vi.fn();
    render(<AdmissionDateAlert problemas={problemas} origem="arquivo" onClose={onClose} />);
    fireEvent.click(screen.getByText(/Entendi, vou revisar/i));
    expect(onClose).toHaveBeenCalled();
  });
});
