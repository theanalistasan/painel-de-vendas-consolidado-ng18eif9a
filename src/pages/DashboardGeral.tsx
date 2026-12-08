import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  TrendingUp,
  BarChart2,
  RefreshCw,
  RotateCcw,
  Users,
  Sparkles,
  SlidersHorizontal,
  DollarSign,
} from 'lucide-react'
import {
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  BarChart,
  Bar,
  Legend,
  ReferenceLine,
} from 'recharts'
import { fetchDashboardStats, type DashboardStatsResult } from '@/services/sales'
import { useRealtime } from '@/hooks/use-realtime'
import type { FilterState } from '@/types/sales'
import { formatCurrency, formatCompactCurrency, formatNumber, MESES_CURTOS } from '@/lib/formatters'
import { isAbortLikeError } from '@/lib/abort'
import { TITULO_VALOR_TOTAL_BRUTO, TITULO_VALOR_LIQUIDO_NET } from '@/lib/valor-titulos'
import {
  loadFiltersFromSession,
  saveFiltersToSession,
  hasSavedFiltersInSession,
  FILTERS_CHANGED_EVENT,
} from '@/lib/filter-persistence'
import ChartCard from '@/components/ChartCard'
import KpiCard from '@/components/KpiCard'
import { Card, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

const COLOR_BLUE = '#0B6E99'

const tooltipContentStyle = {
  backgroundColor: '#0F172A',
  borderRadius: '8px',
  color: '#fff',
  fontSize: '12px',
  border: '1px solid #334155',
}

/** Formata "yyyy-mm" (ex: "2025-06") como "Jun/25". */
const formatMesAnoCurto = (ym: string) => {
  if (!ym) return ''
  const p = ym.split('-')
  if (p.length < 2) return ym
  const mo = parseInt(p[1], 10)
  if (isNaN(mo) || mo < 1 || mo > 12) return ym
  return MESES_CURTOS[mo - 1] + '/' + p[0].slice(2)
}

// MUDANÇA 08/12/2026 (pedido do Silvio): os três gráficos de série histórica
// — Evolução de Vendas por Ano, Tendência de Vendas Equipamentos e Tendência
// de Vendas Insumos — saíram desta tela para Dashboard → Dados Históricos,
// sub-menu desta visão, que tem endpoint e filtros próprios.
//
// MOTIVO MEDIDO: essas séries varrem a base de 2015 até hoje e IGNORAM o
// período dos filtros. Com cache frio, um filtro de UM DIA custou 1,93 s e um
// ANO inteiro 2,0–3,5 s — o custo é fixo, não é volume.
export default function DashboardGeral() {
  const [data, setData] = useState<DashboardStatsResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const navigate = useNavigate()
  const location = useLocation()

  const [filters, setFilters] = useState<FilterState>(() => {
    const loaded = loadFiltersFromSession()
    if (!hasSavedFiltersInSession()) {
      saveFiltersToSession(loaded)
    }
    return loaded
  })

  const filtersRef = useRef<FilterState>(filters)
  filtersRef.current = filters
  const requestSeqRef = useRef<number>(0)
  const abortControllerRef = useRef<AbortController | null>(null)

  const loadData = useCallback(async (activeFilters = filtersRef.current) => {
    const seq = ++requestSeqRef.current

    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }
    const currentController = new AbortController()
    abortControllerRef.current = currentController

    setLoading(true)
    setError(null)

    try {
      // PERF (2026-11-20): mesma divisão já usada na Visão Canais. Antes esta
      // tela pedia o payload inteiro e esperava ~12s (base de 142 mil linhas)
      // para pintar QUALQUER número. Agora pinta com 'core' (KPIs + período +
      // opções) e busca os gráficos em paralelo.
      const res = await fetchDashboardStats(activeFilters as unknown as Record<string, unknown>, {
        signal: currentController.signal,
        parts: 'core',
        // As séries de 2015+ (Evolução por Ano, Tendências) moram agora em
        // Dados Históricos. Sem esta flag o backend continuaria varrendo a base
        // inteira a cada abertura desta tela — é a causa do custo FIXO medido
        // em 08/12/2026 (1 dia = 1,93 s, igual a um ano inteiro).
        skipHistoricos: true,
      })

      if (seq !== requestSeqRef.current) {
        return
      }

      setData({ ...res, charts: res.charts || {} } as DashboardStatsResult)
      setLoading(false)

      // Gráficos chegam depois, sem bloquear os KPIs.
      fetchDashboardStats(activeFilters as unknown as Record<string, unknown>, {
        signal: currentController.signal,
        parts: 'charts',
        skipHistoricos: true,
      })
        .then((chartsRes) => {
          if (seq !== requestSeqRef.current) return
          if (chartsRes?.charts) {
            setData(
              (prev) =>
                ({
                  ...(prev as DashboardStatsResult),
                  charts: chartsRes.charts,
                }) as DashboardStatsResult,
            )
          }
        })
        .catch(() => {
          // Silencioso: os KPIs já estão na tela.
        })
    } catch (err: unknown) {
      if (isAbortLikeError(err)) {
        return
      }
      if (seq !== requestSeqRef.current) {
        return
      }
      console.error(`[DashboardGeral:loadData #${seq}] Erro:`, err)
      setError(err instanceof Error ? err.message : 'Falha ao carregar dados do painel.')
      setLoading(false)
    }
  }, [])

  const syncFiltersFromSession = useCallback(() => {
    const latest = loadFiltersFromSession()
    if (JSON.stringify(filtersRef.current) !== JSON.stringify(latest)) {
      setFilters(latest)
      loadData(latest)
    }
  }, [loadData])

  useEffect(() => {
    syncFiltersFromSession()
  }, [location.pathname, syncFiltersFromSession])

  useEffect(() => {
    const handleFiltersChanged = (e?: Event) => {
      const customEvent = e as CustomEvent<FilterState | null> | undefined
      if (customEvent?.detail) {
        const nextFilters = customEvent.detail
        if (JSON.stringify(filtersRef.current) !== JSON.stringify(nextFilters)) {
          setFilters(nextFilters)
          loadData(nextFilters)
          return
        }
      }
      syncFiltersFromSession()
    }
    const handleFocus = () => syncFiltersFromSession()
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') syncFiltersFromSession()
    }
    const handleStorage = (e: StorageEvent) => {
      if (!e.key || e.key === 'paineis_vendas_filters') syncFiltersFromSession()
    }

    window.addEventListener(FILTERS_CHANGED_EVENT, handleFiltersChanged)
    window.addEventListener('focus', handleFocus)
    window.addEventListener('storage', handleStorage)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      window.removeEventListener(FILTERS_CHANGED_EVENT, handleFiltersChanged)
      window.removeEventListener('focus', handleFocus)
      window.removeEventListener('storage', handleStorage)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [syncFiltersFromSession, loadData])

  useEffect(() => {
    loadData(filters)
    return () => {
      if (abortControllerRef.current) abortControllerRef.current.abort()
    }
  }, [filters, loadData])

  useRealtime('vendas', () => {
    loadData(filtersRef.current)
  })

  const chartVendasPorMes = data?.charts?.vendasPorMes || []
  const chartGrupoItem = data?.charts?.grupoItem || []
  const chartClientesAtivosEquipamentos = data?.charts?.clientesAtivosEquipamentos || []
  const chartClientesAtivosTintas = data?.charts?.clientesAtivosTintas || []
  const chartClientesAtivosAcessorios = data?.charts?.clientesAtivosAcessorios || []
  const chartClientesAtivosPecas = data?.charts?.clientesAtivosPecas || []

  // Rótulos dinâmicos de anos comparativos (3 anos: anoRetrasado, anoAnterior, anoAtual)
  const { anoAtualLabel, anoAnteriorLabel, anoRetrasadoLabel } = useMemo(() => {
    let maxY = 2026
    if (chartClientesAtivosEquipamentos.length > 0) {
      const ultimoMes =
        chartClientesAtivosEquipamentos[chartClientesAtivosEquipamentos.length - 1].mes
      const y = parseInt(ultimoMes.slice(0, 4), 10)
      if (!isNaN(y) && y >= 2020) maxY = y
    } else if (chartVendasPorMes.length > 0) {
      const ultimoItem = chartVendasPorMes[chartVendasPorMes.length - 1].mes
      const parts = ultimoItem.split('/')
      if (parts.length === 2) {
        const y2 = parseInt(parts[1], 10)
        if (!isNaN(y2)) maxY = 2000 + y2
      }
    }
    return {
      anoAtualLabel: String(maxY),
      anoAnteriorLabel: String(maxY - 1),
      anoRetrasadoLabel: String(maxY - 2),
    }
  }, [chartClientesAtivosEquipamentos, chartVendasPorMes])

  // Visão Geral exibe SOMENTE os 2 totais da Faixa Comercial (pedido do Silvio):
  // "Valor Total (Bruto)" (total_nf_novo) e "Valor Líquido (NET)" (valor_liquido).
  const reportKpis = useMemo(() => {
    return {
      valorTotalBruto: data?.kpis?.totalNfNovo || 0,
      valorLiquido: data?.kpis?.valorLiquido || 0,
    }
  }, [data])

  // Multi-ano: 2+ anos nos Filtros Globais (ou janela dataDe→dataAte multi-ano)
  // ⇒ os 2 KPIs de valor também são exibidos por ano em barras verticais.
  const multiAno = useMemo(() => {
    const anosSel = (filters?.ano || []).length
    if (anosSel > 1) return true
    if (anosSel > 0) return false
    if (filters?.dataDe && filters?.dataAte) {
      const yMin = Number(String(filters.dataDe).slice(0, 4))
      const yMax = Number(String(filters.dataAte).slice(0, 4))
      if (!isNaN(yMin) && !isNaN(yMax)) return yMax > yMin
    }
    return false
  }, [filters])

  const porAnoValuesData = useMemo(() => {
    return (data?.porAno || [])
      .map((item) => ({
        ano: item.ano,
        [TITULO_VALOR_TOTAL_BRUTO]: Number(item.total_nf_novo) || 0,
        [TITULO_VALOR_LIQUIDO_NET]: Number(item.valor_liquido_total) || 0,
      }))
      .sort((a, b) => Number(a.ano) - Number(b.ano))
  }, [data])

  const isNoData =
    !loading &&
    !error &&
    data !== null &&
    (data.kpis?.faturamento ?? 0) === 0 &&
    (data.kpis?.documentos ?? 0) === 0 &&
    chartVendasPorMes.length === 0 &&
    chartGrupoItem.length === 0

  // Média de faturamento dos meses exibidos em "Evolução de Vendas por Mês"
  const mediaVendasPorMesAtual = useMemo(() => {
    if (chartVendasPorMes.length === 0) return 0
    const sum = chartVendasPorMes.reduce((acc, cur) => acc + (Number(cur.faturamento) || 0), 0)
    return sum / chartVendasPorMes.length
  }, [chartVendasPorMes])

  return (
    <div className="space-y-6">
      {/* Filtros globais: geridos na página dedicada /dashboard/filtros */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white p-3 shadow-xs">
        <div className="flex items-center gap-2 min-w-0">
          <SlidersHorizontal className="w-4 h-4 text-[#0B6E99] shrink-0" />
          <span className="text-xs text-slate-600 font-medium truncate">
            Filtros globais gerenciados no submenu{' '}
            <span className="font-bold text-slate-800">Dashboard → Filtros Globais (Setup)</span>
            {' — '}aplicados automaticamente a esta visão.
          </span>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => navigate('/dashboard/filtros')}
          className="bg-white border-gray-200 text-[#0B6E99] hover:bg-cyan-50 font-bold gap-1.5 text-xs shadow-2xs h-8 shrink-0"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          Abrir Filtros Globais
        </Button>
      </div>

      {/* Título da Visão Geral Roland */}
      <Card className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs">
        <div>
          <CardTitle className="text-base font-extrabold text-slate-900">
            Visão Geral Roland — Indicadores Consolidados
          </CardTitle>
          <CardDescription className="text-xs text-slate-500 font-medium mt-0.5">
            Tendências de mercado e comparativos de clientes ativos. As séries de longo prazo ficam
            em Dashboard → Dados Históricos.
          </CardDescription>
        </div>
      </Card>

      {/* Multi-ano: barras verticais POR ANO com os KPIs de valor */}
      {multiAno && porAnoValuesData.length > 1 && !loading && (
        <ChartCard
          title="Valores por Ano"
          description="Valor Total (Bruto) e Valor Líquido (NET) — comparados ano a ano no período filtrado"
          icon={BarChart2}
          iconColor="text-[#0B6E99]"
        >
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={porAnoValuesData} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
              <XAxis
                dataKey="ano"
                tickLine={false}
                axisLine={{ stroke: '#E2E8F0' }}
                tick={{ fill: '#334155', fontSize: 12, fontWeight: 600 }}
              />
              <YAxis
                tickLine={false}
                axisLine={false}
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
              <Legend
                verticalAlign="top"
                height={36}
                formatter={(value) => (
                  <span className="text-xs font-bold text-slate-700">{value}</span>
                )}
              />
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
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>
      )}

      {/* KPIs — Faixa Comercial: apenas os 2 totais oficiais (pedido do Silvio) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-2 gap-4">
        <KpiCard
          title={TITULO_VALOR_TOTAL_BRUTO}
          value={reportKpis.valorTotalBruto}
          isCurrency
          icon={DollarSign}
          iconBgColor="bg-cyan-50"
          iconColor="text-[#0B6E99]"
        />
        <KpiCard
          title={TITULO_VALOR_LIQUIDO_NET}
          value={reportKpis.valorLiquido}
          isCurrency
          icon={TrendingUp}
          iconBgColor="bg-teal-50"
          iconColor="text-teal-600"
        />
      </div>

      {/* Loading Skeleton */}
      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <Skeleton className="h-80 w-full rounded-xl" />
          <Skeleton className="h-80 w-full rounded-xl" />
          <Skeleton className="h-80 w-full rounded-xl" />
          <Skeleton className="h-80 w-full rounded-xl" />
        </div>
      ) : error ? (
        /* Error State */
        <Card className="rounded-xl border border-red-200 p-12 text-center bg-red-50/40">
          <div className="w-16 h-16 mx-auto rounded-full bg-red-100 flex items-center justify-center text-red-600 mb-4">
            <RotateCcw className="w-8 h-8" />
          </div>
          <h3 className="text-lg font-extrabold text-slate-900">
            {error.toLowerCase().includes('tempo limite') || error.toLowerCase().includes('demorou')
              ? 'A consulta demorou demais'
              : 'Erro ao carregar os dados'}
          </h3>
          <p className="text-sm text-slate-600 max-w-md mx-auto mt-1 mb-6 font-medium">
            {error.toLowerCase().includes('tempo limite') || error.toLowerCase().includes('demorou')
              ? 'A varredura com o volume de dados solicitado excedeu o tempo de resposta. Tente refinar os filtros selecionados ou limpá-los para restabelecer os valores padrões.'
              : error ||
                'Não foi possível conectar ao servidor para obter os indicadores do painel.'}
          </p>
          <div className="flex items-center justify-center gap-3 flex-wrap">
            <Button
              onClick={() => navigate('/dashboard/filtros')}
              variant="outline"
              className="border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-bold"
            >
              <SlidersHorizontal className="w-4 h-4 mr-2" />
              Abrir Filtros Globais
            </Button>
            <Button
              onClick={() => loadData(filters)}
              className="bg-[#0B6E99] hover:bg-[#084F6E] text-white font-bold"
            >
              <RefreshCw className="w-4 h-4 mr-2" />
              Tentar Novamente
            </Button>
          </div>
        </Card>
      ) : (
        /* Indicadores da Visão Geral */
        <div className="space-y-6">
          {/* Alerta de Empty State */}
          {isNoData && (
            <Card className="rounded-xl border border-amber-200 bg-amber-50/60 p-6 shadow-xs">
              <div className="flex flex-col sm:flex-row items-center justify-between gap-4 text-center sm:text-left">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                    <Sparkles className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="text-sm font-extrabold text-slate-900">
                      Nenhuma venda encontrada para os filtros selecionados
                    </h4>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Os indicadores e gráficos sensíveis ao período estão zerados para o recorte
                      atual.
                    </p>
                  </div>
                </div>
                <Button
                  onClick={() => navigate('/dashboard/filtros')}
                  className="bg-[#0B6E99] hover:bg-[#084F6E] text-white font-bold text-xs h-9 px-4 shadow-sm shrink-0"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 mr-1.5" />
                  Abrir Filtros Globais
                </Button>
              </div>
            </Card>
          )}

          {/* Seção: Evolução de Vendas por Mês */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <ChartCard
              title="Evolução de Vendas por Mês"
              description={`Últimos 6 meses com comparação trienal (${anoRetrasadoLabel}, ${anoAnteriorLabel}, ${anoAtualLabel})`}
              icon={BarChart2}
              iconColor="text-[#0B6E99]"
            >
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={chartVendasPorMes}
                  margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                  <XAxis
                    dataKey="mes"
                    tickLine={false}
                    axisLine={{ stroke: '#E2E8F0' }}
                    tick={{ fill: '#64748B', fontSize: 12 }}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    tick={{ fill: '#64748B', fontSize: 11 }}
                    tickFormatter={(val) => `R$ ${(Number(val) / 1000).toFixed(0)}k`}
                  />
                  <Tooltip
                    formatter={(val: number | string | undefined, name: string) => {
                      const n = typeof val === 'number' ? val : Number(val)
                      if (name === 'faturamento')
                        return [formatCurrency(n), `${TITULO_VALOR_TOTAL_BRUTO} (${anoAtualLabel})`]
                      if (name === 'faturamento_ano_anterior')
                        return [
                          formatCurrency(n),
                          `${TITULO_VALOR_TOTAL_BRUTO} (${anoAnteriorLabel})`,
                        ]
                      if (name === 'faturamento_ano_retrasado')
                        return [
                          formatCurrency(n),
                          `${TITULO_VALOR_TOTAL_BRUTO} (${anoRetrasadoLabel})`,
                        ]
                      if (name === 'devolucoes') return [formatCurrency(n), 'Devoluções']
                      return [formatCurrency(n), name]
                    }}
                    contentStyle={tooltipContentStyle}
                  />
                  <Legend
                    verticalAlign="top"
                    height={36}
                    formatter={(value) => {
                      const labels: Record<string, string> = {
                        faturamento: `${TITULO_VALOR_TOTAL_BRUTO} (${anoAtualLabel})`,
                        faturamento_ano_anterior: `${TITULO_VALOR_TOTAL_BRUTO} (${anoAnteriorLabel})`,
                        faturamento_ano_retrasado: `${TITULO_VALOR_TOTAL_BRUTO} (${anoRetrasadoLabel})`,
                        devolucoes: 'Devoluções',
                      }
                      return (
                        <span className="text-xs font-bold text-slate-700">
                          {labels[value] ?? value}
                        </span>
                      )
                    }}
                  />
                  {mediaVendasPorMesAtual > 0 && (
                    <ReferenceLine
                      y={mediaVendasPorMesAtual}
                      stroke="#64748B"
                      strokeDasharray="4 4"
                      strokeWidth={1.5}
                      label={{
                        value: `Média: ${formatCompactCurrency(mediaVendasPorMesAtual)}`,
                        position: 'top',
                        fill: '#475569',
                        fontSize: 10,
                        fontWeight: 700,
                      }}
                    />
                  )}
                  <Bar
                    dataKey="faturamento_ano_retrasado"
                    name="faturamento_ano_retrasado"
                    fill="#94A3B8"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={22}
                  />
                  <Bar
                    dataKey="faturamento_ano_anterior"
                    name="faturamento_ano_anterior"
                    fill="#67D2E2"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={22}
                  />
                  <Bar
                    dataKey="faturamento"
                    name="faturamento"
                    fill={COLOR_BLUE}
                    radius={[4, 4, 0, 0]}
                    maxBarSize={22}
                  />
                  <Bar
                    dataKey="devolucoes"
                    name="devolucoes"
                    fill="#EF4444"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={22}
                  />
                </BarChart>
              </ResponsiveContainer>
            </ChartCard>
          </div>

          {/* Seção: Clientes Ativos */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <ChartCard
              title="Clientes Ativos — Equipamentos"
              description={`Comparativo trienal de clientes ativos de equipamentos (${anoRetrasadoLabel}, ${anoAnteriorLabel}, ${anoAtualLabel})`}
              icon={Users}
              iconColor="text-[#0B6E99]"
            >
              {chartClientesAtivosEquipamentos.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-slate-400">
                  Nenhum dado disponível
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartClientesAtivosEquipamentos}
                    margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis
                      dataKey="mes"
                      tickLine={false}
                      axisLine={{ stroke: '#E2E8F0' }}
                      tick={{ fill: '#64748B', fontSize: 12 }}
                      tickFormatter={(val) => formatMesAnoCurto(String(val))}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      tick={{ fill: '#64748B', fontSize: 11 }}
                      allowDecimals={false}
                    />
                    <Tooltip
                      formatter={(val: number | string | undefined, name: string) => {
                        const n = typeof val === 'number' ? val : Number(val)
                        return [formatNumber(n), name]
                      }}
                      labelFormatter={(label) => formatMesAnoCurto(String(label))}
                      contentStyle={tooltipContentStyle}
                    />
                    <Legend
                      verticalAlign="top"
                      height={36}
                      formatter={(value) => (
                        <span className="text-xs font-bold text-slate-700">{value}</span>
                      )}
                    />
                    <Bar
                      dataKey="clientesAnoRetrasado"
                      name={anoRetrasadoLabel}
                      fill="#94A3B8"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientesAnoAnterior"
                      name={anoAnteriorLabel}
                      fill="#67D2E2"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientes"
                      name={anoAtualLabel}
                      fill={COLOR_BLUE}
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </ChartCard>

            <ChartCard
              title="Clientes Ativos — Tintas"
              description={`Comparativo trienal de clientes ativos de tintas (${anoRetrasadoLabel}, ${anoAnteriorLabel}, ${anoAtualLabel})`}
              icon={Users}
              iconColor="text-[#0B6E99]"
            >
              {chartClientesAtivosTintas.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-slate-400">
                  Nenhum dado disponível
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartClientesAtivosTintas}
                    margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis
                      dataKey="mes"
                      tickLine={false}
                      axisLine={{ stroke: '#E2E8F0' }}
                      tick={{ fill: '#64748B', fontSize: 12 }}
                      tickFormatter={(val) => formatMesAnoCurto(String(val))}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      tick={{ fill: '#64748B', fontSize: 11 }}
                      allowDecimals={false}
                    />
                    <Tooltip
                      formatter={(val: number | string | undefined, name: string) => {
                        const n = typeof val === 'number' ? val : Number(val)
                        return [formatNumber(n), name]
                      }}
                      labelFormatter={(label) => formatMesAnoCurto(String(label))}
                      contentStyle={tooltipContentStyle}
                    />
                    <Legend
                      verticalAlign="top"
                      height={36}
                      formatter={(value) => (
                        <span className="text-xs font-bold text-slate-700">{value}</span>
                      )}
                    />
                    <Bar
                      dataKey="clientesAnoRetrasado"
                      name={anoRetrasadoLabel}
                      fill="#94A3B8"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientesAnoAnterior"
                      name={anoAnteriorLabel}
                      fill="#67D2E2"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientes"
                      name={anoAtualLabel}
                      fill={COLOR_BLUE}
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </ChartCard>

            <ChartCard
              title="Clientes Ativos — Acessórios"
              description={`Comparativo trienal de clientes ativos de acessórios (${anoRetrasadoLabel}, ${anoAnteriorLabel}, ${anoAtualLabel})`}
              icon={Users}
              iconColor="text-[#0B6E99]"
            >
              {chartClientesAtivosAcessorios.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-slate-400">
                  Nenhum dado disponível
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartClientesAtivosAcessorios}
                    margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis
                      dataKey="mes"
                      tickLine={false}
                      axisLine={{ stroke: '#E2E8F0' }}
                      tick={{ fill: '#64748B', fontSize: 12 }}
                      tickFormatter={(val) => formatMesAnoCurto(String(val))}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      tick={{ fill: '#64748B', fontSize: 11 }}
                      allowDecimals={false}
                    />
                    <Tooltip
                      formatter={(val: number | string | undefined, name: string) => {
                        const n = typeof val === 'number' ? val : Number(val)
                        return [formatNumber(n), name]
                      }}
                      labelFormatter={(label) => formatMesAnoCurto(String(label))}
                      contentStyle={tooltipContentStyle}
                    />
                    <Legend
                      verticalAlign="top"
                      height={36}
                      formatter={(value) => (
                        <span className="text-xs font-bold text-slate-700">{value}</span>
                      )}
                    />
                    <Bar
                      dataKey="clientesAnoRetrasado"
                      name={anoRetrasadoLabel}
                      fill="#94A3B8"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientesAnoAnterior"
                      name={anoAnteriorLabel}
                      fill="#67D2E2"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientes"
                      name={anoAtualLabel}
                      fill={COLOR_BLUE}
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </ChartCard>

            <ChartCard
              title="Clientes Ativos — Peças"
              description={`Comparativo trienal de clientes ativos de peças (${anoRetrasadoLabel}, ${anoAnteriorLabel}, ${anoAtualLabel})`}
              icon={Users}
              iconColor="text-[#0B6E99]"
            >
              {chartClientesAtivosPecas.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-slate-400">
                  Nenhum dado disponível
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartClientesAtivosPecas}
                    margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis
                      dataKey="mes"
                      tickLine={false}
                      axisLine={{ stroke: '#E2E8F0' }}
                      tick={{ fill: '#64748B', fontSize: 12 }}
                      tickFormatter={(val) => formatMesAnoCurto(String(val))}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      tick={{ fill: '#64748B', fontSize: 11 }}
                      allowDecimals={false}
                    />
                    <Tooltip
                      formatter={(val: number | string | undefined, name: string) => {
                        const n = typeof val === 'number' ? val : Number(val)
                        return [formatNumber(n), name]
                      }}
                      labelFormatter={(label) => formatMesAnoCurto(String(label))}
                      contentStyle={tooltipContentStyle}
                    />
                    <Legend
                      verticalAlign="top"
                      height={36}
                      formatter={(value) => (
                        <span className="text-xs font-bold text-slate-700">{value}</span>
                      )}
                    />
                    <Bar
                      dataKey="clientesAnoRetrasado"
                      name={anoRetrasadoLabel}
                      fill="#94A3B8"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientesAnoAnterior"
                      name={anoAnteriorLabel}
                      fill="#67D2E2"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey="clientes"
                      name={anoAtualLabel}
                      fill={COLOR_BLUE}
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </ChartCard>
          </div>
        </div>
      )}
    </div>
  )
}
