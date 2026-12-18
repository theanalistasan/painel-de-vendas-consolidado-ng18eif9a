import React, { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Download } from 'lucide-react'
import type { PedidoAberto } from '@/types/sales'
import { formatCurrency, formatNumber, formatDate, exportToCSV } from '@/lib/formatters'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

/**
 * Dois agrupamentos do Relatório de Pedidos em Aberto (14/12/2026).
 *
 * Pedido do Silvio: "Criar os dois agrupamentos: quem abriu e vendedor",
 * e depois "Eu quero a cascata".
 *
 * Os grupos ATA / REVENDA / ROLAND vêm calculados na COLETA, gravados nos
 * campos `grupo_emissor` e `grupo_vendedor` de `pedidos_abertos` — a tela não
 * tem acesso ao Department do usuário no SAP.
 *
 *   grupo_emissor  = Department de quem ABRIU (Orders.UserSign)
 *   grupo_vendedor = Department do vendedor do pedido (Orders.SalesPersonCode,
 *                    casado pelo nome com o UserCode `.roland`)
 *
 * Department 14 = ATA · 13 = REVENDA · qualquer outro = ROLAND (interno).
 *
 * CASCATA (2º e 3º níveis), com a MESMA regra dos modos Canal/Cliente/Tipo de
 * Cliente — ver `disp()` abaixo, regra do Silvio de 08/12 e 09/12/2026.
 * Cada linha cai em UM nó só, para os totais fecharem.
 *
 * FATO MEDIDO (799 linhas, 14/12/2026):
 *   emissor  -> ROLAND 799 · ATA 0 · REVENDA 0 (ninguém de ATA/REVENDA abre pedido)
 *   vendedor -> ROLAND 727 · ATA 37 · REVENDA 35
 */

export type GrupoModo = 'emissor' | 'vendedor'

type Disponibilidade = 'estoque' | 'transito' | 'dep30' | 'outros' | 'zero'
type Tom = 'fechada' | 'estoque' | 'transito' | 'dep30' | 'outros' | 'zero'

interface No {
  chave: string
  titulo: string
  descricao: string
  linhas: PedidoAberto[]
  tom: Tom
}

interface Grupo {
  key: string
  rotulo: string
  totalPedidos: number
  totalLinhas: number
  totalClientes: number
  totalQtdAberto: number
  totalValorEmAberto: number
  items: PedidoAberto[]
}

const ORDEM: Record<string, number> = { ATA: 0, REVENDA: 1, ROLAND: 2 }

// O MESMO grupo ('ATA'/'REVENDA'/'ROLAND') significa coisas diferentes nos
// dois modos, então o rótulo muda com o modo — senão a tela mente:
//   emissor  -> quem DIGITOU o pedido (UserSign)
//   vendedor -> o VENDEDOR do pedido  (SalesPersonCode)
// Regra do Silvio (18/12/2026): só é "aberto pela ATA/REVENDA" quando quem
// abriu NÃO é inside e NÃO é manager. No modo vendedor o grupo é do VENDEDOR,
// e chamar isso de "Aberto pela" foi o que confundiu (print de 18/12: DIAMANTE
// e NOVO TEMPO com 'manager' e 'Carine' aparecendo como 'Aberto pela REVENDA').
const ROTULO_EMISSOR: Record<string, string> = {
  ATA: 'Aberto pela ATA',
  REVENDA: 'Aberto pela REVENDA',
  ROLAND: 'Aberto por Inside / Roland (interno)',
}

const ROTULO_VENDEDOR: Record<string, string> = {
  ATA: 'Vendedor ATA',
  REVENDA: 'Vendedor REVENDA',
  ROLAND: 'Vendedor Roland (interno)',
}

const COR: Record<string, string> = {
  ATA: 'bg-emerald-50/90 hover:bg-emerald-100/80',
  REVENDA: 'bg-indigo-50/90 hover:bg-indigo-100/80',
  ROLAND: 'bg-slate-50/90 hover:bg-slate-100/80',
}

const COR_TEXTO: Record<string, string> = {
  ATA: 'text-emerald-900',
  REVENDA: 'text-indigo-900',
  ROLAND: 'text-slate-700',
}

/** Cor de cada nó da cascata — igual à dos outros modos do relatório. */
const TOM = {
  fechada: {
    linha: 'bg-slate-100/80 hover:bg-slate-200/70',
    ponto: 'bg-slate-500',
    badge: 'text-slate-600 border-slate-300',
    titulo: 'text-slate-700',
  },
  estoque: {
    linha: 'bg-emerald-50/80 hover:bg-emerald-100/70',
    ponto: 'bg-emerald-500',
    badge: 'text-emerald-800 border-emerald-300',
    titulo: 'text-emerald-900',
  },
  transito: {
    linha: 'bg-sky-50/80 hover:bg-sky-100/70',
    ponto: 'bg-sky-500',
    badge: 'text-sky-800 border-sky-300',
    titulo: 'text-sky-900',
  },
  dep30: {
    linha: 'bg-teal-50/80 hover:bg-teal-100/70',
    ponto: 'bg-teal-500',
    badge: 'text-teal-900 border-teal-400',
    titulo: 'text-teal-900',
  },
  outros: {
    linha: 'bg-amber-50/80 hover:bg-amber-100/70',
    ponto: 'bg-amber-500',
    badge: 'text-amber-900 border-amber-400',
    titulo: 'text-amber-900',
  },
  zero: {
    linha: 'bg-rose-50/80 hover:bg-rose-100/70',
    ponto: 'bg-rose-500',
    badge: 'text-rose-800 border-rose-300',
    titulo: 'text-rose-900',
  },
} as const

/**
 * Normaliza o status da linha. Mesma lógica do PedidosAbertos.tsx.
 */
function statusNorm(item: PedidoAberto): 'aberta' | 'fechada' | '' {
  const st = (item.status_linha || '').trim().toLowerCase()
  if (st === 'fechada' || st === 'fechado' || st === 'f') return 'fechada'
  if (st === 'aberta' || st === 'aberto' || st === 'a' || !st) return 'aberta'
  return ''
}

/**
 * REGRA DO SILVIO (08/12 e 09/12/2026) — cada linha cai em UM nó só:
 *   1º tem no 01            -> 'estoque'
 *   2º tem trânsito         -> 'transito'
 *   3º tem no 30 (Terceiros)-> 'dep30'
 *   4º tem em outro vendável-> 'outros'  (depósito 20)
 *   5º não tem em lugar nenhum -> 'zero'
 */
function disp(it: PedidoAberto): Disponibilidade {
  if ((Number(it.em_estoque) || 0) > 0) return 'estoque'
  if ((Number(it.em_transito) || 0) > 0) return 'transito'
  if ((Number(it.deposito_30_qtd) || 0) > 0) return 'dep30'
  if ((Number(it.em_estoque_outros) || 0) > 0) return 'outros'
  return 'zero'
}

/** Quantidade e valor de um conjunto de linhas. */
const somaValor = (arr: PedidoAberto[]) =>
  arr.reduce((s, it) => s + (Number(it.valor_em_aberto) || 0), 0)
const somaQtd = (arr: PedidoAberto[]) => arr.reduce((s, it) => s + (Number(it.qtd_aberto) || 0), 0)
const contaPedidos = (arr: PedidoAberto[]) =>
  new Set(arr.map((i) => i.numero_pedido).filter(Boolean)).size
const contaClientes = (arr: PedidoAberto[]) =>
  new Set(arr.map((i) => (i.codigo_cliente || i.nome_cliente || '').trim()).filter(Boolean)).size

interface Props {
  pedidos: PedidoAberto[]
  modo: GrupoModo
}

export default function PedidosAbertosGrupoAtaRevenda({ pedidos, modo }: Props) {
  // Chaves abertas: "grupo" para o nível 1, "grupo/no" para o nível 2.
  const [abertos, setAbertos] = useState<Set<string>>(new Set())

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
          rotulo: (modo === 'emissor' ? ROTULO_EMISSOR : ROTULO_VENDEDOR)[key] || key,
          totalPedidos: 0,
          totalLinhas: 0,
          totalClientes: 0,
          totalQtdAberto: 0,
          totalValorEmAberto: 0,
          items: [],
        }
        mapa.set(key, g)
      }

      g.items.push(item)
      g.totalLinhas += 1
      g.totalQtdAberto += Number(item.qtd_aberto) || 0
      g.totalValorEmAberto += Number(item.valor_em_aberto) || 0
    }

    const lista = Array.from(mapa.values())
    for (const g of lista) {
      g.totalPedidos = contaPedidos(g.items)
      g.totalClientes = contaClientes(g.items)
    }

    lista.sort((a, b) => (ORDEM[a.key] ?? 9) - (ORDEM[b.key] ?? 9))
    return lista
  }, [pedidos, campo])

  /** Nós da cascata de um grupo — mesma regra dos outros modos. */
  const nosDoGrupo = (g: Grupo): No[] => {
    const fechadas = g.items.filter((i) => statusNorm(i) === 'fechada')
    const abertas = g.items.filter((i) => statusNorm(i) !== 'fechada')

    return [
      {
        chave: 'fechada',
        titulo: 'Fechada',
        descricao: 'item já entregue ao cliente',
        linhas: fechadas,
        tom: 'fechada' as Tom,
      },
      {
        chave: 'aberta-estoque',
        titulo: 'Em Estoque (Depósito 01)',
        descricao: 'disponível no depósito oficial de vendas',
        linhas: abertas.filter((i) => disp(i) === 'estoque'),
        tom: 'estoque' as Tom,
      },
      {
        chave: 'aberta-transito',
        titulo: 'Aberta (Trânsito)',
        descricao: 'sem estoque físico, produto em trânsito',
        linhas: abertas.filter((i) => disp(i) === 'transito'),
        tom: 'transito' as Tom,
      },
      {
        chave: 'aberta-dep30',
        titulo: 'Em estoque (Depósito 30)',
        descricao:
          'existe no Depósito 30 (Terceiros) — dá para transferir para o 01 antes de faltar',
        linhas: abertas.filter((i) => disp(i) === 'dep30'),
        tom: 'dep30' as Tom,
      },
      {
        chave: 'aberta-outros',
        titulo: 'Aberta (zero e outros depósitos)',
        descricao: 'sem estoque no 01, disponível em outro depósito vendável (20)',
        linhas: abertas.filter((i) => disp(i) === 'outros'),
        tom: 'outros' as Tom,
      },
      {
        chave: 'aberta-zero',
        titulo: 'Aberta (Sem estoque em nenhum depósito)',
        descricao: 'não existe em nenhum depósito vendável (01, 20 ou 30)',
        linhas: abertas.filter((i) => disp(i) === 'zero'),
        tom: 'zero' as Tom,
      },
    ].filter((n) => n.linhas.length > 0)
  }

  const totalGeral = useMemo(
    () => ({
      pedidos: contaPedidos(pedidos),
      linhas: pedidos.length,
      clientes: contaClientes(pedidos),
      qtd: somaQtd(pedidos),
      valor: somaValor(pedidos),
    }),
    [pedidos],
  )

  const toggle = (chave: string) =>
    setAbertos((prev) => {
      const novo = new Set(prev)
      if (novo.has(chave)) novo.delete(chave)
      else novo.add(chave)
      return novo
    })

  const expandirTodos = () => {
    const s = new Set<string>()
    for (const g of grupos) {
      s.add(g.key)
      for (const n of nosDoGrupo(g)) s.add(g.key + '/' + n.chave)
    }
    setAbertos(s)
  }
  const colapsarTodos = () => setAbertos(new Set())

  const exportarCSV = () => {
    const linhas: Record<string, unknown>[] = []
    for (const g of grupos) {
      linhas.push({
        Grupo: g.rotulo,
        'Sub-grupo': 'TOTAL DO GRUPO',
        Pedidos: g.totalPedidos,
        Linhas: g.totalLinhas,
        Clientes: g.totalClientes,
        'Qtde em Aberto': g.totalQtdAberto.toFixed(2).replace('.', ','),
        'Valor em Aberto (R$)': g.totalValorEmAberto.toFixed(2).replace('.', ','),
      })
      for (const n of nosDoGrupo(g)) {
        linhas.push({
          Grupo: g.rotulo,
          'Sub-grupo': n.titulo,
          Pedidos: contaPedidos(n.linhas),
          Linhas: n.linhas.length,
          Clientes: contaClientes(n.linhas),
          'Qtde em Aberto': somaQtd(n.linhas).toFixed(2).replace('.', ','),
          'Valor em Aberto (R$)': somaValor(n.linhas).toFixed(2).replace('.', ','),
        })
      }
    }
    linhas.push({
      Grupo: 'TOTAL',
      'Sub-grupo': '',
      Pedidos: totalGeral.pedidos,
      Linhas: totalGeral.linhas,
      Clientes: totalGeral.clientes,
      'Qtde em Aberto': totalGeral.qtd.toFixed(2).replace('.', ','),
      'Valor em Aberto (R$)': totalGeral.valor.toFixed(2).replace('.', ','),
    })

    const titulo = modo === 'emissor' ? 'por-quem-abriu' : 'por-vendedor'
    exportToCSV(
      `pedidos-abertos-${titulo}`,
      linhas,
      Object.keys(linhas[0] ?? {}).map((key) => ({ key, label: key })),
    )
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
          title="Exportar este consolidado (grupos e sub-grupos) para CSV"
        >
          <Download className="w-3 h-3 text-[#0B6E99]" />
          Exportar CSV
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={colapsarTodos}
          disabled={abertos.size === 0}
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
          className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
          title="Expandir todos os grupos e sub-grupos"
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
              <th className="py-2 px-3 text-left font-bold">Grupo / Sub-grupo</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Pedidos</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Linhas</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Clientes</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Qtde Aberta</th>
              <th className="py-2 px-3 text-right font-bold whitespace-nowrap">Valor em Aberto</th>
            </tr>
          </thead>
          <tbody>
            {grupos.map((g) => {
              const abertoGrupo = abertos.has(g.key)
              const nos = nosDoGrupo(g)
              return (
                <React.Fragment key={g.key}>
                  {/* NÍVEL 1 — grupo */}
                  <tr
                    onClick={() => toggle(g.key)}
                    className={cn(
                      'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                      COR[g.key] || COR.ROLAND,
                    )}
                    title={
                      abertoGrupo ? 'Clique para recolher' : 'Clique para expandir os sub-grupos'
                    }
                  >
                    <td className="py-2.5 px-2 text-center align-middle">
                      <span className="inline-flex items-center justify-center p-1 rounded hover:bg-white/60">
                        {abertoGrupo ? (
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
                        {g.totalClientes} cliente(s) · {nos.length} sub-grupo(s)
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

                  {/* NÍVEL 2 — sub-grupos (cascata) */}
                  {abertoGrupo &&
                    nos.map((n) => {
                      const chaveNo = g.key + '/' + n.chave
                      const abertoNo = abertos.has(chaveNo)
                      const t = TOM[n.tom]
                      return (
                        <React.Fragment key={chaveNo}>
                          <tr
                            onClick={() => toggle(chaveNo)}
                            className={cn(
                              'cursor-pointer transition-colors border-b border-slate-200/70 select-none',
                              t.linha,
                            )}
                            title={
                              abertoNo
                                ? 'Clique para recolher as linhas'
                                : 'Clique para ver as linhas'
                            }
                          >
                            <td className="py-2 px-2 text-center">
                              <span className="inline-flex items-center justify-center p-0.5 rounded hover:bg-white/70">
                                {abertoNo ? (
                                  <ChevronDown className="w-3.5 h-3.5" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                                )}
                              </span>
                            </td>
                            <td className="py-2 px-3 pl-8">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={cn('inline-block w-2 h-2 rounded-full', t.ponto)}
                                />
                                <span className={cn('font-bold text-[11px]', t.titulo)}>
                                  {n.titulo}
                                </span>
                              </div>
                              <div className="text-[10px] text-slate-500 pl-3.5">{n.descricao}</div>
                            </td>
                            <td className="py-2 px-3 text-right text-[11px] text-slate-700">
                              {formatNumber(contaPedidos(n.linhas))}
                            </td>
                            <td className="py-2 px-3 text-right text-[11px] text-slate-700">
                              {formatNumber(n.linhas.length)}
                            </td>
                            <td className="py-2 px-3 text-right text-[11px] text-slate-700">
                              {formatNumber(contaClientes(n.linhas))}
                            </td>
                            <td className="py-2 px-3 text-right text-[11px] text-slate-700">
                              {formatNumber(somaQtd(n.linhas))}
                            </td>
                            <td className="py-2 px-3 text-right text-[11px] font-bold whitespace-nowrap text-slate-800">
                              {formatCurrency(somaValor(n.linhas))}
                            </td>
                          </tr>

                          {/* NÍVEL 3 — linhas */}
                          {abertoNo &&
                            n.linhas.map((item, idx) => (
                              <tr
                                key={`${chaveNo}-${item.id || idx}`}
                                className="bg-white hover:bg-slate-50/70 border-b border-slate-100"
                              >
                                <td />
                                <td className="py-1.5 px-3 pl-12">
                                  <div className="text-[11px] font-semibold text-slate-700 truncate max-w-[300px]">
                                    {item.nome_cliente || item.codigo_cliente || '-'}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    Ped {item.numero_pedido} ·{' '}
                                    {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                    {item.codigo_item ? ` · ${item.codigo_item}` : ''}
                                    {item.usuario_emitente
                                      ? ` · abriu: ${item.usuario_emitente}`
                                      : ''}
                                    {item.nome_vendedor ? ` · vend.: ${item.nome_vendedor}` : ''}
                                  </div>
                                </td>
                                <td className="py-1.5 px-3 text-right text-[10px] text-slate-400">
                                  {item.linha !== undefined ? `linha ${item.linha}` : ''}
                                </td>
                                <td className="py-1.5 px-3 text-right text-[10px] text-slate-500">
                                  {formatNumber(Number(item.em_estoque) || 0)}
                                </td>
                                <td className="py-1.5 px-3 text-right text-[10px] text-slate-500">
                                  {formatNumber(Number(item.em_transito) || 0)}
                                </td>
                                <td className="py-1.5 px-3 text-right text-[11px] text-slate-600">
                                  {formatNumber(Number(item.qtd_aberto) || 0)}
                                </td>
                                <td className="py-1.5 px-3 text-right text-[11px] font-bold text-amber-700 whitespace-nowrap">
                                  {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                </td>
                              </tr>
                            ))}
                        </React.Fragment>
                      )
                    })}
                </React.Fragment>
              )
            })}

            {/* Total geral */}
            <tr className="bg-slate-900 text-white font-black text-[12px]">
              <td />
              <td className="py-2.5 px-3">TOTAL</td>
              <td className="py-2.5 px-3 text-right">{formatNumber(totalGeral.pedidos)}</td>
              <td className="py-2.5 px-3 text-right">{formatNumber(totalGeral.linhas)}</td>
              <td className="py-2.5 px-3 text-right">{formatNumber(totalGeral.clientes)}</td>
              <td className="py-2.5 px-3 text-right">{formatNumber(totalGeral.qtd)}</td>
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
