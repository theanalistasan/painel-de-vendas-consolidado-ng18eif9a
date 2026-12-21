import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Download,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Search,
  Clock,
  Layers,
  DollarSign,
  FileText,
  RotateCw,
  Building2,
  AlertCircle,
  Boxes,
  Briefcase,
  Users,
  Filter,
  UserPlus,
  UserCheck,
} from 'lucide-react'
import { fetchPedidosAbertosList, fetchPedidosAbertosStats } from '@/services/pedidosAbertos'
import { getCountsSummary } from '@/services/sales'
import {
  fetchTiposClienteOptions,
  fetchTiposClienteMap,
  TipoClienteInfo,
} from '@/services/tiposCliente'
import { logAudit } from '@/services/audit'
import type {
  PedidoAberto,
  CanalOption,
  CanalClienteOption,
  PedidosAbertosKpis,
} from '@/types/sales'
import { formatCurrency, formatNumber, formatDate, exportToCSV } from '@/lib/formatters'
import { isAbortLikeError } from '@/lib/abort'
import PedidosAbertosFilterBar, {
  PedidosAbertosFilters,
  EMPTY_PEDIDOS_ABERTOS_FILTERS,
} from '@/components/PedidosAbertosFilterBar'
import KpiCard from '@/components/KpiCard'
import PedidosAbertosDashboard from '@/components/PedidosAbertosDashboard'
import PedidosAbertosGrupoAtaRevenda from '@/components/PedidosAbertosGrupoAtaRevenda'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { useToast } from '@/hooks/use-toast'
import type { SortDir } from '@/lib/sort'
import { cn } from '@/lib/utils'
import {
  loadPedidosAbertosFiltrosFromSession,
  savePedidosAbertosFiltrosToSession,
} from '@/lib/filter-persistence'

const PAGE_SIZE = 25

// Nome curto do depósito para o badge do nó "Aberta (zero e outros depósitos)".
// Regra do Silvio (08/12/2026): os depósitos VENDÁVEIS em Pedidos em Aberto são
// 01, 20 e 30. 01 não aparece aqui porque é o próprio nó "Em Estoque".
// O SAP devolve com zero à esquerda em alguns casos, então normalizo.
const NOMES_DEPOSITO_CURTO: Record<string, string> = {
  '1': 'Cotia',
  '2': 'Laboratório',
  '3': 'Recompra',
  '11': 'Fatura DT',
  '12': 'Garantia Descarte',
  '20': 'Itajaí',
  '30': 'Terceiros',
  '100': 'Uso e Consumo',
  '110': 'A-Baixar',
}

const nomeDepositoCurto = (codigo: string): string => {
  const c = String(codigo || '').trim()
  if (!c) return ''
  // '01' -> '1', mas '3000.01' fica como está
  const norm = /^\d+$/.test(c) ? String(parseInt(c, 10)) : c
  const nome = NOMES_DEPOSITO_CURTO[norm]
  return nome || `Depósito ${norm}`
}

type PedidosAbertosSortColumn =
  | 'nome_canal'
  | 'numero_pedido'
  | 'data_pedido'
  | 'codigo_vendedor'
  | 'nome_vendedor'
  | 'tipo_cliente'
  | 'nome_cliente'
  | 'status_cadastro'
  | 'tipo_pn'
  | 'codigo_item'
  | 'qtd_aberto'
  | 'preco_apos_desconto'
  | 'valor_em_aberto'
  | 'status_linha'
  | 'em_estoque'

type SortField = PedidosAbertosSortColumn

type ViewMode =
  | 'none'
  | 'faturamento'
  | 'canal'
  | 'cliente'
  | 'tipo_cliente'
  | 'pedido'
  | 'deposito'
  | 'aberto_por'
  | 'vendedor'
  | 'detalhado'

export type StatusLinhaFilter =
  | 'todos'
  | 'Aberta'
  | 'Fechada'
  | 'Parcial'
  | 'ComEstoque'
  | 'SemEstoque'

// Normaliza o status da linha para 'aberta' | 'fechada' ('' quando a linha não tem status).
const normalizaStatusLinha = (item: PedidoAberto): 'aberta' | 'fechada' | '' => {
  const st = (item.status_linha || '').trim().toLowerCase()
  if (st === 'fechada' || st === 'fechado' || st === 'f') return 'fechada'
  if (st === 'aberta' || st === 'aberto' || st === 'a' || !st) return 'aberta'
  return ''
}

// ── DEPÓSITO 30 (Terceiros) — pedido do Silvio, 09/12/2026 ────────────────
//
// Ele pediu que a coluna Estoque/Trânsito mostre a QUANTIDADE quando o item
// também existe no depósito 30, e que as visões agrupadas incluam esses
// pedidos.
//
// O SALDO NÃO VEM DA COLETA: o campo `em_estoque_outros` é alimentado pelo
// `ItemWarehouseInfoCollection` da API /Items do SAP, que lista só os
// depósitos que o CADASTRO do item conhece — o saldo do 30 no OITW não
// aparece e aquele campo fica 0 na prática. Por isso o endpoint monta
// `deposito_30_qtd` a partir da estoque_sap (que vem do OITW).
const renderDep30Info = (item: PedidoAberto) => {
  const q30 = Number(item.deposito_30_qtd) || 0
  if (q30 <= 0) return null
  return (
    <div
      className="text-[10px] font-bold text-teal-700 mt-0.5"
      title="Disponível no Depósito 30 (Terceiros) — dá para transferir para o 01"
    >
      Dep 30: {formatNumber(q30)} un
    </div>
  )
}

/** Depósito da linha + saldo do depósito 30, quando houver. */
const renderDepositoInfo = (item: PedidoAberto) => {
  return (
    <>
      {item.deposito && (
        <div className="text-[10px] text-slate-400 mt-0.5">Depósito: {item.deposito}</div>
      )}
      {renderDep30Info(item)}
    </>
  )
}

/**
 * Mapa dos PEDIDOS que são PARCIAIS: o mesmo pedido tem ao menos uma linha fechada
 * (item já entregue/faturado) e ao menos uma linha aberta (cliente aguardando faturar
 * ou o produto em trânsito).
 *
 * O status é por linha, então o filtro 'Parcial' precisa olhar o pedido inteiro — por isso
 * recebe a lista COMPLETA do recorte (antes do filtro de status) e devolve os números de pedido.
 */
const montaMapaPedidosParciais = (
  items: PedidoAberto[],
  tiposClienteMap?: Record<
    string,
    { tipo_cliente?: string; status_cadastro?: string; tipo_pn?: string }
  >,
): Set<string> => {
  const comAberta = new Set<string>()
  const comFechada = new Set<string>()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const ped = String(item.numero_pedido || '').trim()
    if (!ped) continue
    const st = normalizaStatusLinha(item)
    if (st === 'fechada') comFechada.add(ped)
    else if (st === 'aberta') comAberta.add(ped)
  }
  const parciais = new Set<string>()
  comAberta.forEach((ped) => {
    if (comFechada.has(ped)) parciais.add(ped)
  })
  void tiposClienteMap
  return parciais
}

const matchesStatusLinha = (
  item: PedidoAberto,
  filter: StatusLinhaFilter,
  pedidosParciais?: Set<string>,
  pedidosComEstoque?: Set<string>,
): boolean => {
  if (filter === 'todos') return true
  const st = normalizaStatusLinha(item)
  if (filter === 'Aberta') return st === 'aberta'
  if (filter === 'Fechada') return st === 'fechada'
  if (filter === 'Parcial') {
    if (!pedidosParciais) return false
    return pedidosParciais.has(String(item.numero_pedido || '').trim())
  }
  if (filter === 'ComEstoque') {
    // REGRA DO SILVIO (16/12/2026): "Com Estoque", "Sem Estoque" e "Aberta"
    // mostram APENAS linhas com status Aberta. Antes, o Com Estoque filtrava
    // só o PEDIDO: aprovado no mapa, todas as linhas dele apareciam, inclusive
    // as Fechadas (o print dele mostrou MESMA linha "Fechada" com o filtro
    // ativo, em pedidos já faturados como o 35426 / ADENILL).
    // O mapa continua sendo POR PEDIDO (todas as abertas com saldo) — é a
    // definição dele de 11/12 —, mas a EXIBIÇÃO fica restrita à linha aberta.
    if (!pedidosComEstoque) return false
    if (st !== 'aberta') return false
    return pedidosComEstoque.has(String(item.numero_pedido || '').trim())
  }
  if (filter === 'SemEstoque') {
    // REGRA POR LINHA (correção de 15/12/2026): o Silvio apontou que este filtro
    // trazia pedido com item em estoque. A versão anterior olhava o PEDIDO:
    // "o pedido tem alguma linha sem saldo?" -> entrava inteiro, com as linhas
    // que TÊM saldo junto (ex.: pedido 34164 com 22 e 15 em estoque aparecia no
    // Sem Estoque por causa de outra linha zerada).
    //
    // O "Com Estoque" continua sendo POR PEDIDO (o que ele definiu em
    // 11/12/2026). O "Sem Estoque" tem de mostrar SÓ as linhas sem saldo.
    //
    // NÃO exigir `pedidosComEstoque` aqui: a chamada agora passa `undefined`
    // para este filtro (ele não usa mapa de pedido). Exigir o mapa deixava a
    // tabela VAZIA — foi o que aconteceu na 0.0.843.
    if (normalizaStatusLinha(item) === 'fechada') return false
    return !item.tem_estoque_1_30
  }
  return true
}

/**
 * Mapa dos pedidos que entram no botão "Com Estoque" (pedido do Silvio,
 * 11/12/2026): pedidos em que TODAS as linhas ABERTAS têm saldo no depósito 01
 * ou no 30. Basta uma linha aberta sem saldo nos dois para o pedido ficar de
 * fora — é a diferença dele em relação ao filtro Aberta, que lista qualquer
 * linha aberta com ou sem estoque.
 *
 * Usa `tem_estoque_1_30`, derivado no backend a partir da estoque_sap (OITW),
 * e NÃO `em_estoque`, que é o saldo do depósito DA LINHA do pedido.
 */
const montaMapaPedidosComEstoque = (items: PedidoAberto[]): Set<string> => {
  const abertasPorPedido = new Map<string, boolean[]>()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const ped = String(item.numero_pedido || '').trim()
    if (!ped) continue
    if (normalizaStatusLinha(item) !== 'aberta') continue
    const tem = Boolean(item.tem_estoque_1_30)
    const atual = abertasPorPedido.get(ped)
    if (atual) atual.push(tem)
    else abertasPorPedido.set(ped, [tem])
  }
  const comEstoque = new Set<string>()
  abertasPorPedido.forEach((flags, ped) => {
    // Pedido sem nenhuma linha aberta não pertence a este filtro.
    if (flags.length > 0 && flags.every(Boolean)) comEstoque.add(ped)
  })
  return comEstoque
}

interface TipoClienteGroup {
  key: string
  tipo_cliente: string
  totalPedidos: number
  totalLinhas: number
  totalClientes: number
  totalQtdAberto: number
  totalQtdSolicitada: number
  totalValorEmAberto: number
  totalValorLiquido: number
  items: PedidoAberto[]
}

/** Agrupamento por Depósito da linha do pedido (pedido do Silvio, 09/12/2026).
 *  Usa o campo `deposito` da própria linha — a escolha dele foi explícita:
 *  "Agrupar pelo depósito da linha do pedido, mesmo com quase tudo em 01".
 *  A distribuição real hoje é 913 linhas em '01' e 6 em '90'.
 *  Não confundir com o FILTRO "Depósito do Item", que lê a estoque_sap e
 *  responde onde o item tem saldo — são perguntas diferentes. */
interface DepositoGrupo {
  key: string
  deposito: string
  /** true no grupo do 30 quando ele também reúne itens que estão em OUTROS
   *  depósitos mas têm saldo no 30 (pedido do Silvio, 09/12/2026). Nesse
   *  grupo a linha pode se repetir, então o cabeçalho avisa. */
  incluiOutros?: boolean
  totalPedidos: number
  totalLinhas: number
  totalClientes: number
  totalQtdAberto: number
  totalQtdSolicitada: number
  totalValorEmAberto: number
  totalValorLiquido: number
  items: PedidoAberto[]
}

interface CanalFaturamentoGroup {
  key: string
  canal_faturamento: string
  totalPedidos: number
  totalLinhas: number
  totalClientes: number
  totalQtdAberto: number
  totalQtdSolicitada: number
  totalValorEmAberto: number
  totalValorLiquido: number
  items: PedidoAberto[]
}

interface ClientGroup {
  key: string
  codigo_cliente: string
  nome_cliente: string
  nome_canal: string
  deploy: string
  inside: string
  totalPedidos: number
  totalLinhas: number
  totalQtdAberto: number
  totalQtdSolicitada: number
  totalValorEmAberto: number
  totalValorLiquido: number
  items: PedidoAberto[]
}

interface CanalGroup {
  key: string
  nome_canal: string
  deploy: string
  totalPedidos: number
  totalLinhas: number
  totalClientes: number
  totalQtdAberto: number
  totalQtdSolicitada: number
  totalValorEmAberto: number
  totalValorLiquido: number
  items: PedidoAberto[]
}

interface PedidoGroup {
  key: string
  numero_pedido: string
  data_pedido: string
  nome_canal: string
  deploy: string
  nome_cliente: string
  codigo_cliente: string
  totalLinhas: number
  totalQtdAberto: number
  totalQtdSolicitada: number
  totalValorEmAberto: number
  totalValorLiquido: number
  items: PedidoAberto[]
}

export default function PedidosAbertos() {
  const [paginatedPedidos, setPaginatedPedidos] = useState<PedidoAberto[]>([])
  const [allFilteredPedidos, setAllFilteredPedidos] = useState<PedidoAberto[]>([])
  const [dashboardPedidos, setDashboardPedidos] = useState<PedidoAberto[]>([])
  const [totalItems, setTotalItems] = useState(0)
  const [totalValor, setTotalValor] = useState(0)
  const [totalQtd, setTotalQtd] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [page, setPage] = useState(1)
  const [searchTerm, setSearchTerm] = useState('')
  // Visualização padrão ao abrir: agrupado por cliente (pedido do usuário).
  // Não persiste em sessionStorage — toda abertura da página começa no padrão.
  const [viewMode, setViewMode] = useState<ViewMode>('cliente')
  const [expandedClients, setExpandedClients] = useState<Set<string>>(new Set())
  // Sub-grupos de status da linha dentro do cliente (cascata no filtro 'Parcial')
  const [expandedStatusLinha, setExpandedStatusLinha] = useState<Set<string>>(new Set())
  const [expandedCanais, setExpandedCanais] = useState<Set<string>>(new Set())
  const [expandedFaturamentos, setExpandedFaturamentos] = useState<Set<string>>(new Set())
  const [expandedPedidos, setExpandedPedidos] = useState<Set<string>>(new Set())
  const [expandedDepositos, setExpandedDepositos] = useState<Set<string>>(new Set())
  // Status padrão ao abrir: 'Aberta' (pedido do usuário). Sem persistência —
  // toda abertura da página começa com o filtro padrão.
  const [statusLinhaFilter, setStatusLinhaFilter] = useState<StatusLinhaFilter>('Aberta')
  const [expandedTiposCliente, setExpandedTiposCliente] = useState<Set<string>>(() => {
    try {
      const raw = sessionStorage.getItem('pedidos_abertos_expanded_tipos')
      if (raw) {
        const arr = JSON.parse(raw)
        if (Array.isArray(arr)) return new Set(arr)
      }
    } catch {
      // ignora
    }
    return new Set<string>()
  })
  const [sortState, setSortState] = useState<{ field: SortField | null; dir: SortDir }>(() => {
    try {
      const raw = sessionStorage.getItem('pedidos_abertos_sort')
      if (raw) {
        const parsed = JSON.parse(raw) as { field?: SortField | null; dir?: SortDir }
        if (parsed && (parsed.dir === 'asc' || parsed.dir === 'desc')) {
          return {
            field: parsed.field || null,
            dir: parsed.dir,
          }
        }
      }
    } catch {
      // ignora
    }
    return { field: null, dir: 'asc' }
  })

  // Salva no sessionStorage sempre que o estado de ordenação mudar
  useEffect(() => {
    try {
      sessionStorage.setItem('pedidos_abertos_sort', JSON.stringify(sortState))
    } catch {
      // ignora
    }
  }, [sortState])

  const sort = useMemo(
    () => ({
      field: sortState.field,
      dir: sortState.dir,
      toggle: (next: SortField) => {
        setSortState((prev) => {
          if (prev.field !== next) return { field: next, dir: 'asc' }
          if (prev.dir === 'asc') return { field: next, dir: 'desc' }
          return { field: null, dir: 'asc' }
        })
      },
      reset: () => setSortState({ field: null, dir: 'asc' }),
    }),
    [sortState],
  )
  const { toast } = useToast()

  const [filters, setFilters] = useState<PedidosAbertosFilters>(() => {
    // Grupo do Item tem persistência própria em sessionStorage
    // (helpers PedidosAbertosFiltrosLocal); [] = todos os grupos.
    // Obs.: o antigo filtro "Tipo de Item" (categoria) foi removido — Grupo do
    // Item (src/lib/grupo-categoria.ts) cumpre a mesma função.
    let grupoItemSalvo: string[] = []
    let depositoSalvo: string[] = []
    try {
      const local = loadPedidosAbertosFiltrosFromSession()
      grupoItemSalvo = local.grupoItem || []
      depositoSalvo = local.deposito || []
    } catch {
      grupoItemSalvo = []
      depositoSalvo = []
    }
    try {
      const raw = sessionStorage.getItem('paineis_vendas_filters')
      if (raw) {
        const parsed = JSON.parse(raw) as {
          tipoCliente?: unknown
          statusCadastro?: unknown
          tipoPn?: unknown
        }
        const savedTipoCliente = Array.isArray(parsed?.tipoCliente)
          ? parsed.tipoCliente.map(String).filter(Boolean)
          : []
        const savedStatusCadastro = Array.isArray(parsed?.statusCadastro)
          ? parsed.statusCadastro.map(String).filter(Boolean)
          : []
        const savedTipoPn = Array.isArray(parsed?.tipoPn)
          ? parsed.tipoPn.map(String).filter(Boolean)
          : []
        return {
          ...EMPTY_PEDIDOS_ABERTOS_FILTERS,
          tipoCliente: savedTipoCliente,
          statusCadastro: savedStatusCadastro,
          tipoPn: savedTipoPn,
          grupoItem: grupoItemSalvo,
          deposito: depositoSalvo,
        }
      }
    } catch {
      // ignora
    }
    return {
      ...EMPTY_PEDIDOS_ABERTOS_FILTERS,
      grupoItem: grupoItemSalvo,
      deposito: depositoSalvo,
    }
  })

  const [tipoClienteOptions, setTipoClienteOptions] = useState<string[]>([])
  const [statusCadastroOptions, setStatusCadastroOptions] = useState<string[]>([])
  const [tipoPnOptions, setTipoPnOptions] = useState<string[]>([])
  const [loadingTipoClienteOptions, setLoadingTipoClienteOptions] = useState(false)
  const [tiposClienteMap, setTiposClienteMap] = useState<Record<string, TipoClienteInfo>>({})

  const [kpis, setKpis] = useState<PedidosAbertosKpis>({
    valorTotalAberto: 0,
    pedidosDistintos: 0,
    itensPendentes: 0,
    clientesDistintos: 0,
  })

  const [filterOptions, setFilterOptions] = useState<{
    canais?: CanalOption[]
    canaisClientes?: CanalClienteOption[]
    inside?: string[]
    tipoCliente?: string[]
    statusCadastro?: string[]
    tipoPn?: string[]
    grupoItem?: string[]
    deposito?: string[]
  }>({
    canais: [],
    canaisClientes: [],
    inside: [],
    tipoCliente: [],
    statusCadastro: [],
    tipoPn: [],
    grupoItem: [],
    deposito: [],
  })

  const [statsLoading, setStatsLoading] = useState(false)

  // Data/hora da última coleta de Pedidos em Aberto (vem de /stats/counts).
  // Exibida junto ao resumo do recorte para o usuário saber a idade do dado.
  const [ultimaAtualizacaoPedidos, setUltimaAtualizacaoPedidos] = useState<string | null>(null)

  // Resolução resiliente dos campos de Tipo de Cliente a partir do código do cliente e mapa em memória
  const resolveClienteInfo = useCallback(
    (item: {
      codigo_cliente?: string
      tipo_cliente?: string
      status_cadastro?: string
      tipo_pn?: string
    }) => {
      const cod = (item.codigo_cliente || '').trim().toUpperCase()
      const mapped = cod ? tiposClienteMap[cod] : undefined

      const directTipo = item.tipo_cliente?.trim()
      const directStatus = item.status_cadastro?.trim()
      const directTipoPn = item.tipo_pn?.trim()

      const tipo_cliente = directTipo || mapped?.tipo_cliente?.trim() || ''
      const status_cadastro = directStatus || mapped?.status_cadastro?.trim() || ''
      const tipo_pn = directTipoPn || mapped?.tipo_pn?.trim() || ''

      return { tipo_cliente, status_cadastro, tipo_pn }
    },
    [tiposClienteMap],
  )

  /**
   * Função de comparação robusta para todas as colunas de Pedidos em Aberto.
   * - Datas: cronologicamente por 'data_pedido' (ISO AAAA-MM-DD)
   * - Números: qtd_aberto, preco_apos_desconto (fallback preco_unitario), valor_em_aberto, em_estoque (Number(x)||0)
   * - Textos: nome_canal, codigo_vendedor, nome_vendedor, nome_cliente, status_cadastro, tipo_pn, status_linha, codigo_item, numero_pedido (localeCompare pt-BR)
   * - tipo_cliente: obtido via resolveClienteInfo(item).tipo_cliente (localeCompare pt-BR)
   * - Desempate estável sempre por: data_pedido asc + numero_pedido asc
   */
  const comparePedidos = useCallback(
    (
      a: PedidoAberto,
      b: PedidoAberto,
      field: SortField | null = sort.field,
      dir: SortDir = sort.dir,
    ): number => {
      // Comparador primário quando há campo ativo
      if (field) {
        let cmp = 0
        switch (field) {
          case 'data_pedido': {
            const dataA = (a.data_pedido || '').trim()
            const dataB = (b.data_pedido || '').trim()
            cmp = dataA.localeCompare(dataB)
            break
          }
          case 'codigo_vendedor': {
            const strA = String(a.codigo_vendedor || '').trim()
            const strB = String(b.codigo_vendedor || '').trim()
            cmp = strA.localeCompare(strB, 'pt-BR', { numeric: true, sensitivity: 'base' })
            break
          }
          case 'nome_vendedor': {
            const strA = (a.nome_vendedor || '').trim()
            const strB = (b.nome_vendedor || '').trim()
            cmp = strA.localeCompare(strB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'qtd_aberto': {
            const numA = Number(a.qtd_aberto) || 0
            const numB = Number(b.qtd_aberto) || 0
            cmp = numA - numB
            break
          }
          case 'preco_apos_desconto': {
            const numA = Number(a.preco_apos_desconto) || Number(a.preco_unitario) || 0
            const numB = Number(b.preco_apos_desconto) || Number(b.preco_unitario) || 0
            cmp = numA - numB
            break
          }
          case 'valor_em_aberto': {
            const numA = Number(a.valor_em_aberto) || 0
            const numB = Number(b.valor_em_aberto) || 0
            cmp = numA - numB
            break
          }
          case 'em_estoque': {
            const numA = Number(a.em_estoque) || 0
            const numB = Number(b.em_estoque) || 0
            cmp = numA - numB
            break
          }
          case 'tipo_cliente': {
            const tcA = resolveClienteInfo(a).tipo_cliente
            const tcB = resolveClienteInfo(b).tipo_cliente
            cmp = tcA.localeCompare(tcB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'status_cadastro': {
            const scA = resolveClienteInfo(a).status_cadastro
            const scB = resolveClienteInfo(b).status_cadastro
            cmp = scA.localeCompare(scB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'tipo_pn': {
            const tpnA = resolveClienteInfo(a).tipo_pn
            const tpnB = resolveClienteInfo(b).tipo_pn
            cmp = tpnA.localeCompare(tpnB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'nome_canal': {
            const strA = (a.nome_canal || '').trim()
            const strB = (b.nome_canal || '').trim()
            cmp = strA.localeCompare(strB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'nome_cliente': {
            const strA = (a.nome_cliente || '').trim()
            const strB = (b.nome_cliente || '').trim()
            cmp = strA.localeCompare(strB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'status_linha': {
            const strA = (a.status_linha || '').trim()
            const strB = (b.status_linha || '').trim()
            cmp = strA.localeCompare(strB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'codigo_item': {
            const strA = (a.codigo_item || '').trim()
            const strB = (b.codigo_item || '').trim()
            cmp = strA.localeCompare(strB, 'pt-BR', { sensitivity: 'base' })
            break
          }
          case 'numero_pedido': {
            const strA = String(a.numero_pedido || '').trim()
            const strB = String(b.numero_pedido || '').trim()
            cmp = strA.localeCompare(strB, 'pt-BR', { numeric: true, sensitivity: 'base' })
            break
          }
          default: {
            cmp = 0
          }
        }

        if (cmp !== 0) {
          return dir === 'desc' ? -cmp : cmp
        }
      }

      // Desempate estável sempre por: data_pedido asc + numero_pedido asc
      const tieData = (a.data_pedido || '').trim().localeCompare((b.data_pedido || '').trim())
      if (tieData !== 0) return tieData

      const tieNum = String(a.numero_pedido || '')
        .trim()
        .localeCompare(String(b.numero_pedido || '').trim(), 'pt-BR', {
          numeric: true,
          sensitivity: 'base',
        })
      if (tieNum !== 0) return tieNum

      // Desempate complementar por linha do pedido
      return (Number(a.linha) || 0) - (Number(b.linha) || 0)
    },
    [resolveClienteInfo, sort.field, sort.dir],
  )

  // Ordenação dos GRUPOS pela coluna ativa (Silvio, 09/12/2026).
  //
  // O DEFEITO: só o agrupamento por Cliente respeitava o clique no cabeçalho.
  // Em Canal, Tipo de Cliente, Depósito, Pedido e Canal de Faturamento a ordem
  // era fixa (alfabética ou numérica), então clicar em 'Valor em Aberto' não
  // mudava nada — que foi exatamente o que ele relatou.
  //
  // Como funciona: colunas de VALOR/QTDE ordenam pelo TOTAL do grupo (é o
  // número que a linha consolidada mostra, então é ele que tem de mudar de
  // lugar). As demais colunas usam o item de maior valor do grupo como
  // amostra e delegam ao comparePedidos, que já conhece cada campo.
  const comparaGruposPorColuna = useCallback(
    (
      a: { items: PedidoAberto[]; totalValorEmAberto: number; totalQtdAberto: number },
      b: { items: PedidoAberto[]; totalValorEmAberto: number; totalQtdAberto: number },
    ): number => {
      if (!sort.field) return 0
      const dir = sort.dir === 'desc' ? -1 : 1
      if (sort.field === 'valor_em_aberto') {
        return (a.totalValorEmAberto - b.totalValorEmAberto) * dir
      }
      if (sort.field === 'qtd_aberto') {
        return (a.totalQtdAberto - b.totalQtdAberto) * dir
      }
      if (a.items.length === 0 || b.items.length === 0) return 0
      const maior = (g: { items: PedidoAberto[] }) =>
        g.items.reduce((m, it) =>
          (Number(it.valor_em_aberto) || 0) > (Number(m.valor_em_aberto) || 0) ? it : m,
        )
      return comparePedidos(maior(a), maior(b), sort.field, sort.dir)
    },
    [comparePedidos, sort.field, sort.dir],
  )

  const renderTipoClienteBadge = (tipo?: string) => {
    if (!tipo) {
      return <span className="text-slate-400 text-xs">-</span>
    }
    return (
      <Badge
        variant="outline"
        className="text-[10px] font-semibold bg-purple-50 text-purple-700 border-purple-200 px-2 py-0.5 whitespace-nowrap"
        title={tipo}
      >
        {tipo}
      </Badge>
    )
  }

  const renderStatusCadastroCell = (status?: string) => {
    if (!status) {
      return <span className="text-slate-400 text-xs">-</span>
    }
    return (
      <Badge
        variant="outline"
        className="text-[10px] font-medium bg-slate-50 text-slate-700 border-slate-200 whitespace-nowrap"
        title={status}
      >
        {status}
      </Badge>
    )
  }

  const renderTipoPnCell = (tipoPn?: string) => {
    if (!tipoPn) {
      return <span className="text-slate-400 text-xs">-</span>
    }
    return (
      <span className="text-slate-700 text-xs font-medium whitespace-nowrap" title={tipoPn}>
        {tipoPn}
      </span>
    )
  }

  // Cabeçalhos de Item, Qtde, Preço e Valor em Aberto (mesma marcação da ordem padrão),
  // reutilizados para reposicionar essas colunas logo APÓS a coluna Data no modo "Tipo de Cliente"
  const renderThColunaMovida = (
    field: 'codigo_item' | 'qtd_aberto' | 'preco_apos_desconto' | 'valor_em_aberto',
  ) => {
    const config = {
      codigo_item: {
        label: 'Item',
        title: 'Ordenar por Item / Descrição',
        align: '',
        justify: '',
      },
      qtd_aberto: {
        label: 'Qtde',
        title: 'Ordenar por Quantidade em Aberto',
        align: 'text-center',
        justify: 'justify-center',
      },
      preco_apos_desconto: {
        label: 'Preço',
        title: 'Ordenar por Preço Líquido',
        align: 'text-right',
        justify: 'justify-end',
      },
      valor_em_aberto: {
        label: 'Valor em Aberto',
        title: 'Ordenar por Valor em Aberto',
        align: 'text-right',
        justify: 'justify-end',
      },
    }[field]
    return (
      <th
        className={`p-3 ${config.align} cursor-pointer hover:bg-slate-200/70 transition-colors sticky top-0 bg-slate-100 whitespace-nowrap select-none`}
        onClick={() => handleSort(field)}
        title={config.title}
      >
        <div className={`flex items-center ${config.justify} gap-1`}>
          <span>{config.label}</span>
          {sort.field === field ? (
            sort.dir === 'asc' ? (
              <ArrowUp className="w-3 h-3 text-[#0B6E99]" />
            ) : (
              <ArrowDown className="w-3 h-3 text-[#0B6E99]" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 text-slate-400 opacity-60" />
          )}
        </div>
      </th>
    )
  }

  // Cabeçalho simples reutilizável: o relatório por Tipo de Cliente tem ordem de
  // colunas própria (Cliente e Valor em Aberto primeiro, sem Vendedor).
  const renderThHeader = (label: string, field: SortField, align = '', center = false) => (
    <th
      className={`p-3 ${align} cursor-pointer hover:bg-slate-200/70 transition-colors sticky top-0 bg-slate-100 whitespace-nowrap select-none`}
      onClick={() => handleSort(field)}
      title={`Ordenar por ${label}`}
    >
      <div
        className={`flex items-center ${
          center ? 'justify-center' : align === 'text-right' ? 'justify-end' : ''
        } gap-1`}
      >
        <span>{label}</span>
        {sort.field === field ? (
          sort.dir === 'asc' ? (
            <ArrowUp className="w-3 h-3 text-[#0B6E99]" />
          ) : (
            <ArrowDown className="w-3 h-3 text-[#0B6E99]" />
          )
        ) : (
          <ArrowUpDown className="w-3 h-3 text-slate-400 opacity-60" />
        )}
      </div>
    </th>
  )

  // Carrega opções e mapa de Tipos de Cliente (mesmo padrão de Visão Geral / Visão Canais / Canais)
  const loadTiposClienteData = async () => {
    try {
      setLoadingTipoClienteOptions(true)
      const [opts, map] = await Promise.all([fetchTiposClienteOptions(), fetchTiposClienteMap()])
      if (Array.isArray(opts) && opts.length > 0) {
        setTipoClienteOptions(opts)
      }
      if (map && Object.keys(map).length > 0) {
        setTiposClienteMap(map)
        // Extrai também opções de status_cadastro e tipo_pn a partir do mapa em memória se disponíveis
        const scSet = new Set<string>()
        const tpnSet = new Set<string>()
        Object.values(map).forEach((info) => {
          if (info.status_cadastro?.trim()) scSet.add(info.status_cadastro.trim())
          if (info.tipo_pn?.trim()) tpnSet.add(info.tipo_pn.trim())
        })
        if (scSet.size > 0) {
          setStatusCadastroOptions(Array.from(scSet).sort())
        }
        if (tpnSet.size > 0) {
          setTipoPnOptions(Array.from(tpnSet).sort())
        }
      }
    } catch (err) {
      console.warn('Erro ao carregar tipos de cliente em Pedidos em Aberto:', err)
    } finally {
      setLoadingTipoClienteOptions(false)
    }
  }

  useEffect(() => {
    loadTiposClienteData()
  }, [])

  // Busca o carimbo da última coleta de Pedidos em Aberto (independente dos filtros).
  useEffect(() => {
    let cancelado = false
    const carregarUltimaAtualizacao = async () => {
      try {
        const resumo = await getCountsSummary()
        if (!cancelado) {
          setUltimaAtualizacaoPedidos(resumo.ultimaCargaPedidosAbertos || null)
        }
      } catch (err) {
        console.warn('Erro ao carregar data da última atualização de Pedidos em Aberto:', err)
      }
    }
    void carregarUltimaAtualizacao()
    return () => {
      cancelado = true
    }
  }, [])

  // Carrega opções de canais e KPIs de pedidos abertos
  const loadStats = async (activeFilters = filters) => {
    try {
      setLoadingTipoClienteOptions(true)
      setStatsLoading(true)
      let statsPedidos: Awaited<ReturnType<typeof fetchPedidosAbertosStats>>
      try {
        statsPedidos = await fetchPedidosAbertosStats(
          activeFilters as unknown as Record<string, unknown>,
        )
      } catch (backendErr: unknown) {
        const status = (backendErr as { status?: number })?.status
        if (
          status === 400 &&
          ((activeFilters.tipoCliente && activeFilters.tipoCliente.length > 0) ||
            (activeFilters.statusCadastro && activeFilters.statusCadastro.length > 0) ||
            (activeFilters.tipoPn && activeFilters.tipoPn.length > 0))
        ) {
          const {
            tipoCliente: _tc,
            statusCadastro: _sc,
            tipoPn: _tpn,
            ...filtersWithoutCadastro
          } = activeFilters
          statsPedidos = await fetchPedidosAbertosStats(
            filtersWithoutCadastro as unknown as Record<string, unknown>,
          )
        } else {
          throw backendErr
        }
      }

      const hasCustomCadastroFilters = Boolean(
        (activeFilters.tipoCliente && activeFilters.tipoCliente.length > 0) ||
        (activeFilters.statusCadastro && activeFilters.statusCadastro.length > 0) ||
        (activeFilters.tipoPn && activeFilters.tipoPn.length > 0) ||
        statusLinhaFilter !== 'todos',
      )

      // Só sobrescreve os KPIs agregados se nenhum filtro customizado ou de status da linha estiver ativo
      if (statsPedidos?.kpis && !hasCustomCadastroFilters) {
        setKpis(statsPedidos.kpis)
      }

      if (statsPedidos?.filterOptions) {
        setFilterOptions((prev) => ({
          ...prev,
          canais: statsPedidos.filterOptions.canais || [],
          canaisClientes: statsPedidos.filterOptions.canaisClientes || [],
          inside: statsPedidos.filterOptions.inside || [],
          tipoCliente:
            statsPedidos.filterOptions.tipoCliente &&
            statsPedidos.filterOptions.tipoCliente.length > 0
              ? statsPedidos.filterOptions.tipoCliente
              : prev.tipoCliente,
          statusCadastro:
            statsPedidos.filterOptions.statusCadastro &&
            statsPedidos.filterOptions.statusCadastro.length > 0
              ? statsPedidos.filterOptions.statusCadastro
              : prev.statusCadastro,
          tipoPn:
            statsPedidos.filterOptions.tipoPn && statsPedidos.filterOptions.tipoPn.length > 0
              ? statsPedidos.filterOptions.tipoPn
              : prev.tipoPn,
          grupoItem:
            statsPedidos.filterOptions.grupoItem && statsPedidos.filterOptions.grupoItem.length > 0
              ? statsPedidos.filterOptions.grupoItem
              : prev.grupoItem,
          // Depósitos com saldo na estoque_sap; a opção só é oferecida se
          // veio do backend (nunca sobrescreve com lista vazia).
          deposito:
            statsPedidos.filterOptions.deposito && statsPedidos.filterOptions.deposito.length > 0
              ? statsPedidos.filterOptions.deposito
              : prev.deposito,
        }))
        if (
          Array.isArray(statsPedidos.filterOptions.tipoCliente) &&
          statsPedidos.filterOptions.tipoCliente.length > 0
        ) {
          setTipoClienteOptions((prev) =>
            prev.length > 0 ? prev : statsPedidos.filterOptions.tipoCliente!,
          )
        }
        if (
          Array.isArray(statsPedidos.filterOptions.statusCadastro) &&
          statsPedidos.filterOptions.statusCadastro.length > 0
        ) {
          setStatusCadastroOptions((prev) =>
            prev.length > 0 ? prev : statsPedidos.filterOptions.statusCadastro!,
          )
        }
        if (
          Array.isArray(statsPedidos.filterOptions.tipoPn) &&
          statsPedidos.filterOptions.tipoPn.length > 0
        ) {
          setTipoPnOptions((prev) => (prev.length > 0 ? prev : statsPedidos.filterOptions.tipoPn!))
        }
      }
    } catch (err: unknown) {
      // Requisição cancelada (navegação entre telas) não é falha: não alarma o usuário.
      if (isAbortLikeError(err)) return
      console.error('Erro ao carregar estatísticas de pedidos abertos:', err)
      const msg =
        err instanceof Error
          ? err.message
          : 'Não foi possível carregar as estatísticas dos pedidos.'
      const isTimeout =
        msg.toLowerCase().includes('tempo limite') ||
        msg.toLowerCase().includes('demorou') ||
        msg.toLowerCase().includes('timeout') ||
        msg.includes('504')
      // NUNCA deixa os KPIs ficarem zerados em silêncio: toda falha de stats
      // avisa o usuário (zeros sem aviso parecem carteira zerada).
      toast({
        variant: 'destructive',
        title: isTimeout
          ? 'A consulta demorou mais que o esperado'
          : 'Erro ao carregar os totais de Pedidos em Aberto',
        description: isTimeout
          ? 'A consulta demorou mais que o esperado devido ao volume de registros. Tente filtrar por um ano específico ou refinar os filtros selecionados.'
          : 'Os cards de totais podem estar desatualizados. ' +
            msg +
            ' Use "Atualizar" para revalidar.',
      })
    } finally {
      setStatsLoading(false)
      setLoadingTipoClienteOptions(false)
    }
  }

  // Carrega a lista paginada ou completa para agrupamento de pedidos em aberto
  const loadData = async (
    activeFilters = filters,
    targetPage = page,
    sortField = sort.field,
    sortDir = sort.dir,
    search = searchTerm,
    currentViewMode = viewMode,
    activeMap = tiposClienteMap,
    activeStatusLinha = statusLinhaFilter,
  ) => {
    setLoading(true)
    try {
      // Sempre carregamos a base completa do recorte (até 2000 registros) para alimentar
      // com precisão o Dashboard e os agrupamentos por Canal / Cliente / Faturamento / Tipo de Cliente
      let res: Awaited<ReturnType<typeof fetchPedidosAbertosList>>
      let usedMemoryFallback = false

      try {
        res = await fetchPedidosAbertosList({
          page: 1,
          perPage: 2000,
          sortField: sortField || 'data_pedido',
          sortDirection: sortDir || 'asc',
          search: search.trim() || undefined,
          filters: activeFilters as unknown as Record<string, unknown>,
        })
      } catch (backendErr: unknown) {
        const status = (backendErr as { status?: number })?.status
        // Se der erro 400 (ex: coluna não existe no backend), tenta sem os filtros de cadastro e aplica em memória
        const hasCadastro = Boolean(
          (activeFilters.tipoCliente && activeFilters.tipoCliente.length > 0) ||
          (activeFilters.statusCadastro && activeFilters.statusCadastro.length > 0) ||
          (activeFilters.tipoPn && activeFilters.tipoPn.length > 0),
        )
        if (status === 400 && hasCadastro) {
          const {
            tipoCliente: _tc,
            statusCadastro: _sc,
            tipoPn: _tpn,
            ...filtersWithoutCadastro
          } = activeFilters
          res = await fetchPedidosAbertosList({
            page: 1,
            perPage: 2000,
            sortField: sortField || 'data_pedido',
            sortDirection: sortDir || 'asc',
            search: search.trim() || undefined,
            filters: filtersWithoutCadastro as unknown as Record<string, unknown>,
          })
          usedMemoryFallback = true
        } else {
          throw backendErr
        }
      }

      let items = res.items || []

      // Garante mapa de tipos_cliente em memória se houver filtros de cadastro ativos
      const hasTipoClienteFilter = Boolean(
        activeFilters.tipoCliente && activeFilters.tipoCliente.length > 0,
      )
      const hasStatusCadastroFilter = Boolean(
        activeFilters.statusCadastro && activeFilters.statusCadastro.length > 0,
      )
      const hasTipoPnFilter = Boolean(activeFilters.tipoPn && activeFilters.tipoPn.length > 0)

      let currentMap = activeMap
      if (
        (hasTipoClienteFilter || hasStatusCadastroFilter || hasTipoPnFilter) &&
        Object.keys(currentMap).length === 0
      ) {
        try {
          currentMap = await fetchTiposClienteMap()
          setTiposClienteMap(currentMap)
        } catch {
          // mantém fallback
        }
      }

      // Base para o mapa de pedidos parciais: precisa ser o recorte ANTES dos filtros de
      // cadastro — o conceito e do PEDIDO (tem linha aberta e linha fechada), nao das linhas
      // que sobraram de um filtro.
      const baseParaParciais = items

      // Aplica recorte em memória resiliente para Tipo de Cliente, Status do Cadastro e Tipo de PN
      if (hasTipoClienteFilter || hasStatusCadastroFilter || hasTipoPnFilter) {
        const tcSet = hasTipoClienteFilter ? new Set(activeFilters.tipoCliente) : null
        const scSet = hasStatusCadastroFilter ? new Set(activeFilters.statusCadastro) : null
        const tpnSet = hasTipoPnFilter ? new Set(activeFilters.tipoPn) : null

        items = items.filter((item) => {
          const cod = (item.codigo_cliente || '').trim().toUpperCase()
          const mapped = cod ? currentMap[cod] : undefined

          if (tcSet) {
            const direct = (item as unknown as { tipo_cliente?: string }).tipo_cliente?.trim()
            const resolved = direct || mapped?.tipo_cliente?.trim() || ''
            if (!resolved || !tcSet.has(resolved)) return false
          }

          if (scSet) {
            const direct = (item as unknown as { status_cadastro?: string }).status_cadastro?.trim()
            const resolved = direct || mapped?.status_cadastro?.trim() || ''
            if (!resolved || !scSet.has(resolved)) return false
          }

          if (tpnSet) {
            const direct = (item as unknown as { tipo_pn?: string }).tipo_pn?.trim()
            const resolved = direct || mapped?.tipo_pn?.trim() || ''
            if (!resolved || !tpnSet.has(resolved)) return false
          }

          return true
        })
      }

      // Aplica o filtro de Status da Linha (padrão 'Aberta' para visualizar o que tem aberto para faturar)
      // 'Parcial' depende do pedido inteiro: monta o mapa ANTES de filtrar, com a lista completa do recorte.
      if (activeStatusLinha !== 'todos') {
        const parciais =
          activeStatusLinha === 'Parcial'
            ? montaMapaPedidosParciais(baseParaParciais, currentMap)
            : undefined
        const comEstoque =
          activeStatusLinha === 'ComEstoque'
            ? montaMapaPedidosComEstoque(baseParaParciais)
            : undefined
        items = items.filter((item) =>
          matchesStatusLinha(item, activeStatusLinha, parciais, comEstoque),
        )
      }

      // Ordenação aplicada usando a função de comparação robusta
      items.sort((a, b) => comparePedidos(a, b, sortField, sortDir))

      setDashboardPedidos(items)
      const hasDepositoFilter = Boolean(activeFilters.deposito && activeFilters.deposito.length > 0)
      const isCustomCadastroActive =
        hasTipoClienteFilter ||
        hasStatusCadastroFilter ||
        hasTipoPnFilter ||
        hasDepositoFilter ||
        activeStatusLinha !== 'todos'

      const computedTotalItems =
        usedMemoryFallback || isCustomCadastroActive ? items.length : res.totalItems || items.length
      setTotalItems(computedTotalItems)
      setTotalPages(Math.max(1, Math.ceil(computedTotalItems / PAGE_SIZE)))

      const computedTotalValor =
        usedMemoryFallback || isCustomCadastroActive
          ? items.reduce((acc, cur) => acc + (Number(cur.valor_em_aberto) || 0), 0)
          : res.totalValor || 0
      const computedTotalQtd =
        usedMemoryFallback || isCustomCadastroActive
          ? items.reduce((acc, cur) => acc + (Number(cur.qtd_aberto) || 0), 0)
          : res.totalQtd || 0
      setTotalValor(computedTotalValor)
      setTotalQtd(computedTotalQtd)

      // Atualiza também os KPIs com base no recorte filtrado
      if (isCustomCadastroActive) {
        const distinctOrders = new Set(items.map((i) => i.numero_pedido).filter(Boolean))
        const distinctClients = new Set(
          items.map((i) => (i.codigo_cliente || i.nome_cliente || '').trim()).filter(Boolean),
        )
        setKpis({
          valorTotalAberto: computedTotalValor,
          pedidosDistintos: distinctOrders.size || (items.length > 0 ? 1 : 0),
          itensPendentes: items.length,
          clientesDistintos: distinctClients.size || (items.length > 0 ? 1 : 0),
        })
      }

      const isGrouped = currentViewMode !== 'none' && currentViewMode !== 'detalhado'
      if (isGrouped) {
        setAllFilteredPedidos(items)
        setPaginatedPedidos(items.slice((targetPage - 1) * PAGE_SIZE, targetPage * PAGE_SIZE))
      } else {
        setAllFilteredPedidos([])
        setPaginatedPedidos(items.slice((targetPage - 1) * PAGE_SIZE, targetPage * PAGE_SIZE))
      }
      return true
    } catch (err: unknown) {
      // Requisição cancelada (navegação entre telas) não é falha.
      if (isAbortLikeError(err)) return false
      console.error('Erro ao listar pedidos em aberto:', err)
      const msg =
        err instanceof Error ? err.message : 'Não foi possível carregar os pedidos em aberto.'
      const isTimeout =
        msg.toLowerCase().includes('tempo limite') ||
        msg.toLowerCase().includes('demorou') ||
        msg.toLowerCase().includes('timeout') ||
        msg.includes('504')
      toast({
        variant: 'destructive',
        title: isTimeout
          ? 'A consulta demorou mais que o esperado'
          : 'Erro ao carregar pedidos em aberto',
        description: isTimeout
          ? 'A consulta demorou mais que o esperado devido ao volume de registros. Tente filtrar por um ano específico ou refinar os filtros selecionados.'
          : msg,
      })
      return false
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    logAudit('pedidos_abertos_view', 'Acesso ao módulo Pedidos em Aberto (SAP)')
  }, [])

  // Carregamento em paralelo: listagem, KPIs/estatísticas e tipos de cliente
  // (a listagem é a resposta mais pesada; nada espera em cascata por ela).
  useEffect(() => {
    const runStaggeredLoad = async () => {
      // Listagem, KPIs/estatísticas e tipos de cliente em PARALELO
      // (antes: sequencial em cascata — a listagem esperava a anterior).
      const listPromise = loadData(
        filters,
        page,
        sort.field,
        sort.dir,
        searchTerm,
        viewMode,
        tiposClienteMap,
        statusLinhaFilter,
      )
      const statsPromise = loadStats(filters)
      await Promise.allSettled([listPromise, statsPromise])
    }

    runStaggeredLoad()
  }, [page, filters, sort.field, sort.dir, viewMode, statusLinhaFilter])

  // Atualiza os filtros e persiste a seleção de tipoCliente, statusCadastro e tipoPn no sessionStorage compartilhado
  const handleFiltersChange = (newFilters: PedidosAbertosFilters) => {
    setFilters(newFilters)
    try {
      const raw = sessionStorage.getItem('paineis_vendas_filters')
      const current = raw ? JSON.parse(raw) : {}
      sessionStorage.setItem(
        'paineis_vendas_filters',
        JSON.stringify({
          ...current,
          tipoCliente: newFilters.tipoCliente || [],
          statusCadastro: newFilters.statusCadastro || [],
          tipoPn: newFilters.tipoPn || [],
        }),
      )
    } catch {
      // ignora se sessionStorage indisponível
    }
    // Grupo do Item tem persistência própria em sessionStorage
    // (helpers PedidosAbertosFiltrosLocal); [] = todos os grupos.
    try {
      savePedidosAbertosFiltrosToSession({
        grupoItem: newFilters.grupoItem || [],
        deposito: newFilters.deposito || [],
      })
    } catch {
      // ignora se sessionStorage indisponível
    }
  }

  const handleApplyFilters = (applied: PedidosAbertosFilters) => {
    setPage(1)
    // Garante persistência da seleção ao aplicar (tipoCliente/statusCadastro/
    // tipoPn no sessionStorage compartilhado; categoria nos helpers próprios).
    try {
      const raw = sessionStorage.getItem('paineis_vendas_filters')
      const current = raw ? JSON.parse(raw) : {}
      sessionStorage.setItem(
        'paineis_vendas_filters',
        JSON.stringify({
          ...current,
          tipoCliente: applied.tipoCliente || [],
          statusCadastro: applied.statusCadastro || [],
          tipoPn: applied.tipoPn || [],
        }),
      )
    } catch {
      // ignora se sessionStorage indisponível
    }
    try {
      savePedidosAbertosFiltrosToSession({
        grupoItem: applied.grupoItem || [],
        deposito: applied.deposito || [],
      })
    } catch {
      // ignora se sessionStorage indisponível
    }

    // Listagem e estatísticas em paralelo (antes: sequencial).
    void loadData(
      applied,
      1,
      sort.field,
      sort.dir,
      searchTerm,
      viewMode,
      tiposClienteMap,
      statusLinhaFilter,
    )
    void loadStats(applied)
  }

  const handleStatusLinhaChange = (val: StatusLinhaFilter) => {
    setStatusLinhaFilter(val)
    setPage(1)
    // A cascata por status so existe no 'Parcial'; ao trocar de filtro, zera os sub-grupos.
    setExpandedStatusLinha(new Set())
  }

  // Cascata Cliente -> Status Linha: o sub-grupo e identificado por "codigo::aberta|fechada"
  const toggleStatusLinhaGroup = (key: string) => {
    setExpandedStatusLinha((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    setPage(1)
    loadData(
      filters,
      1,
      sort.field,
      sort.dir,
      searchTerm,
      viewMode,
      tiposClienteMap,
      statusLinhaFilter,
    )
  }

  const handleSort = (field: SortField) => {
    sort.toggle(field)
    setPage(1)
  }

  // Agrupamento por cliente: consolidado com soma de todos os campos monetários, itens e pedidos
  const clientGroups: ClientGroup[] = useMemo(() => {
    if (viewMode !== 'cliente') return []
    const sourceItems = allFilteredPedidos.length > 0 ? allFilteredPedidos : paginatedPedidos

    const groupMap = new Map<string, ClientGroup>()

    for (const item of sourceItems) {
      const key = (item.codigo_cliente || item.nome_cliente || 'SEM_IDENTIFICACAO')
        .trim()
        .toUpperCase()
      let group = groupMap.get(key)
      if (!group) {
        group = {
          key,
          codigo_cliente: item.codigo_cliente || '',
          nome_cliente: item.nome_cliente || 'Cliente não identificado',
          nome_canal: item.nome_canal || '',
          deploy: item.deploy || '',
          inside: item.inside || '',
          totalPedidos: 0,
          totalLinhas: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          totalValorLiquido: 0,
          items: [],
        }
        groupMap.set(key, group)
      }

      group.items.push(item)
      group.totalLinhas += 1
      const qtdAbertoNum = Number(item.qtd_aberto) || 0
      const qtdSolNum = Number(item.qtd_solicitada) || 0
      const valorEmAbertoNum = Number(item.valor_em_aberto) || 0
      const precoLiq = Number(item.preco_apos_desconto) || Number(item.preco_unitario) || 0

      group.totalQtdAberto += qtdAbertoNum
      group.totalQtdSolicitada += qtdSolNum
      group.totalValorEmAberto += valorEmAbertoNum
      group.totalValorLiquido += precoLiq * (qtdAbertoNum || 1)
      if (item.nome_canal && !group.nome_canal) group.nome_canal = item.nome_canal
      if (item.deploy && !group.deploy) group.deploy = item.deploy
      if (item.inside && !group.inside) group.inside = item.inside
    }

    // Calcula número de pedidos distintos por grupo
    const list = Array.from(groupMap.values())
    for (const g of list) {
      const distinctOrders = new Set(g.items.map((i) => i.numero_pedido).filter(Boolean))
      g.totalPedidos = distinctOrders.size || g.totalLinhas
    }

    // Ordena os grupos: por padrao o maior valor em aberto primeiro, mas OBEDECENDO a coluna
    // escolhida pelo usuario (antes o clique em 'Valor em Aberto' nao mudava a ordem dos clientes).
    const dirGrupo = sort.dir === 'desc' ? -1 : 1
    const numGrupo: Record<string, (g: ClientGroup) => number> = {
      valor_em_aberto: (g) => g.totalValorEmAberto,
      qtd_aberto: (g) => g.totalQtdAberto,
      total_valor: (g) => g.totalValorLiquido,
    }
    const txtGrupo: Record<string, (g: ClientGroup) => string> = {
      nome_cliente: (g) => g.nome_cliente || '',
      codigo_cliente: (g) => g.codigo_cliente || '',
      nome_canal: (g) => g.nome_canal || '',
    }
    if (sort.field && numGrupo[sort.field]) {
      const get = numGrupo[sort.field]
      list.sort((a, b) => (get(a) - get(b)) * dirGrupo)
    } else if (sort.field && txtGrupo[sort.field]) {
      const get = txtGrupo[sort.field]
      list.sort((a, b) => get(a).localeCompare(get(b), 'pt-BR', { sensitivity: 'base' }) * dirGrupo)
    } else {
      list.sort((a, b) => b.totalValorEmAberto - a.totalValorEmAberto)
    }
    list.forEach((g) => {
      g.items.sort((a, b) => comparePedidos(a, b))
      // Nos filtros 'Parcial' e 'Aberta' a lista e exibida em sub-grupos (cascata), que
      // precisam ficar contiguos. A ordenacao escolhida pelo usuario manda:
      //   1. ordena as linhas pela coluna ativa (comparePedidos respeita sort.field/dir);
      //   2. particiona por sub-grupo preservando essa ordem;
      //   3. ordena os sub-grupos pelo seu melhor item na ordenacao ativa.
      // Assim, ao classificar por 'Valor em Aberto', o sub-grupo com o maior valor vem
      // primeiro e, dentro de cada um, as linhas seguem o valor — sem quebrar a cascata.
      if (
        statusLinhaFilter === 'Parcial' ||
        statusLinhaFilter === 'Aberta' ||
        statusLinhaFilter === 'ComEstoque' ||
        statusLinhaFilter === 'SemEstoque'
      ) {
        const bucket = (x: PedidoAberto) => {
          if (normalizaStatusLinha(x) === 'fechada') return 0
          const est = Number(x.em_estoque) || 0
          const tra = Number(x.em_transito) || 0
          if (est > 0) return 1
          if (tra > 0) return 2
          return 3
        }
        const buckets = new Map<number, PedidoAberto[]>()
        for (const it of g.items) {
          const k = bucket(it)
          const arr = buckets.get(k)
          if (arr) arr.push(it)
          else buckets.set(k, [it])
        }
        // O primeiro item de cada bucket, ja na ordem do usuario, representa o sub-grupo.
        const ordemBuckets = Array.from(buckets.entries()).sort((a, b) =>
          comparePedidos(a[1][0], b[1][0]),
        )
        g.items = ordemBuckets.flatMap(([, arr]) => arr)
      }
    })
    return list
  }, [
    viewMode,
    allFilteredPedidos,
    paginatedPedidos,
    comparePedidos,
    statusLinhaFilter,
    sort.field,
    sort.dir,
  ])

  // Estado inicial da hierarquia: primeiro cliente expandido 1 nível (categorias
  // de status recolhidas), demais clientes recolhidos — reaplicado a cada nova
  // carga de dados, sem exigir clique do usuário.
  const autoEstadoHierarquiaRef = useRef('')
  useEffect(() => {
    if (viewMode !== 'cliente') return
    const firstKey = clientGroups[0]?.key ?? ''
    const assinatura = firstKey + ':' + clientGroups.length
    if (autoEstadoHierarquiaRef.current === assinatura) return
    autoEstadoHierarquiaRef.current = assinatura
    setExpandedClients(firstKey ? new Set([firstKey]) : new Set())
    setExpandedStatusLinha(new Set())
  }, [viewMode, clientGroups])

  // Agrupamento por Canal: soma de TODOS os campos de valor, qtd aberta, qtd solicitada,
  // nº pedidos distintos, nº itens e nº clientes distintos
  const canalGroups: CanalGroup[] = useMemo(() => {
    if (viewMode !== 'canal') return []
    const sourceItems = allFilteredPedidos.length > 0 ? allFilteredPedidos : paginatedPedidos

    const groupMap = new Map<string, CanalGroup>()

    for (const item of sourceItems) {
      const rawCanal = (item.nome_canal || '').trim()
      const key = rawCanal ? rawCanal.toUpperCase() : 'SEM_CANAL'
      let group = groupMap.get(key)
      if (!group) {
        group = {
          key,
          nome_canal: rawCanal || 'Sem Canal',
          deploy: item.deploy || '',
          totalPedidos: 0,
          totalLinhas: 0,
          totalClientes: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          totalValorLiquido: 0,
          items: [],
        }
        groupMap.set(key, group)
      }

      group.items.push(item)
      group.totalLinhas += 1
      const qtdAbertoNum = Number(item.qtd_aberto) || 0
      const qtdSolNum = Number(item.qtd_solicitada) || 0
      const valorEmAbertoNum = Number(item.valor_em_aberto) || 0
      const precoLiq = Number(item.preco_apos_desconto) || Number(item.preco_unitario) || 0

      group.totalQtdAberto += qtdAbertoNum
      group.totalQtdSolicitada += qtdSolNum
      group.totalValorEmAberto += valorEmAbertoNum
      group.totalValorLiquido += precoLiq * (qtdAbertoNum || 1)
      if (item.deploy && !group.deploy) group.deploy = item.deploy
    }

    const list = Array.from(groupMap.values())
    for (const g of list) {
      const distinctOrders = new Set(g.items.map((i) => i.numero_pedido).filter(Boolean))
      g.totalPedidos = distinctOrders.size || g.totalLinhas
      const distinctClients = new Set(
        g.items.map((i) => (i.codigo_cliente || i.nome_cliente || '').trim()).filter(Boolean),
      )
      g.totalClientes = distinctClients.size || 1
    }

    // Ordena pelo nome do canal, MAS obedece a coluna escolhida no cabeçalho.
    list.sort((a, b) => {
      if (a.key === 'SEM_CANAL') return 1
      if (b.key === 'SEM_CANAL') return -1
      const porColuna = comparaGruposPorColuna(a, b)
      if (porColuna !== 0) return porColuna
      return a.nome_canal.localeCompare(b.nome_canal, 'pt-BR', { sensitivity: 'base' })
    })
    list.forEach((g) => {
      g.items.sort((a, b) => comparePedidos(a, b))
    })
    return list
  }, [viewMode, allFilteredPedidos, paginatedPedidos, comparePedidos])

  // Agrupamento por Tipo de Cliente (ex: Revendas, Atas, ..., Sem tipo)
  // Segue o mesmo padrão visual e de regras da página Canais (commit 0.0.179)
  const tipoClienteGroups: TipoClienteGroup[] = useMemo(() => {
    if (viewMode !== 'tipo_cliente') return []
    const sourceItems = allFilteredPedidos.length > 0 ? allFilteredPedidos : paginatedPedidos

    const groupMap = new Map<string, TipoClienteGroup>()

    for (const item of sourceItems) {
      const resolved = resolveClienteInfo(item)
      const rawTipo = resolved.tipo_cliente?.trim()
      const upper = rawTipo ? rawTipo.toUpperCase() : ''
      const isSemTipo =
        !rawTipo || upper === 'SEM TIPO' || upper === '-' || upper === 'SEM INFORMACAO'

      const key = isSemTipo ? 'SEM_TIPO' : upper
      const label = isSemTipo ? 'Sem tipo' : rawTipo

      let group = groupMap.get(key)
      if (!group) {
        group = {
          key,
          tipo_cliente: label,
          totalPedidos: 0,
          totalLinhas: 0,
          totalClientes: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          totalValorLiquido: 0,
          items: [],
        }
        groupMap.set(key, group)
      }

      group.items.push(item)
      group.totalLinhas += 1
      const qtdAbertoNum = Number(item.qtd_aberto) || 0
      const qtdSolNum = Number(item.qtd_solicitada) || 0
      const valorEmAbertoNum = Number(item.valor_em_aberto) || 0
      const precoLiq = Number(item.preco_apos_desconto) || Number(item.preco_unitario) || 0

      group.totalQtdAberto += qtdAbertoNum
      group.totalQtdSolicitada += qtdSolNum
      group.totalValorEmAberto += valorEmAbertoNum
      group.totalValorLiquido += precoLiq * (qtdAbertoNum || 1)
    }

    const list = Array.from(groupMap.values())
    for (const g of list) {
      const distinctOrders = new Set(g.items.map((i) => i.numero_pedido).filter(Boolean))
      g.totalPedidos = distinctOrders.size || g.totalLinhas
      const distinctClients = new Set(
        g.items.map((i) => (i.codigo_cliente || i.nome_cliente || '').trim()).filter(Boolean),
      )
      g.totalClientes = distinctClients.size || 1
    }

    // Ordem alfabética pelo tipo, MAS obedece a coluna escolhida no cabeçalho.
    list.sort((a, b) => {
      if (a.key === 'SEM_TIPO') return 1
      if (b.key === 'SEM_TIPO') return -1
      const porColuna = comparaGruposPorColuna(a, b)
      if (porColuna !== 0) return porColuna
      return a.tipo_cliente.localeCompare(b.tipo_cliente, 'pt-BR', {
        sensitivity: 'base',
      })
    })
    list.forEach((g) => {
      g.items.sort((a, b) => comparePedidos(a, b))
    })

    return list
  }, [viewMode, allFilteredPedidos, paginatedPedidos, tiposClienteMap, comparePedidos])

  // Agrupamento por Depósito da LINHA do pedido (Silvio, 09/12/2026).
  //
  // Escolha explícita dele: "Agrupar pelo depósito da linha do pedido, mesmo
  // com quase tudo em 01". Hoje a carteira tem 913 linhas em '01' e 6 em '90',
  // então o resultado são dois grupos — e é o que ele pediu.
  //
  // NOME DO DEPÓSITO: '01' e '90' não dizem nada numa tela de gestão, então o
  // cabeçalho mostra o código E o nome. O mapa abaixo segue os mesmos nomes do
  // Estoque Real; '90' é Envio Direto (não é um dos 9 depósitos coletados,
  // aparece só na carteira). Código desconhecido mostra "Depósito NN" em vez
  // de ficar sem rótulo.
  const NOMES_DEPOSITO_LINHA: Record<string, string> = {
    '1': 'Vendas Cotia-SP',
    '01': 'Vendas Cotia-SP',
    '2': 'Laboratório',
    '02': 'Laboratório',
    '3': 'Recompra',
    '03': 'Recompra',
    '11': 'Fatura DT',
    '12': 'Garantia Descarte',
    '20': 'Vendas Itajaí-SC',
    '30': 'Depósito em Terceiros',
    '90': 'Envio Direto',
    '100': 'Uso e Consumo',
    '110': 'A-Baixar',
  }

  const depositoGroups: DepositoGrupo[] = useMemo(() => {
    if (viewMode !== 'deposito') return []
    const sourceItems = allFilteredPedidos.length > 0 ? allFilteredPedidos : paginatedPedidos

    const groupMap = new Map<string, DepositoGrupo>()

    for (const item of sourceItems) {
      const rawDep = (item.deposito || '').trim()
      const isSemDep = !rawDep || rawDep === '-'
      const key = isSemDep ? 'SEM_DEPOSITO' : rawDep
      const label = isSemDep ? 'Sem depósito' : rawDep

      let group = groupMap.get(key)
      if (!group) {
        group = {
          key,
          deposito: label,
          totalPedidos: 0,
          totalLinhas: 0,
          totalClientes: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          totalValorLiquido: 0,
          items: [],
        }
        groupMap.set(key, group)
      }

      group.items.push(item)
      group.totalLinhas += 1
      const qtdAbertoNum = Number(item.qtd_aberto) || 0
      const qtdSolNum = Number(item.qtd_solicitada) || 0
      const valorEmAbertoNum = Number(item.valor_em_aberto) || 0
      const precoLiq = Number(item.preco_apos_desconto) || Number(item.preco_unitario) || 0

      group.totalQtdAberto += qtdAbertoNum
      group.totalQtdSolicitada += qtdSolNum
      group.totalValorEmAberto += valorEmAbertoNum
      group.totalValorLiquido += precoLiq * (qtdAbertoNum || 1)
    }

    // ── DEPÓSITO 30 TAMBÉM AQUI (pedido do Silvio, 09/12/2026) ─────────
    //
    // "quando agrupado por depósito, inclua também os pedidos em que o item
    // do pedido também está disponível no depósito 30".
    //
    // Além das linhas que já têm deposito '30', o grupo do 30 passa a mostrar
    // as linhas de OUTRO depósito cujo item tem saldo no 30
    // (`deposito_30_qtd`, vindo da estoque_sap/OITW).
    //
    // EFEITO NA CONTA: a mesma linha aparece no grupo do depósito dela E no
    // grupo do 30, então a soma dos grupos fica MAIOR que o total da tela.
    // Isso é proposital — o grupo do 30 é uma visão de TRANSFERÊNCIA, não um
    // recorte — e o cabeçalho avisa com o selo "inclui itens de outros".
    const extras30 = sourceItems.filter(
      (it) => (it.deposito || '').trim() !== '30' && (Number(it.deposito_30_qtd) || 0) > 0,
    )
    if (extras30.length > 0) {
      let g30 = groupMap.get('30') || groupMap.get('030')
      if (!g30) {
        g30 = {
          key: '30',
          deposito: '30',
          totalPedidos: 0,
          totalLinhas: 0,
          totalClientes: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          totalValorLiquido: 0,
          items: [],
        }
        groupMap.set('30', g30)
      }
      g30.incluiOutros = true
      for (const it of extras30) {
        if (g30.items.some((x) => x.id === it.id)) continue
        const qa = Number(it.qtd_aberto) || 0
        g30.items.push(it)
        g30.totalLinhas += 1
        g30.totalQtdAberto += qa
        g30.totalQtdSolicitada += Number(it.qtd_solicitada) || 0
        g30.totalValorEmAberto += Number(it.valor_em_aberto) || 0
        const pl = Number(it.preco_apos_desconto) || Number(it.preco_unitario) || 0
        g30.totalValorLiquido += pl * (qa || 1)
      }
    }

    const list = Array.from(groupMap.values())
    for (const g of list) {
      const distinctOrders = new Set(g.items.map((i) => i.numero_pedido).filter(Boolean))
      g.totalPedidos = distinctOrders.size || g.totalLinhas
      const distinctClients = new Set(
        g.items.map((i) => (i.codigo_cliente || i.nome_cliente || '').trim()).filter(Boolean),
      )
      g.totalClientes = distinctClients.size || 1
    }

    // Ordem numérica do código, MAS obedece a coluna escolhida no cabeçalho.
    list.sort((a, b) => {
      if (a.key === 'SEM_DEPOSITO') return 1
      if (b.key === 'SEM_DEPOSITO') return -1
      const porColuna = comparaGruposPorColuna(a, b)
      if (porColuna !== 0) return porColuna
      const na = parseInt(a.deposito, 10)
      const nb = parseInt(b.deposito, 10)
      if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb
      return a.deposito.localeCompare(b.deposito, 'pt-BR', { sensitivity: 'base' })
    })
    list.forEach((g) => {
      g.items.sort((a, b) => comparePedidos(a, b))
    })

    return list
  }, [viewMode, allFilteredPedidos, paginatedPedidos, comparePedidos])

  // Agrupamento por Número do Pedido: consolida todas as linhas de cada pedido
  const pedidoGroups: PedidoGroup[] = useMemo(() => {
    if (viewMode !== 'pedido') return []
    const sourceItems = allFilteredPedidos.length > 0 ? allFilteredPedidos : paginatedPedidos

    const groupMap = new Map<string, PedidoGroup>()

    for (const item of sourceItems) {
      const rawPedido = (item.numero_pedido || '').trim()
      const key = rawPedido || 'SEM_PEDIDO'
      let group = groupMap.get(key)
      if (!group) {
        group = {
          key,
          numero_pedido: rawPedido || 'Sem Pedido',
          data_pedido: item.data_pedido || '',
          nome_canal: item.nome_canal || '',
          deploy: item.deploy || '',
          nome_cliente: item.nome_cliente || '',
          codigo_cliente: item.codigo_cliente || '',
          totalLinhas: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          totalValorLiquido: 0,
          items: [],
        }
        groupMap.set(key, group)
      }

      group.items.push(item)
      group.totalLinhas += 1
      const qtdAbertoNum = Number(item.qtd_aberto) || 0
      const qtdSolNum = Number(item.qtd_solicitada) || 0
      const valorEmAbertoNum = Number(item.valor_em_aberto) || 0
      const precoLiq = Number(item.preco_apos_desconto) || Number(item.preco_unitario) || 0

      group.totalQtdAberto += qtdAbertoNum
      group.totalQtdSolicitada += qtdSolNum
      group.totalValorEmAberto += valorEmAbertoNum
      group.totalValorLiquido += precoLiq * (qtdAbertoNum || 1)
      if (!group.data_pedido && item.data_pedido) group.data_pedido = item.data_pedido
      if (!group.nome_canal && item.nome_canal) group.nome_canal = item.nome_canal
      if (!group.deploy && item.deploy) group.deploy = item.deploy
      if (!group.nome_cliente && item.nome_cliente) group.nome_cliente = item.nome_cliente
      if (!group.codigo_cliente && item.codigo_cliente) group.codigo_cliente = item.codigo_cliente
    }

    const list = Array.from(groupMap.values())

    // Ordena pelo número do pedido, MAS obedece a coluna escolhida no cabeçalho.
    list.sort((a, b) => {
      if (a.key === 'SEM_PEDIDO') return 1
      if (b.key === 'SEM_PEDIDO') return -1
      const porColuna = comparaGruposPorColuna(a, b)
      if (porColuna !== 0) return porColuna
      const na = Number(a.numero_pedido)
      const nb = Number(b.numero_pedido)
      if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb
      return a.numero_pedido.localeCompare(b.numero_pedido, 'pt-BR', { numeric: true })
    })
    list.forEach((g) => {
      g.items.sort((a, b) => comparePedidos(a, b))
    })
    return list
  }, [viewMode, allFilteredPedidos, paginatedPedidos, comparePedidos])

  // Controles de expansão e colapso por Tipo de Cliente (com persistência na sessão)
  const toggleDepositoGroup = (key: string) => {
    setExpandedDepositos((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const collapseAllDepositos = () => {
    setExpandedDepositos(new Set())
  }

  const expandAllDepositos = () => {
    setExpandedDepositos(new Set(depositoGroups.map((g) => g.key)))
  }

  const toggleTipoClienteGroup = (key: string) => {
    setExpandedTiposCliente((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      try {
        sessionStorage.setItem('pedidos_abertos_expanded_tipos', JSON.stringify(Array.from(next)))
      } catch {
        // ignora
      }
      return next
    })
  }

  const collapseAllTiposCliente = () => {
    setExpandedTiposCliente(new Set())
    try {
      sessionStorage.setItem('pedidos_abertos_expanded_tipos', JSON.stringify([]))
    } catch {
      // ignora
    }
  }

  const expandAllTiposCliente = () => {
    const allKeys = new Set(tipoClienteGroups.map((g) => g.key))
    setExpandedTiposCliente(allKeys)
    try {
      sessionStorage.setItem('pedidos_abertos_expanded_tipos', JSON.stringify(Array.from(allKeys)))
    } catch {
      // ignora
    }
  }

  // Controles de expansão e colapso por Pedido
  const togglePedidoGroup = (key: string) => {
    setExpandedPedidos((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const collapseAllPedidos = () => {
    setExpandedPedidos(new Set())
  }

  const expandAllPedidos = () => {
    setExpandedPedidos(new Set(pedidoGroups.map((g) => g.key)))
  }

  // Agrupamento por Canal de Faturamento (ex: AGIS, Roland, Nenhum):
  // soma de todos os campos de valor, qtd aberta, qtd solicitada, pedidos distintos, itens e clientes distintos
  const faturamentoGroups: CanalFaturamentoGroup[] = useMemo(() => {
    if (viewMode !== 'faturamento') return []
    const sourceItems = allFilteredPedidos.length > 0 ? allFilteredPedidos : paginatedPedidos

    const groupMap = new Map<string, CanalFaturamentoGroup>()

    for (const item of sourceItems) {
      const rawDeploy = (item.deploy || '').trim()
      const upper = rawDeploy.toUpperCase()

      let label = ''
      let key = ''
      if (
        !rawDeploy ||
        upper === 'NENHUM' ||
        upper === 'SEM DEPLOY' ||
        upper === 'VAZIO' ||
        upper === '-'
      ) {
        key = 'SEM_FATURAMENTO'
        label = 'Sem Canal de Faturamento'
      } else if (upper.includes('AGIS')) {
        key = 'AGIS'
        label = 'AGIS'
      } else if (upper.includes('ROLAND')) {
        key = 'ROLAND'
        label = 'Roland'
      } else {
        key = upper
        label = rawDeploy
      }

      let group = groupMap.get(key)
      if (!group) {
        group = {
          key,
          canal_faturamento: label,
          totalPedidos: 0,
          totalLinhas: 0,
          totalClientes: 0,
          totalQtdAberto: 0,
          totalQtdSolicitada: 0,
          totalValorEmAberto: 0,
          totalValorLiquido: 0,
          items: [],
        }
        groupMap.set(key, group)
      }

      group.items.push(item)
      group.totalLinhas += 1
      const qtdAbertoNum = Number(item.qtd_aberto) || 0
      const qtdSolNum = Number(item.qtd_solicitada) || 0
      const valorEmAbertoNum = Number(item.valor_em_aberto) || 0
      const precoLiq = Number(item.preco_apos_desconto) || Number(item.preco_unitario) || 0

      group.totalQtdAberto += qtdAbertoNum
      group.totalQtdSolicitada += qtdSolNum
      group.totalValorEmAberto += valorEmAbertoNum
      group.totalValorLiquido += precoLiq * (qtdAbertoNum || 1)
    }

    const list = Array.from(groupMap.values())
    for (const g of list) {
      const distinctOrders = new Set(g.items.map((i) => i.numero_pedido).filter(Boolean))
      g.totalPedidos = distinctOrders.size || g.totalLinhas
      const distinctClients = new Set(
        g.items.map((i) => (i.codigo_cliente || i.nome_cliente || '').trim()).filter(Boolean),
      )
      g.totalClientes = distinctClients.size || 1
    }

    // Ordena pelo canal de faturamento, MAS obedece a coluna escolhida no cabeçalho.
    list.sort((a, b) => {
      if (a.key === 'SEM_FATURAMENTO') return 1
      if (b.key === 'SEM_FATURAMENTO') return -1
      const porColuna = comparaGruposPorColuna(a, b)
      if (porColuna !== 0) return porColuna
      return a.canal_faturamento.localeCompare(b.canal_faturamento, 'pt-BR', {
        sensitivity: 'base',
      })
    })
    list.forEach((g) => {
      g.items.sort((a, b) => comparePedidos(a, b))
    })
    return list
  }, [viewMode, allFilteredPedidos, paginatedPedidos, comparePedidos])

  // Controles de expansão e colapso por Canal de Faturamento
  const toggleFaturamentoGroup = (key: string) => {
    setExpandedFaturamentos((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const collapseAllFaturamentos = () => {
    setExpandedFaturamentos(new Set())
  }

  const expandAllFaturamentos = () => {
    setExpandedFaturamentos(new Set(faturamentoGroups.map((g) => g.key)))
  }

  // Controles de expansão e colapso por cliente
  const toggleClientGroup = (key: string) => {
    setExpandedClients((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const collapseAllClients = () => {
    setExpandedClients(new Set())
  }

  const expandAllClients = () => {
    setExpandedClients(new Set(clientGroups.map((g) => g.key)))
  }

  // Controles de expansão e colapso por canal
  const toggleCanalGroup = (key: string) => {
    setExpandedCanais((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const collapseAllCanais = () => {
    setExpandedCanais(new Set())
  }

  const expandAllCanais = () => {
    setExpandedCanais(new Set(canalGroups.map((g) => g.key)))
  }

  const handleExportCSV = async () => {
    if (totalItems === 0) {
      toast({
        variant: 'destructive',
        title: 'Nenhum dado para exportar',
        description: 'Não há pedidos em aberto com os filtros atuais.',
      })
      return
    }

    setExporting(true)
    toast({
      title: 'Gerando exportação de Pedidos em Aberto...',
      description: 'Buscando todos os registros filtrados...',
    })

    try {
      // Busca até 2000 registros para exportação com fallback resiliente para filtros de cadastro
      let res: Awaited<ReturnType<typeof fetchPedidosAbertosList>>
      try {
        res = await fetchPedidosAbertosList({
          page: 1,
          perPage: 2000,
          sortField: sort.field || 'data_pedido',
          sortDirection: sort.dir || 'asc',
          search: searchTerm.trim() || undefined,
          filters: filters as unknown as Record<string, unknown>,
        })
      } catch (backendErr: unknown) {
        const status = (backendErr as { status?: number })?.status
        const hasCadastro = Boolean(
          (filters.tipoCliente && filters.tipoCliente.length > 0) ||
          (filters.statusCadastro && filters.statusCadastro.length > 0) ||
          (filters.tipoPn && filters.tipoPn.length > 0),
        )
        if (status === 400 && hasCadastro) {
          const {
            tipoCliente: _tc,
            statusCadastro: _sc,
            tipoPn: _tpn,
            ...filtersWithoutCadastro
          } = filters
          res = await fetchPedidosAbertosList({
            page: 1,
            perPage: 2000,
            sortField: sort.field || 'data_pedido',
            sortDirection: sort.dir || 'asc',
            search: searchTerm.trim() || undefined,
            filters: filtersWithoutCadastro as unknown as Record<string, unknown>,
          })
        } else {
          throw backendErr
        }
      }

      let rows = res.items || []

      // Garante mapa de tipos_cliente disponível
      let mapToUse = tiposClienteMap
      if (Object.keys(mapToUse).length === 0) {
        try {
          mapToUse = await fetchTiposClienteMap()
          setTiposClienteMap(mapToUse)
        } catch {
          // fallback
        }
      }

      // Se houver filtros de cadastro ativos, aplica recorte em memória
      const hasTc = Boolean(filters.tipoCliente && filters.tipoCliente.length > 0)
      const hasSc = Boolean(filters.statusCadastro && filters.statusCadastro.length > 0)
      const hasTpn = Boolean(filters.tipoPn && filters.tipoPn.length > 0)

      if (hasTc || hasSc || hasTpn) {
        const tcSet = hasTc ? new Set(filters.tipoCliente) : null
        const scSet = hasSc ? new Set(filters.statusCadastro) : null
        const tpnSet = hasTpn ? new Set(filters.tipoPn) : null

        rows = rows.filter((item) => {
          const cod = (item.codigo_cliente || '').trim().toUpperCase()
          const mapped = cod ? mapToUse[cod] : undefined

          if (tcSet) {
            const direct = (item as unknown as { tipo_cliente?: string }).tipo_cliente?.trim()
            const resolved = direct || mapped?.tipo_cliente?.trim() || ''
            if (!resolved || !tcSet.has(resolved)) return false
          }

          if (scSet) {
            const direct = (item as unknown as { status_cadastro?: string }).status_cadastro?.trim()
            const resolved = direct || mapped?.status_cadastro?.trim() || ''
            if (!resolved || !scSet.has(resolved)) return false
          }

          if (tpnSet) {
            const direct = (item as unknown as { tipo_pn?: string }).tipo_pn?.trim()
            const resolved = direct || mapped?.tipo_pn?.trim() || ''
            if (!resolved || !tpnSet.has(resolved)) return false
          }

          return true
        })
      }

      // Aplica o filtro de status da linha também na exportação CSV
      if (statusLinhaFilter !== 'todos') {
        const parciais =
          statusLinhaFilter === 'Parcial'
            ? montaMapaPedidosParciais(rows, tiposClienteMap)
            : undefined
        const comEstoqueCsv =
          statusLinhaFilter === 'ComEstoque' ? montaMapaPedidosComEstoque(rows) : undefined
        rows = rows.filter((item) =>
          matchesStatusLinha(item, statusLinhaFilter, parciais, comEstoqueCsv),
        )
      }

      const exportCols = [
        { key: 'nome_canal', label: 'Canal' },
        { key: 'deploy', label: 'Deploy' },
        { key: 'inside', label: 'Inside' },
        { key: 'numero_pedido', label: 'Nº Pedido' },
        { key: 'linha', label: 'Linha' },
        { key: 'data_pedido', label: 'Data do Pedido' },

        { key: 'codigo_cliente', label: 'Código Cliente' },
        { key: 'nome_cliente', label: 'Nome Cliente' },
        { key: 'tipo_cliente', label: 'Tipo de Cliente' },
        { key: 'status_cadastro', label: 'Status do Cadastro' },
        { key: 'tipo_pn', label: 'Tipo de PN' },
        { key: 'codigo_vendedor', label: 'Código Vendedor' },
        { key: 'nome_vendedor', label: 'Nome Vendedor' },
        { key: 'codigo_item', label: 'Código Item' },
        { key: 'descricao_item', label: 'Descrição Item' },
        { key: 'grupo_item', label: 'Grupo do Item' },
        { key: 'qtd_solicitada', label: 'Qtd Solicitada' },
        { key: 'qtd_aberto', label: 'Qtd Aberto' },
        { key: 'em_estoque', label: 'Em Estoque' },
        { key: 'em_transito', label: 'Em Trânsito' },
        { key: 'deposito', label: 'Depósito' },
        { key: 'preco_unitario', label: 'Preço Unitário' },
        { key: 'desconto_percentual', label: '% Desconto' },
        { key: 'preco_apos_desconto', label: 'Preço após desconto' },
        { key: 'valor_em_aberto', label: 'Valor em Aberto (R$)' },
        { key: 'status_linha', label: 'Status da Linha' },
        { key: 'status', label: 'Status' },
        { key: 'usuario_emitente', label: 'Usuário Emitente' },
        { key: 'origem', label: 'Origem' },
      ]

      const formatted = rows.map((r) => {
        const cod = (r.codigo_cliente || '').trim().toUpperCase()
        const mapped = cod ? mapToUse[cod] : undefined
        const directTipo = (r as unknown as { tipo_cliente?: string }).tipo_cliente?.trim()
        const directStatus = (r as unknown as { status_cadastro?: string }).status_cadastro?.trim()
        const directTipoPn = (r as unknown as { tipo_pn?: string }).tipo_pn?.trim()

        return {
          ...r,
          codigo_vendedor: r.codigo_vendedor || '-',
          nome_vendedor: r.nome_vendedor || '-',
          tipo_cliente: directTipo || mapped?.tipo_cliente?.trim() || '-',
          status_cadastro: directStatus || mapped?.status_cadastro?.trim() || '-',
          tipo_pn: directTipoPn || mapped?.tipo_pn?.trim() || '-',
          data_pedido: r.data_pedido ? formatDate(r.data_pedido) : '',
          valor_em_aberto: r.valor_em_aberto?.toFixed(2) || '0.00',
          preco_unitario: r.preco_unitario?.toFixed(2) || '0.00',
          preco_apos_desconto: r.preco_apos_desconto?.toFixed(2) || '0.00',
        }
      })

      const dateStr = new Date().toISOString().slice(0, 10)
      exportToCSV(
        `pedidos_em_aberto_sap_${dateStr}`,
        formatted as unknown as Record<string, unknown>[],
        exportCols,
      )

      toast({
        title: 'Exportação concluída!',
        description: `${rows.length} linhas de pedidos em aberto exportadas com sucesso.`,
      })
    } catch (err) {
      console.error('Erro na exportação:', err)
      toast({
        variant: 'destructive',
        title: 'Falha na exportação',
        description: 'Não foi possível gerar a planilha CSV.',
      })
    } finally {
      setExporting(false)
    }
  }

  /**
   * Exporta o relatório "Pedidos em Aberto por Tipo de Cliente" COMO ELE É
   * EXIBIDO: uma linha por tipo de cliente, com os mesmos totais consolidados
   * da tabela (pedidos, linhas pendentes, clientes distintos, quantidade em
   * aberto/solicitada, valor em aberto, preço médio e valor líquido) e uma
   * linha final de TOTAL do recorte.
   *
   * Usa `tipoClienteGroups`, que é montado a partir de `allFilteredPedidos` —
   * ou seja, o mesmo recorte de filtros/busca/status que a tela mostra, para o
   * arquivo não divergir do que o usuário está vendo.
   */
  const handleExportTipoClienteCSV = () => {
    if (tipoClienteGroups.length === 0) {
      toast({
        variant: 'destructive',
        title: 'Nenhum dado para exportar',
        description: 'Não há tipos de cliente no recorte atual.',
      })
      return
    }

    try {
      const exportCols = [
        { key: 'tipo_cliente', label: 'Tipo de Cliente' },
        { key: 'totalPedidos', label: 'Pedidos' },
        { key: 'totalLinhas', label: 'Linhas Pendentes' },
        { key: 'totalClientes', label: 'Clientes Distintos' },
        { key: 'totalQtdAberto', label: 'Qtd em Aberto' },
        { key: 'totalQtdSolicitada', label: 'Qtd Solicitada' },
        { key: 'totalValorEmAberto', label: 'Valor em Aberto (R$)' },
        { key: 'precoMedio', label: 'Preço Médio (R$)' },
        { key: 'totalValorLiquido', label: 'Valor Líquido (R$)' },
      ]

      // Valores numéricos vão como NÚMERO: exportToCSV troca o ponto por vírgula
      // decimal, que é o que o Excel pt-BR lê como número (não como texto).
      const rows: Record<string, unknown>[] = tipoClienteGroups.map((g) => ({
        tipo_cliente: g.tipo_cliente || 'Sem tipo',
        totalPedidos: g.totalPedidos,
        totalLinhas: g.totalLinhas,
        totalClientes: g.totalClientes,
        totalQtdAberto: Number(g.totalQtdAberto.toFixed(2)),
        totalQtdSolicitada: Number(g.totalQtdSolicitada.toFixed(2)),
        totalValorEmAberto: Number(g.totalValorEmAberto.toFixed(2)),
        precoMedio:
          g.totalQtdAberto > 0 ? Number((g.totalValorEmAberto / g.totalQtdAberto).toFixed(2)) : 0,
        totalValorLiquido: Number(g.totalValorLiquido.toFixed(2)),
      }))

      // Linha de fechamento do recorte
      const totPedidos = tipoClienteGroups.reduce((a, g) => a + g.totalPedidos, 0)
      const totLinhas = tipoClienteGroups.reduce((a, g) => a + g.totalLinhas, 0)
      const totClientes = tipoClienteGroups.reduce((a, g) => a + g.totalClientes, 0)
      const totQtdAberto = tipoClienteGroups.reduce((a, g) => a + g.totalQtdAberto, 0)
      const totQtdSolicitada = tipoClienteGroups.reduce((a, g) => a + g.totalQtdSolicitada, 0)
      const totValorEmAberto = tipoClienteGroups.reduce((a, g) => a + g.totalValorEmAberto, 0)
      const totValorLiquido = tipoClienteGroups.reduce((a, g) => a + g.totalValorLiquido, 0)

      rows.push({
        tipo_cliente: 'TOTAL',
        totalPedidos: totPedidos,
        totalLinhas: totLinhas,
        totalClientes: totClientes,
        totalQtdAberto: Number(totQtdAberto.toFixed(2)),
        totalQtdSolicitada: Number(totQtdSolicitada.toFixed(2)),
        totalValorEmAberto: Number(totValorEmAberto.toFixed(2)),
        precoMedio: totQtdAberto > 0 ? Number((totValorEmAberto / totQtdAberto).toFixed(2)) : 0,
        totalValorLiquido: Number(totValorLiquido.toFixed(2)),
      })

      const dateStr = new Date().toISOString().slice(0, 10)
      exportToCSV(`pedidos_em_aberto_por_tipo_cliente_${dateStr}`, rows, exportCols)

      toast({
        title: 'Exportação concluída!',
        description: `${tipoClienteGroups.length} tipo(s) de cliente exportados (${
          rows.length - 1
        } linhas + total).`,
      })
    } catch (err) {
      console.error('Erro na exportação por tipo de cliente:', err)
      toast({
        variant: 'destructive',
        title: 'Falha na exportação',
        description: 'Não foi possível gerar a planilha CSV do relatório.',
      })
    }
  }

  return (
    <div className="space-y-6 min-w-0 max-w-full">
      {/* Header Info */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
            <span className="p-2 rounded-xl bg-amber-500/10 text-amber-600">
              <Clock className="w-5 h-5" />
            </span>
            Pedidos em Aberto (SAP)
          </h2>
          <p className="text-sm text-slate-500 mt-1">
            Carteira de pedidos pendentes de faturamento, integrada ao cadastro de canais e catálogo
            Roland DG.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              loadStats(filters)
              loadData(filters, page, sort.field, sort.dir, searchTerm, viewMode)
            }}
            disabled={loading}
            className="text-xs h-9 gap-1.5 border-slate-200 text-slate-700 hover:bg-slate-50"
          >
            <RotateCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Atualizar
          </Button>

          <Button
            variant="default"
            size="sm"
            onClick={handleExportCSV}
            disabled={exporting || totalItems === 0}
            className="text-xs h-9 gap-1.5 bg-[#0B6E99] hover:bg-[#085273] text-white"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting ? 'Exportando...' : 'Exportar CSV'}
          </Button>
        </div>
      </div>

      {/* Filtros específicos de Pedidos em Aberto (Canais, Clientes, Deploy, Inside, Tipo de Cliente, Status do Cadastro, Tipo de PN, Grupo do Item e Período) */}
      <PedidosAbertosFilterBar
        filters={filters}
        setFilters={handleFiltersChange}
        options={{
          ...filterOptions,
          tipoCliente:
            tipoClienteOptions.length > 0 ? tipoClienteOptions : filterOptions.tipoCliente || [],
          isLoadingTipoCliente: loadingTipoClienteOptions,
          onOpenTipoCliente: () => {
            if (tipoClienteOptions.length === 0) {
              loadTiposClienteData()
            } else {
              fetchTiposClienteOptions().then((opts) => {
                if (Array.isArray(opts) && opts.length > 0) setTipoClienteOptions(opts)
              })
            }
          },
          statusCadastro:
            statusCadastroOptions.length > 0
              ? statusCadastroOptions
              : filterOptions.statusCadastro || [],
          isLoadingStatusCadastro: loadingTipoClienteOptions,
          onOpenStatusCadastro: () => {
            if (statusCadastroOptions.length === 0) {
              loadTiposClienteData()
            }
          },
          tipoPn: tipoPnOptions.length > 0 ? tipoPnOptions : filterOptions.tipoPn || [],
          isLoadingTipoPn: loadingTipoClienteOptions,
          onOpenTipoPn: () => {
            if (tipoPnOptions.length === 0) {
              loadTiposClienteData()
            }
          },
        }}
        isLoading={loading || statsLoading}
        loadingMessage="Atualizando carteira de pedidos em aberto..."
        onApplyFilters={handleApplyFilters}
      />

      {/* 4 KPIs de Pedidos em Aberto */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          title="Valor Total em Aberto"
          value={kpis.valorTotalAberto}
          isCurrency
          icon={DollarSign}
          iconBgColor="bg-amber-50"
          iconColor="text-amber-600"
        />
        <KpiCard
          title="Nº de Pedidos Distintos"
          value={kpis.pedidosDistintos}
          decimals={0}
          icon={FileText}
          iconBgColor="bg-sky-50"
          iconColor="text-sky-600"
        />
        <KpiCard
          title="Itens / Linhas Pendentes"
          value={kpis.itensPendentes}
          decimals={0}
          icon={Boxes}
          iconBgColor="bg-indigo-50"
          iconColor="text-indigo-600"
        />
        <KpiCard
          title="Clientes com Pedidos"
          value={kpis.clientesDistintos}
          decimals={0}
          icon={Building2}
          iconBgColor="bg-emerald-50"
          iconColor="text-emerald-600"
        />
      </div>

      {/* Dashboard de Pedidos em Aberto:
          - Pedidos com Itens em Transito e Pedidos com itens em Estoque Físico vs. Sem Estoque
          - Valor por Canal com destaque para Revendas sem canal
          - Pedidos Abertos por Mês cronológico */}
      <PedidosAbertosDashboard
        pedidos={dashboardPedidos}
        isLoading={loading || statsLoading}
        filters={filters}
      />

      {/* Tabela de Relatório */}
      <Card className="rounded-xl border border-gray-200 bg-white overflow-hidden shadow-xs">
        <CardHeader className="p-4 sm:p-5 border-b border-gray-100 bg-slate-50/50">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base font-bold text-slate-800 flex items-center gap-2">
                <span>
                  {viewMode === 'faturamento'
                    ? 'Pedidos em Aberto por Canal de Faturamento'
                    : viewMode === 'canal'
                      ? 'Pedidos em Aberto por Canal'
                      : viewMode === 'cliente'
                        ? 'Pedidos em Aberto por Cliente'
                        : viewMode === 'tipo_cliente'
                          ? 'Pedidos em Aberto por Tipo de Cliente'
                          : 'Linhas de Pedidos Pendentes'}
                </span>
                <Badge
                  variant="secondary"
                  className="font-semibold text-xs bg-amber-100 text-amber-800"
                >
                  {viewMode === 'faturamento'
                    ? `${formatNumber(faturamentoGroups.length)} canal(is) de faturamento • ${formatNumber(totalItems)} linha(s)`
                    : viewMode === 'canal'
                      ? `${formatNumber(canalGroups.length)} canal(is) • ${formatNumber(totalItems)} linha(s)`
                      : viewMode === 'cliente'
                        ? `${formatNumber(clientGroups.length)} cliente(s) • ${formatNumber(totalItems)} linha(s)`
                        : viewMode === 'tipo_cliente'
                          ? `${formatNumber(tipoClienteGroups.length)} tipo(s) de cliente • ${formatNumber(totalItems)} linha(s)`
                          : `${formatNumber(totalItems)} registro(s)`}
                </Badge>
              </CardTitle>
              <CardDescription className="text-xs text-slate-500 mt-0.5">
                Total acumulado no recorte: {formatCurrency(totalValor)} ({formatNumber(totalQtd)}{' '}
                unidades pendentes)
              </CardDescription>
              {ultimaAtualizacaoPedidos && (
                <p className="text-[11px] text-slate-400 mt-1 flex items-center gap-1">
                  <Clock className="w-3 h-3 shrink-0" />
                  <span>
                    Última atualização da coleta:{' '}
                    <span className="font-semibold text-slate-500">
                      {new Date(ultimaAtualizacaoPedidos).toLocaleString('pt-BR', {
                        timeZone: 'America/Sao_Paulo',
                        day: '2-digit',
                        month: '2-digit',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </span>
                </p>
              )}
            </div>

            {/* Controles: Busca rápida e Agrupamento por Cliente */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Buscar pedido, cliente ou item..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0B6E99]/30 focus:border-[#0B6E99] w-52 sm:w-64"
                  />
                </div>
                <Button type="submit" size="sm" variant="secondary" className="text-xs h-8 px-2.5">
                  Filtrar
                </Button>
              </form>
            </div>
          </div>

          {/* Barra de Visualização / Agrupamento (Faturamento / Canal / Por Cliente / Detalhado) */}
          <div className="mt-3 pt-3 border-t border-slate-200/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 text-slate-700 font-bold">
                <Layers className="w-3.5 h-3.5 text-[#0B6E99]" />
                <span className="text-[11px]">Visualização:</span>
              </div>
              <div className="inline-flex rounded-lg bg-slate-200/70 p-0.5 gap-0.5">
                {/* 1. Primeira opção: Sem agrupamento */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('none')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer',
                    viewMode === 'none' || viewMode === 'detalhado'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Visualização direta por linha de pedido"
                >
                  Sem agrupamento
                </button>
                {/* 2. Agrupado por Canal de Faturamento */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('faturamento')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'faturamento'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar e colapsar por Canal de Faturamento (ex: AGIS, Roland) somando todos os valores"
                >
                  <Briefcase className="w-3 h-3" />
                  Agrupado por Canal de Faturamento
                </button>
                {/* 3. Agrupado por Canal */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('canal')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'canal'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar e colapsar por Canal somando todos os valores do canal"
                >
                  <Layers className="w-3 h-3" />
                  Agrupado por Canal
                </button>
                {/* 4. Agrupado por Cliente */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('cliente')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'cliente'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar e colapsar por Cliente somando todos os valores do cliente"
                >
                  <Building2 className="w-3 h-3" />
                  Agrupado por Cliente
                </button>
                {/* 5. Tipo de Cliente */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('tipo_cliente')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'tipo_cliente'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar e colapsar por Tipo de Cliente (ex: Revendas, Atas, Sem tipo) somando todos os valores"
                >
                  <Users className="w-3 h-3" />
                  Tipo de Cliente
                </button>
                {/* 6. Agrupado por Depósito da linha do pedido (Silvio, 09/12/2026) */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('deposito')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                    setExpandedTiposCliente(new Set())
                    setExpandedPedidos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'deposito'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar e colapsar pelo Depósito da linha do pedido somando todos os valores"
                >
                  <Boxes className="w-3 h-3" />
                  Agrupado por Depósito
                </button>
                {/* 7. Agrupado por Pedido */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('pedido')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                    setExpandedTiposCliente(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'pedido'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar e colapsar por Número do Pedido somando todos os valores do pedido"
                >
                  <FileText className="w-3 h-3" />
                  Agrupado por Pedido
                </button>
                {/* 8. Aberto pela ATA / Aberto pela REVENDA — quem ABRIU o pedido */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('aberto_por')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                    setExpandedTiposCliente(new Set())
                    setExpandedPedidos(new Set())
                    setExpandedDepositos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'aberto_por'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar por quem ABRIU o pedido (usuário do SAP): ATA, REVENDA ou Roland interno"
                >
                  <UserPlus className="w-3 h-3" />
                  Aberto por ATA / Revenda
                </button>
                {/* 9. Vendedor ATA / REVENDA — vendedor atribuído ao pedido */}
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('vendedor')
                    setExpandedClients(new Set())
                    setExpandedCanais(new Set())
                    setExpandedFaturamentos(new Set())
                    setExpandedTiposCliente(new Set())
                    setExpandedPedidos(new Set())
                    setExpandedDepositos(new Set())
                  }}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1',
                    viewMode === 'vendedor'
                      ? 'bg-white text-[#0B6E99] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Agrupar pelo VENDEDOR do pedido (código do vendedor no SAP): ATA, REVENDA ou Roland interno"
                >
                  <UserCheck className="w-3 h-3" />
                  Vendedor ATA / Revenda
                </button>
              </div>
            </div>
            {/* Ações de Expandir/Colapsar todos quando agrupado por Canal de Faturamento */}
            {viewMode === 'faturamento' && faturamentoGroups.length > 0 && (
              <div className="flex items-center gap-1.5 self-end sm:self-auto">
                <span className="text-[11px] text-slate-500 font-medium mr-1 hidden sm:inline">
                  {faturamentoGroups.length} canal(is) de fat. •
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={collapseAllFaturamentos}
                  disabled={expandedFaturamentos.size === 0}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Colapsar todos os canais de faturamento (modo consolidado com somas)"
                >
                  <ChevronsDownUp className="w-3 h-3 text-[#0B6E99]" />
                  Colapsar Todos
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={expandAllFaturamentos}
                  disabled={expandedFaturamentos.size === faturamentoGroups.length}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Expandir todos os canais de faturamento para ver os pedidos e itens detalhados"
                >
                  <ChevronsUpDown className="w-3 h-3 text-[#0B6E99]" />
                  Expandir Todos
                </Button>
              </div>
            )}

            {/* Ações de Expandir/Colapsar todos quando agrupado por canal */}
            {viewMode === 'canal' && canalGroups.length > 0 && (
              <div className="flex items-center gap-1.5 self-end sm:self-auto">
                <span className="text-[11px] text-slate-500 font-medium mr-1 hidden sm:inline">
                  {canalGroups.length} canal(is) •
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={collapseAllCanais}
                  disabled={expandedCanais.size === 0}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Colapsar todos os canais (modo consolidado com somas)"
                >
                  <ChevronsDownUp className="w-3 h-3 text-[#0B6E99]" />
                  Colapsar Todos
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={expandAllCanais}
                  disabled={expandedCanais.size === canalGroups.length}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Expandir todos os canais para ver os pedidos e itens detalhados"
                >
                  <ChevronsUpDown className="w-3 h-3 text-[#0B6E99]" />
                  Expandir Todos
                </Button>
              </div>
            )}

            {/* Ações de Expandir/Colapsar todos quando agrupado por cliente */}
            {viewMode === 'cliente' && clientGroups.length > 0 && (
              <div className="flex items-center gap-1.5 self-end sm:self-auto">
                <span className="text-[11px] text-slate-500 font-medium mr-1 hidden sm:inline">
                  {clientGroups.length} cliente(s) •
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={collapseAllClients}
                  disabled={expandedClients.size === 0}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Colapsar todos os clientes (modo consolidado com somas)"
                >
                  <ChevronsDownUp className="w-3 h-3 text-[#0B6E99]" />
                  Colapsar Todos
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={expandAllClients}
                  disabled={expandedClients.size === clientGroups.length}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Expandir todos os clientes para ver os pedidos e itens detalhados"
                >
                  <ChevronsUpDown className="w-3 h-3 text-[#0B6E99]" />
                  Expandir Todos
                </Button>
              </div>
            )}

            {/* Ações de Expandir/Colapsar todos quando agrupado por Tipo de Cliente */}
            {viewMode === 'tipo_cliente' && tipoClienteGroups.length > 0 && (
              <div className="flex items-center gap-1.5 self-end sm:self-auto">
                <span className="text-[11px] text-slate-500 font-medium mr-1 hidden sm:inline">
                  {tipoClienteGroups.length} tipo(s) •
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleExportTipoClienteCSV}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Exportar este relatório consolidado por Tipo de Cliente para CSV"
                >
                  <Download className="w-3 h-3 text-[#0B6E99]" />
                  Exportar CSV
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={collapseAllTiposCliente}
                  disabled={expandedTiposCliente.size === 0}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Colapsar todos os tipos de cliente (modo consolidado com somas)"
                >
                  <ChevronsDownUp className="w-3 h-3 text-[#0B6E99]" />
                  Colapsar Todos
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={expandAllTiposCliente}
                  disabled={expandedTiposCliente.size === tipoClienteGroups.length}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Expandir todos os tipos de cliente para ver os pedidos e itens detalhados"
                >
                  <ChevronsUpDown className="w-3 h-3 text-[#0B6E99]" />
                  Expandir Todos
                </Button>
              </div>
            )}

            {/* Ações de Expandir/Colapsar todos quando agrupado por Pedido */}
            {viewMode === 'pedido' && pedidoGroups.length > 0 && (
              <div className="flex items-center gap-1.5 self-end sm:self-auto">
                <span className="text-[11px] text-slate-500 font-medium mr-1 hidden sm:inline">
                  {pedidoGroups.length} pedido(s) •
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={collapseAllPedidos}
                  disabled={expandedPedidos.size === 0}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Colapsar todos os pedidos (modo consolidado com somas)"
                >
                  <ChevronsDownUp className="w-3 h-3 text-[#0B6E99]" />
                  Colapsar Todos
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={expandAllPedidos}
                  disabled={expandedPedidos.size === pedidoGroups.length}
                  className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold gap-1 shadow-2xs"
                  title="Expandir todos os pedidos para ver as linhas detalhadas"
                >
                  <ChevronsUpDown className="w-3 h-3 text-[#0B6E99]" />
                  Expandir Todos
                </Button>
              </div>
            )}
          </div>

          {/* Filtro Status Linha (posicionado logo abaixo de Sem agrupamento / controles de visualização) */}
          <div className="mt-2.5 pt-2.5 border-t border-slate-200/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 text-slate-700 font-bold">
                <Filter className="w-3.5 h-3.5 text-[#0B6E99]" />
                <span className="text-[11px]">Status Linha:</span>
              </div>
              <div className="inline-flex rounded-lg bg-slate-200/70 p-0.5 gap-0.5">
                <button
                  type="button"
                  onClick={() => handleStatusLinhaChange('todos')}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer',
                    statusLinhaFilter === 'todos'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Visualizar todas as linhas de pedidos (abertas e fechadas)"
                >
                  Todos
                </button>
                <button
                  type="button"
                  onClick={() => handleStatusLinhaChange('Aberta')}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1.5',
                    statusLinhaFilter === 'Aberta'
                      ? 'bg-amber-500 text-white shadow-xs font-black'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Visualizar apenas o que ainda tem aberto para faturar"
                >
                  <span
                    className={cn(
                      'inline-block w-1.5 h-1.5 rounded-full',
                      statusLinhaFilter === 'Aberta' ? 'bg-amber-100' : 'bg-amber-500',
                    )}
                  />
                  Aberta
                </button>
                <button
                  type="button"
                  onClick={() => handleStatusLinhaChange('Fechada')}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1.5',
                    statusLinhaFilter === 'Fechada'
                      ? 'bg-slate-700 text-white shadow-xs font-black'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Visualizar apenas linhas fechadas"
                >
                  <span
                    className={cn(
                      'inline-block w-1.5 h-1.5 rounded-full',
                      statusLinhaFilter === 'Fechada' ? 'bg-slate-300' : 'bg-slate-500',
                    )}
                  />
                  Fechada
                </button>
                <button
                  type="button"
                  onClick={() => handleStatusLinhaChange('ComEstoque')}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1.5',
                    statusLinhaFilter === 'ComEstoque'
                      ? 'bg-emerald-600 text-white shadow-xs font-black'
                      : 'text-emerald-700 hover:bg-emerald-50',
                  )}
                  title="Pedidos em aberto em que TODAS as linhas abertas têm saldo no depósito 01 ou 30"
                >
                  <span
                    className={cn(
                      'inline-block w-1.5 h-1.5 rounded-full',
                      statusLinhaFilter === 'ComEstoque' ? 'bg-emerald-200' : 'bg-emerald-500',
                    )}
                  />
                  Com Estoque
                </button>
                {/* SEM ESTOQUE — pedido do Silvio (15/12/2026): complemento do Com
                    Estoque. Fundo vermelho quando ativo, como ele pediu. */}
                <button
                  type="button"
                  onClick={() => handleStatusLinhaChange('SemEstoque')}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1.5',
                    statusLinhaFilter === 'SemEstoque'
                      ? 'bg-rose-600 text-white shadow-xs font-black'
                      : 'text-rose-700 hover:bg-rose-50',
                  )}
                  title="Mostra SOMENTE as linhas abertas sem saldo nos depósitos 01 e 30 (o item a comprar)"
                >
                  <span
                    className={cn(
                      'inline-block w-1.5 h-1.5 rounded-full',
                      statusLinhaFilter === 'SemEstoque' ? 'bg-rose-200' : 'bg-rose-500',
                    )}
                  />
                  Sem Estoque
                </button>
                <button
                  type="button"
                  onClick={() => handleStatusLinhaChange('Parcial')}
                  className={cn(
                    'px-2.5 py-1 text-[11px] font-bold rounded-md transition-all cursor-pointer flex items-center gap-1.5',
                    statusLinhaFilter === 'Parcial'
                      ? 'bg-violet-600 text-white shadow-xs font-black'
                      : 'text-slate-600 hover:text-slate-900',
                  )}
                  title="Pedidos com linhas abertas E fechadas: parte do pedido já foi entregue e parte ainda aguarda faturar ou está em trânsito"
                >
                  <span
                    className={cn(
                      'inline-block w-1.5 h-1.5 rounded-full',
                      statusLinhaFilter === 'Parcial' ? 'bg-violet-200' : 'bg-violet-500',
                    )}
                  />
                  Parcial
                </button>
              </div>
              {statusLinhaFilter === 'Aberta' && (
                <span className="text-[11px] text-amber-800 bg-amber-50 font-semibold px-2 py-0.5 rounded border border-amber-200/80">
                  Filtro ativo: visualizando o que ainda está em aberto para faturar
                </span>
              )}
              {statusLinhaFilter === 'Parcial' && (
                <span className="text-[11px] text-violet-900 bg-violet-50 font-semibold px-2 py-0.5 rounded border border-violet-200/80">
                  Filtro ativo: pedidos atendidos em parte — já houve entrega e ainda há item a
                  faturar
                </span>
              )}
              {statusLinhaFilter === 'ComEstoque' && (
                <span className="text-[11px] text-emerald-800 bg-emerald-50 font-semibold px-2 py-0.5 rounded border border-emerald-200/80">
                  Filtro ativo: pedidos cujas linhas abertas têm saldo nos depósitos 01 ou 30
                </span>
              )}
              {statusLinhaFilter === 'SemEstoque' && (
                <span className="text-[11px] text-rose-900 bg-rose-50 font-semibold px-2 py-0.5 rounded border border-rose-200/80">
                  Filtro ativo: linhas abertas sem saldo nos depósitos 01 e 30 — é o que falta
                  comprar
                </span>
              )}
            </div>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          <div className="max-h-[65vh] overflow-auto border-b border-gray-100">
            {/* Dois agrupamentos novos (14/12/2026): quem ABRIU e VENDEDOR.
                Tabela própria, com cabeçalho e total, porque o <thead> abaixo è
                compartilhado por 8 modos e não tem as colunas Grupo/Clientes. */}
            {(viewMode === 'aberto_por' || viewMode === 'vendedor') && (
              <PedidosAbertosGrupoAtaRevenda
                pedidos={allFilteredPedidos.length > 0 ? allFilteredPedidos : paginatedPedidos}
                modo={viewMode === 'aberto_por' ? 'emissor' : 'vendedor'}
              />
            )}
            {/* A tabela compartilhada some nos dois modos novos */}
            <div className={viewMode === 'aberto_por' || viewMode === 'vendedor' ? 'hidden' : ''}>
              <table className="w-full text-left border-collapse text-xs min-w-[1000px]">
                <thead className="sticky top-0 z-20 bg-slate-100 shadow-2xs">
                  {viewMode === 'tipo_cliente' ||
                  viewMode === 'none' ||
                  viewMode === 'detalhado' ? (
                    <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200 uppercase tracking-wider text-[11px]">
                      {viewMode === 'tipo_cliente' && (
                        <th className="py-3 px-2 w-10 text-center sticky top-0 bg-slate-100">
                          <Layers className="w-3.5 h-3.5 mx-auto text-slate-400" />
                        </th>
                      )}
                      {renderThHeader('Cliente (Código)', 'nome_cliente', '')}
                      {renderThHeader('Valor em Aberto', 'valor_em_aberto', 'text-right')}
                      {renderThHeader('Canal / Deploy', 'nome_canal', '')}
                      {renderThHeader('Nº Pedido / Linha', 'numero_pedido', '')}
                      {renderThHeader('Data', 'data_pedido', '')}
                      {renderThHeader('Tipo de Cliente', 'tipo_cliente', '')}
                      {renderThHeader('Status Linha', 'status_linha', 'text-center', true)}
                      {renderThHeader('Estoque / Trânsito', 'em_estoque', 'text-center', true)}
                      {renderThHeader('Status do Cadastro', 'status_cadastro', '')}
                      {renderThHeader('Tipo de PN', 'tipo_pn', '')}
                      {renderThHeader('Item', 'codigo_item', '')}
                      {renderThHeader('Qtde', 'qtd_aberto', 'text-center', true)}
                      {renderThHeader('Preço', 'preco_apos_desconto', 'text-right')}
                      {viewMode !== 'tipo_cliente' &&
                        renderThHeader('Vendedor', 'nome_vendedor', '')}
                    </tr>
                  ) : (
                    <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200 uppercase tracking-wider text-[11px]">
                      <th className="py-3 px-2 w-10 text-center sticky top-0 bg-slate-100">
                        <Layers className="w-3.5 h-3.5 mx-auto text-slate-400" />
                      </th>
                      {renderThHeader('Cliente (Código)', 'nome_cliente', '')}
                      {renderThHeader('Valor em Aberto', 'valor_em_aberto', 'text-right')}
                      {renderThHeader('Nº Pedido / Linha', 'numero_pedido', '')}
                      {renderThHeader('Canal / Deploy', 'nome_canal', '')}
                      {renderThHeader('Data', 'data_pedido', '')}
                      {renderThHeader('Tipo de Cliente', 'tipo_cliente', '')}
                      {renderThHeader('Status Linha', 'status_linha', 'text-center', true)}
                      {renderThHeader('Estoque / Trânsito', 'em_estoque', 'text-center', true)}
                      {renderThHeader('Status do Cadastro', 'status_cadastro', '')}
                      {renderThHeader('Tipo de PN', 'tipo_pn', '')}
                      {renderThHeader('Item', 'codigo_item', '')}
                      {renderThHeader('Qtde', 'qtd_aberto', 'text-center', true)}
                      {renderThHeader('Preço', 'preco_apos_desconto', 'text-right')}
                      {renderThHeader('Vendedor', 'nome_vendedor', '')}
                    </tr>
                  )}
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {loading ? (
                    <tr>
                      <td
                        colSpan={viewMode === 'none' || viewMode === 'detalhado' ? 14 : 15}
                        className="p-8 text-center text-slate-400"
                      >
                        <div className="flex items-center justify-center gap-2">
                          <div className="w-4 h-4 border-2 border-[#0B6E99] border-t-transparent rounded-full animate-spin" />
                          <span>Carregando pedidos em aberto...</span>
                        </div>
                      </td>
                    </tr>
                  ) : (
                      viewMode === 'faturamento'
                        ? faturamentoGroups.length === 0
                        : viewMode === 'canal'
                          ? canalGroups.length === 0
                          : viewMode === 'cliente'
                            ? clientGroups.length === 0
                            : viewMode === 'tipo_cliente'
                              ? tipoClienteGroups.length === 0
                              : viewMode === 'pedido'
                                ? pedidoGroups.length === 0
                                : paginatedPedidos.length === 0
                    ) ? (
                    <tr>
                      <td
                        colSpan={viewMode !== 'none' && viewMode !== 'detalhado' ? 14 : 13}
                        className="p-12 text-center text-slate-400"
                      >
                        <AlertCircle className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                        <p className="font-semibold text-slate-600">
                          Nenhum pedido em aberto encontrado
                        </p>
                        <p className="text-xs text-slate-400 mt-1">
                          Verifique os filtros selecionados ou importe a planilha do SAP na tela de
                          importação.
                        </p>
                      </td>
                    </tr>
                  ) : viewMode === 'faturamento' ? (
                    /* MODO AGRUPADO / COLAPSÁVEL POR CANAL DE FATURAMENTO */
                    faturamentoGroups.map((group) => {
                      const isExpanded = expandedFaturamentos.has(group.key)
                      return (
                        <React.Fragment key={group.key}>
                          {/* Linha Consolidada do Canal de Faturamento (Cabeçalho com soma de todos os valores) */}
                          <tr
                            onClick={() => toggleFaturamentoGroup(group.key)}
                            className={cn(
                              'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                              isExpanded
                                ? 'bg-blue-50/80 hover:bg-blue-100/70 text-slate-900'
                                : 'bg-slate-50/90 hover:bg-slate-100/80 text-slate-800',
                            )}
                            title={
                              isExpanded
                                ? 'Clique para recolher pedidos do canal de faturamento'
                                : 'Clique para expandir pedidos do canal de faturamento'
                            }
                          >
                            {/* Toggle */}
                            <td className="py-2.5 px-2 text-center align-middle">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleFaturamentoGroup(group.key)
                                }}
                                className="p-1 rounded hover:bg-blue-200/60 text-blue-800 focus:outline-hidden transition-colors"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4 text-[#0B6E99]" />
                                ) : (
                                  <ChevronRight className="w-4 h-4 text-slate-500" />
                                )}
                              </button>
                            </td>
                            <td className="p-3 min-w-[200px]">
                              <div className="font-bold text-slate-800 text-xs">
                                {group.totalClientes} cliente(s) distinto(s)
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {group.items.length} itens no canal
                              </div>
                            </td>
                            <td className="p-3 text-right whitespace-nowrap font-black text-blue-900 text-sm bg-blue-100/40">
                              {formatCurrency(group.totalValorEmAberto)}
                            </td>
                            <td className="p-3 whitespace-nowrap min-w-[180px]">
                              {group.key === 'SEM_FATURAMENTO' ? (
                                <span className="text-slate-500 font-bold italic">
                                  Sem Canal de Faturamento
                                </span>
                              ) : (
                                <div className="space-y-0.5">
                                  <span className="inline-block text-xs font-black text-[#0B6E99]">
                                    {group.canal_faturamento}
                                  </span>
                                  <div className="text-[10px] text-slate-500 font-semibold">
                                    Canal de Faturamento
                                  </div>
                                </div>
                              )}
                            </td>
                            <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                              <Badge
                                variant="outline"
                                className="text-xs bg-white text-[#0B6E99] border-sky-200 font-bold"
                              >
                                {group.totalPedidos} pedido(s) • {group.totalLinhas} lin.
                              </Badge>
                            </td>
                            <td className="p-3 text-slate-500 whitespace-nowrap text-[11px]">
                              {isExpanded ? 'Detalhamento ▼' : 'Consolidado ▲'}
                            </td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <Badge
                                variant="secondary"
                                className="text-[10px] font-bold bg-blue-100 text-blue-950 border border-blue-200"
                              >
                                {isExpanded ? 'Expandido' : 'Colapsado'}
                              </Badge>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap text-[10px] text-slate-400 font-medium">
                              {isExpanded ? 'Recolher ▲' : 'Ver pedidos ▼'}
                            </td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-slate-600 text-[11px]">
                              <span className="font-bold text-slate-800">
                                {group.totalLinhas} item(ns)
                              </span>
                              <span className="text-slate-400 ml-1">pendente(s)</span>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <div className="font-extrabold text-slate-900">
                                {formatNumber(group.totalQtdAberto)}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                de {formatNumber(group.totalQtdSolicitada)} solicit.
                              </div>
                            </td>
                            <td className="p-3 text-right text-slate-600 whitespace-nowrap font-medium text-[11px]">
                              {group.totalQtdAberto > 0
                                ? formatCurrency(group.totalValorEmAberto / group.totalQtdAberto)
                                : '-'}
                              <span className="block text-[9px] text-slate-400">preço médio</span>
                            </td>
                          </tr>

                          {/* Linhas detalhadas quando canal de faturamento expandido */}
                          {isExpanded &&
                            group.items.map((item) => (
                              <tr
                                key={item.id}
                                className="bg-white hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                              >
                                <td className="py-2.5 px-2 text-center text-slate-300">
                                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-300" />
                                </td>
                                <td className="p-3 min-w-[200px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_cliente}
                                  >
                                    {item.nome_cliente || 'Cliente não identificado'}
                                  </div>
                                  {item.codigo_cliente && (
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {item.codigo_cliente}
                                    </div>
                                  )}
                                </td>
                                <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                                  {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {item.nome_canal ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                        {item.nome_canal}
                                      </span>
                                      {item.deploy && (
                                        <div className="text-[10px] text-slate-500 font-medium">
                                          Deploy: {item.deploy}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <span className="text-slate-400 text-[11px] italic">—</span>
                                  )}
                                </td>
                                <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-mono text-xs text-[#0B6E99] font-bold">
                                      {item.numero_pedido}
                                    </span>
                                    <span className="text-[11px] text-slate-400">
                                      / L{item.linha}
                                    </span>
                                  </div>
                                </td>
                                <td className="p-3 text-slate-600 whitespace-nowrap">
                                  {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoClienteBadge(resolveClienteInfo(item).tipo_cliente)}
                                </td>
                                <td className="p-3 text-center whitespace-nowrap">
                                  <Badge
                                    variant="outline"
                                    className={
                                      item.status_linha?.toLowerCase() === 'fechada'
                                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                                        : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                                    }
                                  >
                                    {item.status_linha || 'Aberta'}
                                  </Badge>
                                </td>
                                <td className="p-3 text-center whitespace-nowrap text-[11px]">
                                  <div className="flex items-center justify-center gap-2">
                                    <span
                                      className={`font-semibold ${
                                        item.em_estoque > 0 ? 'text-emerald-600' : 'text-slate-400'
                                      }`}
                                      title="Em Estoque"
                                    >
                                      Est: {formatNumber(item.em_estoque)}
                                    </span>
                                    <span className="text-slate-300">|</span>
                                    <span
                                      className={`font-semibold ${
                                        item.em_transito > 0 ? 'text-sky-600' : 'text-slate-400'
                                      }`}
                                      title="Em Trânsito"
                                    >
                                      Trân: {formatNumber(item.em_transito)}
                                    </span>
                                  </div>
                                  {renderDepositoInfo(item)}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderStatusCadastroCell(
                                    resolveClienteInfo(item).status_cadastro,
                                  )}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                                </td>
                                <td className="p-3 min-w-[220px]">
                                  <div className="font-mono text-xs font-semibold text-slate-800">
                                    {item.codigo_item || '-'}
                                  </div>
                                  <div
                                    className="text-[11px] text-slate-600 truncate"
                                    title={item.descricao_item}
                                  >
                                    {item.descricao_item || '-'}
                                  </div>
                                  {item.grupo_item && (
                                    <span className="inline-block text-[10px] text-slate-400 uppercase tracking-tight mt-0.5">
                                      Grupo: {item.grupo_item}
                                    </span>
                                  )}
                                </td>
                                <td className="p-3 text-center whitespace-nowrap">
                                  <div className="font-bold text-slate-900">
                                    {formatNumber(item.qtd_aberto)}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    de {formatNumber(item.qtd_solicitada)} ped.
                                  </div>
                                </td>
                                <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                                  {formatCurrency(
                                    Number(item.preco_apos_desconto) ||
                                      Number(item.preco_unitario) ||
                                      0,
                                  )}
                                  {Number(item.desconto_percentual) > 0 && (
                                    <span className="block text-[10px] text-rose-500">
                                      -{Math.round(Number(item.desconto_percentual))}%
                                    </span>
                                  )}
                                </td>
                                <td className="p-3 min-w-[170px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_vendedor}
                                  >
                                    {item.nome_vendedor || '-'}
                                  </div>
                                </td>
                              </tr>
                            ))}
                        </React.Fragment>
                      )
                    })
                  ) : viewMode === 'canal' ? (
                    /* MODO AGRUPADO / COLAPSÁVEL POR CANAL */
                    canalGroups.map((group) => {
                      const isExpanded = expandedCanais.has(group.key)
                      return (
                        <React.Fragment key={group.key}>
                          {/* Linha Consolidada do Canal (Cabeçalho com soma de todos os valores) */}
                          <tr
                            onClick={() => toggleCanalGroup(group.key)}
                            className={cn(
                              'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                              isExpanded
                                ? 'bg-cyan-50/70 hover:bg-cyan-100/60 text-slate-900'
                                : 'bg-slate-50/90 hover:bg-slate-100/80 text-slate-800',
                            )}
                            title={
                              isExpanded
                                ? 'Clique para recolher pedidos do canal'
                                : 'Clique para expandir pedidos do canal'
                            }
                          >
                            {/* Toggle */}
                            <td className="py-2.5 px-2 text-center align-middle">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleCanalGroup(group.key)
                                }}
                                className="p-1 rounded hover:bg-cyan-200/60 text-cyan-800 focus:outline-hidden transition-colors"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4 text-[#0B6E99]" />
                                ) : (
                                  <ChevronRight className="w-4 h-4 text-slate-500" />
                                )}
                              </button>
                            </td>
                            <td className="p-3 min-w-[200px]">
                              <div className="font-bold text-slate-800 text-xs">
                                {group.totalClientes} cliente(s) distinto(s)
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {group.items.length} itens no canal
                              </div>
                            </td>
                            <td className="p-3 text-right whitespace-nowrap font-black text-cyan-900 text-sm bg-cyan-100/40">
                              {formatCurrency(group.totalValorEmAberto)}
                            </td>
                            <td className="p-3 whitespace-nowrap min-w-[180px]">
                              {group.key === 'SEM_CANAL' ? (
                                <span className="text-slate-500 font-bold italic">Sem Canal</span>
                              ) : (
                                <div className="space-y-0.5">
                                  <span className="inline-block text-xs font-black text-[#0B6E99]">
                                    {group.nome_canal}
                                  </span>
                                  {group.deploy && (
                                    <div className="text-[10px] text-slate-500 font-semibold">
                                      Deploy: {group.deploy}
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                              <Badge
                                variant="outline"
                                className="text-xs bg-white text-[#0B6E99] border-sky-200 font-bold"
                              >
                                {group.totalPedidos} pedido(s) • {group.totalLinhas} lin.
                              </Badge>
                            </td>
                            <td className="p-3 text-slate-500 whitespace-nowrap text-[11px]">
                              {isExpanded ? 'Detalhamento ▼' : 'Consolidado ▲'}
                            </td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <Badge
                                variant="secondary"
                                className="text-[10px] font-bold bg-cyan-100 text-cyan-950 border border-cyan-200"
                              >
                                {isExpanded ? 'Expandido' : 'Colapsado'}
                              </Badge>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap text-[10px] text-slate-400 font-medium">
                              {isExpanded ? 'Recolher ▲' : 'Ver pedidos ▼'}
                            </td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-slate-600 text-[11px]">
                              <span className="font-bold text-slate-800">
                                {group.totalLinhas} item(ns)
                              </span>
                              <span className="text-slate-400 ml-1">pendente(s)</span>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <div className="font-extrabold text-slate-900">
                                {formatNumber(group.totalQtdAberto)}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                de {formatNumber(group.totalQtdSolicitada)} solicit.
                              </div>
                            </td>
                            <td className="p-3 text-right text-slate-600 whitespace-nowrap font-medium text-[11px]">
                              {group.totalQtdAberto > 0
                                ? formatCurrency(group.totalValorEmAberto / group.totalQtdAberto)
                                : '-'}
                              <span className="block text-[9px] text-slate-400">preço médio</span>
                            </td>
                          </tr>

                          {/* Linhas detalhadas quando canal expandido */}
                          {isExpanded &&
                            group.items.map((item) => (
                              <tr
                                key={item.id}
                                className="bg-white hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                              >
                                <td className="py-2.5 px-2 text-center text-slate-300">
                                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-300" />
                                </td>
                                <td className="p-3 min-w-[200px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_cliente}
                                  >
                                    {item.nome_cliente || 'Cliente não identificado'}
                                  </div>
                                  {item.codigo_cliente && (
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {item.codigo_cliente}
                                    </div>
                                  )}
                                </td>
                                <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                                  {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {item.nome_canal ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                        {item.nome_canal}
                                      </span>
                                      {item.deploy && (
                                        <div className="text-[10px] text-slate-500 font-medium">
                                          Deploy: {item.deploy}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <span className="text-slate-400 text-[11px] italic">—</span>
                                  )}
                                </td>
                                <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-mono text-xs text-[#0B6E99] font-bold">
                                      {item.numero_pedido}
                                    </span>
                                    <span className="text-[11px] text-slate-400">
                                      / L{item.linha}
                                    </span>
                                  </div>
                                </td>
                                <td className="p-3 text-slate-600 whitespace-nowrap">
                                  {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoClienteBadge(resolveClienteInfo(item).tipo_cliente)}
                                </td>
                                <td className="p-3 text-center whitespace-nowrap">
                                  <Badge
                                    variant="outline"
                                    className={
                                      item.status_linha?.toLowerCase() === 'fechada'
                                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                                        : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                                    }
                                  >
                                    {item.status_linha || 'Aberta'}
                                  </Badge>
                                </td>
                                <td className="p-3 text-center whitespace-nowrap text-[11px]">
                                  <div className="flex items-center justify-center gap-2">
                                    <span
                                      className={`font-semibold ${
                                        item.em_estoque > 0 ? 'text-emerald-600' : 'text-slate-400'
                                      }`}
                                      title="Em Estoque"
                                    >
                                      Est: {formatNumber(item.em_estoque)}
                                    </span>
                                    <span className="text-slate-300">|</span>
                                    <span
                                      className={`font-semibold ${
                                        item.em_transito > 0 ? 'text-sky-600' : 'text-slate-400'
                                      }`}
                                      title="Em Trânsito"
                                    >
                                      Trân: {formatNumber(item.em_transito)}
                                    </span>
                                  </div>
                                  {renderDepositoInfo(item)}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderStatusCadastroCell(
                                    resolveClienteInfo(item).status_cadastro,
                                  )}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                                </td>
                                <td className="p-3 min-w-[220px]">
                                  <div className="font-mono text-xs font-semibold text-slate-800">
                                    {item.codigo_item || '-'}
                                  </div>
                                  <div
                                    className="text-[11px] text-slate-600 truncate"
                                    title={item.descricao_item}
                                  >
                                    {item.descricao_item || '-'}
                                  </div>
                                  {item.grupo_item && (
                                    <span className="inline-block text-[10px] text-slate-400 uppercase tracking-tight mt-0.5">
                                      Grupo: {item.grupo_item}
                                    </span>
                                  )}
                                </td>
                                <td className="p-3 text-center whitespace-nowrap">
                                  <div className="font-bold text-slate-900">
                                    {formatNumber(item.qtd_aberto)}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    de {formatNumber(item.qtd_solicitada)} ped.
                                  </div>
                                </td>
                                <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                                  {formatCurrency(
                                    Number(item.preco_apos_desconto) ||
                                      Number(item.preco_unitario) ||
                                      0,
                                  )}
                                  {Number(item.desconto_percentual) > 0 && (
                                    <span className="block text-[10px] text-rose-500">
                                      -{Math.round(Number(item.desconto_percentual))}%
                                    </span>
                                  )}
                                </td>
                                <td className="p-3 min-w-[170px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_vendedor}
                                  >
                                    {item.nome_vendedor || '-'}
                                  </div>
                                </td>
                              </tr>
                            ))}
                        </React.Fragment>
                      )
                    })
                  ) : viewMode === 'cliente' ? (
                    /* MODO AGRUPADO / COLAPSÁVEL POR CLIENTE */
                    clientGroups.map((group) => {
                      const isExpanded = expandedClients.has(group.key)
                      return (
                        <React.Fragment key={group.key}>
                          {/* Linha Consolidada do Cliente (Cabeçalho com soma de todos os valores) */}
                          <tr
                            onClick={() => toggleClientGroup(group.key)}
                            className={cn(
                              'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                              isExpanded
                                ? 'bg-amber-50/70 hover:bg-amber-100/60 text-slate-900'
                                : 'bg-slate-50/90 hover:bg-slate-100/80 text-slate-800',
                            )}
                            title={
                              isExpanded
                                ? 'Clique para recolher pedidos do cliente'
                                : 'Clique para expandir pedidos do cliente'
                            }
                          >
                            {/* Toggle */}
                            <td className="py-2.5 px-2 text-center align-middle">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleClientGroup(group.key)
                                }}
                                className="p-1 rounded hover:bg-amber-200/60 text-amber-800 focus:outline-hidden transition-colors"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4 text-amber-700" />
                                ) : (
                                  <ChevronRight className="w-4 h-4 text-slate-500" />
                                )}
                              </button>
                            </td>
                            <td className="p-3 min-w-[200px]">
                              <div
                                className="font-extrabold text-slate-900 truncate"
                                title={group.nome_cliente}
                              >
                                {group.nome_cliente}
                              </div>
                              {group.codigo_cliente && (
                                <div className="text-[11px] text-slate-500 font-mono font-bold">
                                  Cód: {group.codigo_cliente}
                                </div>
                              )}
                            </td>
                            <td className="p-3 text-right whitespace-nowrap font-black text-amber-800 text-sm bg-amber-100/40">
                              {formatCurrency(group.totalValorEmAberto)}
                            </td>
                            <td className="p-3 whitespace-nowrap min-w-[180px]">
                              {group.nome_canal ? (
                                <div className="space-y-0.5">
                                  <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                    {group.nome_canal}
                                  </span>
                                  {group.deploy && (
                                    <div className="text-[10px] text-slate-500 font-medium">
                                      Deploy: {group.deploy}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-slate-400 text-[11px] italic">—</span>
                              )}
                            </td>
                            <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                              <Badge
                                variant="outline"
                                className="text-xs bg-white text-[#0B6E99] border-sky-200 font-bold"
                              >
                                {group.totalPedidos} pedido(s) • {group.totalLinhas} lin.
                              </Badge>
                            </td>
                            <td className="p-3 text-slate-500 whitespace-nowrap text-[11px]">
                              {isExpanded ? 'Detalhamento ▼' : 'Consolidado ▲'}
                            </td>
                            <td className="p-3 whitespace-nowrap">
                              {(() => {
                                const clientCod = (group.codigo_cliente || '').trim().toUpperCase()
                                const clientInfo = clientCod
                                  ? tiposClienteMap[clientCod]
                                  : undefined
                                return renderTipoClienteBadge(clientInfo?.tipo_cliente)
                              })()}
                            </td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <Badge
                                variant="secondary"
                                className="text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-200"
                              >
                                {isExpanded ? 'Expandido' : 'Colapsado'}
                              </Badge>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap text-[10px] text-slate-400 font-medium">
                              {isExpanded ? 'Recolher ▲' : 'Ver itens ▼'}
                            </td>
                            <td className="p-3 whitespace-nowrap">
                              {(() => {
                                const clientCod = (group.codigo_cliente || '').trim().toUpperCase()
                                const clientInfo = clientCod
                                  ? tiposClienteMap[clientCod]
                                  : undefined
                                return renderStatusCadastroCell(clientInfo?.status_cadastro)
                              })()}
                            </td>
                            <td className="p-3 whitespace-nowrap">
                              {(() => {
                                const clientCod = (group.codigo_cliente || '').trim().toUpperCase()
                                const clientInfo = clientCod
                                  ? tiposClienteMap[clientCod]
                                  : undefined
                                return renderTipoPnCell(clientInfo?.tipo_pn)
                              })()}
                            </td>
                            <td className="p-3 text-slate-600 text-[11px]">
                              <span className="font-bold text-slate-800">
                                {group.totalLinhas} item(ns)
                              </span>
                              <span className="text-slate-400 ml-1">pendente(s)</span>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <div className="font-extrabold text-slate-900">
                                {formatNumber(group.totalQtdAberto)}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                de {formatNumber(group.totalQtdSolicitada)} solicit.
                              </div>
                            </td>
                            <td className="p-3 text-right text-slate-600 whitespace-nowrap font-medium text-[11px]">
                              {group.totalQtdAberto > 0
                                ? formatCurrency(group.totalValorEmAberto / group.totalQtdAberto)
                                : '-'}
                              <span className="block text-[9px] text-slate-400">preço médio</span>
                            </td>
                            <td className="p-3 min-w-[170px]">
                              {(() => {
                                const primeiroItem = group.items[0]
                                const nomV = primeiroItem?.nome_vendedor
                                if (!nomV) return <span className="text-slate-300">-</span>
                                return (
                                  <div className="font-medium text-slate-800 truncate" title={nomV}>
                                    {nomV || '-'}
                                  </div>
                                )
                              })()}
                            </td>
                          </tr>

                          {/* Linhas detalhadas: cascata Cliente > Status Linha no filtro 'Parcial' */}
                          {isExpanded &&
                            (() => {
                              // A cascata por disponibilidade vale no 'Parcial' e no 'Aberta'.
                              // (No 'Aberta' nao ha linha fechada, entao esse sub-grupo simplesmente
                              // nao aparece; sobram Estoque Fisico, Transito e Zero.)
                              if (
                                statusLinhaFilter !== 'Parcial' &&
                                statusLinhaFilter !== 'Aberta' &&
                                statusLinhaFilter !== 'ComEstoque'
                              ) {
                                return group.items.map((item) => (
                                  <tr
                                    key={item.id}
                                    className="bg-white hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                                  >
                                    <td className="py-2.5 px-2 text-center text-slate-300">
                                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-300" />
                                    </td>
                                    <td className="p-3 min-w-[200px]">
                                      <div
                                        className="font-medium text-slate-800 truncate"
                                        title={item.nome_cliente}
                                      >
                                        {item.nome_cliente || 'Cliente não identificado'}
                                      </div>
                                      {item.codigo_cliente && (
                                        <div className="text-[11px] text-slate-400 font-mono">
                                          {item.codigo_cliente}
                                        </div>
                                      )}
                                    </td>
                                    <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                                      {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                    </td>
                                    <td className="p-3 whitespace-nowrap">
                                      {item.nome_canal ? (
                                        <div className="space-y-0.5">
                                          <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                            {item.nome_canal}
                                          </span>
                                          {item.deploy && (
                                            <div className="text-[10px] text-slate-500 font-medium">
                                              Deploy: {item.deploy}
                                            </div>
                                          )}
                                        </div>
                                      ) : (
                                        <span className="text-slate-400 text-[11px] italic">—</span>
                                      )}
                                    </td>
                                    <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                                      <div className="flex items-center gap-1.5">
                                        <span className="font-mono text-xs text-[#0B6E99] font-bold">
                                          {item.numero_pedido}
                                        </span>
                                        <span className="text-[11px] text-slate-400">
                                          / L{item.linha}
                                        </span>
                                      </div>
                                    </td>
                                    <td className="p-3 text-slate-600 whitespace-nowrap">
                                      {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                    </td>
                                    <td className="p-3 whitespace-nowrap">
                                      {renderTipoClienteBadge(
                                        resolveClienteInfo(item).tipo_cliente,
                                      )}
                                    </td>
                                    <td className="p-3 text-center whitespace-nowrap">
                                      <Badge
                                        variant="outline"
                                        className={
                                          item.status_linha?.toLowerCase() === 'fechada'
                                            ? 'bg-slate-100 text-slate-600 border-slate-200'
                                            : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                                        }
                                      >
                                        {item.status_linha || 'Aberta'}
                                      </Badge>
                                    </td>
                                    <td className="p-3 text-center whitespace-nowrap text-[11px]">
                                      <div className="flex items-center justify-center gap-2">
                                        <span
                                          className={`font-semibold ${
                                            item.em_estoque > 0
                                              ? 'text-emerald-600'
                                              : 'text-slate-400'
                                          }`}
                                          title="Em Estoque"
                                        >
                                          Est: {formatNumber(item.em_estoque)}
                                        </span>
                                        <span className="text-slate-300">|</span>
                                        <span
                                          className={`font-semibold ${
                                            item.em_transito > 0 ? 'text-sky-600' : 'text-slate-400'
                                          }`}
                                          title="Em Trânsito"
                                        >
                                          Trân: {formatNumber(item.em_transito)}
                                        </span>
                                      </div>
                                      {renderDepositoInfo(item)}
                                    </td>
                                    <td className="p-3 whitespace-nowrap">
                                      {renderStatusCadastroCell(
                                        resolveClienteInfo(item).status_cadastro,
                                      )}
                                    </td>
                                    <td className="p-3 whitespace-nowrap">
                                      {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                                    </td>
                                    <td className="p-3 min-w-[220px]">
                                      <div className="font-mono text-xs font-semibold text-slate-800">
                                        {item.codigo_item || '-'}
                                      </div>
                                      <div
                                        className="text-[11px] text-slate-600 truncate"
                                        title={item.descricao_item}
                                      >
                                        {item.descricao_item || '-'}
                                      </div>
                                      {item.grupo_item && (
                                        <span className="inline-block text-[10px] text-slate-400 uppercase tracking-tight mt-0.5">
                                          Grupo: {item.grupo_item}
                                        </span>
                                      )}
                                    </td>
                                    <td className="p-3 text-center whitespace-nowrap">
                                      <div className="font-bold text-slate-900">
                                        {formatNumber(item.qtd_aberto)}
                                      </div>
                                      <div className="text-[10px] text-slate-400">
                                        de {formatNumber(item.qtd_solicitada)} ped.
                                      </div>
                                    </td>
                                    <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                                      {formatCurrency(
                                        Number(item.preco_apos_desconto) ||
                                          Number(item.preco_unitario) ||
                                          0,
                                      )}
                                      {Number(item.desconto_percentual) > 0 && (
                                        <span className="block text-[10px] text-rose-500">
                                          -{Math.round(Number(item.desconto_percentual))}%
                                        </span>
                                      )}
                                    </td>
                                    <td className="p-3 min-w-[170px]">
                                      <div
                                        className="font-medium text-slate-800 truncate"
                                        title={item.nome_vendedor}
                                      >
                                        {item.nome_vendedor || '-'}
                                      </div>
                                    </td>
                                  </tr>
                                ))
                              }
                              // CASCATA: agrupa as linhas do cliente por status — aberta (aguardando
                              // faturar / em transito) e fechada (item ja entregue ao cliente).
                              const porStatus: Record<string, typeof group.items> = {
                                aberta: [],
                                fechada: [],
                              }
                              for (const item of group.items) {
                                if (normalizaStatusLinha(item) === 'fechada')
                                  porStatus.fechada.push(item)
                                else porStatus.aberta.push(item)
                              }
                              // Terceiro nivel: 'Aberta' se divide pela disponibilidade do item.
                              //
                              // REGRA DO SILVIO (08/12/2026):
                              //   estoque  = tem saldo físico NO DEPÓSITO 01 (o oficial de vendas)
                              //   transito = sem físico em 01, mas com trânsito
                              //   outros   = sem físico e sem trânsito, MAS existe estoque
                              //              num depósito VENDÁVEL que não é o da linha
                              //              (20 Itajaí ou 30 Terceiros) — é o caso em que o
                              //              Comercial pede transferência do 30 para o 01
                              //   zero     = não existe em lugar nenhum vendável
                              //
                              // POR QUE 4 ESTADOS E NÃO 3: o nó antigo "Aberta (Zero)" juntava
                              // "não tem no meu depósito" com "não tem em lugar nenhum", e era
                              // por isso que o gerente não achava o item do depósito 30.
                              // Agora o nó de 'outros' EXIGE que exista estoque em outro
                              // depósito vendável e diz QUAL (badge "30 · Terceiros: 12 un").
                              // DEPÓSITO 30 (Silvio, 09/12/2026): a ordem importa e cada linha
                              // cai em UM nó só, para os totais fecharem.
                              //   1º tem no 01  -> 'estoque'
                              //   2º tem trânsito -> 'transito'
                              //   3º tem no 30 (Terceiros) -> 'dep30'   <-- nó novo
                              //   4º tem em outro vendável (20) -> 'outros'
                              //   5º não tem em lugar nenhum -> 'zero'
                              // O nó do 30 vem antes de 'outros' porque é o caso que ele pediu
                              // e a fonte é confiável (estoque_sap/OITW); 'outros' continua
                              // existindo para o depósito 20, cuja contagem vem do payload do SAP.
                              const disp = (
                                it: PedidoAberto,
                              ): 'estoque' | 'transito' | 'dep30' | 'outros' | 'zero' => {
                                const est = Number(it.em_estoque) || 0
                                const tra = Number(it.em_transito) || 0
                                if (est > 0) return 'estoque'
                                if (tra > 0) return 'transito'
                                const q30 = Number(it.deposito_30_qtd) || 0
                                if (q30 > 0) return 'dep30'
                                const outros = Number(it.em_estoque_outros) || 0
                                if (outros > 0) return 'outros'
                                return 'zero'
                              }
                              let nos: {
                                chave: string
                                titulo: string
                                descricao: string
                                linhas: typeof group.items
                                tom:
                                  | 'fechada'
                                  | 'estoque'
                                  | 'transito'
                                  | 'dep30'
                                  | 'outros'
                                  | 'zero'
                              }[] = [
                                {
                                  chave: 'fechada',
                                  titulo: 'Fechada',
                                  descricao: 'item já entregue ao cliente',
                                  linhas: porStatus.fechada,
                                  tom: 'fechada',
                                },
                                {
                                  chave: 'aberta-estoque',
                                  titulo: 'Em Estoque (Depósito 01)',
                                  descricao: 'disponível no depósito oficial de vendas',
                                  linhas: porStatus.aberta.filter((i) => disp(i) === 'estoque'),
                                  tom: 'estoque',
                                },
                                {
                                  chave: 'aberta-transito',
                                  titulo: 'Aberta (Trânsito)',
                                  descricao: 'sem estoque físico, produto em trânsito',
                                  linhas: porStatus.aberta.filter((i) => disp(i) === 'transito'),
                                  tom: 'transito',
                                },
                                {
                                  chave: 'aberta-dep30',
                                  titulo: 'Em estoque (Depósito 30)',
                                  descricao:
                                    'item dos pedidos deste cliente que existe no Depósito 30 (Terceiros) — dá para transferir para o 01',
                                  linhas: porStatus.aberta.filter((i) => disp(i) === 'dep30'),
                                  tom: 'dep30',
                                },
                                {
                                  chave: 'aberta-outros',
                                  titulo: 'Aberta (zero e outros depósitos)',
                                  descricao:
                                    'sem estoque no Depósito 01, disponível em outro depósito vendável',
                                  linhas: porStatus.aberta.filter((i) => disp(i) === 'outros'),
                                  tom: 'outros',
                                },
                                {
                                  chave: 'aberta-zero',
                                  titulo: 'Aberta (Sem estoque em nenhum depósito)',
                                  descricao:
                                    'não existe em nenhum depósito vendável (01, 20 ou 30)',
                                  linhas: porStatus.aberta.filter((i) => disp(i) === 'zero'),
                                  tom: 'zero',
                                },
                              ]

                              // ── VISÃO POR DEPÓSITO no "Com Estoque" ──────────────
                              // Pedido do Silvio, 14/12/2026: no filtro Com Estoque o
                              // segundo nível é o DEPÓSITO — 01 (Cotia, venda) e 30
                              // (Rodobanker, área logística alugada do parceiro).
                              //
                              // Por que existe: os pedidos sempre abrem no 01, mas o
                              // item pode estar no 30. Antes de considerar falta, o
                              // Comercial precisa ver o 30 — de lá o item TRANSFERE
                              // para o 01. O 30 não é depósito de venda.
                              //
                              // Cada nó lista as linhas cujo item tem saldo NAQUELE
                              // depósito (deposito_01_qtd / deposito_30_qtd, lidos da
                              // estoque_sap no backend). O mesmo item pode aparecer nos
                              // dois nós porque tem saldo nos dois — por isso o total do
                              // cliente continua somando LINHAS DISTINTAS (group.items),
                              // nunca a soma dos nós, que contaria o item duas vezes.
                              if (statusLinhaFilter === 'ComEstoque') {
                                nos = [
                                  {
                                    chave: 'fechada',
                                    titulo: 'Fechada',
                                    descricao: 'item já entregue ao cliente',
                                    linhas: porStatus.fechada,
                                    tom: 'fechada',
                                  },
                                  {
                                    chave: 'dep-01',
                                    titulo: 'Depósito 01 · Cotia (venda)',
                                    descricao:
                                      'item com saldo no depósito de vendas da Roland — é daqui que o pedido fatura',
                                    linhas: porStatus.aberta.filter(
                                      (i) => (Number(i.deposito_01_qtd) || 0) > 0,
                                    ),
                                    tom: 'estoque',
                                  },
                                  {
                                    chave: 'dep-30',
                                    titulo: 'Depósito 30 · Rodobanker (parceiro)',
                                    descricao:
                                      'sem saldo no 01 e com saldo no depósito do parceiro — transfere para o 01 antes de faltar',
                                    linhas: porStatus.aberta.filter(
                                      (i) =>
                                        (Number(i.deposito_01_qtd) || 0) <= 0 &&
                                        (Number(i.deposito_30_qtd) || 0) > 0,
                                    ),
                                    tom: 'dep30',
                                  },
                                ]
                              }

                              const tomCls = {
                                fechada: {
                                  linha: 'bg-slate-100/80 hover:bg-slate-200/70',
                                  ponto: 'bg-slate-500',
                                  botao: 'hover:bg-slate-300/60 text-slate-700',
                                  badge: 'text-slate-600 border-slate-300',
                                  titulo: 'text-slate-700',
                                },
                                estoque: {
                                  linha: 'bg-emerald-50/80 hover:bg-emerald-100/70',
                                  ponto: 'bg-emerald-500',
                                  botao: 'hover:bg-emerald-200/60 text-emerald-800',
                                  badge: 'text-emerald-800 border-emerald-300',
                                  titulo: 'text-emerald-900',
                                },
                                transito: {
                                  linha: 'bg-sky-50/80 hover:bg-sky-100/70',
                                  ponto: 'bg-sky-500',
                                  botao: 'hover:bg-sky-200/60 text-sky-800',
                                  badge: 'text-sky-800 border-sky-300',
                                  titulo: 'text-sky-900',
                                },
                                // Âmbar: nem verde (tem no 01), nem azul (vem em
                                // trânsito), nem vermelho (não existe). É o caso de
                                // TRANSFERÊNCIA — existe, mas em outro depósito.
                                // Teal = existe no depósito 30 (Terceiros). É o caso de
                                // TRANSFERÊNCIA que ele pediu: some no 01, mas está lá.
                                dep30: {
                                  linha: 'bg-teal-50/80 hover:bg-teal-100/70',
                                  ponto: 'bg-teal-500',
                                  botao: 'hover:bg-teal-200/60 text-teal-900',
                                  badge: 'text-teal-900 border-teal-400',
                                  titulo: 'text-teal-900',
                                },
                                outros: {
                                  linha: 'bg-amber-50/80 hover:bg-amber-100/70',
                                  ponto: 'bg-amber-500',
                                  botao: 'hover:bg-amber-200/60 text-amber-900',
                                  badge: 'text-amber-900 border-amber-400',
                                  titulo: 'text-amber-900',
                                },
                                zero: {
                                  linha: 'bg-rose-50/80 hover:bg-rose-100/70',
                                  ponto: 'bg-rose-500',
                                  botao: 'hover:bg-rose-200/60 text-rose-800',
                                  badge: 'text-rose-800 border-rose-300',
                                  titulo: 'text-rose-900',
                                },
                              }
                              // Os sub-grupos seguem a ordenacao ativa quando ela e de valor/quantidade;
                              // caso contrario mantem a ordem natural (fechada, fisico, transito, zero).
                              const somaDe = (arr: typeof group.items) =>
                                arr.reduce((s, it) => s + (Number(it.valor_em_aberto) || 0), 0)
                              const qtdDe = (arr: typeof group.items) =>
                                arr.reduce((s, it) => s + (Number(it.qtd_aberto) || 0), 0)
                              const metrica: 'valor' | 'qtd' | null =
                                sort.field === 'valor_em_aberto'
                                  ? 'valor'
                                  : sort.field === 'qtd_aberto'
                                    ? 'qtd'
                                    : null
                              if (metrica) {
                                const dir = sort.dir === 'desc' ? -1 : 1
                                nos.sort((a, b) => {
                                  const va =
                                    metrica === 'valor' ? somaDe(a.linhas) : qtdDe(a.linhas)
                                  const vb =
                                    metrica === 'valor' ? somaDe(b.linhas) : qtdDe(b.linhas)
                                  return (va - vb) * dir
                                })
                              }
                              return nos.map((no) => {
                                const linhas = no.linhas
                                if (linhas.length === 0) return null
                                const subKey = group.key + '::' + no.chave
                                const subAberto = expandedStatusLinha.has(subKey)
                                const cls = tomCls[no.tom]
                                const totalValor = linhas.reduce(
                                  (s, it) => s + (Number(it.valor_em_aberto) || 0),
                                  0,
                                )
                                const totalQtdAberto = linhas.reduce(
                                  (s, it) => s + (Number(it.qtd_aberto) || 0),
                                  0,
                                )
                                return (
                                  <React.Fragment key={subKey}>
                                    {/* Sub-cabecalho do status dentro do cliente */}
                                    <tr
                                      onClick={() => toggleStatusLinhaGroup(subKey)}
                                      className={cn(
                                        'cursor-pointer select-none border-b border-slate-100',
                                        cls.linha,
                                      )}
                                      title={
                                        no.titulo + ' — ' + no.descricao + '. Clique para recolher.'
                                      }
                                    >
                                      <td className="py-2 px-2 text-center align-middle">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            toggleStatusLinhaGroup(subKey)
                                          }}
                                          className={cn('p-1 rounded transition-colors', cls.botao)}
                                        >
                                          {subAberto ? (
                                            <ChevronDown className="w-3.5 h-3.5" />
                                          ) : (
                                            <ChevronRight className="w-3.5 h-3.5" />
                                          )}
                                        </button>
                                      </td>
                                      <td className="py-2 px-3">
                                        <div className="flex items-center gap-2">
                                          <span
                                            className={cn(
                                              'inline-block w-2 h-2 rounded-full shrink-0',
                                              cls.ponto,
                                            )}
                                          />
                                          <span
                                            className={cn(
                                              'text-[11px] font-black uppercase tracking-wide',
                                              cls.titulo,
                                            )}
                                          >
                                            {no.titulo}
                                          </span>
                                        </div>
                                        <div className="text-[10px] text-slate-500 font-medium">
                                          {no.descricao}
                                        </div>
                                      </td>
                                      <td className="py-2 px-3 text-right whitespace-nowrap font-bold text-slate-700">
                                        {formatCurrency(totalValor)}
                                      </td>
                                      <td className="py-2 px-3" colSpan={12}>
                                        <div className="flex items-center gap-2 flex-wrap">
                                          <Badge
                                            variant="outline"
                                            className={cn(
                                              'text-[10px] font-bold bg-white',
                                              cls.badge,
                                            )}
                                          >
                                            {linhas.length} linha(s)
                                            {totalQtdAberto > 0
                                              ? ` • ${formatNumber(totalQtdAberto)} un. a faturar`
                                              : ''}
                                          </Badge>
                                          {/* Onde está o estoque, quando o nó é o de
                                            transferência: é o que o Comercial precisa
                                            ver para pedir a transferência do 30 para o 01.
                                            Ex.: "Disponível no 30 · Terceiros: 12 un". */}
                                          {no.tom === 'outros' &&
                                            (() => {
                                              const porDep: Record<string, number> = {}
                                              for (let li = 0; li < linhas.length; li++) {
                                                const d = String(linhas[li].deposito_outros || '')
                                                const q =
                                                  Number(linhas[li].deposito_outros_qtd) || 0
                                                if (d && q > 0) porDep[d] = (porDep[d] || 0) + q
                                              }
                                              const chaves = Object.keys(porDep).sort(
                                                (a, b) => porDep[b] - porDep[a],
                                              )
                                              if (chaves.length === 0) return null
                                              return (
                                                <Badge
                                                  variant="outline"
                                                  className="text-[10px] font-bold bg-amber-100/70 text-amber-900 border-amber-400"
                                                >
                                                  {chaves
                                                    .slice(0, 3)
                                                    .map(
                                                      (d) =>
                                                        `${d} · ${nomeDepositoCurto(d)}: ${formatNumber(porDep[d])} un`,
                                                    )
                                                    .join('  |  ')}
                                                </Badge>
                                              )
                                            })()}
                                          <span className="text-[10px] text-slate-400">
                                            {subAberto ? 'Recolher ▲' : 'Ver itens ▼'}
                                          </span>
                                        </div>
                                      </td>
                                    </tr>
                                    {subAberto &&
                                      linhas.map((item) => (
                                        <tr
                                          key={item.id}
                                          className="bg-white hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                                        >
                                          <td className="py-2.5 px-2 text-center text-slate-300">
                                            <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-300" />
                                          </td>
                                          <td className="p-3 min-w-[200px]">
                                            <div
                                              className="font-medium text-slate-800 truncate"
                                              title={item.nome_cliente}
                                            >
                                              {item.nome_cliente || 'Cliente nao identificado'}
                                            </div>
                                            {item.codigo_cliente && (
                                              <div className="text-[11px] text-slate-400 font-mono">
                                                {item.codigo_cliente}
                                              </div>
                                            )}
                                          </td>
                                          <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                                            {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                          </td>
                                          <td className="p-3 whitespace-nowrap">
                                            {item.nome_canal ? (
                                              <div className="space-y-0.5">
                                                <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                                  {item.nome_canal}
                                                </span>
                                                {item.deploy && (
                                                  <div className="text-[10px] text-slate-500 font-medium">
                                                    Deploy: {item.deploy}
                                                  </div>
                                                )}
                                              </div>
                                            ) : (
                                              <span className="text-slate-400 text-[11px] italic">
                                                —
                                              </span>
                                            )}
                                          </td>
                                          <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                                            <div className="flex items-center gap-1.5">
                                              <span className="font-mono text-xs text-[#0B6E99] font-bold">
                                                {item.numero_pedido}
                                              </span>
                                              <span className="text-[11px] text-slate-400">
                                                / L{item.linha}
                                              </span>
                                            </div>
                                          </td>
                                          <td className="p-3 text-slate-600 whitespace-nowrap">
                                            {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                          </td>
                                          <td className="p-3 whitespace-nowrap">
                                            {renderTipoClienteBadge(
                                              resolveClienteInfo(item).tipo_cliente,
                                            )}
                                          </td>
                                          <td className="p-3 text-center whitespace-nowrap">
                                            <Badge
                                              variant="outline"
                                              className={
                                                item.status_linha?.toLowerCase() === 'fechada'
                                                  ? 'bg-slate-100 text-slate-600 border-slate-200'
                                                  : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                                              }
                                            >
                                              {item.status_linha || 'Aberta'}
                                            </Badge>
                                          </td>
                                          <td className="p-3 text-center whitespace-nowrap text-[11px]">
                                            <div className="flex items-center justify-center gap-2">
                                              <span
                                                className={`font-semibold ${
                                                  item.em_estoque > 0
                                                    ? 'text-emerald-600'
                                                    : 'text-slate-400'
                                                }`}
                                                title="Em Estoque"
                                              >
                                                Est: {formatNumber(item.em_estoque)}
                                              </span>
                                              <span className="text-slate-300">|</span>
                                              <span
                                                className={`font-semibold ${
                                                  item.em_transito > 0
                                                    ? 'text-sky-600'
                                                    : 'text-slate-400'
                                                }`}
                                                title="Em Transito"
                                              >
                                                Tran: {formatNumber(item.em_transito)}
                                              </span>
                                            </div>
                                            {renderDepositoInfo(item)}
                                          </td>
                                          <td className="p-3 whitespace-nowrap">
                                            {renderStatusCadastroCell(
                                              resolveClienteInfo(item).status_cadastro,
                                            )}
                                          </td>
                                          <td className="p-3 whitespace-nowrap">
                                            {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                                          </td>
                                          <td className="p-3 min-w-[220px]">
                                            <div className="font-mono text-xs font-semibold text-slate-800">
                                              {item.codigo_item || '-'}
                                            </div>
                                            <div
                                              className="text-[11px] text-slate-600 truncate"
                                              title={item.descricao_item}
                                            >
                                              {item.descricao_item || '-'}
                                            </div>
                                          </td>
                                          <td className="p-3 text-center whitespace-nowrap">
                                            <div className="font-bold text-slate-900">
                                              {formatNumber(item.qtd_aberto)}
                                            </div>
                                            <div className="text-[10px] text-slate-400">
                                              de {formatNumber(item.qtd_solicitada)} ped.
                                            </div>
                                          </td>
                                          <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                                            {formatCurrency(
                                              Number(item.preco_apos_desconto) ||
                                                Number(item.preco_unitario) ||
                                                0,
                                            )}
                                          </td>
                                          <td className="p-3 min-w-[170px]">
                                            <div
                                              className="font-medium text-slate-800 truncate"
                                              title={item.nome_vendedor}
                                            >
                                              {item.nome_vendedor || '-'}
                                            </div>
                                          </td>
                                        </tr>
                                      ))}
                                  </React.Fragment>
                                )
                              })
                            })()}
                        </React.Fragment>
                      )
                    })
                  ) : viewMode === 'deposito' ? (
                    /* MODO AGRUPADO / COLAPSÁVEL POR DEPÓSITO DA LINHA DO PEDIDO */
                    depositoGroups.map((group) => {
                      const isExpanded = expandedDepositos.has(group.key)
                      const isSemDep = group.key === 'SEM_DEPOSITO'
                      const nomeDep = NOMES_DEPOSITO_LINHA[group.deposito]
                      return (
                        <React.Fragment key={group.key}>
                          {/* Linha consolidada do depósito */}
                          <tr
                            onClick={() => toggleDepositoGroup(group.key)}
                            className={cn(
                              'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                              isExpanded
                                ? 'bg-teal-50/80 hover:bg-teal-100/70 text-slate-900'
                                : isSemDep
                                  ? 'bg-slate-50/90 hover:bg-slate-100/80 text-slate-600'
                                  : 'bg-teal-50/40 hover:bg-teal-100/50 text-slate-800',
                            )}
                            title={
                              isExpanded
                                ? 'Clique para recolher os pedidos deste depósito'
                                : 'Clique para expandir os pedidos deste depósito'
                            }
                          >
                            <td className="py-2.5 px-2 text-center align-middle">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleDepositoGroup(group.key)
                                }}
                                className="p-1 rounded hover:bg-teal-200/60 text-teal-800 focus:outline-hidden transition-colors"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4 text-teal-700" />
                                ) : (
                                  <ChevronRight className="w-4 h-4 text-slate-500" />
                                )}
                              </button>
                            </td>

                            <td className="p-3 min-w-[200px]">
                              <div className="font-bold text-slate-800 text-xs">
                                {group.totalClientes} cliente(s) distinto(s)
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {group.items.length} itens no depósito
                              </div>
                            </td>

                            <td className="p-3 text-right whitespace-nowrap font-black text-teal-950 text-sm bg-teal-100/50">
                              {formatCurrency(group.totalValorEmAberto)}
                            </td>

                            <td className="p-3 text-center text-slate-300">-</td>

                            <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                              <Badge
                                variant="outline"
                                className="text-xs bg-white text-teal-800 border-teal-200 font-bold"
                              >
                                {group.totalPedidos} pedido(s) • {group.totalLinhas} lin.
                              </Badge>
                            </td>

                            <td className="p-3 text-slate-500 whitespace-nowrap text-[11px]">
                              {isExpanded ? 'Detalhamento ▼' : 'Consolidado ▲'}
                            </td>

                            <td className="p-3 whitespace-nowrap min-w-[180px]">
                              {isSemDep ? (
                                <span className="text-slate-500 font-bold italic">
                                  Sem depósito
                                </span>
                              ) : (
                                <div className="space-y-0.5">
                                  <span className="inline-block text-xs font-black text-teal-900">
                                    {group.deposito}
                                    {nomeDep ? ` · ${nomeDep}` : ''}
                                  </span>
                                  <div className="text-[10px] text-teal-700/80 font-semibold">
                                    Depósito da linha
                                  </div>
                                  {group.incluiOutros && (
                                    <div className="text-[10px] text-teal-700 font-bold">
                                      inclui itens de outros depósitos
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>

                            <td className="p-3 text-center whitespace-nowrap">
                              <Badge
                                variant="secondary"
                                className="text-[10px] font-bold bg-teal-100 text-teal-900 border border-teal-200"
                              >
                                {isExpanded ? 'Expandido' : 'Colapsado'}
                              </Badge>
                            </td>

                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center text-slate-300">-</td>

                            <td className="p-3 text-slate-600 text-[11px]">
                              <span className="font-bold text-slate-800">
                                {group.totalLinhas} item(ns)
                              </span>
                              <span className="text-slate-400 ml-1">pendente(s)</span>
                            </td>

                            <td className="p-3 text-center whitespace-nowrap">
                              <div className="font-extrabold text-slate-900">
                                {formatNumber(group.totalQtdAberto)}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                de {formatNumber(group.totalQtdSolicitada)} solicit.
                              </div>
                            </td>

                            <td className="p-3 text-right text-slate-600 whitespace-nowrap font-medium text-[11px]">
                              {group.totalQtdAberto > 0
                                ? formatCurrency(group.totalValorEmAberto / group.totalQtdAberto)
                                : '-'}
                              <span className="block text-[9px] text-slate-400">preço médio</span>
                            </td>
                          </tr>

                          {/* Linhas detalhadas quando expandido */}
                          {isExpanded &&
                            group.items.map((item) => (
                              <tr
                                key={item.id}
                                className="bg-white hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                              >
                                <td className="py-2.5 px-2 text-center text-slate-300">
                                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-300" />
                                </td>

                                <td className="p-3 min-w-[200px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_cliente}
                                  >
                                    {item.nome_cliente || 'Cliente não identificado'}
                                  </div>
                                  {item.codigo_cliente && (
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {item.codigo_cliente}
                                    </div>
                                  )}
                                </td>

                                <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                                  {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                </td>

                                <td className="p-3 whitespace-nowrap">
                                  {item.nome_canal ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                        {item.nome_canal}
                                      </span>
                                      {item.deploy && (
                                        <div className="text-[10px] text-slate-500 font-medium">
                                          Deploy: {item.deploy}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <span className="text-slate-400 text-[11px] italic">—</span>
                                  )}
                                </td>

                                <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-mono text-xs text-[#0B6E99] font-bold">
                                      {item.numero_pedido}
                                    </span>
                                    <span className="text-[11px] text-slate-400">
                                      / L{item.linha}
                                    </span>
                                  </div>
                                </td>

                                <td className="p-3 text-slate-600 whitespace-nowrap">
                                  {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                </td>

                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoClienteBadge(resolveClienteInfo(item).tipo_cliente)}
                                </td>

                                <td className="p-3 text-center whitespace-nowrap">
                                  <Badge
                                    variant="outline"
                                    className={
                                      item.status_linha?.toLowerCase() === 'fechada'
                                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                                        : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                                    }
                                  >
                                    {item.status_linha || 'Aberta'}
                                  </Badge>
                                </td>

                                <td className="p-3 text-center whitespace-nowrap text-[11px]">
                                  <div className="flex items-center justify-center gap-2">
                                    <span
                                      className={`font-semibold ${item.em_estoque > 0 ? 'text-emerald-600' : 'text-slate-400'}`}
                                      title="Em Estoque"
                                    >
                                      Est: {formatNumber(item.em_estoque)}
                                    </span>
                                    <span className="text-slate-300">|</span>
                                    <span
                                      className={`font-semibold ${item.em_transito > 0 ? 'text-sky-600' : 'text-slate-400'}`}
                                      title="Em Trânsito"
                                    >
                                      Trân: {formatNumber(item.em_transito)}
                                    </span>
                                  </div>
                                  {renderDepositoInfo(item)}
                                </td>

                                <td className="p-3 whitespace-nowrap">
                                  {renderStatusCadastroCell(
                                    resolveClienteInfo(item).status_cadastro,
                                  )}
                                </td>

                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                                </td>

                                <td className="p-3 min-w-[220px]">
                                  <div className="font-mono text-xs font-semibold text-slate-800">
                                    {item.codigo_item || '-'}
                                  </div>
                                  <div
                                    className="text-[11px] text-slate-600 truncate"
                                    title={item.descricao_item}
                                  >
                                    {item.descricao_item || '-'}
                                  </div>
                                </td>

                                <td className="p-3 text-center whitespace-nowrap">
                                  <div className="font-bold text-slate-900">
                                    {formatNumber(item.qtd_aberto)}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    de {formatNumber(item.qtd_solicitada)} ped.
                                  </div>
                                </td>

                                <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                                  {formatCurrency(
                                    Number(item.preco_apos_desconto) ||
                                      Number(item.preco_unitario) ||
                                      0,
                                  )}
                                </td>
                              </tr>
                            ))}
                        </React.Fragment>
                      )
                    })
                  ) : viewMode === 'tipo_cliente' ? (
                    /* MODO AGRUPADO / COLAPSÁVEL POR TIPO DE CLIENTE */
                    tipoClienteGroups.map((group) => {
                      const isExpanded = expandedTiposCliente.has(group.key)
                      const isSemTipo = group.key === 'SEM_TIPO'
                      return (
                        <React.Fragment key={group.key}>
                          {/* Linha Consolidada do Tipo de Cliente (Cabeçalho com soma de todos os valores) */}
                          <tr
                            onClick={() => toggleTipoClienteGroup(group.key)}
                            className={cn(
                              'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                              isExpanded
                                ? 'bg-purple-50/80 hover:bg-purple-100/70 text-slate-900'
                                : isSemTipo
                                  ? 'bg-slate-50/90 hover:bg-slate-100/80 text-slate-600'
                                  : 'bg-purple-50/40 hover:bg-purple-100/50 text-slate-800',
                            )}
                            title={
                              isExpanded
                                ? 'Clique para recolher pedidos do tipo de cliente'
                                : 'Clique para expandir pedidos do tipo de cliente'
                            }
                          >
                            {/* Toggle */}
                            <td className="py-2.5 px-2 text-center align-middle">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleTipoClienteGroup(group.key)
                                }}
                                className="p-1 rounded hover:bg-purple-200/60 text-purple-800 focus:outline-hidden transition-colors"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4 text-purple-700" />
                                ) : (
                                  <ChevronRight className="w-4 h-4 text-slate-500" />
                                )}
                              </button>
                            </td>

                            {/* Clientes distintos */}
                            <td className="p-3 min-w-[200px]">
                              <div className="font-bold text-slate-800 text-xs">
                                {group.totalClientes} cliente(s) distinto(s)
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {group.items.length} itens no tipo
                              </div>
                            </td>

                            {/* Valor em Aberto (total do tipo) */}
                            <td className="p-3 text-right whitespace-nowrap font-black text-purple-950 text-sm bg-purple-100/50">
                              {formatCurrency(group.totalValorEmAberto)}
                            </td>

                            {/* Canal (consolidado) */}
                            <td className="p-3 text-center text-slate-300">-</td>

                            <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                              <Badge
                                variant="outline"
                                className="text-xs bg-white text-purple-800 border-purple-200 font-bold"
                              >
                                {group.totalPedidos} pedido(s) • {group.totalLinhas} lin.
                              </Badge>
                            </td>

                            <td className="p-3 text-slate-500 whitespace-nowrap text-[11px]">
                              {isExpanded ? 'Detalhamento ▼' : 'Consolidado ▲'}
                            </td>

                            <td className="p-3 whitespace-nowrap min-w-[180px]">
                              {isSemTipo ? (
                                <span className="text-slate-500 font-bold italic">Sem tipo</span>
                              ) : (
                                <div className="space-y-0.5">
                                  <span className="inline-block text-xs font-black text-purple-900">
                                    {group.tipo_cliente}
                                  </span>
                                  <div className="text-[10px] text-purple-700/80 font-semibold">
                                    Tipo de Cliente
                                  </div>
                                </div>
                              )}
                            </td>

                            {/* Status consolidado (alinhado com Status Linha) */}
                            <td className="p-3 text-center whitespace-nowrap">
                              <Badge
                                variant="secondary"
                                className="text-[10px] font-bold bg-purple-100 text-purple-900 border border-purple-200"
                              >
                                {isExpanded ? 'Expandido' : 'Colapsado'}
                              </Badge>
                            </td>

                            {/* Estoque / Trânsito (não se aplica ao consolidado) */}
                            <td className="p-3 text-center text-slate-300">-</td>

                            {/* Status do Cadastro (não se aplica) */}
                            <td className="p-3 text-center text-slate-300">-</td>

                            {/* Tipo de PN (não se aplica) */}
                            <td className="p-3 text-center text-slate-300">-</td>

                            {/* Item */}
                            <td className="p-3 text-slate-600 text-[11px]">
                              <span className="font-bold text-slate-800">
                                {group.totalLinhas} item(ns)
                              </span>
                              <span className="text-slate-400 ml-1">pendente(s)</span>
                            </td>

                            <td className="p-3 text-center whitespace-nowrap">
                              <div className="font-extrabold text-slate-900">
                                {formatNumber(group.totalQtdAberto)}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                de {formatNumber(group.totalQtdSolicitada)} solicit.
                              </div>
                            </td>

                            <td className="p-3 text-right text-slate-600 whitespace-nowrap font-medium text-[11px]">
                              {group.totalQtdAberto > 0
                                ? formatCurrency(group.totalValorEmAberto / group.totalQtdAberto)
                                : '-'}
                              <span className="block text-[9px] text-slate-400">preço médio</span>
                            </td>
                          </tr>
                          {/* Linhas detalhadas quando expandido */}
                          {isExpanded &&
                            group.items.map((item) => (
                              <tr
                                key={item.id}
                                className="bg-white hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                              >
                                <td className="py-2.5 px-2 text-center text-slate-300">
                                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-300" />
                                </td>

                                {/* Cliente (Código) — PRIMEIRA COLUNA */}
                                <td className="p-3 min-w-[200px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_cliente}
                                  >
                                    {item.nome_cliente || 'Cliente não identificado'}
                                  </div>
                                  {item.codigo_cliente && (
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {item.codigo_cliente}
                                    </div>
                                  )}
                                </td>

                                {/* Valor em Aberto — SEGUNDA COLUNA */}
                                <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                                  {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                </td>

                                {/* Canal / Deploy */}
                                <td className="p-3 whitespace-nowrap">
                                  {item.nome_canal ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                        {item.nome_canal}
                                      </span>
                                      {item.deploy && (
                                        <div className="text-[10px] text-slate-500 font-medium">
                                          Deploy: {item.deploy}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <span className="text-slate-400 text-[11px] italic">—</span>
                                  )}
                                </td>

                                {/* Pedido / Linha */}
                                <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-mono text-xs text-[#0B6E99] font-bold">
                                      {item.numero_pedido}
                                    </span>
                                    <span className="text-[11px] text-slate-400">
                                      / L{item.linha}
                                    </span>
                                  </div>
                                </td>

                                {/* Data */}
                                <td className="p-3 text-slate-600 whitespace-nowrap">
                                  {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                </td>

                                {/* Item / Qtde / Preço: movidos para o fim da linha */}

                                {/* Tipo de Cliente */}
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoClienteBadge(resolveClienteInfo(item).tipo_cliente)}
                                </td>

                                {/* Status Linha */}
                                <td className="p-3 text-center whitespace-nowrap">
                                  <Badge
                                    variant="outline"
                                    className={
                                      item.status_linha?.toLowerCase() === 'fechada'
                                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                                        : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                                    }
                                  >
                                    {item.status_linha || 'Aberta'}
                                  </Badge>
                                </td>

                                {/* Estoque / Trânsito */}
                                <td className="p-3 text-center whitespace-nowrap text-[11px]">
                                  <div className="flex items-center justify-center gap-2">
                                    <span
                                      className={`font-semibold ${
                                        item.em_estoque > 0 ? 'text-emerald-600' : 'text-slate-400'
                                      }`}
                                      title="Em Estoque"
                                    >
                                      Est: {formatNumber(item.em_estoque)}
                                    </span>
                                    <span className="text-slate-300">|</span>
                                    <span
                                      className={`font-semibold ${
                                        item.em_transito > 0 ? 'text-sky-600' : 'text-slate-400'
                                      }`}
                                      title="Em Trânsito"
                                    >
                                      Trân: {formatNumber(item.em_transito)}
                                    </span>
                                  </div>
                                  {renderDepositoInfo(item)}
                                </td>

                                {/* Status do Cadastro */}
                                <td className="p-3 whitespace-nowrap">
                                  {renderStatusCadastroCell(
                                    resolveClienteInfo(item).status_cadastro,
                                  )}
                                </td>

                                {/* Tipo de PN */}
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                                </td>

                                {/* Item */}
                                <td className="p-3 min-w-[220px]">
                                  <div className="font-mono text-xs font-semibold text-slate-800">
                                    {item.codigo_item || '-'}
                                  </div>
                                  <div
                                    className="text-[11px] text-slate-600 truncate"
                                    title={item.descricao_item}
                                  >
                                    {item.descricao_item || '-'}
                                  </div>
                                  {item.grupo_item && (
                                    <span className="inline-block text-[10px] text-slate-400 uppercase tracking-tight mt-0.5">
                                      Grupo: {item.grupo_item}
                                    </span>
                                  )}
                                </td>

                                {/* Qtde */}
                                <td className="p-3 text-center whitespace-nowrap">
                                  <div className="font-bold text-slate-900">
                                    {formatNumber(item.qtd_aberto)}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    de {formatNumber(item.qtd_solicitada)} ped.
                                  </div>
                                </td>

                                {/* Preço */}
                                <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                                  {formatCurrency(
                                    Number(item.preco_apos_desconto) ||
                                      Number(item.preco_unitario) ||
                                      0,
                                  )}
                                  {Number(item.desconto_percentual) > 0 && (
                                    <span className="block text-[10px] text-rose-500">
                                      -{Math.round(Number(item.desconto_percentual))}%
                                    </span>
                                  )}
                                </td>
                              </tr>
                            ))}
                        </React.Fragment>
                      )
                    })
                  ) : viewMode === 'pedido' ? (
                    /* MODO AGRUPADO / COLAPSÁVEL POR NÚMERO DO PEDIDO */
                    pedidoGroups.map((group) => {
                      const isExpanded = expandedPedidos.has(group.key)
                      return (
                        <React.Fragment key={group.key}>
                          {/* Linha Consolidada do Pedido (Cabeçalho com soma de todos os valores) */}
                          <tr
                            onClick={() => togglePedidoGroup(group.key)}
                            className={cn(
                              'cursor-pointer transition-colors border-y border-slate-200/80 font-semibold select-none',
                              isExpanded
                                ? 'bg-indigo-50/70 hover:bg-indigo-100/60 text-slate-900'
                                : 'bg-slate-50/90 hover:bg-slate-100/80 text-slate-800',
                            )}
                            title={
                              isExpanded
                                ? 'Clique para recolher as linhas do pedido'
                                : 'Clique para expandir as linhas do pedido'
                            }
                          >
                            {/* Toggle */}
                            <td className="py-2.5 px-2 text-center align-middle">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  togglePedidoGroup(group.key)
                                }}
                                className="p-1 rounded hover:bg-indigo-200/60 text-indigo-800 focus:outline-hidden transition-colors"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4 text-[#0B6E99]" />
                                ) : (
                                  <ChevronRight className="w-4 h-4 text-slate-500" />
                                )}
                              </button>
                            </td>
                            <td className="p-3 min-w-[200px]">
                              {group.nome_cliente ? (
                                <div>
                                  <div
                                    className="font-bold text-slate-800 text-xs truncate"
                                    title={group.nome_cliente}
                                  >
                                    {group.nome_cliente}
                                  </div>
                                  {group.codigo_cliente && (
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {group.codigo_cliente}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-slate-300">-</span>
                              )}
                            </td>
                            <td className="p-3 text-right whitespace-nowrap font-black text-indigo-900 text-sm bg-indigo-100/40">
                              {formatCurrency(group.totalValorEmAberto)}
                            </td>
                            <td className="p-3 whitespace-nowrap">
                              {group.nome_canal ? (
                                <div className="space-y-0.5">
                                  <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                    {group.nome_canal}
                                  </span>
                                  {group.deploy && (
                                    <div className="text-[10px] text-slate-500 font-medium">
                                      Deploy: {group.deploy}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-slate-400 text-[11px] italic">—</span>
                              )}
                            </td>
                            <td className="p-3 whitespace-nowrap">
                              {group.key === 'SEM_PEDIDO' ? (
                                <span className="text-slate-500 font-bold italic">Sem Pedido</span>
                              ) : (
                                <div className="flex items-center gap-1.5">
                                  <span className="font-mono text-xs text-[#0B6E99] font-black">
                                    {group.numero_pedido}
                                  </span>
                                  <Badge
                                    variant="outline"
                                    className="text-[10px] bg-white text-[#0B6E99] border-sky-200 font-bold"
                                  >
                                    {group.totalLinhas} linha(s)
                                  </Badge>
                                </div>
                              )}
                            </td>
                            <td className="p-3 text-slate-600 whitespace-nowrap">
                              {group.data_pedido ? formatDate(group.data_pedido) : '-'}
                            </td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <Badge
                                variant="secondary"
                                className="text-[10px] font-bold bg-indigo-100 text-indigo-950 border border-indigo-200"
                              >
                                {isExpanded ? 'Expandido' : 'Colapsado'}
                              </Badge>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap text-[10px] text-slate-400 font-medium">
                              {isExpanded ? 'Recolher ▲' : 'Ver linhas ▼'}
                            </td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-center text-slate-300">-</td>
                            <td className="p-3 text-slate-600 text-[11px]">
                              <span className="font-bold text-slate-800">
                                {group.totalLinhas} linha(s)
                              </span>
                              <span className="text-slate-400 ml-1">pendente(s)</span>
                            </td>
                            <td className="p-3 text-center whitespace-nowrap">
                              <div className="font-extrabold text-slate-900">
                                {formatNumber(group.totalQtdAberto)}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                de {formatNumber(group.totalQtdSolicitada)} solicit.
                              </div>
                            </td>
                            <td className="p-3 text-right text-slate-600 whitespace-nowrap font-medium text-[11px]">
                              {group.totalQtdAberto > 0
                                ? formatCurrency(group.totalValorEmAberto / group.totalQtdAberto)
                                : '-'}
                              <span className="block text-[9px] text-slate-400">preço médio</span>
                            </td>
                            <td className="p-3 text-center text-slate-300">-</td>
                          </tr>

                          {/* Linhas detalhadas quando o pedido está expandido */}
                          {isExpanded &&
                            group.items.map((item) => (
                              <tr
                                key={item.id}
                                className="bg-white hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                              >
                                <td className="py-2.5 px-2 text-center text-slate-300">
                                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-300" />
                                </td>
                                <td className="p-3 min-w-[200px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_cliente}
                                  >
                                    {item.nome_cliente || 'Cliente não identificado'}
                                  </div>
                                  {item.codigo_cliente && (
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {item.codigo_cliente}
                                    </div>
                                  )}
                                </td>
                                <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                                  {formatCurrency(Number(item.valor_em_aberto) || 0)}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {item.nome_canal ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                        {item.nome_canal}
                                      </span>
                                      {item.deploy && (
                                        <div className="text-[10px] text-slate-500 font-medium">
                                          Deploy: {item.deploy}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <span className="text-slate-400 text-[11px] italic">—</span>
                                  )}
                                </td>
                                <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-mono text-xs text-[#0B6E99] font-bold">
                                      {item.numero_pedido}
                                    </span>
                                    <span className="text-[11px] text-slate-400">
                                      / L{item.linha}
                                    </span>
                                  </div>
                                </td>
                                <td className="p-3 text-slate-600 whitespace-nowrap">
                                  {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoClienteBadge(resolveClienteInfo(item).tipo_cliente)}
                                </td>
                                <td className="p-3 text-center whitespace-nowrap">
                                  <Badge
                                    variant="outline"
                                    className={
                                      item.status_linha?.toLowerCase() === 'fechada'
                                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                                        : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                                    }
                                  >
                                    {item.status_linha || 'Aberta'}
                                  </Badge>
                                </td>
                                <td className="p-3 text-center whitespace-nowrap text-[11px]">
                                  <div className="flex items-center justify-center gap-2">
                                    <span
                                      className={`font-semibold ${
                                        item.em_estoque > 0 ? 'text-emerald-600' : 'text-slate-400'
                                      }`}
                                      title="Em Estoque"
                                    >
                                      Est: {formatNumber(item.em_estoque)}
                                    </span>
                                    <span className="text-slate-300">|</span>
                                    <span
                                      className={`font-semibold ${
                                        item.em_transito > 0 ? 'text-sky-600' : 'text-slate-400'
                                      }`}
                                      title="Em Trânsito"
                                    >
                                      Trân: {formatNumber(item.em_transito)}
                                    </span>
                                  </div>
                                  {renderDepositoInfo(item)}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderStatusCadastroCell(
                                    resolveClienteInfo(item).status_cadastro,
                                  )}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                                </td>
                                <td className="p-3 min-w-[220px]">
                                  <div className="font-mono text-xs font-semibold text-slate-800">
                                    {item.codigo_item || '-'}
                                  </div>
                                  <div
                                    className="text-[11px] text-slate-600 truncate"
                                    title={item.descricao_item}
                                  >
                                    {item.descricao_item || '-'}
                                  </div>
                                  {item.grupo_item && (
                                    <span className="inline-block text-[10px] text-slate-400 uppercase tracking-tight mt-0.5">
                                      Grupo: {item.grupo_item}
                                    </span>
                                  )}
                                </td>
                                <td className="p-3 text-center whitespace-nowrap">
                                  <div className="font-bold text-slate-900">
                                    {formatNumber(item.qtd_aberto)}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    de {formatNumber(item.qtd_solicitada)} ped.
                                  </div>
                                </td>
                                <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                                  {formatCurrency(
                                    Number(item.preco_apos_desconto) ||
                                      Number(item.preco_unitario) ||
                                      0,
                                  )}
                                  {Number(item.desconto_percentual) > 0 && (
                                    <span className="block text-[10px] text-rose-500">
                                      -{Math.round(Number(item.desconto_percentual))}%
                                    </span>
                                  )}
                                </td>
                                <td className="p-3 min-w-[170px]">
                                  <div
                                    className="font-medium text-slate-800 truncate"
                                    title={item.nome_vendedor}
                                  >
                                    {item.nome_vendedor || '-'}
                                  </div>
                                </td>
                              </tr>
                            ))}
                        </React.Fragment>
                      )
                    })
                  ) : (
                    /* MODO DIRETO SEM AGRUPAMENTO */
                    paginatedPedidos.map((item) => (
                      <tr
                        key={item.id}
                        className="hover:bg-slate-50/80 transition-colors border-b border-slate-100/80"
                      >
                        {/* 1. Canal / Deploy (PRIMEIRA COLUNA) */}
                        <td className="p-3 min-w-[200px]">
                          <div
                            className="font-medium text-slate-800 truncate"
                            title={item.nome_cliente}
                          >
                            {item.nome_cliente || 'Cliente não identificado'}
                          </div>
                          {item.codigo_cliente && (
                            <div className="text-[11px] text-slate-400 font-mono">
                              {item.codigo_cliente}
                            </div>
                          )}
                        </td>
                        <td className="p-3 text-right whitespace-nowrap font-bold text-amber-700">
                          {formatCurrency(Number(item.valor_em_aberto) || 0)}
                        </td>
                        <td className="p-3 font-semibold text-slate-900 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs text-[#0B6E99] font-bold">
                              {item.numero_pedido}
                            </span>
                            <span className="text-[11px] text-slate-400">/ L{item.linha}</span>
                          </div>
                        </td>
                        <td className="p-3 whitespace-nowrap">
                          {item.nome_canal ? (
                            <div className="space-y-0.5">
                              <span className="inline-block text-[11px] font-bold text-[#0B6E99]">
                                {item.nome_canal}
                              </span>
                              {item.deploy && (
                                <div className="text-[10px] text-slate-500 font-medium">
                                  Deploy: {item.deploy}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400 text-[11px] italic">—</span>
                          )}
                        </td>
                        <td className="p-3 text-slate-600 whitespace-nowrap">
                          {item.data_pedido ? formatDate(item.data_pedido) : '-'}
                        </td>
                        <td className="p-3 whitespace-nowrap">
                          {renderTipoClienteBadge(resolveClienteInfo(item).tipo_cliente)}
                        </td>
                        <td className="p-3 text-center whitespace-nowrap">
                          <Badge
                            variant="outline"
                            className={
                              item.status_linha?.toLowerCase() === 'fechada'
                                ? 'bg-slate-100 text-slate-600 border-slate-200'
                                : 'bg-amber-50 text-amber-700 border-amber-200 font-semibold'
                            }
                          >
                            {item.status_linha || 'Aberta'}
                          </Badge>
                        </td>
                        <td className="p-3 text-center whitespace-nowrap text-[11px]">
                          <div className="flex items-center justify-center gap-2">
                            <span
                              className={`font-semibold ${
                                item.em_estoque > 0 ? 'text-emerald-600' : 'text-slate-400'
                              }`}
                              title="Em Estoque"
                            >
                              Est: {formatNumber(item.em_estoque)}
                            </span>
                            <span className="text-slate-300">|</span>
                            <span
                              className={`font-semibold ${
                                item.em_transito > 0 ? 'text-sky-600' : 'text-slate-400'
                              }`}
                              title="Em Trânsito"
                            >
                              Trân: {formatNumber(item.em_transito)}
                            </span>
                          </div>
                          {renderDepositoInfo(item)}
                        </td>
                        <td className="p-3 whitespace-nowrap">
                          {renderStatusCadastroCell(resolveClienteInfo(item).status_cadastro)}
                        </td>
                        <td className="p-3 whitespace-nowrap">
                          {renderTipoPnCell(resolveClienteInfo(item).tipo_pn)}
                        </td>
                        <td className="p-3 min-w-[220px]">
                          <div className="font-mono text-xs font-semibold text-slate-800">
                            {item.codigo_item || '-'}
                          </div>
                          <div
                            className="text-[11px] text-slate-600 truncate"
                            title={item.descricao_item}
                          >
                            {item.descricao_item || '-'}
                          </div>
                          {item.grupo_item && (
                            <span className="inline-block text-[10px] text-slate-400 uppercase tracking-tight mt-0.5">
                              Grupo: {item.grupo_item}
                            </span>
                          )}
                        </td>
                        <td className="p-3 text-center whitespace-nowrap">
                          <div className="font-bold text-slate-900">
                            {formatNumber(item.qtd_aberto)}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            de {formatNumber(item.qtd_solicitada)} ped.
                          </div>
                        </td>
                        <td className="p-3 text-right text-slate-700 whitespace-nowrap font-medium">
                          {formatCurrency(
                            Number(item.preco_apos_desconto) || Number(item.preco_unitario) || 0,
                          )}
                          {Number(item.desconto_percentual) > 0 && (
                            <span className="block text-[10px] text-rose-500">
                              -{Math.round(Number(item.desconto_percentual))}%
                            </span>
                          )}
                        </td>
                        <td className="p-3 min-w-[170px]">
                          <div
                            className="font-medium text-slate-800 truncate"
                            title={item.nome_vendedor}
                          >
                            {item.nome_vendedor || '-'}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Paginação */}
          {totalPages > 1 && (viewMode === 'none' || viewMode === 'detalhado') && (
            <div className="p-4 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs bg-slate-50/50">
              <div className="text-slate-500">
                Página <span className="font-bold text-slate-800">{page}</span> de{' '}
                <span className="font-bold text-slate-800">{totalPages}</span> —{' '}
                {formatNumber(totalItems)} registro(s) no total
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1 || loading}
                  className="h-8 text-xs gap-1"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  Anterior
                </Button>
                <span className="px-2 font-bold text-slate-700">{page}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page >= totalPages || loading}
                  className="h-8 text-xs gap-1"
                >
                  Próxima
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
