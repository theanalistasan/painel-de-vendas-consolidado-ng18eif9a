// CabecalhoOrdenavel.tsx — cabeçalho de coluna clicável da Fila de
// Pendências: 1º clique ordena asc, 2º inverte (desc), 3º volta ao padrão
// (sem ordenação de coluna = "Mais recentes"). A seta indica a direção.
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import type { ColunaOrdenavel, DirecaoOrdem } from '@/services/filaPendencias'
import { TableHead } from '@/components/ui/table'
import { cn } from '@/lib/utils'

export interface CabecalhoOrdenavelProps {
  coluna: ColunaOrdenavel
  label: string
  className?: string
  colunaAtiva: ColunaOrdenavel | ''
  direcao: DirecaoOrdem
  onOrdenar: (coluna: ColunaOrdenavel) => void
}

export function CabecalhoOrdenavel({
  coluna,
  label,
  className,
  colunaAtiva,
  direcao,
  onOrdenar,
}: CabecalhoOrdenavelProps) {
  const ativo = colunaAtiva === coluna
  const Seta = !ativo ? ArrowUpDown : direcao === 'asc' ? ArrowUp : ArrowDown
  return (
    <TableHead className={cn('cursor-pointer select-none', className)}>
      <button
        type="button"
        className="flex items-center gap-1 outline-none focus-visible:ring-2 focus-visible:ring-[#0B6E99] rounded font-semibold text-left"
        onClick={() => onOrdenar(coluna)}
        aria-label={
          'Ordenar por ' + label + (ativo ? ' (clicar de novo inverte ou volta ao padrão)' : '')
        }
      >
        <span>{label}</span>
        <Seta
          className={cn('w-3 h-3 shrink-0', ativo ? 'text-[#0B6E99]' : 'text-slate-300')}
          aria-hidden="true"
        />
      </button>
    </TableHead>
  )
}
