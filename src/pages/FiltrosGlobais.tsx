import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { SlidersHorizontal, RefreshCw, AlertTriangle, RotateCcw, FileText, Tag } from 'lucide-react'
import FilterBar from '@/components/FilterBar'
import ChartCard from '@/components/ChartCard'
import { fetchDashboardStats, type DashboardStatsResult } from '@/services/sales'
import type { FilterState } from '@/types/sales'
import {
  saveFiltersToSession,
  loadFiltersFromSession,
  hasSavedFiltersInSession,
  buildDynamicInitialFilters,
} from '@/lib/filter-persistence'

import { formatCurrency, formatCompactCurrency } from '@/lib/formatters'
import {
  TITULO_VALOR_TOTAL_BRUTO,
  TITULO_VALOR_LIQUIDO_NET,
  TITULO_VALOR_TOTAL_SEM_FRETE,
  TITULO_VALOR_MERCADORIA,
  TITULO_CUSTO_TOTAL,
  TITULO_IMPOSTOS_TOTAL,
  TITULO_FRETE,
  TITULO_IPI,
  TITULO_ICMS_ST,
} from '@/lib/valor-titulos'
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Cell,
  Legend,
} from 'recharts'
import { DollarSign, Boxes, Percent } from 'lucide-react'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * Página de Filtros Globais (/dashboard/filtros).
 *
 * Centraliza TODOS os filtros globais hoje presentes nas barras da Visão Geral
 * e da Visão Canais. O estado é persistido no sessionStorage pelo mesmo service
 * usado pelas duas visões (filter-persistence), de modo que o que for definido
 * aqui passa a valer para a Visão Geral E para a Visão Canais.
 */
/**
 * Tooltip customizado do card "Valores Consolidados (KPIs das Visões)".
 *
 * O Tooltip padrão do Recharts herda a cor da barra (Cell fill) no texto do
 * item, o que deixa o conteúdo ilegível sobre o fundo escuro do tooltip
 * (ex.: título azul sobre tooltip azul-escuro). Aqui o texto fica sempre
 * claro (branco/quase-branco) e a cor da barra é indicada apenas por um
 * pequeno dot/marcador ao lado do título.
 */
function KpiValoresTooltip({
  active,
  payload,
}: {
  active?: boolean
  payload?: Array<{ payload?: { name?: string; value?: number; fill?: string } }>
}) {
  if (!active || !payload || payload.length === 0) return null
  const entry = payload[0]?.payload
  if (!entry) return null
  return (
    <div className="rounded-lg border border-slate-700 bg-[#0F172A] px-3 py-2 text-xs shadow-lg">
      <div className="flex items-center gap-2">
        <span
          className="inline-block h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: entry.fill || '#0B6E99' }}
          aria-hidden="true"
        />
        <span className="font-semibold text-white">{entry.name}</span>
      </div>
      <div className="mt-1 pl-4 text-slate-200">
        Valor : {formatCurrency(Number(entry.value) || 0)}
      </div>
    </div>
  )
}

export default function FiltrosGlobais() {
  const [optionsData, setOptionsData] = useState<DashboardStatsResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Último resultado bem-sucedido: usado como fallback quando a consulta falha
  // (ex.: timeout) — evita tela de erro e mantém as opções já conhecidas.
  const lastGoodOptionsRef = useRef<DashboardStatsResult | null>(null)

  const hadSavedFiltersAtMount = useRef(hasSavedFiltersInSession())
  const [filters, setFilters] = useState<FilterState>(() => {
    const loaded = loadFiltersFromSession()
    if (!hasSavedFiltersInSession()) {
      saveFiltersToSession(loaded)
    }
    return loaded
  })
  // CORRIGIDO 10/12/2026 — o filtro Utilização não vinha com as opções de
  // VENDA por padrão por DOIS motivos:
  //   1. `initializedFromBase` nascia `true`, então o bloco abaixo (que aplica
  //      os padrões da base) nunca executava.
  //   2. A condição usava `hasSavedFiltersInSession()` ao vivo — mas o useState
  //      acima grava a sessão logo no mount, então já era `true` e o padrão
  //      dinâmico era descartado.
  // Agora: nasce `false` e olha `hadSavedFiltersAtMount` (valor do mount).
  const [initializedFromBase, setInitializedFromBase] = useState(false)

  // Persiste no mesmo espaço de sessão usado pelas duas visões
  useEffect(() => {
    saveFiltersToSession(filters)
  }, [filters])

  const filtersRef = useRef(filters)
  filtersRef.current = filters
  const initializedRef = useRef(initializedFromBase)
  initializedRef.current = initializedFromBase

  // Restaurar os filtros globais ao padrão (commit 0.0.264): período = mês corrente
  // (ou último ano disponível na base, se o corrente não existir) e demais seleções
  // voltam ao estado inicial — o mesmo critério do botão "Padrão Geral" do JP-Class.
  // A persistência em sessão acontece pelo useEffect que grava `filters`.
  const handleResetToDefault = useCallback(() => {
    const defaultFilters = buildDynamicInitialFilters(optionsData?.filterOptions)
    setFilters(defaultFilters)
  }, [optionsData])

  // Busca apenas as opções dinâmicas dos filtros (base vazia ⇒ listas vazias, sem quebrar)
  const loadOptions = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // O Setup é o ÚNICO consumidor da lista "Vendedor > Cliente" (1.334 itens,
      // 81,8 KB). As demais telas não a pedem, e o backend deixa de enviá-la
      // por padrão — por isso o pedido explícito aqui.
      const res = await fetchDashboardStats(
        filtersRef.current as unknown as Record<string, unknown>,
        { includeVendedorCliente: true },
      )

      // Primeiro acesso sem sessão: aplica os filtros dinâmicos padrão da base
      if (!initializedRef.current && !hadSavedFiltersAtMount.current && res?.filterOptions) {
        const dynamicFilters = buildDynamicInitialFilters(res.filterOptions)
        setInitializedFromBase(true)
        saveFiltersToSession(dynamicFilters)
        setFilters(dynamicFilters)
      } else if (!initializedRef.current && res?.filterOptions) {
        setInitializedFromBase(true)
      }

      setOptionsData(res)
      lastGoodOptionsRef.current = res
    } catch (err: unknown) {
      console.error('[FiltrosGlobais] Erro ao carregar opções de filtros:', err)
      // Estabilidade: se já existe um resultado anterior, mantém as opções na tela
      // em vez de mostrar o cartão de erro (o "Tentar novamente" reaproveita o cache).
      if (lastGoodOptionsRef.current) {
        setOptionsData(lastGoodOptionsRef.current)
        setError(null)
      } else {
        setError(err instanceof Error ? err.message : 'Falha ao carregar opções de filtros.')
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadOptions()
  }, [loadOptions, filters])

  const filterOptions = useMemo(() => {
    // Opções SEMPRE da base ativa (resumo pré-calculado via dashboard/stats):
    // base zerada = listas vazias. SEM fallback de coleção auxiliar — os únicos
    // valores legítimos fora da base ativa são os de canais (coleção de
    // referência que sobrevive ao zeramento, já vindos do backend).
    const baseOpts = optionsData?.filterOptions || {
      vendedorCliente: [],
      vendedor: [],
      grupoItem: [],
      estado: [],
      utilizacao: [],
      tipoDocumento: [],
      canais: [],
      canaisClientes: [],
      inside: [],
      anos: [],
      meses: [],
      dias: [],
    }
    return {
      ...baseOpts,
      tipoCliente: Array.from(
        new Set((baseOpts.tipoCliente || []).map((tc) => (tc || '').trim()).filter(Boolean)),
      ).sort((a, b) => a.localeCompare(b, 'pt-BR')),
      isLoadingTipoCliente: false,
    }
  }, [optionsData])

  // Gráfico "Faturamento por Tipo de Documento": DERIVA da seleção ativa do filtro
  // Tipo de documento. Com a seleção padrão ['NF'], mostra só a NF; quando o usuário
  // seleciona outros tipos (DEVNF, NFCOMDEV, ...), eles entram no gráfico.
  // NFCOMDEV traz o valor em valor_liquido/total_nf_novo (total_linha = 0) e DEVNF é
  // negativo (estorno), por isso o backend devolve o maior entre SUM(total_linha) e
  // SUM(valor_liquido) por tipo — exibimos essa série.
  // Item 1 do plano: as duas séries trazem `value` = Valor Total (Bruto) e
  // `valueLiquido` = Valor Líquido (NET), ambos somados linha a linha na base
  // bruta pelo backend. Antes havia uma única série (o maior entre
  // total_linha e valor_liquido), que escondia o par Bruto/NET.
  const chartTipoDocumentoData = useMemo(() => {
    const list = optionsData?.charts?.tipoDocumento || []
    return list
      .map((item) => ({
        name: (item.name || '').trim() || 'Sem classificação',
        value: Number(item.value) || 0,
        valueLiquido: Number((item as { valueLiquido?: number }).valueLiquido) || 0,
      }))
      .filter((item) => item.value !== 0 || item.valueLiquido !== 0)
      .sort((a, b) => b.value - a.value)
  }, [optionsData])

  const chartUtilizacaoData = useMemo(() => {
    const list = optionsData?.charts?.utilizacao || []
    return list
      .map((item) => ({
        name: (item.name || '').trim() || 'Sem classificação',
        value: Number(item.value) || 0,
        valueLiquido: Number((item as { valueLiquido?: number }).valueLiquido) || 0,
      }))
      .filter((item) => item.value !== 0 || item.valueLiquido !== 0)
      .sort((a, b) => b.value - a.value)
  }, [optionsData])

  // Fase 3: 5 valores de KPI das visões (Geral/Canais) em barras horizontais.
  // Vêm do mesmo endpoint dashboard/stats que já alimenta a página — os valores
  // chegam já filtrados pelos Filtros Globais ativos e recalculam ao limpar
  // (loadOptions roda a cada mudança de `filters`).
  const kpiValuesData = useMemo(() => {
    const kpis = optionsData?.kpis
    if (!kpis) return []
    // Legendas EXATAS e nesta ordem (pedido do Silvio, src/lib/valor-titulos.ts):
    // Valor Total (Bruto) → Valor Líquido (NET) → Valor Total (Sem Frete)
    // → Valor Mercadoria → Custo Total.
    return [
      {
        name: TITULO_VALOR_TOTAL_BRUTO,
        value: Number(kpis.totalNfNovo) || 0,
        fill: '#0B6E99',
      },
      {
        name: TITULO_VALOR_LIQUIDO_NET,
        value: Number(kpis.valorLiquido) || 0,
        fill: '#0D9488',
      },
      {
        name: TITULO_VALOR_TOTAL_SEM_FRETE,
        value: Number(kpis.totalNfSemFrete) || 0,
        fill: '#F59E0B',
      },
      {
        name: TITULO_VALOR_MERCADORIA,
        value: Number(kpis.faturamento) || 0, // faturamento = soma de total_linha (Valor Mercadoria)
        fill: '#8B5CF6',
      },
      {
        name: TITULO_CUSTO_TOTAL,
        value: Number(kpis.custoTotal) || 0,
        fill: '#EC4899',
      },
      {
        name: TITULO_IMPOSTOS_TOTAL,
        value: Number(kpis.impostosTotal) || 0,
        fill: '#DC2626',
      },
      // Tributos "por fora" e frete: nao entram em Impostos Apurados porque a
      // nota os SOMA ao valor (vNF = vProd + vIPI + vST + vFrete + vOutro - vDesc)
      // e a formula do Liquido nao os desconta. Pedido do Silvio 21-22/12/2026.
      {
        name: TITULO_FRETE,
        value: Number(kpis.freteTotal) || 0,
        fill: '#0891B2',
      },
      {
        name: TITULO_IPI,
        value: Number(kpis.ipiTotal) || 0,
        fill: '#7C3AED',
      },
      {
        name: TITULO_ICMS_ST,
        value: Number(kpis.icmsStTotal) || 0,
        fill: '#BE123C',
      },
    ]
  }, [optionsData])

  // Quebra de Impostos Apurados por código do SAP (pedido do Silvio, 22/12/2026).
  // Uma fatia por código com valor; o total da barra é a soma das fatias.
  const impostosCodigo = useMemo(() => {
    const porCodigo = optionsData?.kpis?.impostosPorCodigo || {}
    const rotulos: Record<string, string> = {
      imp_10: 'ICMS',
      imp_13: 'ICMS-ST',
      imp_16: 'IPI',
      imp_19: 'PIS',
      imp_21: 'COFINS',
      imp_24: 'ISS',
      imp_25: 'ICMS Operação Interestadual',
      imp_26: 'ICMS Remetente',
      imp_27: 'ICMS Destinatário',
      imp_40: 'CBS',
      imp_41: 'IBS-UF',
      imp_42: 'IBS-Municipal',
    }
    const cores: Record<string, string> = {
      imp_10: '#0B6E99',
      imp_21: '#0D9488',
      imp_16: '#7C3AED',
      imp_19: '#F59E0B',
      imp_13: '#BE123C',
      imp_25: '#0369A1',
      imp_26: '#0284C7',
      imp_27: '#0EA5E9',
      imp_24: '#64748B',
    }
    const fatias = Object.keys(porCodigo)
      .map((k) => ({
        codigo: k,
        nome: rotulos[k] || k.replace('imp_', ''),
        valor: Number(porCodigo[k]) || 0,
        fill: cores[k] || '#94A3B8',
      }))
      .filter((f) => f.valor > 0)
      .sort((a, b) => b.valor - a.valor)
    const linha: Record<string, number> = {}
    for (let i = 0; i < fatias.length; i++) linha[fatias[i].nome] = fatias[i].valor
    return { fatias, linha }
  }, [optionsData])

  // Multi-ano: quando a seleção de Ano (ou a janela dataDe→dataAte) cobre 2+ anos,
  // o card "Valores Consolidados" troca as barras por métrica por barras VERTICAIS
  // POR ANO (uma barra por ano, uma série cor por métrica), com o MESMO critério
  // do backend (MAX por NF para os 2 totais de NF). Com 1 ano só, nada muda.
  const multiAno = (() => {
    const anosSel = (filters.ano || []).length
    if (anosSel > 1) return true
    if (anosSel > 0) return false
    if (filters.dataDe && filters.dataAte) {
      const yMin = Number(String(filters.dataDe).slice(0, 4))
      const yMax = Number(String(filters.dataAte).slice(0, 4))
      if (!isNaN(yMin) && !isNaN(yMax)) return yMax > yMin
    }
    return false
  })()

  const porAnoValuesData = useMemo(() => {
    const list = optionsData?.porAno || []
    return list
      .map((item) => ({
        ano: item.ano,
        [TITULO_VALOR_MERCADORIA]: Number(item.valor_total_mercadorias) || 0,
        [TITULO_VALOR_LIQUIDO_NET]: Number(item.valor_liquido_total) || 0,
        [TITULO_VALOR_TOTAL_SEM_FRETE]: Number(item.total_nf_sem_frete) || 0,
        [TITULO_VALOR_TOTAL_BRUTO]: Number(item.total_nf_novo) || 0,
        [TITULO_CUSTO_TOTAL]: Number(item.custo_total) || 0,
        [TITULO_FRETE]: Number(item.frete_total) || 0,
        [TITULO_IPI]: Number(item.ipi_total) || 0,
        [TITULO_ICMS_ST]: Number(item.icms_st_total) || 0,
      }))
      .sort((a, b) => Number(a.ano) - Number(b.ano))
  }, [optionsData])

  const tooltipContentStyle: React.CSSProperties = {
    backgroundColor: '#0F172A',
    borderColor: '#334155',
    color: '#FFFFFF',
    borderRadius: '0.5rem',
    fontSize: '0.75rem',
    boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)',
  }

  return (
    <div className="space-y-6">
      {/* Cabeçalho explicativo */}
      <Card className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-cyan-50 text-[#0B6E99] shrink-0">
              <SlidersHorizontal className="w-5 h-5" />
            </div>
            <div>
              <CardTitle className="text-base font-extrabold text-slate-900">
                Filtros Globais (Setup)
              </CardTitle>
              <CardDescription className="text-xs text-slate-500 font-medium mt-0.5">
                Os filtros definidos aqui valem para o painel inteiro: aplicam-se à Visão Geral
                Roland, à Visão Geral por Canais e ao Relatório JP-Class. Os filtros de Canais
                (Canal, Clientes, Deploy e Inside) ficam na Visão Geral por Canais.
              </CardDescription>
            </div>
          </div>

          {/* Botão Restaurar Padrão Geral */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleResetToDefault}
            className="h-8 px-2.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border-slate-200 gap-1 shrink-0"
            title="Restaurar critério padrão de filtragem (Visão Geral Roland / Visão Geral por Canais)"
          >
            <RotateCcw className="w-3.5 h-3.5 text-[#0B6E99]" />
            <span>Padrão Geral</span>
          </Button>
        </div>
      </Card>

      {/* Aviso quando as opções dinâmicas não puderem ser carregadas (ex.: base vazia/timeout) */}
      {error && (
        <Card className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 shadow-xs">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2 text-xs text-slate-600">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                Não foi possível carregar as opções dinâmicas dos filtros ({error}). Os filtros
                salvos nesta sessão continuam válidos.
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => loadOptions()}
              className="bg-white border-amber-300 text-slate-700 hover:bg-amber-100 font-bold gap-1.5 text-xs shadow-2xs h-8 shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Tentar novamente
            </Button>
          </div>
        </Card>
      )}

      {/* Filtros globais (sem os filtros de Canais, que ficam na Visão Canais) */}
      {loading && !optionsData ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : (
        <FilterBar
          hideCanais
          filters={filters}
          setFilters={setFilters}
          options={filterOptions}
          isLoading={loading}
          loadingMessage="Atualizando opções de filtros..."
          onApplyFilters={() => {
            // Os filtros são aplicados automaticamente às visões via persistência de sessão
          }}
        />
      )}

      {/* Dois gráficos solicitados: Tipo de Documento e Utilização respeitando os filtros ativos */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Gráfico 1: Valor Total por Tipo de Documento */}
        <ChartCard
          title="Faturamento por Tipo de Documento"
          description="Valor total acumulado no período filtrado por tipo de documento"
          icon={FileText}
          iconColor="text-[#0B6E99]"
        >
          {loading && !optionsData ? (
            <div className="h-full flex items-center justify-center">
              <Skeleton className="h-64 w-full rounded-lg" />
            </div>
          ) : chartTipoDocumentoData.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs text-slate-400">
              Nenhum dado encontrado para o período/filtros selecionados
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartTipoDocumentoData}
                layout="vertical"
                margin={{ top: 10, right: 24, left: 10, bottom: 10 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" horizontal={false} />
                <XAxis
                  type="number"
                  tickLine={false}
                  axisLine={{ stroke: '#E2E8F0' }}
                  tick={{ fill: '#64748B', fontSize: 11 }}
                  tickFormatter={(val) => {
                    const n = Number(val)
                    if (Math.abs(n) >= 1_000_000) return `R$ ${(n / 1_000_000).toFixed(1)}M`
                    if (Math.abs(n) >= 1_000) return `R$ ${(n / 1_000).toFixed(0)}k`
                    return `R$ ${n}`
                  }}
                />
                <YAxis
                  type="category"
                  dataKey="name"
                  tickLine={false}
                  axisLine={{ stroke: '#E2E8F0' }}
                  tick={{ fill: '#334155', fontSize: 11, fontWeight: 600 }}
                  width={130}
                />
                <Tooltip
                  formatter={(val: number | string | undefined, name: string) => [
                    formatCurrency(Number(val) || 0),
                    name,
                  ]}
                  contentStyle={tooltipContentStyle}
                />
                <Legend
                  verticalAlign="top"
                  height={28}
                  formatter={(value) => (
                    <span className="text-[11px] font-bold text-slate-700">{value}</span>
                  )}
                />
                <Bar
                  dataKey="value"
                  name={TITULO_VALOR_TOTAL_BRUTO}
                  fill="#0B6E99"
                  radius={[0, 4, 4, 0]}
                  maxBarSize={20}
                />
                <Bar
                  dataKey="valueLiquido"
                  name={TITULO_VALOR_LIQUIDO_NET}
                  fill="#0D9488"
                  radius={[0, 4, 4, 0]}
                  maxBarSize={20}
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </ChartCard>

        {/* Gráfico 2: Valor Total por Utilização */}
        <ChartCard
          title="Faturamento por Utilização"
          description="Valor total acumulado no período filtrado por utilização"
          icon={Tag}
          iconColor="text-teal-600"
        >
          {loading && !optionsData ? (
            <div className="h-full flex items-center justify-center">
              <Skeleton className="h-64 w-full rounded-lg" />
            </div>
          ) : chartUtilizacaoData.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs text-slate-400">
              Nenhum dado encontrado para o período/filtros selecionados
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartUtilizacaoData}
                layout="vertical"
                margin={{ top: 10, right: 24, left: 10, bottom: 10 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" horizontal={false} />
                <XAxis
                  type="number"
                  tickLine={false}
                  axisLine={{ stroke: '#E2E8F0' }}
                  tick={{ fill: '#64748B', fontSize: 11 }}
                  tickFormatter={(val) => {
                    const n = Number(val)
                    if (Math.abs(n) >= 1_000_000) return `R$ ${(n / 1_000_000).toFixed(1)}M`
                    if (Math.abs(n) >= 1_000) return `R$ ${(n / 1_000).toFixed(0)}k`
                    return `R$ ${n}`
                  }}
                />
                <YAxis
                  type="category"
                  dataKey="name"
                  tickLine={false}
                  axisLine={{ stroke: '#E2E8F0' }}
                  tick={{ fill: '#334155', fontSize: 11, fontWeight: 600 }}
                  width={130}
                />
                <Tooltip
                  formatter={(val: number | string | undefined, name: string) => [
                    formatCurrency(Number(val) || 0),
                    name,
                  ]}
                  contentStyle={tooltipContentStyle}
                />
                <Legend
                  verticalAlign="top"
                  height={28}
                  formatter={(value) => (
                    <span className="text-[11px] font-bold text-slate-700">{value}</span>
                  )}
                />
                <Bar
                  dataKey="value"
                  name={TITULO_VALOR_TOTAL_BRUTO}
                  fill="#0B6E99"
                  radius={[0, 4, 4, 0]}
                  maxBarSize={20}
                />
                <Bar
                  dataKey="valueLiquido"
                  name={TITULO_VALOR_LIQUIDO_NET}
                  fill="#0D9488"
                  radius={[0, 4, 4, 0]}
                  maxBarSize={20}
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </ChartCard>
      </div>

      {/* Fase 3: 5 valores de KPI em barras horizontais (um por métrica,
          comparáveis entre si no mesmo eixo), logo abaixo dos dashs existentes */}
      <ChartCard
        title="Valores Consolidados (KPIs das Visões)"
        description={`Valores do período/filtros ativos — mesmos títulos e valores do quadro do JP-Class. ${TITULO_FRETE} é custo que a nota soma ao valor e a fórmula do Líquido não desconta; ${TITULO_IPI} e ${TITULO_ICMS_ST} JÁ ESTÃO dentro de ${TITULO_IMPOSTOS_TOTAL} (são dois dos códigos que a nota soma e o Líquido desconta, por isso aparecem lá e aqui).`}
        icon={DollarSign}
        iconColor="text-[#0B6E99]"
      >
        {loading && !optionsData ? (
          <div className="h-full flex items-center justify-center">
            <Skeleton className="h-64 w-full rounded-lg" />
          </div>
        ) : multiAno && porAnoValuesData.length > 1 ? (
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              data={porAnoValuesData}
              margin={{ top: 10, right: 16, left: 10, bottom: 10 }}
              barCategoryGap="25%"
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
              <XAxis
                dataKey="ano"
                tickLine={false}
                axisLine={{ stroke: '#E2E8F0' }}
                tick={{ fill: '#334155', fontSize: 11, fontWeight: 600 }}
              />
              <YAxis
                tickLine={false}
                axisLine={{ stroke: '#E2E8F0' }}
                tick={{ fill: '#64748B', fontSize: 11 }}
                tickFormatter={(val) => {
                  const n = Number(val)
                  if (Math.abs(n) >= 1_000_000) return `R$ ${(n / 1_000_000).toFixed(1)}M`
                  if (Math.abs(n) >= 1_000) return `R$ ${(n / 1_000).toFixed(0)}k`
                  return `R$ ${n}`
                }}
              />
              <Tooltip
                cursor={{ fill: 'rgba(148, 163, 184, 0.15)' }}
                formatter={(val: number | string | undefined) => [
                  formatCurrency(Number(val) || 0),
                  '',
                ]}
                contentStyle={tooltipContentStyle}
              />
              <Legend wrapperStyle={{ fontSize: 11, fontWeight: 600 }} />
              <Bar
                dataKey={TITULO_VALOR_TOTAL_BRUTO}
                fill="#0B6E99"
                radius={[4, 4, 0, 0]}
                maxBarSize={32}
              />
              <Bar
                dataKey={TITULO_VALOR_LIQUIDO_NET}
                fill="#0D9488"
                radius={[4, 4, 0, 0]}
                maxBarSize={32}
              />
              <Bar
                dataKey={TITULO_VALOR_TOTAL_SEM_FRETE}
                fill="#F59E0B"
                radius={[4, 4, 0, 0]}
                maxBarSize={32}
              />
              <Bar
                dataKey={TITULO_VALOR_MERCADORIA}
                fill="#8B5CF6"
                radius={[4, 4, 0, 0]}
                maxBarSize={32}
              />
              <Bar
                dataKey={TITULO_CUSTO_TOTAL}
                fill="#EC4899"
                radius={[4, 4, 0, 0]}
                maxBarSize={32}
              />
              <Bar
                dataKey={TITULO_IMPOSTOS_TOTAL}
                fill="#DC2626"
                radius={[4, 4, 0, 0]}
                maxBarSize={32}
              />
              <Bar dataKey={TITULO_FRETE} fill="#0891B2" radius={[4, 4, 0, 0]} maxBarSize={32} />
              <Bar dataKey={TITULO_IPI} fill="#7C3AED" radius={[4, 4, 0, 0]} maxBarSize={32} />
              <Bar dataKey={TITULO_ICMS_ST} fill="#BE123C" radius={[4, 4, 0, 0]} maxBarSize={32} />
            </BarChart>
          </ResponsiveContainer>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              data={kpiValuesData}
              layout="vertical"
              margin={{ top: 10, right: 140, left: 10, bottom: 10 }}
              barCategoryGap="25%"
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" horizontal={false} />
              <XAxis
                type="number"
                tickLine={false}
                axisLine={{ stroke: '#E2E8F0' }}
                tick={{ fill: '#64748B', fontSize: 11 }}
                tickFormatter={(val) => {
                  const n = Number(val)
                  if (Math.abs(n) >= 1_000_000) return `R$ ${(n / 1_000_000).toFixed(1)}M`
                  if (Math.abs(n) >= 1_000) return `R$ ${(n / 1_000).toFixed(0)}k`
                  return `R$ ${n}`
                }}
              />
              <YAxis
                type="category"
                dataKey="name"
                tickLine={false}
                axisLine={{ stroke: '#E2E8F0' }}
                tick={{ fill: '#334155', fontSize: 11, fontWeight: 600 }}
                width={185}
              />
              <Tooltip
                cursor={{ fill: 'rgba(148, 163, 184, 0.15)' }}
                content={<KpiValoresTooltip />}
              />
              <Bar
                dataKey="value"
                name="Valor"
                radius={[0, 4, 4, 0]}
                maxBarSize={30}
                label={{
                  position: 'right',
                  formatter: (value: number) => formatCompactCurrency(Number(value) || 0),
                  fill: '#334155',
                  fontSize: 11,
                  fontWeight: 700,
                }}
              >
                {kpiValuesData.map((item) => (
                  <Cell key={item.name} fill={item.fill} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        )}
      </ChartCard>

      {/* Impostos Apurados quebrados por código do SAP (pedido do Silvio,
          22/12/2026): uma barra empilhada com uma cor por tributo, mais a
          tabela com o valor de cada faixa. As fatias vêm de kpis.impostosPorCodigo
          e somam o total de Impostos Apurados. */}
      {impostosCodigo.fatias.length > 0 && (
        <ChartCard
          title="Impostos Apurados por tributo"
          description="Composição do total de Impostos Apurados: uma faixa por código de tributo do SAP com valor no período. A soma das faixas é o total da barra Impostos Apurados (Total)."
          icon={DollarSign}
          iconColor="text-[#DC2626]"
        >
          <div className="h-40 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={[impostosCodigo.linha]}
                layout="vertical"
                margin={{ top: 10, right: 16, left: 10, bottom: 10 }}
                barCategoryGap="25%"
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" horizontal={false} />
                <XAxis
                  type="number"
                  tickLine={false}
                  axisLine={{ stroke: '#E2E8F0' }}
                  tick={{ fill: '#64748B', fontSize: 11 }}
                  tickFormatter={(val) => {
                    const n = Number(val)
                    if (Math.abs(n) >= 1_000_000) return `R$ ${(n / 1_000_000).toFixed(1)}M`
                    if (Math.abs(n) >= 1_000) return `R$ ${(n / 1_000).toFixed(0)}k`
                    return `R$ ${n}`
                  }}
                />
                <YAxis type="category" dataKey="name" hide />
                <Tooltip
                  cursor={{ fill: 'rgba(148, 163, 184, 0.15)' }}
                  formatter={(val: number | string | undefined, name: string) => [
                    formatCurrency(Number(val) || 0),
                    String(name),
                  ]}
                  contentStyle={tooltipContentStyle}
                />
                <Legend wrapperStyle={{ fontSize: 11, fontWeight: 600 }} />
                {impostosCodigo.fatias.map((f) => (
                  <Bar
                    key={f.codigo}
                    dataKey={f.nome}
                    stackId="impostos"
                    fill={f.fill}
                    maxBarSize={48}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-slate-500">
                  <th className="text-left font-semibold py-1">Tributo</th>
                  <th className="text-right font-semibold py-1">Valor (R$)</th>
                  <th className="text-right font-semibold py-1">% do total</th>
                </tr>
              </thead>
              <tbody>
                {impostosCodigo.fatias.map((f) => {
                  const total = impostosCodigo.fatias.reduce((s, x) => s + x.valor, 0)
                  return (
                    <tr key={f.codigo} className="border-t border-slate-100">
                      <td className="py-1 flex items-center gap-2">
                        <span
                          className="inline-block h-2 w-2 rounded-full shrink-0"
                          style={{ backgroundColor: f.fill }}
                        />
                        {f.nome}
                      </td>
                      <td className="py-1 text-right tabular-nums">{formatCurrency(f.valor)}</td>
                      <td className="py-1 text-right tabular-nums">
                        {total > 0
                          ? ((f.valor / total) * 100).toFixed(1).replace('.', ',') + '%'
                          : '—'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </ChartCard>
      )}
    </div>
  )
}
