import React, { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Download } from 'lucide-react'
import type { PedidoAberto } from '@/types/sales'
import { formatCurrency, formatNumber, exportToCSV } from '@/lib/formatters'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

/**
 * Dois agrupamentos novos do Relatório de Pedidos em Aberto (14/12/2026).
 *
 * Pedido do Silvio: "Criar os dois agrupamentos: quem abriu e vendedor".
 *
 * Os grupos ATA / REVENDA / ROLAND vêm calculados na COLETA, gravados nos
 * campos `grupo_emissor` e `grupo_vendedor` de `pedidos_abertos` — a tela não
 * tem acesso ao Department do usuário no SAP, e recalcular aqui custaria uma
 * consulta por linha.
 *
 *   grupo_emissor  = Department de quem ABRIU (Orders.UserSign)
 *   grupo_vendedor = Department do vendedor do pedido (Orders.SalesPersonCode,
 *                    casado pelo nome com o UserCode `.roland`)
 *
 * Department 14 = ATA · 13 = REVENDA · qualquer outro = ROLAND (interno).
 *
 * FATO MEDIDO (797 linhas, 14/12/2026):
 *   emissor  -> ROLAND 797 · ATA 0 · REVENDA 0 (ninguém de ATA/REVENDA abre pedido)
 *   vendedor -> ROLAND 725 · ATA 37 · REVENDA 35
 */

export type GrupoModo = 'emissor' | 'vendedor'

interface Grupo {
  key: string
  rotulo: string
  totalPedidos: number
  totalLinhas: number
  totalClientes: number
  totalQtdAberto: number
  totalQtdSolicitada: number
  totalValorEmAberto: number
  items: PedidoAberto[]
}

const ORDEM: Record<string, number> = { ATA: 0, REVENDA: 1, ROLAND: 2 }

const ROTULO: Record<string, string> = {
  ATA: 'Aberto pela ATA',
  REVENDA: 'Aberto pela REVENDA',
  ROLAND: 'Roland (interno)',
}

const COR: Record<string, string> = {
  ATA: 'bg-emerald-50/90 hover:bg-emerald-100/80 border-emerald-200/80',
  REVENDA: 'bg-indigo-50/90 hover:bg-indigo-100/80 border-indigo-200/80',
  ROLAND: 'bg-slate-50/90 hover:bg-slate-100/80 border-slate-200/80',
}

const COR_TEXTO: Record<string, string> = {
  ATA: 'text-emerald-900',
  REVENDA: 'text-indigo-900',
  ROLAND: 'text-slate-700',
}

interface Props {
  /** Conjunto já filtrado pelo recorte da tela (allFilteredPedidos). */
  pedidos: PedidoAberto[]
  /** Qual dos dois agrupamentos exibir. */
  modo: GrupoModo
}

export default function PedidosAbertosGrupoAtaRevenda({ pedidos, modo }: Props) {
  const [expandidos, setExpandidos] = useState<Set<string>>(new Set())

  const campo = modo === 'emissor' ? 'grupo_emissor' : 'grupo_vendedor'

  const grupos: Grupo[] = useMemo(() => {
    const mapa = new Map<string, Grupo>()

    for (const item of pedidos) {
      const bruto = String((item as unknown as Record<string, unknown>)[campo] || '').toUpperCase()
      const key = bruto === 'ATA' || bruto === 'REVENDA' ? bruto : 'ROLAND'

      let g = mapa.get(key)
      if (!g) {
        g = {
          key,
          rotulo: ROTULO[key] || key,
          totalPedidos: 0,
          totalLinhas: 0,
          totalClientes: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          items: [],
        }
        mapa.set(key, g)
      }

      g.items.push(item)
      g.totalLinhas += 1
      g.totalQtdAberto += Number(item.qtd_aberto) || 0
      g.totalQtdSolicitada += Number(item.qtd_solicitada) || 0
      g.totalValorEmAberto += Number(item.valor_em_aberto) || 0
    }

    const lista = Array.from(mapa.values())
    for (const g of lista) {
      const pedidosDistintos = new Set(g.items.map((i) => i.numero_pedido).filter(Boolean))
      g.totalPedidos = pedidosDistintos.size
      const clientes = new Set(
        g.items.map((i) => (i.codigo_cliente || i.nome_cliente || '').trim()).filter(Boolean),
      )
      g.totalClientes = clientes.size
    }

    // ATA, REVENDA e depois Roland — sempre nesta ordem, mesmo com grupo vazio
    // ausente. Grupos sem linha não aparecem.
    lista.sort((a, b) => (ORDEM[a.key] ?? 9) - (ORDEM[b.key] ?? 9))
    return lista
  }, [pedidos, campo])

  const totalGeral = useMemo(() => {
    return grupos.reduce(
      (acc, g) => ({
        pedidos: acc.pedidos + g.totalPedidos,
        linhas: acc.linhas + g.totalLinhas,
        valor: acc.valor + g.totalValorEmAberto,
      }),
      { pedidos: 0, linhas: 0, valor: 0 },
    )
  }, [grupos])

  const toggle = (key: string) => {
    setExpandidos((prev) => {
      const novo = new Set(prev)
      if (novo.has(key)) novo.delete(key)
      else novo.add(key)
      return novo
    })
  }

  const expandirTodos = () => setExpandidos(new Set(grupos.map((g) => g.key)))
  const colapsarTodos = () => setExpandidos(new Set())

  const exportarCSV = () => {
    const linhas: Record<string, unknown>[] = grupos.map((g) => ({
      Grupo: g.rotulo,
      Pedidos: g.totalPedidos,
      Linhas: g.totalLinhas,
      Clientes: g.totalClientes,
      'Qtde em Aberto': g.totalQtdAberto,
      'Qtde Solicitada': g.totalQtdSolicitada,
      'Valor em Aberto (R$)': g.totalValorEmAberto.toFixed(2).replace('.', ','),
    }))

    linhas.push({
      Grupo: 'TOTAL',
      Pedidos: totalGeral.pedidos,
      Linhas: totalGeral.linhas,
      Clientes: grupos.reduce((a, g) => a + g.totalClientes, 0),
      'Qtde em Aberto': grupos.reduce((a, g) => a + g.totalQtdAberto, 0),
      'Qtde Solicitada': grupos.reduce((a, g) => a + g.totalQtdSolicitada, 0),
      'Valor em Aberto (R$)': totalGeral.valor.toFixed(2).replace('.', ','),
    })

    const titulo = modo === 'emissor' ? 'por-quem-abriu' : 'por-vendedor'
    exportToCSV(linhas, `pedidos-abertos-${titulo}`)
  }

  if (!pedidos.length) {
    return (
      <div className="p-8 text-center text-slate-500 text-sm">Nenhum pedido no recorte atual.</div>
    )
  }

  return (
    <div className="space-y-0">
      {/* Barra de ações */}
      <div className="flex items-center justify-end gap-1.5 px-3 py-2 bg-slate-50/60 border-y border-slate-200/80 flex-wrap">
        <span className="text-[11px] text-slate-500 font-medium mr-auto">
          {grupos.length} grupo(s) • {formatNumber(totalGeral.linhas)} linha(s) •{' '}
          {formatNumber(totalGeral.pedidos)} pedido(s)
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={exportarCSV}
          className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
          title="Exportar este consolidado para CSV"
        >
          <Download className="w-3 h-3 text-[#0B6E99]" />
          Exportar CSV
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={colapsarTodos}
          disabled={expandidos.size === 0}
          className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
          title="Colapsar todos os grupos"
        >
          <ChevronsDownUp className="w-3 h-3 text-[#0B6E99]" />
          Colapsar Todos
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={expandirTodos}
          disabled={expandidos.size === grupos.length}
          className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
          title="Expandir todos os grupos"
        >
          <ChevronsUpDown className="w-3 h-3 text-[#0B6E99]" />
          Expandir Todos
        </Button>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-slate-100/80 text-slate-600 text-[11px] uppercase tracking-wide">
              <th className="py-2 px-2 w-8" />
              <th className="py-2 px-3 text-left font-bold">Grupo</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Pedidos</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Linhas</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Clientes</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Qtde Aberta</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Valor em Aberto</th>
            </tr>
          </thead>
          <tbody>
            {grupos.map((g) => {
              const aberto = expandidos.has(g.key)
              return (
                <React.Fragment key={g.key}>
                  <tr
                    onClick={() => toggle(g.key)}
                    className={cn(
                      'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                      COR[g.key] || COR.ROLAND,
                    )}
                    title={aberto ? 'Clique para recolher' : 'Clique para expandir os pedidos'}
                  >
                    <td className="py-2.5 px-2 text-center align-middle">
                      <span className="inline-flex items-center justify-center p-1 rounded hover:bg-white/60">
                        {aberto ? (
                          <ChevronDown className="w-4 h-4" />
                        ) : (
                          <ChevronRight className="w-4 h-4 text-slate-500" />
                        )}
                      </span>
                    </td>
                    <td className="py-2.5 px-3">
                      <div
                        className={cn('font-black text-xs', COR_TEXTO[g.key] || 'text-slate-800')}
                      >
                        {g.rotulo}
                      </div>
                      <div className="text-[10px] text-slate-500 font-medium">
                        {g.totalClientes} cliente(s) · {formatNumber(g.totalLinhas)} item(ns)
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <Badge
                        variant="outline"
                        className="text-xs bg-white font-bold border-slate-200 text-slate-700"
                      >
                        {formatNumber(g.totalPedidos)}
                      </Badge>
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-700">
                      {formatNumber(g.totalLinhas)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-700">
                      {formatNumber(g.totalClientes)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-700">
                      {formatNumber(g.totalQtdAberto)}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap font-black text-sm text-slate-900">
                      {formatCurrency(g.totalValorEmAberto)}
                    </td>
                  </tr>

                  {aberto &&
                    g.items.map((item, idx) => (
                      <tr
                        key={`${g.key}-${item.id || idx}`}
                        className="bg-white hover:bg-slate-50/70 border-b border-slate-100"
                      >
                        <td />
                        <td className="py-1.5 px-3">
                          <div className="text-[11px] font-semibold text-slate-700 truncate max-w-[260px]">
                            {item.nome_cliente || item.codigo_cliente || '-'}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            Pedido {item.numero_pedido} · {item.data_pedido || '-'}
                            {item.usuario_emitente ? ` · abriu: ${item.usuario_emitente}` : ''}
                            {item.nome_vendedor ? ` · vend.: ${item.nome_vendedor}` : ''}
                          </div>
                        </td>
                        <td className="py-1.5 px-3 text-right text-[11px] text-slate-500">
                          {item.linha !== undefined ? `linha ${item.linha}` : ''}
                        </td>
                        <td className="py-1.5 px-3 text-right text-[11px] text-slate-600">
                          {formatNumber(Number(item.qtd_aberto) || 0)}
                        </td>
                        <td className="py-1.5 px-3 text-right text-[11px] text-slate-600">
                          {formatNumber(Number(item.qtd_solicitada) || 0)}
                        </td>
                        <td className="py-1.5 px-3 text-right text-[11px] text-slate-600">
                          {item.codigo_item || '-'}
                        </td>
                        <td className="py-1.5 px-3 text-right text-[11px] font-bold text-amber-700 whitespace-nowrap">
                          {formatCurrency(Number(item.valor_em_aberto) || 0)}
                        </td>
                      </tr>
                    ))}
                </React.Fragment>
              )
            })}

            {/* Total */}
            <tr className="bg-slate-900 text-white font-black text-[12px]">
              <td />
              <td className="py-2.5 px-3">TOTAL</td>
              <td className="py-2.5 px-3 text-right">{formatNumber(totalGeral.pedidos)}</td>
              <td className="py-2.5 px-3 text-right">{formatNumber(totalGeral.linhas)}</td>
              <td className="py-2.5 px-3 text-right">
                {formatNumber(grupos.reduce((a, g) => a + g.totalClientes, 0))}
              </td>
              <td className="py-2.5 px-3 text-right">
                {formatNumber(grupos.reduce((a, g) => a + g.totalQtdAberto, 0))}
              </td>
              <td className="py-2.5 px-3 text-right whitespace-nowrap">
                {formatCurrency(totalGeral.valor)}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  )
}
