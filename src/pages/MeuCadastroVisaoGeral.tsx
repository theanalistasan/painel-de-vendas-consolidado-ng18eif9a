import React, { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import ChartCard from '@/components/ChartCard'
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts'
import { ClipboardCheck, Info, CalendarClock, Inbox, UserCheck, Receipt, Globe } from 'lucide-react'
import {
  INDICADORES_RECONCILIACAO,
  SEM_MEDICAO,
  fetchIndicadoresEtapa,
  serieDoIndicador,
  type SeriePonto,
  type IndicadoresResult,
} from '@/services/meuCadastro'
import { formatDateTime } from '@/lib/formatters'
import { cn } from '@/lib/utils'

/**
 * Meu Cadastro Roland — Visão geral (Ciclo 1).
 *
 * Mostra os 11 indicadores da reconciliação cadastral, TODOS lidos da coleção
 * indicador_etapa. Enquanto não houver registros, cada indicador nasce zerado
 * ("0" para contagem/pct/monetário) com o texto "sem medição" — a página NUNCA
 * exibe um número que não veio da coleção (regra crítica do Silvio).
 *
 * Séries históricas (evolução por medido_em) simplesmente não plotam nada
 * enquanto a coleção estiver vazia: a mensagem "sem medição" ocupa o gráfico.
 */

const ETAPA_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  Reconciliação: ClipboardCheck,
  Propostas: Receipt,
  Portal: Globe,
  Cobrança: UserCheck,
}

const ETAPA_ORDEM = ['Reconciliação', 'Propostas', 'Portal', 'Cobrança']

const SEM_MEDICAO_HINT =
  'Este indicador só recebe valor por importação (fonte: coleção indicador_etapa).'

/** Formata o valor conforme o tipo de leitura: contagem, % ou monetário. */
const formatarValor = (valor: number | null, leitura: string): string => {
  if (valor === null) return SEM_MEDICAO
  if (leitura === 'percentual') return `${valor.toFixed(1).replace('.', ',')}%`
  if (leitura === 'monetario')
    return valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  return valor.toLocaleString('pt-BR')
}

interface IndicadorLinhaProps {
  etapa: string
  indicador: string
  leitura: string
  valor: number | null
  meta: number | null
  medido_em: string | null
}

const IndicadorLinha: React.FC<IndicadorLinhaProps> = ({
  etapa,
  indicador,
  leitura,
  valor,
  meta,
  medido_em,
}) => {
  const semMedicaoValor = valor === null
  const semMedicaoMeta = meta === null
  const semMedicaoData = !medido_em

  return (
    <div className="flex flex-col gap-1.5 border-b border-slate-100 py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-slate-800 truncate" title={indicador}>
          {indicador}
        </p>
        <p className="text-[11px] text-slate-400 font-medium">Etapa: {etapa}</p>
      </div>
      <div className="flex items-center gap-4 shrink-0 flex-wrap">
        <div className="min-w-[110px]">
          <p className="text-[10px] uppercase tracking-wide text-slate-400 font-bold">Valor</p>
          <p
            className={cn(
              'text-sm font-extrabold',
              semMedicaoValor ? 'text-slate-400 italic' : 'text-[#0B6E99]',
            )}
          >
            {semMedicaoValor ? '0' : formatarValor(valor, leitura)}
          </p>
          {semMedicaoValor && <p className="text-[10px] text-slate-400">{SEM_MEDICAO}</p>}
        </div>
        <div className="min-w-[90px]">
          <p className="text-[10px] uppercase tracking-wide text-slate-400 font-bold">Meta</p>
          <p
            className={cn(
              'text-sm font-extrabold',
              semMedicaoMeta ? 'text-slate-400 italic' : 'text-slate-700',
            )}
          >
            {semMedicaoMeta ? '—' : formatarValor(meta, leitura)}
          </p>
          {semMedicaoMeta && <p className="text-[10px] text-slate-400">{SEM_MEDICAO}</p>}
        </div>
        <div className="min-w-[150px]">
          <p className="text-[10px] uppercase tracking-wide text-slate-400 font-bold">
            Última medição
          </p>
          <p className="text-sm font-bold text-slate-600">
            {semMedicaoData ? (
              <span className="italic text-slate-400">{SEM_MEDICAO}</span>
            ) : (
              formatDateTime(medido_em)
            )}
          </p>
        </div>
        {semMedicaoValor && (
          <span title={SEM_MEDICAO_HINT} className="text-slate-300 hover:text-slate-400">
            <Info className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
        )}
      </div>
    </div>
  )
}

const SERIE_VAZIA = 'Série histórica vazia — nada a plotar ainda.'

const SerieHistorica: React.FC<{ pontos: SeriePonto[]; nomeIndicador: string }> = ({
  pontos,
  nomeIndicador,
}) => (
  <div className="h-56 w-full flex flex-col">
    {pontos.length === 0 ? (
      <div className="flex-1 flex flex-col items-center justify-center text-center gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/60">
        <CalendarClock className="w-6 h-6 text-slate-300" aria-hidden="true" />
        <p className="text-sm font-semibold text-slate-500 italic">{SEM_MEDICAO}</p>
        <p className="text-[11px] text-slate-400 max-w-xs">{SERIE_VAZIA}</p>
      </div>
    ) : (
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={pontos} margin={{ top: 10, right: 20, left: 0, bottom: 5 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
          <XAxis
            dataKey="medido_em"
            tickLine={false}
            axisLine={{ stroke: '#E2E8F0' }}
            tick={{ fill: '#64748B', fontSize: 10 }}
          />
          <YAxis tickLine={false} axisLine={false} tick={{ fill: '#64748B', fontSize: 10 }} />
          <Tooltip
            content={({ active, payload }) => {
              if (!active || !payload || !payload.length) return null
              const ponto = payload[0].payload as SeriePonto
              return (
                <div className="bg-white border border-slate-200 shadow-xl rounded-xl p-3 text-xs">
                  <p className="font-bold text-slate-900">{nomeIndicador}</p>
                  <p className="text-slate-500">
                    {formatDateTime(ponto.medido_em)}: <strong>{ponto.valor}</strong>
                  </p>
                </div>
              )
            }}
          />
          <Line
            type="monotone"
            dataKey="valor"
            stroke="#0B6E99"
            strokeWidth={2}
            dot={{ r: 3, fill: '#0B6E99' }}
          />
        </LineChart>
      </ResponsiveContainer>
    )}
  </div>
)

const SEM_MEDICAO_HINT_GERAL =
  'Os 11 indicadores nascem zerados e só são preenchidos por importação (coleção indicador_etapa). Nenhum número nesta tela é fixo ou estimado.'

const PAGINAS_FUTURAS = [
  { label: 'Fila de validação', href: '/meu-cadastro/fila-validacao' },
  { label: 'Clientes', href: '/meu-cadastro/clientes' },
  { label: 'Cobrança do vendedor', href: '/meu-cadastro/cobranca' },
  { label: 'Campanha', href: '/meu-cadastro/campanha' },
]

const MeuCadastroVisaoGeral: React.FC = () => {
  const [data, setData] = useState<IndicadoresResult | null>(null)
  const [carregando, setCarregando] = useState(true)

  useEffect(() => {
    let ativo = true
    const carregar = async () => {
      setCarregando(true)
      const resultado = await fetchIndicadoresEtapa()
      if (ativo) {
        setData(resultado)
        setCarregando(false)
      }
    }
    carregar()
    return () => {
      ativo = false
    }
  }, [])

  const linhas = useMemo(() => {
    if (!data) return []
    return INDICADORES_RECONCILIACAO.map((item) => {
      const chave = `${item.etapa}|${item.indicador}`
      const registros = data.series[chave] || []
      // Último registro por medido_em (a série já vem ordenada do serviço).
      const ultimo = registros.length > 0 ? registros[registros.length - 1] : null
      return {
        ...item,
        valor: ultimo?.valor ?? null,
        meta: ultimo?.meta ?? null,
        medido_em: ultimo?.medido_em ?? null,
      }
    })
  }, [data])

  const porEtapa = useMemo(() => {
    const grupos = new Map<string, typeof linhas>()
    for (const linha of linhas) {
      if (!grupos.has(linha.etapa)) grupos.set(linha.etapa, [])
      grupos.get(linha.etapa)?.push(linha)
    }
    return ETAPA_ORDEM.filter((etapa) => grupos.has(etapa)).map((etapa) => ({
      etapa,
      linhas: grupos.get(etapa) || [],
    }))
  }, [linhas])

  return (
    <div className="space-y-6 w-full min-w-0">
      {/* Cabeçalho */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2.5">
          <ClipboardCheck className="w-5 h-5 text-[#0B6E99]" aria-hidden="true" />
          <h2 className="text-lg font-extrabold text-slate-900 tracking-tight">
            Meu Cadastro Roland — Visão geral
          </h2>
        </div>
        <p className="text-sm text-slate-500 max-w-3xl">
          Acompanhamento da reconciliação cadastral em 4 etapas (Reconciliação, Propostas, Portal e
          Cobrança). Nenhum indicador nasce com valor preenchido — todos partem de zero e só são
          alimentados por importação.
        </p>
        {data?.semMedicao && (
          <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 max-w-3xl">
            <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
            <p className="text-xs text-amber-800">
              <strong>Sem medição.</strong> {SEM_MEDICAO_HINT_GERAL}
            </p>
          </div>
        )}
      </div>

      {/* Atalhos para as próximas páginas do módulo (rotas já reservadas) */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-extrabold text-slate-900 tracking-tight">
            Páginas do módulo
          </CardTitle>
          <CardDescription className="text-xs text-slate-500">
            As 4 próximas páginas entram em ciclos futuros — hoje exibem estado vazio.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0 flex flex-wrap gap-2">
          {PAGINAS_FUTURAS.map((p) => (
            <Link
              key={p.href}
              to={p.href}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3.5 py-1.5 text-xs font-semibold text-slate-600 hover:border-[#0B6E99]/40 hover:text-[#0B6E99] transition-colors"
            >
              <Inbox className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {p.label}
            </Link>
          ))}
        </CardContent>
      </Card>

      {/* Indicadores agrupados por etapa */}
      {carregando ? (
        <Card className="rounded-xl border border-gray-200 bg-white p-6 animate-pulse">
          <div className="h-5 bg-slate-100 rounded w-1/3 mb-5" />
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-12 bg-slate-50 rounded mb-2" />
          ))}
        </Card>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {porEtapa.map(({ etapa, linhas }) => {
            const Icon = ETAPA_ICONS[etapa] || ClipboardCheck
            return (
              <Card key={etapa} className="rounded-xl border border-gray-200 bg-white">
                <CardHeader className="pb-1">
                  <CardTitle className="text-sm font-extrabold text-slate-900 flex items-center gap-2 tracking-tight">
                    <Icon className="w-4 h-4 text-[#0B6E99]" aria-hidden="true" />
                    <span>{etapa}</span>
                    <Badge
                      variant="outline"
                      className="text-[10px] font-bold border-slate-200 text-slate-500"
                    >
                      {linhas.length} indicadores
                    </Badge>
                  </CardTitle>
                </CardHeader>
                <CardContent className="pt-0">
                  {linhas.map((linha) => (
                    <IndicadorLinha
                      key={`${linha.etapa}|${linha.indicador}`}
                      etapa={linha.etapa}
                      indicador={linha.indicador}
                      leitura="contagem"
                      valor={linha.valor}
                      meta={linha.meta}
                      medido_em={linha.medido_em}
                    />
                  ))}
                </CardContent>
              </Card>
            )
          })}
        </div>
      )}

      {/* Série histórica — 1 gráfico por indicador (vazio até haver registros) */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-extrabold text-slate-900 tracking-tight">
            Evolução histórica por indicador
          </CardTitle>
          <CardDescription className="text-xs text-slate-500">
            Série temporal de cada indicador, ordenada pela data de medição (medido_em). Sem
            registros, o gráfico permanece vazio — nada é inventado.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {INDICADORES_RECONCILIACAO.map((item) => (
              <ChartCard
                key={`${item.etapa}|${item.indicador}`}
                title={item.indicador}
                description={`Etapa: ${item.etapa}`}
                icon={ETAPA_ICONS[item.etapa] || ClipboardCheck}
              >
                <SerieHistorica
                  pontos={data ? serieDoIndicador(data.series, item.etapa, item.indicador) : []}
                  nomeIndicador={item.indicador}
                />
              </ChartCard>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

export default MeuCadastroVisaoGeral
