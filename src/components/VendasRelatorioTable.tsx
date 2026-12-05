import React, { useMemo, useRef, useState, useEffect } from 'react'
import {
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronRight as ChevronRightIcon,
  Layers,
  Search,
  Maximize2,
  Minimize2,
  RotateCw,
  ChevronsDownUp,
  ChevronsUpDown,
  Database,
  Download,
  RefreshCw,
  Loader2,
} from 'lucide-react'
import type { VendaConsolidada } from '@/types/sales'
import { formatCurrency, formatNumber, formatDate, getGrupoColor } from '@/lib/formatters'
import { getJpClass, getJpClassBadgeStyle, JP_CLASS_OPTIONS } from '@/lib/jp-class'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/hooks/use-toast'
import { VendasRelatorioRow } from '@/components/VendasRelatorioRow'
import { ComissaoGroupHeader } from '@/components/ComissaoGroupHeader'
import { JpClassGroupHeader } from '@/components/JpClassGroupHeader'
import {
  PREFIXO_NAO_COMISSIONADO,
  normalizeNomeEmpresa,
  areNomesEmpresaIguais,
  isVendedorNaoComissionado,
  isVendaNaoComissionada,
} from '@/lib/comissao'

export type SortDirection = 'asc' | 'desc'

export interface ColumnDef {
  key: string
  label: string
  type?: 'text' | 'date' | 'number' | 'currency' | 'badge'
  sortKey: string
  align?: 'left' | 'center' | 'right'
}

// Ordem exata solicitada pelo usuário (Silvio):
// 1. Data (data_lancamento)
// 2. Nr. NF (numero_nfe)
// 3. Tipo de Documento (tipo_documento)
// 4. Cliente (nome_cliente)
// 5. Vendedor (vendedor_cliente/nome_vendedor)
// 6. Item (descricao_item)
// 7. Preço Unit. (preco_unitario) + Qtde (quantidade)
// 8. Grupo (grupo_item)
// 9. Utilização (utilizacao)
// Seguidas pelas complementares de detalhamento e pelos 4 totais na ordem
// oficial do mapeamento NetSales v4 (Faixa Comercial e Faixa Contábil)
// (Valor Mercadoria removido a pedido do usuário — 0.0.357)
export const RELATORIO_COLUMNS: ColumnDef[] = [
  { key: 'data_lancamento', label: 'Data', type: 'date', sortKey: 'data_lancamento' },
  { key: 'numero_nfe', label: 'Nr. NF', type: 'text', sortKey: 'numero_nfe' },
  {
    key: 'numero_documento_netsales',
    label: 'Nr. Pedido',
    type: 'text',
    sortKey: 'numero_documento_netsales',
  },
  { key: 'tipo_documento', label: 'Tipo de Documento', type: 'text', sortKey: 'tipo_documento' },
  { key: 'nome_cliente', label: 'Cliente', type: 'text', sortKey: 'nome_cliente' },
  { key: 'tipo_cliente', label: 'Tipo de Cliente', type: 'badge', sortKey: 'tipo_cliente' },
  { key: 'vendedor_cliente', label: 'Vendedor', type: 'text', sortKey: 'vendedor_cliente' },
  { key: 'descricao_item', label: 'Descrição', type: 'text', sortKey: 'descricao_item' },
  { key: 'jp_class', label: 'JP-Class', type: 'badge', sortKey: 'jp_class' },
  { key: 'grupo_item', label: 'Grupo', type: 'badge', sortKey: 'grupo_item' },
  { key: 'utilizacao', label: 'Utilização', type: 'text', sortKey: 'utilizacao' },
  // Colunas complementares de enriquecimento
  { key: 'status_cadastro', label: 'Status do Cadastro', type: 'text', sortKey: 'status_cadastro' },
  { key: 'tipo_pn', label: 'Tipo de PN', type: 'text', sortKey: 'tipo_pn' },
  { key: 'numero_sap', label: 'Número SAP', type: 'text', sortKey: 'numero_sap' },
  { key: 'codigo_cliente', label: 'Cód. Cliente', type: 'text', sortKey: 'codigo_cliente' },
  { key: 'nome_vendedor', label: 'Nome Vendedor', type: 'text', sortKey: 'nome_vendedor' },
  { key: 'codigo_item', label: 'Cód. Item', type: 'text', sortKey: 'codigo_item' },
  // Serial da máquina e grupo do item (ItmsGrpNam do NetSales), logo após o
  // código do item — pedido do Silvio em 2026-11-19. O serial vem de
  // `serial_equipamento` (coluna "Nr. de Serie do Item" do export SAP) e pode
  // trazer lista "A,B" quando a nota lançou 2 máquinas numa linha só.
  {
    key: 'serial_equipamento',
    label: 'Nº de Série',
    type: 'text',
    sortKey: 'serial_equipamento',
  },
  {
    key: 'itms_grp_nam',
    label: 'Grupo do Item (SAP)',
    type: 'text',
    sortKey: 'itms_grp_nam',
  },
  {
    key: 'preco_unitario',
    label: 'Preço Unit.',
    type: 'currency',
    sortKey: 'preco_unitario',
    align: 'right',
  },
  { key: 'quantidade', label: 'Qtde', type: 'number', sortKey: 'quantidade', align: 'center' },
  {
    key: 'total_nf_novo',
    label: 'Valor Total (Bruto)',
    type: 'currency',
    sortKey: 'total_nf_novo',
    align: 'right',
  },
  {
    key: 'valor_liquido',
    label: 'Valor Líquido (NET)',
    type: 'currency',
    sortKey: 'valor_liquido',
    align: 'right',
  },
  {
    key: 'total_nf_sem_frete',
    label: 'Valor Total (Sem Frete)',
    type: 'currency',
    sortKey: 'total_nf_sem_frete',
    align: 'right',
  },
  {
    key: 'custo_total',
    label: 'Custo Total',
    type: 'currency',
    sortKey: 'custo_total',
    align: 'right',
  },
  { key: 'estado', label: 'UF', type: 'text', sortKey: 'estado', align: 'center' },
  { key: 'cidade', label: 'Cidade', type: 'text', sortKey: 'cidade' },
  { key: 'classificacao', label: 'Classificação', type: 'text', sortKey: 'classificacao' },
  { key: 'grupo_cliente', label: 'Grupo Cliente', type: 'text', sortKey: 'grupo_cliente' },
  { key: 'mercado', label: 'Mercado', type: 'text', sortKey: 'mercado' },
  {
    key: 'usuario_emissor_pedido',
    label: 'Usuário Emitente',
    type: 'text',
    sortKey: 'usuario_emissor_pedido',
  },
  { key: 'origem', label: 'Origem', type: 'text', sortKey: 'origem' },
  // ── Imposto POR CODIGO do tributo (pedido do Silvio, 05/12/2026) ──
  // A INV4 do SAP tem uma linha por tributo por item. O titulo usa o CODIGO
  // porque os nomes dependem do XML que o Silvio vai levantar na segunda.
  // Ordem numerica, igual a consulta que mediu os codigos em 2026.
  { key: 'imp_10', label: 'Imposto 10', type: 'currency', sortKey: 'imp_10', align: 'right' },
  { key: 'imp_13', label: 'Imposto 13', type: 'currency', sortKey: 'imp_13', align: 'right' },
  { key: 'imp_16', label: 'Imposto 16', type: 'currency', sortKey: 'imp_16', align: 'right' },
  { key: 'imp_19', label: 'Imposto 19', type: 'currency', sortKey: 'imp_19', align: 'right' },
  { key: 'imp_21', label: 'Imposto 21', type: 'currency', sortKey: 'imp_21', align: 'right' },
  { key: 'imp_24', label: 'Imposto 24', type: 'currency', sortKey: 'imp_24', align: 'right' },
  { key: 'imp_25', label: 'Imposto 25', type: 'currency', sortKey: 'imp_25', align: 'right' },
  { key: 'imp_26', label: 'Imposto 26', type: 'currency', sortKey: 'imp_26', align: 'right' },
  { key: 'imp_27', label: 'Imposto 27', type: 'currency', sortKey: 'imp_27', align: 'right' },
  { key: 'imp_28', label: 'Imposto 28', type: 'currency', sortKey: 'imp_28', align: 'right' },
  { key: 'imp_29', label: 'Imposto 29', type: 'currency', sortKey: 'imp_29', align: 'right' },
  { key: 'imp_30', label: 'Imposto 30', type: 'currency', sortKey: 'imp_30', align: 'right' },
  { key: 'imp_39', label: 'Imposto 39', type: 'currency', sortKey: 'imp_39', align: 'right' },
  { key: 'imp_40', label: 'Imposto 40', type: 'currency', sortKey: 'imp_40', align: 'right' },
  { key: 'imp_41', label: 'Imposto 41', type: 'currency', sortKey: 'imp_41', align: 'right' },
  { key: 'imp_42', label: 'Imposto 42', type: 'currency', sortKey: 'imp_42', align: 'right' },
  // ── Bloco de análise fiscal e de frete (pedido do Silvio, 2026-12-05) ──
  // Ficam no FIM de propósito: o CSV é lido em planilha e estas 20 colunas
  // são para conferência de tributos, não para leitura diária do relatório.
  // Os valores vêm linha a linha de `vendas`; nos modos agrupados o backend
  // só devolve os campos de agregação, então aparecem vazios em vez de
  // repetir o valor da NF (que inflaria qualquer soma no Excel).
  { key: 'icms', label: 'ICMS', type: 'currency', sortKey: 'icms', align: 'right' },
  { key: 'pis', label: 'PIS', type: 'currency', sortKey: 'pis', align: 'right' },
  { key: 'cofins', label: 'COFINS', type: 'currency', sortKey: 'cofins', align: 'right' },
  { key: 'ipi', label: 'IPI', type: 'currency', sortKey: 'ipi', align: 'right' },
  {
    key: 'icms_partilha',
    label: 'ICMS Partilha',
    type: 'currency',
    sortKey: 'icms_partilha',
    align: 'right',
  },
  // Total de impostos apurados na nota: NÃO existe coluna por tributo
  // preenchida na base (as colunas icms/pis/cofins/ipi/icms_partilha estão em
  // zero desde a primeira carga). O total real está embutido na diferença
  // entre Valor Total (Sem Frete) e Valor Líquido (NET), que é exatamente o
  // que a fórmula do NetSales subtrai. É este o número a somar.
  {
    key: 'impostos_total',
    label: 'Impostos Apurados (Total)',
    type: 'currency',
    sortKey: 'impostos_total',
    align: 'right',
  },
  // Frete: a base não tem coluna própria de frete. O frete está embutido na
  // diferença entre Total NF Novo e Total NF SEM Frete (o "SEM Frete" é
  // LineTotal + VatSum + DistribSum + StckDstSum, sem despesas acessórias).
  // Por isso as duas colunas abaixo: a diferença entre elas é o frete.
  {
    key: 'total_linha',
    label: 'Valor Mercadoria',
    type: 'currency',
    sortKey: 'total_linha',
    align: 'right',
  },
  {
    key: 'frete_calculado',
    label: 'Frete / Desp. Acessórias',
    type: 'currency',
    sortKey: 'frete_calculado',
    align: 'right',
  },
  // ── Demais colunas da base que ainda não saíam no relatório ──
  {
    key: 'desconto_linha',
    label: 'Desconto da Linha',
    type: 'currency',
    sortKey: 'desconto_linha',
    align: 'right',
  },
  {
    key: 'preco_item',
    label: 'Preço do Item (SAP)',
    type: 'currency',
    sortKey: 'preco_item',
    align: 'right',
  },
  {
    key: 'custo_item',
    label: 'Custo Unitário',
    type: 'currency',
    sortKey: 'custo_item',
    align: 'right',
  },
  { key: 'qty_kg_lt', label: 'Qtde (kg/lt)', type: 'number', sortKey: 'qty_kg_lt', align: 'right' },
  {
    key: 'numero_linha',
    label: 'Nº da Linha',
    type: 'number',
    sortKey: 'numero_linha',
    align: 'center',
  },
  {
    key: 'condicao_pagamento',
    label: 'Condição de Pagamento',
    type: 'text',
    sortKey: 'condicao_pagamento',
  },
  {
    key: 'nf_entrega_futura',
    label: 'NF Entrega Futura',
    type: 'text',
    sortKey: 'nf_entrega_futura',
  },
  {
    key: 'ultima_data_vencimento',
    label: 'Último Vencimento',
    type: 'date',
    sortKey: 'ultima_data_vencimento',
  },
  {
    key: 'docto_origem_destino',
    label: 'Docto Origem/Destino',
    type: 'text',
    sortKey: 'docto_origem_destino',
  },
  {
    key: 'data_origem_destino',
    label: 'Data Origem/Destino',
    type: 'date',
    sortKey: 'data_origem_destino',
  },
  { key: 'nome_filial', label: 'Filial', type: 'text', sortKey: 'nome_filial' },
  { key: 'conta', label: 'Conta Contábil', type: 'text', sortKey: 'conta' },
  { key: 'vendedor_revenda', label: 'Vendedor Revenda', type: 'text', sortKey: 'vendedor_revenda' },
  { key: 'data_carga', label: 'Data de Carga', type: 'date', sortKey: 'data_carga' },
  { key: 'id', label: 'ID do Registro', type: 'text', sortKey: 'id' },
]

export const DEFAULT_COLUMN_WIDTHS: Record<string, number> = {
  data_lancamento: 110,
  numero_nfe: 120,
  tipo_documento: 160,
  nome_cliente: 240,
  tipo_cliente: 160,
  status_cadastro: 150,
  tipo_pn: 130,
  vendedor_cliente: 220,
  descricao_item: 280,
  jp_class: 120,
  quantidade: 90,
  grupo_item: 140,
  numero_documento_netsales: 130,
  total_nf_novo: 150,
  total_nf_sem_frete: 160,
  valor_liquido: 150,
  utilizacao: 180,
  // Bloco fiscal / frete (fim da tabela, 2026-12-05)
  icms_partilha: 140,
  total_linha: 150,
  frete_calculado: 160,
  impostos_total: 170,
  desconto_linha: 140,
  preco_item: 140,
  custo_item: 130,
  qty_kg_lt: 120,
  numero_linha: 110,
  condicao_pagamento: 180,
  nf_entrega_futura: 150,
  ultima_data_vencimento: 150,
  docto_origem_destino: 170,
  data_origem_destino: 160,
  nome_filial: 150,
  conta: 140,
  vendedor_revenda: 180,
  data_carga: 150,
  id: 180,
}

const MIN_COLUMN_WIDTH = 60

export type RelatorioGroupByMode =
  | 'none'
  | 'jp_class'
  | 'comissao'
  | 'nfe'
  | 'pedido'
  | 'codigo_item'
  | 'tipo_cliente'

export {
  PREFIXO_NAO_COMISSIONADO,
  normalizeNomeEmpresa,
  areNomesEmpresaIguais,
  isVendedorNaoComissionado,
  isVendaNaoComissionada,
}

export interface VendasRelatorioTableProps {
  items: (VendaConsolidada & { itens_qtd?: number })[]
  loading: boolean
  totalItems: number
  totalNetsales?: number

  page: number
  pageSize: number
  totalPages: number
  onPageChange: (newPage: number) => void
  sortField: string | null
  sortDir: SortDirection
  onSort: (field: string) => void
  isGroupedByNfe: boolean
  onToggleGroupByNfe: () => void
  /** Modo Pedido consolidado no backend (1 linha por Nº do Pedido) */
  isGroupedByPedido?: boolean
  onToggleGroupByPedido?: () => void
  storageKeyPrefix?: string // Ex: "relatorio_canais" vs "relatorio_vendas"
  exporting?: boolean
  onExport?: (forceGrouped?: boolean) => void
  showOriginSummary?: boolean
  titleRightActions?: React.ReactNode
  groupByMode?: RelatorioGroupByMode
  onGroupByModeChange?: (mode: RelatorioGroupByMode) => void
  defaultGroupByMode?: RelatorioGroupByMode
  allowedGroupByModes?: RelatorioGroupByMode[]
  hidePagination?: boolean
}

export function VendasRelatorioTable({
  items,
  loading,
  totalItems,
  totalNetsales,

  page,
  pageSize,
  totalPages,
  onPageChange,
  sortField,
  sortDir,
  onSort,
  isGroupedByNfe,
  onToggleGroupByNfe,
  isGroupedByPedido = false,
  onToggleGroupByPedido,
  storageKeyPrefix = 'relatorio_vendas',
  exporting = false,
  onExport,
  showOriginSummary = true,
  titleRightActions,
  groupByMode: propGroupByMode,
  onGroupByModeChange,
  defaultGroupByMode = 'none',
  allowedGroupByModes = ['none', 'jp_class', 'comissao'],
  hidePagination = false,
}: VendasRelatorioTableProps) {
  const { toast } = useToast()

  // Se comissao for o padrão e permitido, e storageKeyPrefix indicar canais, usamos fallback inteligente
  const effectiveDefaultMode: RelatorioGroupByMode = defaultGroupByMode

  const storageKeyWidths = `${storageKeyPrefix}_col_widths_v2`
  const storageKeyExpanded = `${storageKeyPrefix}_col_expanded_v2`

  // Largura e modo expandido por coluna (persistido em localStorage)
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => {
    try {
      const saved = localStorage.getItem(storageKeyWidths)
      if (saved) {
        return { ...DEFAULT_COLUMN_WIDTHS, ...JSON.parse(saved) }
      }
    } catch (_) {
      // fallback
    }
    return DEFAULT_COLUMN_WIDTHS
  })

  const [expandedCols, setExpandedCols] = useState<Record<string, boolean>>(() => {
    try {
      const saved = localStorage.getItem(storageKeyExpanded)
      if (saved) {
        return JSON.parse(saved)
      }
    } catch (_) {
      // fallback
    }
    return {}
  })

  useEffect(() => {
    try {
      localStorage.setItem(storageKeyWidths, JSON.stringify(columnWidths))
    } catch (_) {
      // ignore
    }
  }, [columnWidths, storageKeyWidths])

  useEffect(() => {
    try {
      localStorage.setItem(storageKeyExpanded, JSON.stringify(expandedCols))
    } catch (_) {
      // ignore
    }
  }, [expandedCols, storageKeyExpanded])

  // Lógica de Redimensionamento Interativo (arrastar borda da coluna)
  const resizingColRef = useRef<{ key: string; startX: number; startWidth: number } | null>(null)

  const handleResizeStart = (e: React.MouseEvent, key: string) => {
    e.preventDefault()
    e.stopPropagation()
    const currentWidth = columnWidths[key] || DEFAULT_COLUMN_WIDTHS[key] || 150
    resizingColRef.current = {
      key,
      startX: e.clientX,
      startWidth: currentWidth,
    }

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!resizingColRef.current) return
      const delta = moveEvent.clientX - resizingColRef.current.startX
      const newWidth = Math.max(MIN_COLUMN_WIDTH, resizingColRef.current.startWidth + delta)
      setColumnWidths((prev) => ({
        ...prev,
        [resizingColRef.current!.key]: newWidth,
      }))
    }

    const onMouseUp = () => {
      resizingColRef.current = null
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }

    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }

  const toggleColumnExpand = (key: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setExpandedCols((prev) => ({
      ...prev,
      [key]: !prev[key],
    }))
  }

  const resetColumnWidths = () => {
    setColumnWidths(DEFAULT_COLUMN_WIDTHS)
    setExpandedCols({})
    try {
      localStorage.removeItem(storageKeyWidths)
      localStorage.removeItem(storageKeyExpanded)
    } catch (_) {
      // ignore
    }
    toast({
      title: 'Larguras redefinidas',
      description: 'As larguras das colunas retornaram aos valores padrão.',
    })
  }

  // Agrupamento selecionado (Persistido por prefixo de storage)
  const storageKeyGroupBy = `${storageKeyPrefix}_group_by_v2`
  const [internalGroupByMode, setInternalGroupByMode] = useState<RelatorioGroupByMode>(() => {
    try {
      const saved = localStorage.getItem(storageKeyGroupBy)
      if (
        (saved === 'none' ||
          saved === 'jp_class' ||
          saved === 'comissao' ||
          saved === 'nfe' ||
          saved === 'pedido' ||
          saved === 'codigo_item' ||
          saved === 'tipo_cliente') &&
        allowedGroupByModes.includes(saved as RelatorioGroupByMode)
      ) {
        return saved as RelatorioGroupByMode
      }
    } catch (_) {
      // ignore
    }
    return effectiveDefaultMode
  })

  const groupByMode: RelatorioGroupByMode =
    propGroupByMode !== undefined ? propGroupByMode : internalGroupByMode

  const setGroupByMode = (mode: RelatorioGroupByMode) => {
    setInternalGroupByMode(mode)
    try {
      localStorage.setItem(storageKeyGroupBy, mode)
    } catch (_) {
      // ignore
    }
    onGroupByModeChange?.(mode)
  }

  useEffect(() => {
    if (propGroupByMode !== undefined && propGroupByMode !== internalGroupByMode) {
      setInternalGroupByMode(propGroupByMode)
    }
  }, [propGroupByMode])

  useEffect(() => {
    try {
      localStorage.setItem(storageKeyGroupBy, groupByMode)
    } catch (_) {
      // ignore
    }
  }, [groupByMode, storageKeyGroupBy])

  // Grupos colapsados do JP-Class (padrão colapsado quando ativado)
  const [collapsedJpGroups, setCollapsedJpGroups] = useState<Set<string>>(new Set())

  // Sempre que mudar para modo jp_class, inicializa colapsado por padrão
  useEffect(() => {
    if (groupByMode === 'jp_class') {
      setCollapsedJpGroups(new Set(JP_CLASS_OPTIONS))
    } else {
      setCollapsedJpGroups(new Set())
    }
  }, [groupByMode])

  const toggleCollapseJpGroup = React.useCallback((groupKey: string) => {
    setCollapsedJpGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupKey)) {
        next.delete(groupKey)
      } else {
        next.add(groupKey)
      }
      return next
    })
  }, [])

  const collapseAllJpGroups = React.useCallback(() => {
    setCollapsedJpGroups(new Set(JP_CLASS_OPTIONS))
  }, [])

  const expandAllJpGroups = React.useCallback(() => {
    setCollapsedJpGroups(new Set())
  }, [])

  // Grupos colapsados do modo Comissionados / Não Comissionados (chaves 'comissionados' e 'nao_comissionados')
  // Padrão: grupos ABERTOS (expandidos) para o usuário ver os dados imediatamente, mas colapsáveis com chevron
  const [collapsedComissaoGroups, setCollapsedComissaoGroups] = useState<Set<string>>(new Set())

  const toggleCollapseComissaoGroup = React.useCallback((groupKey: string) => {
    setCollapsedComissaoGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupKey)) {
        next.delete(groupKey)
      } else {
        next.add(groupKey)
      }
      return next
    })
  }, [])

  const collapseAllComissaoGroups = React.useCallback(() => {
    setCollapsedComissaoGroups(new Set(['comissionados', 'nao_comissionados']))
  }, [])

  const expandAllComissaoGroups = React.useCallback(() => {
    setCollapsedComissaoGroups(new Set())
  }, [])

  // Agrupamento por Nº NFe localmente para visualização de linhas repetidas na mesma página
  const [collapsedNfes, setCollapsedNfes] = useState<Set<string>>(new Set())

  // Função auxiliar para agrupar linhas por NFe
  const buildNfeGroups = React.useCallback(
    (itemList: (VendaConsolidada & { itens_qtd?: number })[]) => {
      const groups: Array<{
        nfeKey: string
        displayNfe: string
        items: (VendaConsolidada & { itens_qtd?: number })[]
        hasMultiple: boolean
      }> = []

      const map = new Map<string, (VendaConsolidada & { itens_qtd?: number })[]>()
      const order: string[] = []

      for (const item of itemList) {
        const key = (item.numero_nfe || '').trim() || `__single_${item.id}`
        if (!map.has(key)) {
          map.set(key, [])
          order.push(key)
        }
        map.get(key)!.push(item)
      }

      for (const key of order) {
        const groupItems = map.get(key)!
        const displayNfe = key.startsWith('__single_') ? '-' : key
        groups.push({
          nfeKey: key,
          displayNfe,
          items: groupItems,
          hasMultiple: groupItems.length > 1,
        })
      }

      return groups
    },
    [],
  )

  const groupedRows = useMemo(() => {
    return buildNfeGroups(items)
  }, [items])

  // Estrutura de grupos de JP-Class sobre as linhas do relatório
  interface JpClassGroupInfo {
    key: string
    title: string
    items: (VendaConsolidada & { itens_qtd?: number })[]
    nfeGroups: Array<{
      nfeKey: string
      displayNfe: string
      items: (VendaConsolidada & { itens_qtd?: number })[]
      hasMultiple: boolean
    }>
    count: number
    subtotal: number
    subtotalLiquido: number
    subtotalCusto: number
    subtotalLucroBruto: number
    totalQuantidade: number
  }

  const jpClassGroups = useMemo<JpClassGroupInfo[]>(() => {
    if (groupByMode !== 'jp_class') return []

    // Mapeamento das 4 classes canônicas
    const map = new Map<string, (VendaConsolidada & { itens_qtd?: number })[]>()
    for (const opt of JP_CLASS_OPTIONS) {
      map.set(opt, [])
    }

    for (const item of items) {
      const rawDerived = getJpClass(item.grupo_item)
      let standardGroup: string
      if (
        rawDerived === 'DGS' ||
        rawDerived === 'HARD' ||
        rawDerived === 'INKS' ||
        rawDerived === 'OTHERS'
      ) {
        standardGroup = rawDerived
      } else {
        standardGroup = 'Sem classe'
      }
      map.get(standardGroup)!.push(item)
    }

    // Retorna os grupos na ordem de JP_CLASS_OPTIONS que contenham linhas
    const result: JpClassGroupInfo[] = []
    for (const opt of JP_CLASS_OPTIONS) {
      const gItems = map.get(opt) || []
      if (gItems.length > 0) {
        let subtotal = 0
        let subtotalLiquido = 0
        let subtotalCusto = 0
        let subtotalLucroBruto = 0
        let totalQuantidade = 0
        for (const it of gItems) {
          subtotal += Number(it.total_nf_novo) || 0
          subtotalLiquido += Number(it.valor_liquido) || 0
          subtotalCusto += Number(it.custo_total) || 0
          subtotalLucroBruto += Number(it.lucro_bruto) || 0
          totalQuantidade += Number(it.quantidade) || 0
        }
        result.push({
          key: opt,
          title: opt,
          items: gItems,
          nfeGroups: buildNfeGroups(gItems),
          count: gItems.length,
          subtotal,
          subtotalLiquido,
          subtotalCusto,
          subtotalLucroBruto,
          totalQuantidade,
        })
      }
    }

    return result
  }, [items, groupByMode])

  // Estrutura de grupos: Comissionados e Não Comissionados
  interface ComissaoGroupInfo {
    key: 'comissionados' | 'nao_comissionados'
    title: string
    descricao: string
    items: (VendaConsolidada & { itens_qtd?: number })[]
    nfeGroups: Array<{
      nfeKey: string
      displayNfe: string
      items: (VendaConsolidada & { itens_qtd?: number })[]
      hasMultiple: boolean
    }>
    count: number
    vendedoresCount: number
    subtotal: number
    subtotalLiquido: number
    totalQuantidade: number
  }

  const comissaoGroups = useMemo<ComissaoGroupInfo[]>(() => {
    if (groupByMode !== 'comissao') return []

    const comissionadosItems: (VendaConsolidada & { itens_qtd?: number })[] = []
    const naoComissionadosItems: (VendaConsolidada & { itens_qtd?: number })[] = []

    for (const item of items) {
      if (isVendedorNaoComissionado(item)) {
        naoComissionadosItems.push(item)
      } else {
        comissionadosItems.push(item)
      }
    }

    const calcGroup = (
      key: 'comissionados' | 'nao_comissionados',
      title: string,
      descricao: string,
      gItems: (VendaConsolidada & { itens_qtd?: number })[],
    ): ComissaoGroupInfo => {
      let subtotal = 0
      let subtotalLiquido = 0
      let totalQuantidade = 0
      const vendedoresSet = new Set<string>()

      for (const it of gItems) {
        subtotal += Number(it.total_nf_novo) || 0
        subtotalLiquido += Number(it.valor_liquido) || 0
        totalQuantidade += Number(it.quantidade) || 0
        const vend = (it.vendedor_cliente || it.nome_vendedor || '').trim()
        if (vend) {
          vendedoresSet.add(vend)
        }
      }

      return {
        key,
        title,
        descricao,
        items: gItems,
        nfeGroups: buildNfeGroups(gItems),
        count: gItems.length,
        vendedoresCount: vendedoresSet.size,
        subtotal,
        subtotalLiquido,
        totalQuantidade,
      }
    }

    // Grupo 1: Comissionados (vendedores não iniciados com 'Roland DG Brasil > ')
    // Grupo 2: Não Comissionados (vendedores iniciados com 'Roland DG Brasil > ')
    return [
      calcGroup(
        'comissionados',
        'Comissionados',
        'Vendedores e canais externos',
        comissionadosItems,
      ),
      calcGroup(
        'nao_comissionados',
        'Não Comissionados',
        'Vendas diretas Roland DG Brasil e autofaturamento (dele para ele mesmo)',
        naoComissionadosItems,
      ),
    ]
  }, [items, groupByMode, buildNfeGroups])

  const toggleCollapseNfe = React.useCallback(
    (nfeKey: string) => {
      if (isGroupedByNfe) {
        // Se estamos no modo colapsado global, alternar globalmente
        onToggleGroupByNfe()
        setCollapsedNfes(new Set())
        return
      }
      setCollapsedNfes((prev) => {
        const next = new Set(prev)
        if (next.has(nfeKey)) {
          next.delete(nfeKey)
        } else {
          next.add(nfeKey)
        }
        return next
      })
    },
    [isGroupedByNfe, onToggleGroupByNfe],
  )

  const columns = RELATORIO_COLUMNS

  // Modos consolidados no backend ('nfe' | 'pedido'): o hook já devolve 1 linha por NF/Pedido,
  // portanto a renderização é flat (sem reagrupamento local por NFe)
  // Item 5 do plano: 'codigo_item' também vem consolidado do backend (1 linha por
  // código de item), portanto renderiza flat como os modos nfe/pedido.
  const isBackendGrouped =
    groupByMode === 'nfe' ||
    groupByMode === 'pedido' ||
    groupByMode === 'codigo_item' ||
    groupByMode === 'tipo_cliente'

  // Renderizador de linha de item de venda (reutilizado tanto no modo flat quanto no modo agrupado por JP-Class)
  const renderItemRow = React.useCallback(
    (
      item: VendaConsolidada & { itens_qtd?: number },
      itemIdx: number,
      group: {
        nfeKey: string
        displayNfe: string
        items: (VendaConsolidada & { itens_qtd?: number })[]
        hasMultiple: boolean
      },
    ) => {
      return (
        <VendasRelatorioRow
          key={item.id}
          item={item}
          itemIdx={itemIdx}
          nfeKey={group.nfeKey}
          displayNfe={group.displayNfe}
          groupItemsLength={group.items.length}
          hasMultiple={group.hasMultiple}
          isCollapsed={collapsedNfes.has(group.nfeKey)}
          isGroupedByNfe={isGroupedByNfe}
          isGroupedByPedido={isGroupedByPedido}
          columns={columns}
          columnWidths={columnWidths}
          expandedCols={expandedCols}
          onToggleCollapseNfe={toggleCollapseNfe}
        />
      )
    },
    [collapsedNfes, isGroupedByNfe, columns, columnWidths, expandedCols, toggleCollapseNfe],
  )

  return (
    <div className="w-full min-w-0 max-w-full">
      {/* Barra de controle: Agrupamento, NFs e Redefinir Larguras */}
      <div className="px-6 py-2.5 bg-slate-50/60 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
        {/* Lado esquerdo: Seletor de agrupamento e controles */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* Seletor de Agrupamento */}
          <div className="inline-flex items-center gap-1.5 bg-white border border-slate-200 rounded-lg p-0.5 shadow-2xs">
            <span className="text-[11px] font-bold text-slate-500 pl-2 pr-1 uppercase tracking-wider flex items-center gap-1">
              <Layers className="w-3.5 h-3.5 text-[#0B6E99]" />
              Agrupar:
            </span>
            {allowedGroupByModes.includes('comissao') && (
              <button
                type="button"
                onClick={() => setGroupByMode('comissao')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors flex items-center gap-1 ${
                  groupByMode === 'comissao'
                    ? 'bg-[#0B6E99] text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
                title="Agrupar em 1. Comissionados e 2. Não Comissionados"
              >
                Comissão
                {groupByMode === 'comissao' && (
                  <span className="text-[10px] bg-white/20 px-1 rounded-sm">2</span>
                )}
              </button>
            )}
            {allowedGroupByModes.includes('none') && (
              <button
                type="button"
                onClick={() => setGroupByMode('none')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors ${
                  groupByMode === 'none'
                    ? 'bg-slate-800 text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                Sem Agrupamento
              </button>
            )}
            {allowedGroupByModes.includes('jp_class') && (
              <button
                type="button"
                onClick={() => setGroupByMode('jp_class')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors flex items-center gap-1 ${
                  groupByMode === 'jp_class'
                    ? 'bg-[#0B6E99] text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                JP-Class
                {groupByMode === 'jp_class' && (
                  <span className="text-[10px] bg-white/20 px-1 rounded-sm">
                    {jpClassGroups.length}
                  </span>
                )}
              </button>
            )}
            {/* Agrupamento por Tipo de Cliente: para dimensionar licenças de app */}
            {allowedGroupByModes.includes('tipo_cliente') && (
              <button
                type="button"
                onClick={() => setGroupByMode('tipo_cliente')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors flex items-center gap-1 ${
                  groupByMode === 'tipo_cliente'
                    ? 'bg-[#0B6E99] text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
                title="Consolidar em 1 linha por Tipo de Cliente, com o total de clientes distintos (licenças de app)"
              >
                Tipo de Cliente
                {groupByMode === 'tipo_cliente' && (
                  <span className="text-[10px] bg-white/20 px-1 rounded-sm">1</span>
                )}
              </button>
            )}
            {/* Item 5 do plano: consolidar o relatório por Código de Item */}
            {allowedGroupByModes.includes('codigo_item') && (
              <button
                type="button"
                onClick={() => setGroupByMode('codigo_item')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors ${
                  groupByMode === 'codigo_item'
                    ? 'bg-[#0B6E99] text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
                title="Consolidar em 1 linha por Código de Item (Valor Total Bruto e Valor Líquido NET)"
              >
                Código do Item
              </button>
            )}
          </div>

          {/* Botões Expandir Todos / Colapsar Todos para Comissão */}
          {groupByMode === 'comissao' && (
            <div className="inline-flex items-center gap-1 ml-1">
              <Button
                variant="outline"
                size="sm"
                onClick={expandAllComissaoGroups}
                className="bg-white border-gray-200 text-slate-700 hover:bg-slate-50 hover:text-[#0B6E99] text-xs font-semibold gap-1 h-8"
                title="Expandir Comissionados e Não Comissionados"
              >
                <ChevronsUpDown className="w-3.5 h-3.5" />
                Expandir Grupos
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={collapseAllComissaoGroups}
                className="bg-white border-gray-200 text-slate-700 hover:bg-slate-50 hover:text-[#0B6E99] text-xs font-semibold gap-1 h-8"
                title="Colapsar Comissionados e Não Comissionados"
              >
                <ChevronsDownUp className="w-3.5 h-3.5 text-[#0B6E99]" />
                Colapsar Grupos
              </Button>
            </div>
          )}

          {/* Botões Expandir Todos / Colapsar Todos para JP-Class */}
          {groupByMode === 'jp_class' && (
            <div className="inline-flex items-center gap-1 ml-1">
              <Button
                variant="outline"
                size="sm"
                onClick={expandAllJpGroups}
                className="bg-white border-gray-200 text-slate-700 hover:bg-slate-50 hover:text-[#0B6E99] text-xs font-semibold gap-1 h-8"
                title="Expandir todos os grupos JP-Class"
              >
                <ChevronsUpDown className="w-3.5 h-3.5" />
                Expandir Todos
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={collapseAllJpGroups}
                className="bg-white border-gray-200 text-slate-700 hover:bg-slate-50 hover:text-[#0B6E99] text-xs font-semibold gap-1 h-8"
                title="Colapsar todos os grupos JP-Class"
              >
                <ChevronsDownUp className="w-3.5 h-3.5 text-[#0B6E99]" />
                Colapsar Todos
              </Button>
            </div>
          )}

          {/* Botão de Colapsar / Expandir itens de NFe */}
          <Button
            variant={isGroupedByNfe ? 'default' : 'outline'}
            size="sm"
            onClick={onToggleGroupByNfe}
            disabled={loading}
            className={
              isGroupedByNfe
                ? 'bg-[#0B6E99] hover:bg-[#085273] text-white font-bold gap-1.5 text-xs shadow-2xs h-8'
                : 'bg-white border-gray-200 text-slate-700 hover:bg-slate-50 hover:text-[#0B6E99] font-bold gap-1.5 text-xs shadow-2xs h-8'
            }
            title={
              isGroupedByNfe
                ? 'Expandir para visualizar todos os itens detalhados'
                : 'Colapsar todos os dados por Nota Fiscal (consolidado em 1 linha por NF)'
            }
          >
            {isGroupedByNfe ? (
              <>
                <ChevronsUpDown className="w-3.5 h-3.5" />
                Expandir Itens NF
              </>
            ) : (
              <>
                <ChevronsDownUp className="w-3.5 h-3.5 text-[#0B6E99]" />
                Colapsar por NF
              </>
            )}
          </Button>

          {isGroupedByNfe && (
            <Badge
              variant="outline"
              className="bg-cyan-50 text-[#0B6E99] border-cyan-200 font-medium px-2 py-0.5 text-[11px]"
            >
              1 linha por NF
            </Badge>
          )}

          {/* Botão de Colapsar / Expandir itens por Nº do Pedido */}
          <Button
            variant={isGroupedByPedido ? 'default' : 'outline'}
            size="sm"
            onClick={onToggleGroupByPedido}
            disabled={loading}
            className={
              isGroupedByPedido
                ? 'bg-[#0B6E99] hover:bg-[#085273] text-white font-bold gap-1.5 text-xs shadow-2xs h-8'
                : 'bg-white border-gray-200 text-slate-700 hover:bg-slate-50 hover:text-[#0B6E99] font-bold gap-1.5 text-xs shadow-2xs h-8'
            }
            title={
              isGroupedByPedido
                ? 'Expandir para visualizar todos os itens detalhados'
                : 'Colapsar todos os dados por Nº do Pedido (consolidado em 1 linha por Pedido)'
            }
          >
            {isGroupedByPedido ? (
              <>
                <ChevronsUpDown className="w-3.5 h-3.5" />
                Expandir Itens Pedido
              </>
            ) : (
              <>
                <ChevronsDownUp className="w-3.5 h-3.5 text-[#0B6E99]" />
                Colapsar por Pedido
              </>
            )}
          </Button>

          {isGroupedByPedido && (
            <Badge
              variant="outline"
              className="bg-cyan-50 text-[#0B6E99] border-cyan-200 font-medium px-2 py-0.5 text-[11px]"
            >
              1 linha por Pedido
            </Badge>
          )}

          <Button
            variant="outline"
            size="sm"
            onClick={resetColumnWidths}
            className="bg-white border-gray-200 text-slate-600 hover:bg-slate-50 text-xs font-semibold gap-1.5 h-8"
            title="Redefinir larguras das colunas para os padrões"
          >
            <RotateCw className="w-3.5 h-3.5 text-slate-500" />
            Redefinir Larguras
          </Button>
        </div>

        {/* Lado direito: Resumo de origens ou ações extras */}
        <div className="flex items-center flex-wrap gap-2">
          {showOriginSummary && totalNetsales !== undefined && (
            <Badge
              variant="outline"
              className="bg-indigo-50/80 text-indigo-700 border-indigo-200/80 px-2.5 py-1 text-xs font-semibold inline-flex items-center gap-1.5 shadow-2xs"
            >
              <span className="inline-block w-2 h-2 rounded-full bg-indigo-600" />
              <Database className="w-3.5 h-3.5 text-indigo-600" />
              <span>NetSales: {formatNumber(totalNetsales)}</span>
            </Badge>
          )}

          {onExport && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onExport()}
              disabled={exporting || totalItems === 0}
              className="bg-white border-gray-200 text-slate-700 hover:bg-slate-50 font-bold gap-1.5 h-8 text-xs"
              title={
                isGroupedByNfe
                  ? 'Exportar relatório consolidado por NF (compacto)'
                  : 'Exportar relatório completo com todos os itens'
              }
            >
              {exporting ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#0B6E99]" />
                  Exportando...
                </>
              ) : (
                <>
                  <Download className="w-3.5 h-3.5 text-[#0B6E99]" />
                  {isGroupedByNfe
                    ? `Exportar por NF (${totalItems})`
                    : `Exportar CSV (${totalItems})`}
                </>
              )}
            </Button>
          )}

          {titleRightActions}
        </div>
      </div>

      {/* Conteúdo da Tabela com Overlay Translúcido quando Loading e já com itens */}
      <div className="p-0 min-w-0 max-w-full relative">
        {loading && items.length > 0 && (
          <div className="absolute inset-0 z-30 bg-white/70 backdrop-blur-[1px] flex flex-col items-center justify-center gap-2 pointer-events-auto transition-opacity animate-in fade-in duration-150">
            <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-white shadow-md border border-slate-200">
              <Loader2 className="w-4 h-4 text-[#0B6E99] animate-spin" />
              <span className="text-xs font-bold text-slate-800">Recalculando dados...</span>
            </div>
          </div>
        )}

        {loading && items.length === 0 ? (
          <div className="p-8 space-y-3">
            {[1, 2, 3, 4, 5, 6].map((i) => (
              <Skeleton key={i} className="h-10 w-full rounded-md" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="py-16 text-center">
            <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto text-slate-400 mb-3">
              <Search className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-slate-700">Nenhum registro encontrado</p>
            <p className="text-xs text-slate-400 mt-1">
              Tente ajustar os filtros selecionados acima.
            </p>
          </div>
        ) : (
          <div className="w-full min-w-0 max-w-full overflow-auto max-h-[75vh] relative custom-scrollbar scrollbar-always-visible">
            <table
              className="text-left text-xs border-collapse"
              style={{ minWidth: 'max-content', width: '100%' }}
            >
              <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200/80 sticky top-0 z-10 shadow-2xs">
                <tr>
                  {/* Coluna de controle de grupo NFe */}
                  <th
                    className="py-3 px-2 w-9 min-w-[36px] text-center text-slate-400 font-normal bg-slate-50 border-r border-slate-200/50"
                    title="Agrupamento NFe"
                  >
                    <Layers className="w-3.5 h-3.5 mx-auto" />
                  </th>
                  {columns.map((col) => {
                    const width = columnWidths[col.key] || DEFAULT_COLUMN_WIDTHS[col.key] || 150
                    const isExpanded = !!expandedCols[col.key]
                    const isSorted = sortField === col.sortKey

                    return (
                      <th
                        key={col.key}
                        style={{
                          width: isExpanded ? 'auto' : `${width}px`,
                          minWidth: `${Math.min(width, 80)}px`,
                          maxWidth: isExpanded ? 'none' : `${Math.max(width, 260)}px`,
                        }}
                        className="relative py-2.5 px-3 select-none group border-r border-slate-200/60 bg-slate-50 transition-colors hover:bg-slate-100/70"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          {/* Título com botão de ordenação */}
                          <button
                            type="button"
                            onClick={() => onSort(col.sortKey)}
                            className="flex items-center gap-1 font-semibold text-slate-700 hover:text-slate-900 truncate focus:outline-hidden text-left flex-1"
                            title={`Ordenar por ${col.label}`}
                          >
                            <span className="truncate">{col.label}</span>
                            {isSorted ? (
                              <span className="text-[10px] text-[#0B6E99] font-bold shrink-0">
                                {sortDir === 'asc' ? '▲' : '▼'}
                              </span>
                            ) : (
                              <ArrowUpDown className="w-3 h-3 text-slate-400 opacity-0 group-hover:opacity-100 shrink-0 transition-opacity" />
                            )}
                          </button>

                          {/* Botão de abrir/fechar coluna (Expandir/Truncar) */}
                          <button
                            type="button"
                            onClick={(e) => toggleColumnExpand(col.key, e)}
                            className={`p-0.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 shrink-0 transition-colors ${
                              isExpanded
                                ? 'text-[#0B6E99] bg-cyan-50'
                                : 'opacity-0 group-hover:opacity-100'
                            }`}
                            title={
                              isExpanded
                                ? `Recolher coluna ${col.label} (largura compacta / truncada)`
                                : `Expandir coluna ${col.label} (mostrar conteúdo completo sem truncar)`
                            }
                          >
                            {isExpanded ? (
                              <Minimize2 className="w-3 h-3" />
                            ) : (
                              <Maximize2 className="w-3 h-3" />
                            )}
                          </button>
                        </div>

                        {/* Alça interativa de redimensionamento de coluna */}
                        <div
                          onMouseDown={(e) => handleResizeStart(e, col.key)}
                          className="absolute right-0 top-0 bottom-0 w-2 cursor-col-resize select-none hover:bg-[#0B6E99]/40 active:bg-[#0B6E99] transition-colors z-20 group/handle"
                          title="Arrastar para ajustar largura da coluna"
                        >
                          <span className="absolute right-0 top-1/2 -translate-y-1/2 w-0.5 h-3 bg-slate-300 group-hover/handle:bg-[#0B6E99]" />
                        </div>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {groupByMode === 'comissao'
                  ? /* MODO AGRUPADO: 1. COMISSIONADOS e 2. NÃO COMISSIONADOS */
                    comissaoGroups.map((cGroup, gIndex) => {
                      const isCollapsed = collapsedComissaoGroups.has(cGroup.key)
                      const isComissionado = cGroup.key === 'comissionados'

                      return (
                        <React.Fragment key={cGroup.key}>
                          {/* Cabeçalho do Grupo (Nunca é escondido ao colapsar) */}
                          <ComissaoGroupHeader
                            groupKey={cGroup.key}
                            title={cGroup.title}
                            gIndex={gIndex}
                            isCollapsed={isCollapsed}
                            isComissionado={isComissionado}
                            count={cGroup.count}
                            vendedoresCount={cGroup.vendedoresCount}
                            totalQuantidade={cGroup.totalQuantidade}
                            subtotal={cGroup.subtotal}
                            subtotalLiquido={cGroup.subtotalLiquido}
                            columnsCount={columns.length}
                            onToggleCollapse={toggleCollapseComissaoGroup}
                          />

                          {/* Linhas filhas (Apenas exibidas se o grupo NÃO estiver colapsado) */}
                          {!isCollapsed &&
                            (cGroup.items.length === 0 ? (
                              <tr>
                                <td
                                  colSpan={columns.length + 1}
                                  className="py-4 px-6 text-center text-xs text-slate-400 italic bg-slate-50/40"
                                >
                                  Nenhum registro para {cGroup.title} nos filtros atuais.
                                </td>
                              </tr>
                            ) : (
                              cGroup.nfeGroups.map((nfeGroup) => {
                                const isNfeCollapsed = collapsedNfes.has(nfeGroup.nfeKey)
                                const visibleItems = isNfeCollapsed
                                  ? [nfeGroup.items[0]]
                                  : nfeGroup.items

                                return (
                                  <React.Fragment key={`${cGroup.key}_${nfeGroup.nfeKey}`}>
                                    {visibleItems.map((item, itemIdx) =>
                                      renderItemRow(item, itemIdx, nfeGroup),
                                    )}
                                  </React.Fragment>
                                )
                              })
                            ))}
                        </React.Fragment>
                      )
                    })
                  : groupByMode === 'jp_class'
                    ? /* MODO AGRUPADO POR JP-CLASS */
                      jpClassGroups.map((jpGroup) => {
                        const isCollapsed = collapsedJpGroups.has(jpGroup.key)
                        const badgeStyle = getJpClassBadgeStyle(jpGroup.key)

                        return (
                          <React.Fragment key={jpGroup.key}>
                            {/* Cabeçalho do Grupo JP-Class */}
                            <JpClassGroupHeader
                              groupKey={jpGroup.key}
                              title={jpGroup.title}
                              isCollapsed={isCollapsed}
                              badgeClassName={badgeStyle.className}
                              count={jpGroup.count}
                              totalQuantidade={jpGroup.totalQuantidade}
                              subtotal={jpGroup.subtotal}
                              subtotalLiquido={jpGroup.subtotalLiquido}
                              columnsCount={columns.length}
                              onToggleCollapse={toggleCollapseJpGroup}
                            />

                            {/* Linhas detalhadas quando o grupo JP-Class estiver expandido */}
                            {!isCollapsed &&
                              jpGroup.nfeGroups.map((nfeGroup) => {
                                const isNfeCollapsed = collapsedNfes.has(nfeGroup.nfeKey)
                                const visibleItems = isNfeCollapsed
                                  ? [nfeGroup.items[0]]
                                  : nfeGroup.items

                                return (
                                  <React.Fragment key={`${jpGroup.key}_${nfeGroup.nfeKey}`}>
                                    {visibleItems.map((item, itemIdx) =>
                                      renderItemRow(item, itemIdx, nfeGroup),
                                    )}
                                  </React.Fragment>
                                )
                              })}
                          </React.Fragment>
                        )
                      })
                    : /* MODO SEM AGRUPAMENTO OU CONSOLIDADO NO BACKEND (1 linha por NF/Pedido/Tipo) */
                      isBackendGrouped
                      ? groupByMode === 'tipo_cliente'
                        ? (() => {
                            const totalClientes = items.reduce(
                              (s, x) =>
                                s +
                                (Number(
                                  (x as unknown as { clientes_distintos?: number })
                                    .clientes_distintos,
                                ) || 0),
                              0,
                            )
                            return items.map((item, idx) => (
                              <VendasRelatorioRow
                                key={item.id ?? idx}
                                item={item}
                                itemIdx={idx}
                                nfeKey={item.tipo_cliente || item.id || String(idx)}
                                displayNfe={item.tipo_cliente || '-'}
                                groupItemsLength={1}
                                hasMultiple={false}
                                isCollapsed={false}
                                isGroupedByNfe={false}
                                isGroupedByPedido={false}
                                isGroupedByTipoCliente={true}
                                totalClientesDistintos={totalClientes}
                                columns={columns}
                                columnWidths={columnWidths}
                                expandedCols={expandedCols}
                                onToggleCollapseNfe={toggleCollapseNfe}
                              />
                            ))
                          })()
                        : items.map((item, idx) => (
                            <VendasRelatorioRow
                              key={item.id ?? idx}
                              item={item}
                              itemIdx={idx}
                              nfeKey={item.numero_nfe || item.id || String(idx)}
                              displayNfe={item.numero_nfe || '-'}
                              groupItemsLength={1}
                              hasMultiple={false}
                              isCollapsed={false}
                              isGroupedByNfe={groupByMode === 'nfe'}
                              isGroupedByPedido={groupByMode === 'pedido'}
                              columns={columns}
                              columnWidths={columnWidths}
                              expandedCols={expandedCols}
                              onToggleCollapseNfe={toggleCollapseNfe}
                            />
                          ))
                      : groupedRows.map((group) => {
                          const isCollapsed = collapsedNfes.has(group.nfeKey)
                          const visibleItems = isCollapsed ? [group.items[0]] : group.items

                          return (
                            <React.Fragment key={group.nfeKey}>
                              {visibleItems.map((item, itemIdx) =>
                                renderItemRow(item, itemIdx, group),
                              )}
                            </React.Fragment>
                          )
                        })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Paginação da Tabela (nos modos Comissão e JP-Class opera em página única consolidada sem quebra de paginação) */}
      {!hidePagination &&
        groupByMode !== 'comissao' &&
        groupByMode !== 'jp_class' &&
        !isBackendGrouped && (
          <div className="p-4 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-500">
            <div>
              Mostrando{' '}
              <span className="font-semibold text-slate-800">
                {totalItems === 0 ? 0 : (page - 1) * pageSize + 1}
              </span>{' '}
              a{' '}
              <span className="font-semibold text-slate-800">
                {Math.min(page * pageSize, totalItems)}
              </span>{' '}
              de <span className="font-semibold text-slate-800">{totalItems}</span>{' '}
              {isGroupedByNfe ? 'notas fiscais' : 'registros'}
            </div>

            {totalPages > 1 && (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onPageChange(Math.max(1, page - 1))}
                  disabled={page === 1}
                  className="h-8 w-8 p-0"
                >
                  <ChevronLeft className="w-4 h-4" />
                </Button>
                <span className="px-3 py-1 font-medium text-slate-700">
                  Página {page} de {totalPages}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onPageChange(Math.min(totalPages, page + 1))}
                  disabled={page === totalPages}
                  className="h-8 w-8 p-0"
                >
                  <ChevronRight className="w-4 h-4" />
                </Button>
              </div>
            )}
          </div>
        )}
    </div>
  )
}
