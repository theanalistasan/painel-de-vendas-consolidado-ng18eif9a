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
import { RelatorioSubGroupHeader } from '@/components/RelatorioSubGroupHeader'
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
    key: 'total_linha',
    label: 'Valor Mercadoria',
    type: 'currency',
    sortKey: 'total_linha',
    align: 'right',
  },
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
  // ── Tributos (pedido do Silvio, 05/12/2026) ──
  // Só estes 6 têm valor no relatório. As demais colunas por código (imp_13,
  // imp_24..imp_30, imp_39, imp_42) foram ocultadas: saíam sempre vazias.
  // O de-para código → tributo foi provado por proporção contra o XML da NF
  // 88238 (ICMS 777,60 · IPI 140,41 · PIS 58,46 · COFINS 269,23 · IBS 3,21 ·
  // CBS 28,92) conferido com a INV4 do SAP: as razões IPI/ICMS = 0,1806,
  // PIS/ICMS = 0,0752 e COFINS/ICMS = 0,3462 batem nas duas fontes.
  // IBS e CBS: 41/40 = 0,1111 em 2026, exatamente a razão 0,1% / 0,9%.
  { key: 'imp_10', label: 'ICMS', type: 'currency', sortKey: 'imp_10', align: 'right' },
  { key: 'imp_16', label: 'IPI', type: 'currency', sortKey: 'imp_16', align: 'right' },
  { key: 'imp_19', label: 'PIS', type: 'currency', sortKey: 'imp_19', align: 'right' },
  { key: 'imp_21', label: 'COFINS', type: 'currency', sortKey: 'imp_21', align: 'right' },

  // Ficam no FIM de propósito: o CSV é lido em planilha e estas 20 colunas
  // são para conferência de tributos, não para leitura diária do relatório.
  // Os valores vêm linha a linha de `vendas`; nos modos agrupados o backend
  // só devolve os campos de agregação, então aparecem vazios em vez de
  // repetir o valor da NF (que inflaria qualquer soma no Excel).
  // Colunas antigas de tributo (icms/pis/cofins/ipi/icms_partilha): SEMPRE
  // zeradas desde a primeira carga — o coletor antigo descartava o tipo do
  // tributo. Ficam fora da tabela agora que existem as 6 colunas por código
  // preenchidas de verdade.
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
  // ── IBS e CBS, e a soma dos dois (pedido do Silvio, 05/12/2026) ──
  // O total de impostos vem ANTES deles de proposito: o total apurado segue a
  // formula do liquido, que EXCLUI IBS e CBS, entao os dois aparecem depois e
  // a soma deles fecha a diferenca que o total nao inclui.
  { key: 'imp_41', label: 'IBS', type: 'currency', sortKey: 'imp_41', align: 'right' },
  { key: 'imp_40', label: 'CBS', type: 'currency', sortKey: 'imp_40', align: 'right' },
  {
    key: 'total_ibs_cbs',
    label: 'Total IBS + CBS',
    type: 'currency',
    sortKey: 'total_ibs_cbs',
    align: 'right',
  },
  // Frete: a base não tem coluna própria de frete. O frete está embutido na
  // diferença entre Total NF Novo e Total NF SEM Frete (o "SEM Frete" é
  // LineTotal + VatSum + DistribSum + StckDstSum, sem despesas acessórias).
  // Por isso as duas colunas abaixo: a diferença entre elas é o frete.
  {
    key: 'frete_calculado',
    label: 'Frete',
    type: 'currency',
    sortKey: 'frete_calculado',
    align: 'right',
  },
  // Despesas acessórias da NF: o que o fornecedor cobra na nota e não é
  // mercadoria nem tributo (vOutro do XML). Sem campo na base — derivado na
  // linha como Sem Frete − Mercadoria − IPI − ICMS-ST, que é o resíduo real.
  {
    key: 'despesas_acessorias',
    label: 'Despesas Acessórias',
    type: 'currency',
    sortKey: 'despesas_acessorias',
    align: 'right',
  },
  // ── Demais colunas da base que ainda não saíam no relatório ──
  // REMOVIDAS em 05/12/2026 (pedido do Silvio): desconto_linha, preco_item,
  // custo_item, qty_kg_lt, condicao_pagamento, nf_entrega_futura,
  // ultima_data_vencimento, docto_origem_destino, data_origem_destino,
  // nome_filial, conta. Medido em 500 linhas de `vendas`: 0% preenchidas —
  // o extrato do NetSales nunca trouxe esses campos.
  {
    key: 'numero_linha',
    label: 'Nº da Linha',
    type: 'number',
    sortKey: 'numero_linha',
    align: 'center',
  },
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
  | 'cliente'
  | 'grupo'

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
  /** Texto de progresso durante o export (ex.: "Exportando 2024 (2 de 3)…").
   *  Quando presente, substitui o genérico "Exportando..." no botão. */
  exportingLabel?: string | null
  onExport?: (forceGrouped?: boolean) => void
  showOriginSummary?: boolean
  titleRightActions?: React.ReactNode
  groupByMode?: RelatorioGroupByMode
  onGroupByModeChange?: (mode: RelatorioGroupByMode) => void
  defaultGroupByMode?: RelatorioGroupByMode
  allowedGroupByModes?: RelatorioGroupByMode[]
  hidePagination?: boolean
  /** Rolagem contínua (pedido do Silvio, 16/12/2026): "permita rolar os dados na
   *  tela ao invés de criar páginas". Com isto, o rodapé de páginas some e o
   *  próximo lote é anexado quando a rolagem chega perto do fim. */
  onLoadMore?: () => void
  /** true enquanto o próximo lote está vindo (segura disparo duplicado). */
  loadingMore?: boolean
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
  exportingLabel = null,
  onExport,
  showOriginSummary = true,
  titleRightActions,
  groupByMode: propGroupByMode,
  onGroupByModeChange,
  defaultGroupByMode = 'comissao',
  allowedGroupByModes = ['none', 'jp_class', 'comissao', 'cliente'],
  hidePagination = false,
  onLoadMore,
  loadingMore = false,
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
          saved === 'tipo_cliente' ||
          saved === 'cliente' ||
          saved === 'grupo') &&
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
      // 12/12/2026: no modo JP-Class o backend ja devolve a classe calculada
      // (agregado por NF). Usar o valor do servidor garante que o grupo da
      // tabela e o do subtotal sejam o MESMO criterio — sem recalcular no
      // navegador e sem risco de divergir da regra SQL.
      const doServidor = (item as unknown as { jp_class?: string }).jp_class
      const rawDerived =
        doServidor && doServidor.trim() ? doServidor.trim() : getJpClass(item.grupo_item)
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

  // ── AGRUPAMENTO MULTINÍVEL ─────────────────────────────────────────────────
  // Pedido do Silvio (07/12/2026):
  //   - 'comissao' -> Comissão (nível 1) > Cliente (nível 2) > Grupo (nível 3)
  //   - 'cliente'  -> Cliente (nível 1) > Grupo (nível 2)   [substitui Código do Item]
  //
  // Os totais de cada nível são CALCULADOS aqui, não só a hierarquia visual: o
  // cabeçalho de Cliente e de Grupo mostra subtotal, NET e quantidade do grupo.
  interface RelatorioNivel {
    key: string
    title: string
    count: number
    subtotal: number
    subtotalLiquido: number
    totalQuantidade: number
    nfeGroups: Array<{
      nfeKey: string
      displayNfe: string
      items: (VendaConsolidada & { itens_qtd?: number })[]
      hasMultiple: boolean
    }>
    filhos: RelatorioNivel[]
    nomes?: string
    /** Somente no nível 1 do modo 'comissao' (comissaoTree) */
    vendedoresCount?: number
  }

  const montarNivel = (
    key: string,
    title: string,
    gItems: (VendaConsolidada & { itens_qtd?: number })[],
  ) => {
    let subtotal = 0
    let subtotalLiquido = 0
    let totalQuantidade = 0
    for (const it of gItems) {
      subtotal += Number(it.total_nf_novo) || 0
      subtotalLiquido += Number(it.valor_liquido) || 0
      totalQuantidade += Number(it.quantidade) || 0
    }
    return {
      key,
      title,
      count: gItems.length,
      subtotal,
      subtotalLiquido,
      totalQuantidade,
      nfeGroups: buildNfeGroups(gItems),
      filhos: [] as RelatorioNivel[],
    }
  }

  // Ordena por valor decrescente: quem pesa mais aparece primeiro.
  const porValor = (a: RelatorioNivel, b: RelatorioNivel) => b.subtotal - a.subtotal

  // Agrupa as linhas por uma chave, mantendo a ordem de maior valor
  const agruparPor = (
    gItems: (VendaConsolidada & { itens_qtd?: number })[],
    chaveDe: (it: VendaConsolidada & { itens_qtd?: number }) => string,
  ) => {
    const mapa = new Map<string, (VendaConsolidada & { itens_qtd?: number })[]>()
    for (const it of gItems) {
      const k = chaveDe(it) || 'Sem informação'
      if (!mapa.has(k)) mapa.set(k, [])
      mapa.get(k)!.push(it)
    }
    const out: RelatorioNivel[] = []
    mapa.forEach((lista, k) => {
      out.push(montarNivel(k, k, lista))
    })
    out.sort(porValor)
    return out
  }

  // Nível 3 (ou 2): Grupo do item
  const comFilhosDeGrupo = (pai: RelatorioNivel) => {
    pai.filhos = agruparPor(
      pai.nfeGroups.flatMap((g) => g.items),
      (it) => (it.grupo_item || '').trim(),
    )
    return pai
  }

  const comissaoTree = React.useMemo<RelatorioNivel[]>(() => {
    if (groupByMode !== 'comissao') return []
    return comissaoGroups.map((cg) => {
      const nivel = montarNivel(cg.key, cg.title, cg.items) as RelatorioNivel & {
        vendedoresCount?: number
        descricao?: string
      }
      nivel.vendedoresCount = cg.vendedoresCount
      nivel.descricao = cg.descricao
      // Nível 2 = Cliente; cada cliente recebe o nível 3 = Grupo
      nivel.filhos = agruparPor(cg.items, (it) => (it.nome_cliente || '').trim()).map((cli) =>
        comFilhosDeGrupo(cli),
      )
      return nivel
    })
  }, [groupByMode, comissaoGroups, buildNfeGroups])

  const clienteTree = React.useMemo<RelatorioNivel[]>(() => {
    if (groupByMode !== 'cliente') return []
    return agruparPor(items, (it) => (it.nome_cliente || '').trim()).map((cli) =>
      comFilhosDeGrupo(cli),
    )
  }, [groupByMode, items, buildNfeGroups])

  // Colapso dos níveis 2 e 3 (Clientes e Grupos). Chaves prefixadas para não
  // colidir entre modos: 'c:' cliente, 'g:' grupo dentro de cliente/grupo.
  const [collapsedSubGroups, setCollapsedSubGroups] = useState<Set<string>>(new Set())

  const toggleSubGroup = React.useCallback((chave: string) => {
    setCollapsedSubGroups((prev) => {
      const next = new Set(prev)
      if (next.has(chave)) next.delete(chave)
      else next.add(chave)
      return next
    })
  }, [])

  const [collapsedClienteNivel1, setCollapsedClienteNivel1] = useState<Set<string>>(new Set())

  // Ao trocar de modo, o nível 1 abre só no PRIMEIRO grupo e o resto colapsa.
  // (pedido do Silvio: "abrir a visão em 3 níveis apenas do item 1")
  // Regra: o grupo de nível 1 que abre mostra seus Clientes COLAPSADOS; o
  // usuário abre o cliente e vê os Grupos COLAPSADOS. Assim "abrir em 3 níveis"
  // acontece só no primeiro ramo e a tela não vira milhares de linhas.
  useEffect(() => {
    if (groupByMode === 'comissao') {
      const todos = comissaoTree.map((g) => g.key)
      setCollapsedComissaoGroups(new Set(todos.slice(1)))
      const abertos: string[] = []
      const primeiro = comissaoTree[0]
      if (primeiro) {
        for (const cli of primeiro.filhos) {
          abertos.push('c:' + primeiro.key + ':' + cli.key)
        }
      }
      setCollapsedSubGroups(new Set(abertos))
    } else if (groupByMode === 'cliente') {
      setCollapsedClienteNivel1(new Set(clienteTree.slice(1).map((c) => c.key)))
      // nível 2 (Grupo): abre só no primeiro cliente
      const abertos: string[] = []
      const primeiroCli = clienteTree[0]
      if (primeiroCli) {
        for (const grp of primeiroCli.filhos) {
          abertos.push('g:n1:' + primeiroCli.key + ':' + grp.key)
        }
      }
      setCollapsedSubGroups(new Set(abertos))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupByMode])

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
            {/* Cliente no lugar do Código do Item (pedido do Silvio, 07/12/2026):
                agrupa por Cliente no 1º nível e por Grupo no 2º. */}
            {allowedGroupByModes.includes('cliente') && (
              <button
                type="button"
                onClick={() => setGroupByMode('cliente')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors flex items-center gap-1 ${
                  groupByMode === 'cliente'
                    ? 'bg-[#0B6E99] text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
                title="Agrupar por Cliente (1º nível) e por Grupo do item (2º nível)"
              >
                Cliente
                {groupByMode === 'cliente' && (
                  <span className="text-[10px] bg-white/20 px-1 rounded-sm">
                    {clienteTree.length}
                  </span>
                )}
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
                  {exportingLabel || 'Exportando...'}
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
          <div
            className="w-full min-w-0 max-w-full overflow-auto max-h-[75vh] relative custom-scrollbar scrollbar-always-visible"
            onScroll={(e) => {
              // ROLAGEM CONTÍNUA (Silvio, 16/12/2026): carrega o próximo lote
              // quando faltam 240px para o fim, para o dado chegar antes de o
              // usuário bater na última linha.
              if (!onLoadMore || loadingMore || loading) return
              const el = e.currentTarget
              if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) onLoadMore()
            }}
          >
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
                  ? /* COMISSÃO (nível 1) > CLIENTE (nível 2) > GRUPO (nível 3) */
                    comissaoTree.map((cGroup, gIndex) => {
                      const isCollapsed = collapsedComissaoGroups.has(cGroup.key)
                      const isComissionado = cGroup.key === 'comissionados'

                      return (
                        <React.Fragment key={cGroup.key}>
                          {/* Cabeçalho do Grupo (Nunca é escondido ao colapsar) */}
                          <ComissaoGroupHeader
                            groupKey={cGroup.key as 'comissionados' | 'nao_comissionados'}
                            title={cGroup.title}
                            gIndex={gIndex}
                            isCollapsed={isCollapsed}
                            isComissionado={isComissionado}
                            count={cGroup.count}
                            vendedoresCount={cGroup.vendedoresCount ?? 0}
                            totalQuantidade={cGroup.totalQuantidade}
                            subtotal={cGroup.subtotal}
                            subtotalLiquido={cGroup.subtotalLiquido}
                            columnsCount={columns.length}
                            onToggleCollapse={toggleCollapseComissaoGroup}
                          />

                          {/* NÍVEIS 2 e 3: Cliente e, dentro dele, Grupo */}
                          {!isCollapsed &&
                            (cGroup.count === 0 ? (
                              <tr>
                                <td
                                  colSpan={columns.length + 1}
                                  className="py-4 px-6 text-center text-xs text-slate-400 italic bg-slate-50/40"
                                >
                                  Nenhum registro para {cGroup.title} nos filtros atuais.
                                </td>
                              </tr>
                            ) : (
                              cGroup.filhos.map((cli) => {
                                const cliKey = 'c:' + cGroup.key + ':' + cli.key
                                const cliCollapsed = collapsedSubGroups.has(cliKey)

                                return (
                                  <React.Fragment key={cliKey}>
                                    <RelatorioSubGroupHeader
                                      nivel={2}
                                      titulo={cli.title}
                                      count={cli.count}
                                      totalQuantidade={cli.totalQuantidade}
                                      subtotal={cli.subtotal}
                                      subtotalLiquido={cli.subtotalLiquido}
                                      columnsCount={columns.length}
                                      isCollapsed={cliCollapsed}
                                      onToggleCollapse={() => toggleSubGroup(cliKey)}
                                    />

                                    {!cliCollapsed &&
                                      cli.filhos.map((grp) => {
                                        const grpKey = 'g:' + cliKey + ':' + grp.key
                                        const grpCollapsed = collapsedSubGroups.has(grpKey)

                                        return (
                                          <React.Fragment key={grpKey}>
                                            <RelatorioSubGroupHeader
                                              nivel={3}
                                              titulo={grp.title}
                                              count={grp.count}
                                              totalQuantidade={grp.totalQuantidade}
                                              subtotal={grp.subtotal}
                                              subtotalLiquido={grp.subtotalLiquido}
                                              columnsCount={columns.length}
                                              isCollapsed={grpCollapsed}
                                              onToggleCollapse={() => toggleSubGroup(grpKey)}
                                            />

                                            {!grpCollapsed &&
                                              grp.nfeGroups.map((nfeGroup) => {
                                                const isNfeCollapsed = collapsedNfes.has(
                                                  nfeGroup.nfeKey,
                                                )
                                                const visibleItems = isNfeCollapsed
                                                  ? [nfeGroup.items[0]]
                                                  : nfeGroup.items

                                                return (
                                                  <React.Fragment
                                                    key={`${grpKey}_${nfeGroup.nfeKey}`}
                                                  >
                                                    {visibleItems.map((item, itemIdx) =>
                                                      renderItemRow(item, itemIdx, nfeGroup),
                                                    )}
                                                  </React.Fragment>
                                                )
                                              })}
                                          </React.Fragment>
                                        )
                                      })}
                                  </React.Fragment>
                                )
                              })
                            ))}
                        </React.Fragment>
                      )
                    })
                  : groupByMode === 'cliente'
                    ? /* CLIENTE (nível 1) > GRUPO (nível 2) — substitui Código do Item */
                      clienteTree.map((cli) => {
                        const cliKey = 'n1:' + cli.key
                        const cliCollapsed = collapsedClienteNivel1.has(cli.key)

                        return (
                          <React.Fragment key={cliKey}>
                            <RelatorioSubGroupHeader
                              nivel={2}
                              titulo={cli.title}
                              count={cli.count}
                              totalQuantidade={cli.totalQuantidade}
                              subtotal={cli.subtotal}
                              subtotalLiquido={cli.subtotalLiquido}
                              columnsCount={columns.length}
                              isCollapsed={cliCollapsed}
                              onToggleCollapse={() =>
                                setCollapsedClienteNivel1((prev) => {
                                  const next = new Set(prev)
                                  if (next.has(cli.key)) next.delete(cli.key)
                                  else next.add(cli.key)
                                  return next
                                })
                              }
                            />

                            {!cliCollapsed &&
                              cli.filhos.map((grp) => {
                                const grpKey = 'g:' + cliKey + ':' + grp.key
                                const grpCollapsed = collapsedSubGroups.has(grpKey)

                                return (
                                  <React.Fragment key={grpKey}>
                                    <RelatorioSubGroupHeader
                                      nivel={3}
                                      titulo={grp.title}
                                      count={grp.count}
                                      totalQuantidade={grp.totalQuantidade}
                                      subtotal={grp.subtotal}
                                      subtotalLiquido={grp.subtotalLiquido}
                                      columnsCount={columns.length}
                                      isCollapsed={grpCollapsed}
                                      onToggleCollapse={() => toggleSubGroup(grpKey)}
                                    />

                                    {!grpCollapsed &&
                                      grp.nfeGroups.map((nfeGroup) => {
                                        const isNfeCollapsed = collapsedNfes.has(nfeGroup.nfeKey)
                                        const visibleItems = isNfeCollapsed
                                          ? [nfeGroup.items[0]]
                                          : nfeGroup.items

                                        return (
                                          <React.Fragment key={`${grpKey}_${nfeGroup.nfeKey}`}>
                                            {visibleItems.map((item, itemIdx) =>
                                              renderItemRow(item, itemIdx, nfeGroup),
                                            )}
                                          </React.Fragment>
                                        )
                                      })}
                                  </React.Fragment>
                                )
                              })}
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

      {/* ROLAGEM CONTÍNUA (pedido do Silvio, 16/12/2026): com onLoadMore o
          rodapé de páginas sai de cena e este assume — um contador do que já
          veio e o botão "Carregar mais", além do gatilho por rolagem acima. */}
      {!hidePagination && onLoadMore && (
        <div className="p-3 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <div>
            Mostrando <span className="font-semibold text-slate-800">{items.length}</span> de{' '}
            <span className="font-semibold text-slate-800">{totalItems}</span>{' '}
            {isGroupedByNfe ? 'notas fiscais' : 'registros'} — role a tabela para carregar mais
          </div>
          {items.length < totalItems ? (
            <Button
              variant="outline"
              size="sm"
              onClick={onLoadMore}
              disabled={loadingMore || loading}
              className="h-8 text-xs font-semibold gap-1.5"
            >
              {loadingMore ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Carregando…
                </>
              ) : (
                <>
                  <ChevronDown className="w-3.5 h-3.5" />
                  Carregar mais
                </>
              )}
            </Button>
          ) : (
            <span className="text-[11px] font-semibold text-emerald-700">
              Todos os {totalItems} registros carregados
            </span>
          )}
        </div>
      )}

      {/* Paginação da Tabela (nos modos Comissão e JP-Class opera em página única consolidada sem quebra de paginação) */}
      {!hidePagination &&
        groupByMode !== 'comissao' &&
        groupByMode !== 'jp_class' &&
        !isBackendGrouped &&
        !onLoadMore && (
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
