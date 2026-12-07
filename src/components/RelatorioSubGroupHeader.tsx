import React from 'react'
import { ChevronDown, ChevronRight as ChevronRightIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { formatCurrency, formatNumber } from '@/lib/formatters'
import { TITULO_VALOR_TOTAL_BRUTO, TITULO_VALOR_LIQUIDO_NET } from '@/lib/valor-titulos'

// Cabeçalho de um subnível do relatório (Cliente ou Grupo dentro de Cliente).
//
// Nasceu em 07/12/2026 para o agrupamento pedido pelo Silvio:
//   Comissão (nível 1) > Cliente (nível 2) > Grupo (nível 3)
//   Cliente  (nível 1) > Grupo   (nível 2)
// O nível 1 continua usando o ComissaoGroupHeader (que tem o selo do grupo e a
// contagem de vendedores); este aqui cobre os níveis internos, que só precisam
// de nome, contagem, quantidade, Bruto e NET.

export interface RelatorioSubGroupHeaderProps {
  nivel: 2 | 3
  titulo: string
  count: number
  totalQuantidade: number
  subtotal: number
  subtotalLiquido: number
  columnsCount: number
  isCollapsed: boolean
  onToggleCollapse: () => void
}

function RelatorioSubGroupHeaderComponent({
  nivel,
  titulo,
  count,
  totalQuantidade,
  subtotal,
  subtotalLiquido,
  columnsCount,
  isCollapsed,
  onToggleCollapse,
}: RelatorioSubGroupHeaderProps) {
  // Nível 2 (Cliente) um pouco mais forte que o nível 3 (Grupo): a hierarquia
  // precisa ser legível de relance.
  const isNivel2 = nivel === 2
  const classeLinha = isNivel2
    ? isCollapsed
      ? 'bg-slate-50 hover:bg-slate-100 border-slate-300'
      : 'bg-sky-50/40 hover:bg-sky-50/70 border-sky-200'
    : isCollapsed
      ? 'bg-slate-50/70 hover:bg-slate-100 border-slate-200'
      : 'bg-white hover:bg-slate-50 border-slate-200'

  return (
    <tr
      onClick={onToggleCollapse}
      className={`cursor-pointer transition-colors border-y select-none ${classeLinha}`}
      title={isCollapsed ? `Clique para expandir ${titulo}` : `Clique para colapsar ${titulo}`}
    >
      {/* Indicador de nível: recuo visual e chevron */}
      <td
        className="py-1.5 px-2 text-center align-middle border-r border-slate-200/70 w-9 min-w-[36px]"
        style={{ paddingLeft: isNivel2 ? 8 : 20 }}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onToggleCollapse()
          }}
          className="p-0.5 rounded hover:bg-black/5 focus:outline-hidden"
          title={isCollapsed ? `Expandir ${titulo}` : `Recolher ${titulo}`}
        >
          {isCollapsed ? (
            <ChevronRightIcon className="w-3.5 h-3.5 text-slate-500" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-[#0B6E99]" />
          )}
        </button>
      </td>

      <td colSpan={columnsCount} className="py-1.5 px-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                isNivel2
                  ? 'text-slate-600 bg-slate-100 border-slate-300 font-bold'
                  : 'text-slate-500 bg-slate-50 border-slate-200'
              }`}
            >
              {isNivel2 ? 'Cliente' : 'Grupo'}
            </span>

            <span
              className={`text-xs ${
                isNivel2 ? 'font-bold text-slate-800' : 'font-semibold text-slate-700'
              }`}
            >
              {titulo}
            </span>

            <Badge
              variant="secondary"
              className="text-[10px] bg-slate-100 text-slate-600 font-semibold px-1.5 py-0"
            >
              {count} {count === 1 ? 'linha' : 'linhas'}
            </Badge>

            <span className="text-[10px] text-slate-400">•</span>

            <Badge
              variant="outline"
              className="text-[10px] bg-white text-slate-600 border-slate-300 font-semibold px-1.5 py-0"
              title="Quantidade total neste grupo"
            >
              Qtde: {formatNumber(totalQuantidade)}
            </Badge>

            <span className="text-[10px] text-slate-400">•</span>

            <span className="text-[10px] text-slate-500 font-semibold">
              {TITULO_VALOR_TOTAL_BRUTO}:
            </span>
            <span
              className="text-xs font-black text-emerald-700"
              title={`Subtotal (${TITULO_VALOR_TOTAL_BRUTO}) de ${titulo}: ${formatCurrency(subtotal)}`}
            >
              {formatCurrency(subtotal)}
            </span>

            <span className="text-[10px] text-slate-500 font-semibold">
              {TITULO_VALOR_LIQUIDO_NET}:
            </span>
            <span
              className="text-xs font-black text-teal-700"
              title={`Subtotal (${TITULO_VALOR_LIQUIDO_NET}) de ${titulo}: ${formatCurrency(subtotalLiquido)}`}
            >
              {formatCurrency(subtotalLiquido)}
            </span>
          </div>

          <span className="text-[10px] text-slate-400 font-medium">
            {isCollapsed ? 'Expandir ▼' : 'Recolher ▲'}
          </span>
        </div>
      </td>
    </tr>
  )
}

export const RelatorioSubGroupHeader = React.memo(RelatorioSubGroupHeaderComponent)
