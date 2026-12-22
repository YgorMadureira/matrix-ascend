import { AlertTriangle } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import type { ProblemaData } from '@/lib/admissionDate';

/**
 * Aviso que BLOQUEIA o envio quando há data de admissão fora do padrão
 * dd/mm/aaaa — no cadastro unitário e na importação em massa. Nada é
 * gravado enquanto este aviso aparece: a pessoa corrige e envia de novo.
 * Regra em src/lib/admissionDate.ts.
 */
export function AdmissionDateAlert({
  problemas,
  origem,
  onClose,
}: {
  problemas: ProblemaData[];
  /** 'arquivo' = importação em massa; 'formulario' = cadastro unitário. */
  origem: 'arquivo' | 'formulario';
  onClose: () => void;
}) {
  const aberto = problemas.length > 0;
  const MAX_LINHAS = 50;
  const visiveis = problemas.slice(0, MAX_LINHAS);

  return (
    <AlertDialog open={aberto} onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialogContent className="max-w-2xl rounded-2xl">
        <AlertDialogHeader>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5 text-amber-600" />
            </div>
            <AlertDialogTitle className="text-lg font-black text-gray-900">
              Atenção: revise as datas de admissão
            </AlertDialogTitle>
          </div>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-[13px] text-gray-600 pt-2">
              <p className="font-bold text-red-600">
                {origem === 'arquivo'
                  ? 'Nenhuma informação foi enviada. A lista inteira ficou parada até as datas serem corrigidas.'
                  : 'O cadastro não foi salvo.'}
              </p>
              <p>
                Formato esperado: <span className="font-black text-gray-800">dia/mês/ano com 4 dígitos</span> — exemplo{' '}
                <span className="font-mono font-bold text-gray-800">17/12/2026</span>.
              </p>
              {origem === 'arquivo' && (
                <p>
                  {problemas.length === 1 ? '1 registro está' : `${problemas.length} registros estão`} com a data errada.
                  Corrija no arquivo e importe de novo.
                </p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="max-h-72 overflow-auto rounded-xl border border-gray-100">
          <table className="w-full text-[12px]">
            <thead className="bg-gray-50 sticky top-0">
              <tr className="text-left text-[10px] font-black uppercase tracking-widest text-gray-400">
                {origem === 'arquivo' && <th className="px-3 py-2">Nº</th>}
                <th className="px-3 py-2">Colaborador</th>
                <th className="px-3 py-2">Data informada</th>
                <th className="px-3 py-2">Problema</th>
              </tr>
            </thead>
            <tbody>
              {visiveis.map((p, i) => (
                <tr key={i} className="border-t border-gray-100">
                  {origem === 'arquivo' && <td className="px-3 py-2 text-gray-400">{p.registro}</td>}
                  <td className="px-3 py-2 font-bold text-gray-800">{p.nome || '—'}</td>
                  <td className="px-3 py-2 font-mono text-red-600">{p.valor}</td>
                  <td className="px-3 py-2 text-gray-600">{p.motivo}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {problemas.length > MAX_LINHAS && (
            <p className="px-3 py-2 text-[11px] text-gray-500 border-t border-gray-100">
              … e mais {problemas.length - MAX_LINHAS} registro(s). Corrija estes e importe de novo para ver o restante.
            </p>
          )}
        </div>

        <AlertDialogFooter>
          <AlertDialogAction
            onClick={onClose}
            className="bg-[#EE4D2D] hover:bg-[#d63d1f] text-white font-black uppercase tracking-widest text-[12px] rounded-xl"
          >
            Entendi, vou revisar
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
