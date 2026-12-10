// DADOS HISTÓRICOS — sub-menu de Visão Geral Roland (pedido do Silvio, 08/12/2026).
//
// POR QUE ESTA PÁGINA EXISTE
// Três KPI da Visão Geral Roland varrem a base de 2015 até hoje e IGNORAM o
// período dos filtros:
//   • Evolução de Vendas por Ano
//   • Tendência de Vendas — Equipamentos
//   • Tendência de Vendas — Insumos
// Medido em 08/12/2026 com cache frio: filtro de UM DIA = 1,93 s, um ANO
// inteiro = 2,0–3,5 s. O custo é FIXO, não é volume. Enquanto esses três
// moravam na Visão Geral, toda abertura da tela pagava por eles. Aqui eles
// têm endpoint próprio (`/backend/v1/historicos/dados`) e só quem abre esta
// página paga.
//
// FILTROS PRÓPRIOS
// Esta tela tem conjunto de filtros independente, guardado em
// `paineis_historicos_filters`. Ela NÃO lê `paineis_vendas_filters` e os
// filtros globais do painel NÃO a afetam — pedido explícito do Silvio.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { TrendingUp, RefreshCw, RotateCcw, History, AlertTriangle } from 'lucide-react'
import {
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ComposedChart,
  Bar,
  Line,
  Legend,
} from 'recharts'
import {
  fetchDadosHistoricos,
  loadFiltrosHistoricos,
  saveFiltrosHistoricos,
  FILTROS_HISTORICOS_VAZIOS,
  type DadosHistoricosResult,
  type FiltrosHistoricos,
} from '@/services/historicos'
import { isAbortLikeError } from '@/lib/abort'
import { formatCurrency, formatCompactCurrency } from '@/lib/formatters'
import { TITULO_VALOR_TOTAL_BRUTO } from '@/lib/valor-titulos'
import ChartCard from '@/components/ChartCard'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

const MESES = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12']

// Os filtros globais do painel oferecem apenas o ano letivo e o anterior. Esta
// tela é independente e mantém o histórico inteiro (é a razão de existir).
function anosDisponiveis(): string[] {
  const atual = new Date().getFullYear()
  const out: string[] = []
  for (let a = atual; a >= 2015; a--) out.push(String(a))
  return out
}

const rotuloPeriodo = (p: string) => {
  const partes = String(p).split('-')
  if (partes.length < 2) return p
  const idx = parseInt(partes[1], 10)
  if (isNaN(idx) || idx < 1 || idx > 12) return p
  const nomes = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez']
  return nomes[idx - 1] + '/' + partes[0].slice(2)
}

const Toggle = ({
  ativo,
  onClick,
  children,
}: {
  ativo: boolean
  onClick: () => void
  children: ReactNode
}) => (
  <button
    type="button"
    onClick={onClick}
    className={
      'px-2.5 py-1 rounded-full text-[11px] font-bold border transition-colors ' +
      (ativo
        ? 'bg-[#0B6E99] text-white border-[#0B6E99]'
        : 'bg-white text-slate-600 border-slate-300 hover:border-[#0B6E99]')
    }
  >
    {children}
  </button>
)

export default function DadosHistoricos() {
  const [filtros, setFiltros] = useState<FiltrosHistoricos>(() => loadFiltrosHistoricos())
  const [dados, setDados] = useState<DadosHistoricosResult | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [erro, setErro] = useState<string | null>(null)

  const filtrosRef = useRef(filtros)
  filtrosRef.current = filtros
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const carregar = useCallback(async (f: FiltrosHistoricos) => {
    const seq = ++seqRef.current
    if (abortRef.current) abortRef.current.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl

    setCarregando(true)
    setErro(null)
    try {
      const res = await fetchDadosHistoricos(f, { signal: ctrl.signal })
      if (seq !== seqRef.current) return
      setDados(res)
    } catch (err) {
      if (isAbortLikeError(err)) return
      if (seq !== seqRef.current) return
      setErro(err instanceof Error ? err.message : 'Não foi possível carregar os dados históricos.')
    } finally {
      if (seq === seqRef.current) setCarregando(false)
    }
  }, [])

  useEffect(() => {
    saveFiltrosHistoricos(filtros)
    carregar(filtros)
  }, [filtros, carregar])

  useEffect(() => () => abortRef.current?.abort(), [])

  const alterna = (campo: keyof FiltrosHistoricos, valor: string) => {
    setFiltros((prev) => {
      const atual = prev[campo]
      if (!Array.isArray(atual)) return prev
      const existe = atual.includes(valor)
      return {
        ...prev,
        [campo]: existe ? atual.filter((v) => v !== valor) : atual.concat(valor),
      }
    })
  }

  const opcoesUtilizacao = dados?.opcoesUtilizacao || []

  // Atalho "tudo o que é venda": liga/desliga de uma vez todas as utilizações
  // que começam com VENDA (mesma regra do Padrão Geral dos Filtros Globais).
  // Sem isso o usuário teria de clicar valor por valor para ver só vendas.
  const opcoesVenda = opcoesUtilizacao
    .filter((op) => op.valor.toUpperCase().trim().startsWith('VENDA'))
    .map((op) => op.valor)
  const todasVendas =
    opcoesVenda.length > 0 && opcoesVenda.every((v) => filtros.utilizacao.includes(v))
  const alternarVendas = () =>
    setFiltros((prev) => ({ ...prev, utilizacao: todasVendas ? [] : opcoesVenda }))

  const porAno = dados?.vendasPorAno || []
  const equip = dados?.vendasEquipamentosHistorico || []
  const insumos = dados?.vendasInsumosHistorico || []
  const avisos = dados?.avisos || []

  const serieEquip = useMemo(
    () => equip.map((p) => ({ ...p, label: rotuloPeriodo(p.periodo) })),
    [equip],
  )
  const serieInsumos = useMemo(
    () => insumos.map((p) => ({ ...p, label: rotuloPeriodo(p.periodo) })),
    [insumos],
  )

  const mediaEquip = useMemo(() => {
    if (!serieEquip.length) return 0
    return serieEquip.reduce((a, c) => a + (c.total || 0), 0) / serieEquip.length
  }, [serieEquip])
  const mediaInsumos = useMemo(() => {
    if (!serieInsumos.length) return 0
    return serieInsumos.reduce((a, c) => a + (c.total || 0), 0) / serieInsumos.length
  }, [serieInsumos])

  const anos = anosDisponiveis()

  return (
    <div className="space-y-5">
      {/* Cabeçalho */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900 flex items-center gap-2">
            <History className="w-6 h-6 text-[#0B6E99]" />
            Dados Históricos
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Séries de longo prazo — evolução anual e tendências por categoria. Os filtros desta tela
            são independentes dos Filtros Globais do painel.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => carregar(filtrosRef.current)}>
            <RefreshCw className="w-4 h-4 mr-2" />
            Atualizar
          </Button>
          <Button variant="outline" onClick={() => setFiltros({ ...FILTROS_HISTORICOS_VAZIOS })}>
            <RotateCcw className="w-4 h-4 mr-2" />
            Limpar filtros
          </Button>
        </div>
      </div>

      {/* Filtros próprios */}
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-extrabold uppercase text-slate-500 mr-1">Ano</span>
          {anos.map((a) => (
            <Toggle key={a} ativo={filtros.ano.includes(a)} onClick={() => alterna('ano', a)}>
              {a}
            </Toggle>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-extrabold uppercase text-slate-500 mr-1">Mês</span>
          {MESES.map((m) => (
            <Toggle key={m} ativo={filtros.mes.includes(m)} onClick={() => alterna('mes', m)}>
              {m}
            </Toggle>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-extrabold uppercase text-slate-500 mr-1">
            Utilização
          </span>
          {opcoesVenda.length > 0 && (
            <Toggle ativo={todasVendas} onClick={alternarVendas}>
              {todasVendas ? 'Só vendas ✓' : 'Só vendas'}
            </Toggle>
          )}
          {opcoesUtilizacao.map((op) => {
            return (
              <Toggle
                key={op.valor}
                ativo={filtros.utilizacao.includes(op.valor)}
                onClick={() => alterna('utilizacao', op.valor)}
              >
                {op.valor}
              </Toggle>
            )
          })}
          {opcoesUtilizacao.length === 0 && (
            <span className="text-[11px] text-slate-400">Nenhuma utilização no recorte atual.</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-extrabold uppercase text-slate-500">Tipo</span>
            {['NF', 'NFS', 'DEVOLUCAO'].map((t) => (
              <Toggle
                key={t}
                ativo={filtros.tipoDocumento.includes(t)}
                onClick={() => alterna('tipoDocumento', t)}
              >
                {t}
              </Toggle>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-extrabold uppercase text-slate-500">Grupo</span>
            {['EQUIPAMENTOS', 'TINTAS', 'PEÇAS', 'ACESSÓRIOS'].map((g) => (
              <Toggle
                key={g}
                ativo={filtros.grupoItem.includes(g)}
                onClick={() => alterna('grupoItem', g)}
              >
                {g}
              </Toggle>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-[11px] font-bold text-slate-500">
            De
            <input
              type="date"
              value={filtros.dataDe}
              onChange={(e) => setFiltros((p) => ({ ...p, dataDe: e.target.value }))}
              className="border border-slate-300 rounded-lg px-2 py-1 text-xs text-slate-700"
            />
          </label>
          <label className="flex items-center gap-2 text-[11px] font-bold text-slate-500">
            Até
            <input
              type="date"
              value={filtros.dataAte}
              onChange={(e) => setFiltros((p) => ({ ...p, dataAte: e.target.value }))}
              className="border border-slate-300 rounded-lg px-2 py-1 text-xs text-slate-700"
            />
          </label>
          <span className="text-[11px] text-slate-400">
            Data preenchida tem prioridade sobre ano/mês.
          </span>
        </div>
      </Card>

      {/* Erro */}
      {erro && (
        <Card className="p-4 border-red-200 bg-red-50/50 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-bold text-red-800">{erro}</p>
            <button
              onClick={() => carregar(filtrosRef.current)}
              className="text-xs font-bold text-red-700 underline mt-1"
            >
              Tentar de novo
            </button>
          </div>
        </Card>
      )}

      {/* Aviso de consulta — nunca esconder série vazia */}
      {avisos.length > 0 && (
        <Card className="p-3 border-amber-200 bg-amber-50/60">
          <p className="text-xs font-bold text-amber-800">
            Atenção: uma consulta desta página falhou e o gráfico pode estar incompleto.
          </p>
          <p className="text-[11px] text-amber-700 mt-1">{avisos.join(' · ')}</p>
        </Card>
      )}

      {carregando && !dados ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <Skeleton className="h-80 rounded-xl" />
          <Skeleton className="h-80 rounded-xl" />
          <Skeleton className="h-80 rounded-xl lg:col-span-2" />
        </div>
      ) : (
        <>
          {/* Evolução de Vendas por Ano */}
          <ChartCard
            title="Evolução de Vendas por Ano"
            description={`${TITULO_VALOR_TOTAL_BRUTO} por ano e variação em relação ao ano anterior`}
            icon={TrendingUp}
            iconColor="text-emerald-600"
          >
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={porAno} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                <XAxis
                  dataKey="ano"
                  tickLine={false}
                  axisLine={{ stroke: '#E2E8F0' }}
                  tick={{ fill: '#64748B', fontSize: 12 }}
                />
                <YAxis
                  yAxisId="left"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: '#64748B', fontSize: 11 }}
                  tickFormatter={(v) => `R$ ${(Number(v) / 1000).toFixed(0)}k`}
                />
                <YAxis
                  yAxisId="right"
                  orientation="right"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: '#64748B', fontSize: 11 }}
                  tickFormatter={(v) => `${Number(v).toFixed(0)}%`}
                />
                <Tooltip
                  formatter={(value, name) =>
                    String(name).includes('%')
                      ? [`${Number(value).toFixed(2)}%`, name]
                      : [formatCurrency(Number(value) || 0), name]
                  }
                  contentStyle={{
                    borderRadius: 10,
                    border: '1px solid #E2E8F0',
                    fontSize: 12,
                  }}
                />
                <Legend verticalAlign="top" height={34} />
                <Bar
                  yAxisId="left"
                  dataKey="faturamento"
                  name={TITULO_VALOR_TOTAL_BRUTO}
                  fill="#0B6E99"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={40}
                />
                <Line
                  yAxisId="right"
                  type="monotone"
                  dataKey="variacao"
                  name="Variação %"
                  stroke="#F59E0B"
                  strokeWidth={2}
                  dot={{ r: 3 }}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </ChartCard>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Tendência — Equipamentos */}
            <ChartCard
              title="Tendência de Vendas — Equipamentos"
              description={`${TITULO_VALOR_TOTAL_BRUTO} por mês · média mensal ${formatCompactCurrency(mediaEquip)}`}
              icon={TrendingUp}
              iconColor="text-[#0B6E99]"
            >
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={serieEquip}
                  margin={{ top: 10, right: 12, left: 0, bottom: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tickLine={false}
                    axisLine={{ stroke: '#E2E8F0' }}
                    tick={{ fill: '#64748B', fontSize: 10 }}
                    interval="preserveStartEnd"
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    tick={{ fill: '#64748B', fontSize: 11 }}
                    tickFormatter={(v) => `R$ ${(Number(v) / 1000).toFixed(0)}k`}
                  />
                  <Tooltip
                    formatter={(value, name) => [formatCurrency(Number(value) || 0), name]}
                    contentStyle={{
                      borderRadius: 10,
                      border: '1px solid #E2E8F0',
                      fontSize: 12,
                    }}
                  />
                  <Line
                    type="monotone"
                    dataKey="total"
                    name="Equipamentos"
                    stroke="#0B6E99"
                    strokeWidth={2}
                    dot={false}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </ChartCard>

            {/* Tendência — Insumos */}
            <ChartCard
              title="Tendência de Vendas — Insumos"
              description={`${TITULO_VALOR_TOTAL_BRUTO} por mês · média mensal ${formatCompactCurrency(mediaInsumos)}`}
              icon={TrendingUp}
              iconColor="text-teal-600"
            >
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={serieInsumos}
                  margin={{ top: 10, right: 12, left: 0, bottom: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tickLine={false}
                    axisLine={{ stroke: '#E2E8F0' }}
                    tick={{ fill: '#64748B', fontSize: 10 }}
                    interval="preserveStartEnd"
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    tick={{ fill: '#64748B', fontSize: 11 }}
                    tickFormatter={(v) => `R$ ${(Number(v) / 1000).toFixed(0)}k`}
                  />
                  <Tooltip
                    formatter={(value, name) => [formatCurrency(Number(value) || 0), name]}
                    contentStyle={{
                      borderRadius: 10,
                      border: '1px solid #E2E8F0',
                      fontSize: 12,
                    }}
                  />
                  <Line
                    type="monotone"
                    dataKey="total"
                    name="Insumos"
                    stroke="#0D9488"
                    strokeWidth={2}
                    dot={false}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </ChartCard>
          </div>
        </>
      )}
    </div>
  )
}
