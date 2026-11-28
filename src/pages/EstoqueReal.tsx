import React, { useState, useEffect, useMemo, useCallback } from 'react'
import {
  Boxes,
  Package,
  Truck,
  ClipboardList,
  Target,
  AlertTriangle,
  Search,
  Download,
  RefreshCw,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Info,
  ChevronLeft,
  ChevronRight,
  Wallet,
  TrendingUp,
  Layers,
} from 'lucide-react'
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as ReTooltip,
  Legend,
  Cell,
} from 'recharts'
import {
  fetchEstoqueRealOpcoes,
  fetchEstoqueRealMatriz,
  fetchEstoqueRealDashboard,
  fetchEstoqueRealVendasMes,
  fetchValorImobilizado,
  estoqueRealParaCSV,
  valorImobilizadoParaCSV,
  type DepositoInfo,
  type EstoqueRealItem,
  type EstoqueRealFiltros,
  type EstoqueRealSituacao,
  type EstoqueRealMatrizResult,
  type EstoqueRealDashboardResult,
  type ValorImobilizadoItem,
  type ValorImobilizadoCampo,
} from '@/services/estoqueReal'
import { formatCurrency, formatNumber, formatDate, formatDateTime } from '@/lib/formatters'
import { isAbortLikeError } from '@/lib/abort'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import RelatorioEstoqueReal from '@/components/RelatorioEstoqueReal'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { useToast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'

const ROLAND_BLUE = '#0B6E99'
const ROLAND_BLUE_DARK = '#085273'
const AMBER_ACCENT = '#D97706'
const RED_ALERT = '#EF4444'
const EMERALD_OK = '#10B981'
const SLATE_MUTED = '#64748B'

/** Os quatro indicadores, na ordem em que o Silvio os descreve. */
const INDICADORES = [
  { chave: 'em_estoque', rotulo: 'Em Estoque', ajuda: 'Estoque físico', cor: ROLAND_BLUE },
  {
    chave: 'transito',
    rotulo: 'Estoque em Trânsito',
    ajuda: 'Coluna "Pedido" da planilha',
    cor: AMBER_ACCENT,
  },
  {
    chave: 'aberto',
    rotulo: 'Pedidos em Aberto',
    ajuda: 'Coluna "Confirmado" da planilha',
    cor: SLATE_MUTED,
  },
  { chave: 'real', rotulo: 'Estoque Real', ajuda: 'Coluna "Estoque Real"', cor: EMERALD_OK },
] as const

/**
 * Controle "Mostrar apenas itens com…" — ESCOLHA ÚNICA, no mesmo padrão visual
 * da linha de Depósito (Todos + uma opção por vez).
 * É critério de SELEÇÃO do item, não de exibição: escolher "Em trânsito" lista
 * os itens que têm trânsito, e a linha continua mostrando os quatro valores
 * deles. Um item só entra se o indicador for > 0 (o valor negativo de um
 * depósito não exclui o que o item tem em outro).
 */
const SITUACOES = [
  { chave: 'estoque', rotulo: 'Com Estoque Físico', cor: ROLAND_BLUE },
  { chave: 'transito', rotulo: 'Em Trânsito', cor: AMBER_ACCENT },
  { chave: 'aberto', rotulo: 'Com Pedidos em Aberto', cor: SLATE_MUTED },
] as const

type ChaveIndicador = (typeof INDICADORES)[number]['chave']

/** Linha do CSV/XLSX abreviada para o export resumido. */
function valorCelula(v: number | undefined): string {
  if (v === undefined || v === null) return '—'
  return formatNumber(v)
}

export default function EstoqueReal() {
  const { toast } = useToast()

  // -------- opções (depósitos dinâmicos, grupos, subgrupos) --------
  const [opcoes, setOpcoes] = useState<{
    depositos: DepositoInfo[]
    grupos: string[]
    subgrupos: string[]
    ultimaCarga: string | null
    totalRegistros: number
  }>({ depositos: [], grupos: [], subgrupos: [], ultimaCarga: null, totalRegistros: 0 })
  const [loadingOpcoes, setLoadingOpcoes] = useState(true)

  // -------- filtros --------
  const [depositosSel, setDepositosSel] = useState<string[]>([]) // vazio = todos
  const [grupoSel, setGrupoSel] = useState('')
  const [subgrupoSel, setSubgrupoSel] = useState('')
  const [busca, setBusca] = useState('')
  const [buscaAplicada, setBuscaAplicada] = useState('')
  // Situação: escolha única. '' = Todos.
  const [situacao, setSituacao] = useState<EstoqueRealSituacao>('')

  // -------- matriz --------
  const [matriz, setMatriz] = useState<EstoqueRealMatrizResult | null>(null)
  const [loadingMatriz, setLoadingMatriz] = useState(true)
  const [pagina, setPagina] = useState(1)
  const [porPagina, setPorPagina] = useState(50)
  const [ordenarPor, setOrdenarPor] = useState('total_valor')
  const [direcao, setDirecao] = useState<'asc' | 'desc'>('desc')
  // Indicadores visíveis: por padrão mostra Em Estoque e Estoque Real (o
  // "detalhar" abre trânsito e carteira, como o plano sugere).
  const [detalhar, setDetalhar] = useState(false)

  // Aba principal: o Relatório (árvore colapsável) é a visão de exploração; a
  // Matriz continua existindo porque é a única que abre os quatro indicadores
  // em colunas por depósito para um item — é a visão de conferência.
  const [aba, setAba] = useState<'relatorio' | 'matriz'>(() =>
    new URLSearchParams(window.location.search).get('aba') === 'matriz' ? 'matriz' : 'relatorio',
  )

  // -------- dashboard --------
  const [dash, setDash] = useState<EstoqueRealDashboardResult | null>(null)
  const [loadingDash, setLoadingDash] = useState(true)
  const [serieVendas, setSerieVendas] = useState<Array<{ mes: string; total: number }>>([])
  const [loadingVendas, setLoadingVendas] = useState(true)

  // -------- relatório "Maior valor imobilizado" (lista completa) --------
  // O dashboard só traz o top 20; o relatório pede a lista inteira do recorte,
  // para ordenar e exportar sem o corte.
  const [valorItens, setValorItens] = useState<ValorImobilizadoItem[]>([])
  const [loadingValor, setLoadingValor] = useState(true)
  // Total de itens do recorte e somatórios do recorte INTEIRO (vêm do servidor,
  // não da lista curta que a tela exibe).
  const [valorTotal, setValorTotal] = useState(0)
  const [valorTotais, setValorTotais] = useState<{ qtd: number; valor: number }>({
    qtd: 0,
    valor: 0,
  })
  const [exportando, setExportando] = useState(false)
  const [valorOrdem, setValorOrdem] = useState<ValorImobilizadoCampo>('valor')
  const [valorDir, setValorDir] = useState<'asc' | 'desc'>('desc')
  const [valorTopN, setValorTopN] = useState<20 | 50 | 100 | 0>(20)

  const filtros = useMemo<EstoqueRealFiltros>(
    () => ({
      depositos: depositosSel,
      grupos: grupoSel ? [grupoSel] : [],
      subgrupos: subgrupoSel ? [subgrupoSel] : [],
      busca: buscaAplicada,
      situacao,
    }),
    [depositosSel, grupoSel, subgrupoSel, buscaAplicada, situacao],
  )

  // -------- carga das opções --------
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoadingOpcoes(true)
      try {
        const r = await fetchEstoqueRealOpcoes()
        if (!cancelled) {
          setOpcoes({
            depositos: r.depositos || [],
            grupos: r.grupos || [],
            subgrupos: r.subgrupos || [],
            ultimaCarga: r.ultimaCarga,
            totalRegistros: r.totalRegistros,
          })
        }
      } catch (err) {
        if (!cancelled && !isAbortLikeError(err)) {
          console.error('estoque-real opcoes:', err)
          toast({
            title: 'Erro ao carregar os filtros',
            description: 'Não foi possível obter a lista de depósitos.',
            variant: 'destructive',
          })
        }
      } finally {
        if (!cancelled) setLoadingOpcoes(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [toast])

  // -------- carga da matriz --------
  useEffect(() => {
    const ctrl = new AbortController()
    let cancelled = false
    const load = async () => {
      setLoadingMatriz(true)
      try {
        const r = await fetchEstoqueRealMatriz({
          filters: filtros,
          pagina,
          porPagina,
          ordenarPor,
          direcao,
          signal: ctrl.signal,
        })
        if (!cancelled) setMatriz(r)
      } catch (err) {
        if (!cancelled && !isAbortLikeError(err)) {
          console.error('estoque-real matriz:', err)
          toast({
            title: 'Erro ao carregar a matriz',
            description: 'Tente novamente em alguns instantes.',
            variant: 'destructive',
          })
        }
      } finally {
        if (!cancelled) setLoadingMatriz(false)
      }
    }
    load()
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [filtros, pagina, porPagina, ordenarPor, direcao, toast])

  // -------- carga do dashboard + série de vendas --------
  // ⚠ NÃO usar Promise.all aqui. As três consultas são pesadas e, disparadas
  // juntas, disputam o lock do SQLite: em 27/11 17:45 cada uma levou 14–34s e
  // as três terminaram em "broken pipe" (o app parecia travado). Em sequência,
  // cada uma responde em 1–4s. Se for mexer, mantenha SEQUENCIAL.
  useEffect(() => {
    const ctrl = new AbortController()
    let cancelled = false
    const load = async () => {
      setLoadingDash(true)
      setLoadingVendas(true)
      setLoadingValor(true)

      // 1) KPIs e gráficos — é o que o olho procura primeiro.
      try {
        const d = await fetchEstoqueRealDashboard({ filters: filtros, signal: ctrl.signal })
        if (!cancelled) setDash(d)
      } catch (err) {
        if (!cancelled && !isAbortLikeError(err)) {
          console.error('estoque-real dashboard:', err)
        }
      } finally {
        if (!cancelled) setLoadingDash(false)
      }
      if (cancelled) return

      // 2) Série de vendas — leve.
      try {
        const v = await fetchEstoqueRealVendasMes({
          filters: filtros,
          meses: 12,
          signal: ctrl.signal,
        })
        if (!cancelled) setSerieVendas(v.serie || [])
      } catch (err) {
        if (!cancelled && !isAbortLikeError(err)) {
          console.error('estoque-real vendas-mes:', err)
        }
      } finally {
        if (!cancelled) setLoadingVendas(false)
      }
      if (cancelled) return

      // 3) Relatório de valor imobilizado — pede só o que a tela mostra
      // (valorTopN linhas, no máximo 200). A lista completa só é buscada na
      // exportação: trazer 2.793 itens eram 550 KB de JSON a cada filtro.
      try {
        const vi = await fetchValorImobilizado({
          filters: filtros,
          limite: valorTopN === 0 ? 200 : valorTopN,
          signal: ctrl.signal,
        })
        if (!cancelled) {
          setValorItens(vi.itens || [])
          setValorTotal(vi.totalItens || 0)
          setValorTotais(vi.totais || { qtd: 0, valor: 0 })
        }
      } catch (err) {
        if (!cancelled && !isAbortLikeError(err)) {
          console.error('estoque-real valor-imobilizado:', err)
        }
      } finally {
        if (!cancelled) setLoadingValor(false)
      }
    }
    load()
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [filtros, valorTopN])

  const depositosVisiveis = useMemo<DepositoInfo[]>(() => {
    if (!matriz?.depositos?.length) return opcoes.depositos
    return matriz.depositos
  }, [matriz, opcoes.depositos])

  const indicadoresVisiveis = detalhar
    ? INDICADORES
    : INDICADORES.filter((i) => i.chave === 'em_estoque' || i.chave === 'real')

  const aplicarBusca = () => {
    setBuscaAplicada(busca)
    setPagina(1)
  }

  const limparFiltros = () => {
    setDepositosSel([])
    setGrupoSel('')
    setSubgrupoSel('')
    setBusca('')
    setBuscaAplicada('')
    setSituacao('')
    setPagina(1)
  }

  const alternarDeposito = (codigo: string) => {
    setPagina(1)
    setDepositosSel((prev) =>
      prev.indexOf(codigo) >= 0 ? prev.filter((c) => c !== codigo) : prev.concat([codigo]),
    )
  }

  const ordenar = (campo: string) => {
    if (ordenarPor === campo) {
      setDirecao((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setOrdenarPor(campo)
      setDirecao('desc')
    }
    setPagina(1)
  }

  const IconeOrdem = ({ campo }: { campo: string }) => {
    if (ordenarPor !== campo) return <ArrowUpDown className="w-3 h-3 opacity-40" />
    return direcao === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
  }

  const exportarCSV = useCallback(() => {
    if (!matriz || matriz.itens.length === 0) {
      toast({ title: 'Nada para exportar', description: 'Ajuste os filtros e tente de novo.' })
      return
    }
    const csv = estoqueRealParaCSV(depositosVisiveis, matriz.itens)
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    const hoje = new Date().toISOString().slice(0, 10)
    a.download = `estoque-real-${hoje}.csv`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }, [matriz, depositosVisiveis, toast])

  // -------- relatório: ordenação, corte e exportação --------
  const ordenarValor = (campo: ValorImobilizadoCampo) => {
    if (valorOrdem === campo) {
      setValorDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setValorOrdem(campo)
      // Texto começa em A→Z; número começa do maior, que é o que interessa.
      const textuais: ValorImobilizadoCampo[] = [
        'codigo_item',
        'descricao_item',
        'nome_grupo',
        'nome_subgrupo',
      ]
      setValorDir(textuais.indexOf(campo) >= 0 ? 'asc' : 'desc')
    }
  }

  const valorOrdenado = useMemo(() => {
    const arr = valorItens.slice()
    const txt = (v: unknown) => String(v ?? '').toUpperCase()
    const num = (v: unknown) => Number(v) || 0
    const textuais: ValorImobilizadoCampo[] = [
      'codigo_item',
      'descricao_item',
      'nome_grupo',
      'nome_subgrupo',
    ]
    const ehTexto = textuais.indexOf(valorOrdem) >= 0
    arr.sort((a, b) => {
      let cmp = 0
      if (ehTexto) {
        cmp = txt(a[valorOrdem]).localeCompare(txt(b[valorOrdem]), 'pt-BR')
      } else {
        cmp = num(a[valorOrdem]) - num(b[valorOrdem])
      }
      if (cmp === 0) cmp = txt(a.codigo_item).localeCompare(txt(b.codigo_item), 'pt-BR')
      return valorDir === 'asc' ? cmp : -cmp
    })
    return arr
  }, [valorItens, valorOrdem, valorDir])

  const valorExibido = useMemo(
    () => (valorTopN === 0 ? valorOrdenado : valorOrdenado.slice(0, valorTopN)),
    [valorOrdenado, valorTopN],
  )

  // Totais do recorte INTEIRO (vêm do servidor). Somar só as linhas visíveis
  // daria um total falso quando a tela mostra 20 de 2.793.
  const totaisValor = useMemo(
    () => ({
      qtd: valorTotais.qtd,
      valor: valorTotais.valor,
    }),
    [valorTotais],
  )

  const IconeOrdemValor = ({ campo }: { campo: ValorImobilizadoCampo }) => {
    if (valorOrdem !== campo) return <ArrowUpDown className="w-3 h-3 opacity-40" />
    return valorDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
  }

  const exportarValor = useCallback(async () => {
    // Exporta o recorte INTEIRO, não só o que está na tela: o corte de
    // 20/50/100 é conveniência de leitura, não limite do relatório. Como a tela
    // agora recebe apenas a lista curta, o completo é buscado aqui.
    if (valorTotal === 0) {
      toast({ title: 'Nada para exportar', description: 'Ajuste os filtros e tente de novo.' })
      return
    }
    setExportando(true)
    try {
      const completo = await fetchValorImobilizado({ filters: filtros, limite: 0 })
      const itens = completo.itens || []
      if (itens.length === 0) {
        toast({ title: 'Nada para exportar', description: 'Ajuste os filtros e tente de novo.' })
        return
      }
      // Reordena no cliente com a mesma regra da tela.
      const textuais: ValorImobilizadoCampo[] = [
        'codigo_item',
        'descricao_item',
        'nome_grupo',
        'nome_subgrupo',
      ]
      const txt = (v: unknown) => String(v ?? '').toUpperCase()
      const num = (v: unknown) => Number(v) || 0
      const ehTexto = textuais.indexOf(valorOrdem) >= 0
      const ordenado = itens.slice().sort((a, b) => {
        const cmp = ehTexto
          ? txt(a[valorOrdem]).localeCompare(txt(b[valorOrdem]), 'pt-BR')
          : num(a[valorOrdem]) - num(b[valorOrdem])
        const desempate =
          cmp === 0 ? txt(a.codigo_item).localeCompare(txt(b.codigo_item), 'pt-BR') : cmp
        return valorDir === 'asc' ? desempate : -desempate
      })

      const csv = valorImobilizadoParaCSV(ordenado)
      const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const hoje = new Date().toISOString().slice(0, 10)
      a.download = `maior-valor-imobilizado-${hoje}.csv`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      toast({
        title: 'Relatório exportado',
        description: `${ordenado.length} itens no arquivo.`,
      })
    } catch (err) {
      if (!isAbortLikeError(err)) {
        console.error('exportar valor imobilizado:', err)
        toast({
          title: 'Não foi possível exportar',
          description: 'Tente novamente em alguns instantes.',
          variant: 'destructive',
        })
      }
    } finally {
      setExportando(false)
    }
  }, [valorTotal, filtros, valorOrdem, valorDir, toast])

  const kpis = dash?.kpis

  // Dados do gráfico de comparativo por depósito (uma série por indicador,
  // uma categoria por depósito — a comparação que interessa é Cotia x Itajaí).
  const dadosComparativo = useMemo(() => {
    if (!dash?.porDeposito) return []
    return dash.porDeposito.map((d) => ({
      deposito: d.rotulo,
      'Em Estoque': d.em_estoque,
      'Estoque em Trânsito': d.transito,
      'Pedidos em Aberto': d.aberto,
      'Estoque Real': d.real,
    }))
  }, [dash])

  const dadosVendas = useMemo(
    () =>
      serieVendas.map((s) => ({
        mes: s.mes,
        Total: s.total,
      })),
    [serieVendas],
  )

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-[1800px] mx-auto">
      {/* ---------------- cabeçalho ---------------- */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-slate-900 flex items-center gap-2">
            <Boxes className="w-6 h-6 text-[#0B6E99]" />
            Estoque Real
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Posição física, trânsito, carteira e estoque real por depósito — visão de decisão para o
            Comercial.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-500">
          {opcoes.ultimaCarga && (
            <span className="flex items-center gap-1.5">
              <RefreshCw className="w-3.5 h-3.5" />
              Carga: {formatDateTime(opcoes.ultimaCarga)}
            </span>
          )}
          <Badge variant="outline" className="font-mono">
            {formatNumber(opcoes.totalRegistros)} linhas
          </Badge>
        </div>
      </div>

      {/* ---------------- abas: Relatório (árvore) × Matriz ---------------- */}
      <div className="flex items-center gap-1 border-b border-slate-200">
        <button
          type="button"
          onClick={() => setAba('relatorio')}
          className={cn(
            'px-3 py-1.5 text-xs font-medium border-b-2 -mb-px transition-colors',
            aba === 'relatorio'
              ? 'border-[#0B6E99] text-[#0B6E99]'
              : 'border-transparent text-slate-500 hover:text-slate-800',
          )}
        >
          Relatório (árvore)
        </button>
        <button
          type="button"
          onClick={() => setAba('matriz')}
          className={cn(
            'px-3 py-1.5 text-xs font-medium border-b-2 -mb-px transition-colors',
            aba === 'matriz'
              ? 'border-[#0B6E99] text-[#0B6E99]'
              : 'border-transparent text-slate-500 hover:text-slate-800',
          )}
        >
          Matriz por item
        </button>
      </div>

      {aba === 'relatorio' && (
        <Card className="shadow-xs">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Relatório por estrutura</CardTitle>
            <CardDescription className="text-xs">
              Árvore colapsável por depósito, categoria e grupo — na ordem que você escolher. O item
              é sempre a folha.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-3">
            <RelatorioEstoqueReal filtros={filtros} depositosGlobais={opcoes.depositos} />
          </CardContent>
        </Card>
      )}

      {/* ---------------- KPIs ---------------- */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
        <KpiSimples
          titulo="Em Estoque"
          valor={formatNumber(kpis?.emEstoque ?? 0)}
          icone={<Package className="w-4 h-4" />}
          cor={ROLAND_BLUE}
          ajuda="Estoque físico"
          loading={loadingDash}
        />
        <KpiSimples
          titulo="Estoque em Trânsito"
          valor={formatNumber(kpis?.transito ?? 0)}
          icone={<Truck className="w-4 h-4" />}
          cor={AMBER_ACCENT}
          ajuda='Coluna "Pedido"'
          loading={loadingDash}
        />
        <KpiSimples
          titulo="Pedidos em Aberto"
          valor={formatNumber(kpis?.aberto ?? 0)}
          icone={<ClipboardList className="w-4 h-4" />}
          cor={SLATE_MUTED}
          ajuda='Coluna "Confirmado"'
          loading={loadingDash}
        />
        <KpiSimples
          titulo="Estoque Real"
          valor={formatNumber(kpis?.real ?? 0)}
          icone={<Target className="w-4 h-4" />}
          cor={EMERALD_OK}
          ajuda='Coluna "Estoque Real"'
          loading={loadingDash}
        />
        <KpiSimples
          titulo="Valor em Estoque"
          valor={formatCurrency(kpis?.valorEstoque ?? 0)}
          icone={<Wallet className="w-4 h-4" />}
          cor={ROLAND_BLUE_DARK}
          ajuda="Custo × quantidade"
          loading={loadingDash}
        />
      </div>

      {/* ---------------- filtros ---------------- */}
      <Card className="shadow-xs">
        <CardContent className="p-3 space-y-3">
          {/* ---- Situação do item: escolha única, no mesmo padrão da linha de Depósito ---- */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-slate-600">Situação:</span>
            <button
              type="button"
              onClick={() => {
                setSituacao('')
                setPagina(1)
              }}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs font-medium border transition-colors',
                situacao === ''
                  ? 'bg-[#0B6E99] text-white border-[#0B6E99]'
                  : 'bg-white text-slate-600 border-slate-300 hover:border-[#0B6E99]',
              )}
            >
              Todos
            </button>
            {SITUACOES.map((s) => (
              <button
                key={s.chave}
                type="button"
                onClick={() => {
                  // Clicar no que já está marcado volta para "Todos": antes um
                  // clique duplo deixava a seleção vazia e o recorte caía em
                  // item sem correspondência.
                  setSituacao((atual) => (atual === s.chave ? '' : s.chave))
                  setPagina(1)
                }}
                className={cn(
                  'px-2.5 py-1 rounded-full text-xs font-medium border transition-colors',
                  situacao === s.chave
                    ? 'bg-[#0B6E99] text-white border-[#0B6E99]'
                    : 'bg-white text-slate-600 border-slate-300 hover:border-[#0B6E99]',
                )}
              >
                {s.rotulo}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-slate-600">Depósito:</span>
            <button
              type="button"
              onClick={() => {
                setDepositosSel([])
                setPagina(1)
              }}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs font-medium border transition-colors',
                depositosSel.length === 0
                  ? 'bg-[#0B6E99] text-white border-[#0B6E99]'
                  : 'bg-white text-slate-600 border-slate-300 hover:border-[#0B6E99]',
              )}
            >
              Todos
            </button>
            {opcoes.depositos.map((d) => (
              <button
                key={d.codigo}
                type="button"
                onClick={() => alternarDeposito(d.codigo)}
                title={d.nomeCadastrado === false ? 'Depósito sem nome cadastrado' : d.rotulo}
                className={cn(
                  'px-2.5 py-1 rounded-full text-xs font-medium border transition-colors',
                  depositosSel.indexOf(d.codigo) >= 0
                    ? 'bg-[#0B6E99] text-white border-[#0B6E99]'
                    : 'bg-white text-slate-600 border-slate-300 hover:border-[#0B6E99]',
                )}
              >
                {d.rotulo}
                {d.nomeCadastrado === false && <span className="ml-1 opacity-60">*</span>}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-slate-500">Categoria (grupo)</label>
              <select
                value={grupoSel}
                onChange={(e) => {
                  setGrupoSel(e.target.value)
                  setPagina(1)
                }}
                className="h-8 px-2 text-xs border border-slate-300 rounded-md bg-white text-slate-700 min-w-[150px]"
              >
                <option value="">Todos</option>
                {opcoes.grupos.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-slate-500">Tipo (subgrupo)</label>
              <select
                value={subgrupoSel}
                onChange={(e) => {
                  setSubgrupoSel(e.target.value)
                  setPagina(1)
                }}
                className="h-8 px-2 text-xs border border-slate-300 rounded-md bg-white text-slate-700 min-w-[170px]"
              >
                <option value="">Todos</option>
                {opcoes.subgrupos.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1 flex-1 min-w-[220px]">
              <label className="text-[11px] font-medium text-slate-500">Buscar item</label>
              <div className="flex gap-1">
                <input
                  value={busca}
                  onChange={(e) => setBusca(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') aplicarBusca()
                  }}
                  placeholder="Código, descrição ou item SAP"
                  className="h-8 px-2 text-xs border border-slate-300 rounded-md bg-white flex-1"
                />
                <Button size="sm" variant="outline" className="h-8 px-2" onClick={aplicarBusca}>
                  <Search className="w-3.5 h-3.5" />
                </Button>
              </div>
            </div>

            <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={limparFiltros}>
              Limpar
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-xs gap-1.5"
              onClick={exportarCSV}
            >
              <Download className="w-3.5 h-3.5" />
              Exportar CSV
            </Button>
          </div>

          <div className="flex items-start gap-1.5 text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-md p-2">
            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-400" />
            <span>
              Os quatro indicadores vêm da planilha do SAP e <strong>não são recalculados</strong>.
              A soma de Em Estoque + Trânsito − Pedidos em Aberto <strong>não</strong> é o Estoque
              Real: use a coluna Estoque Real. Depósitos são descobertos automaticamente; uma célula{' '}
              <strong>—</strong> significa que o item não tem linha naquele depósito.
            </span>
          </div>
        </CardContent>
      </Card>

      {/* ---------------- gráficos ---------------- */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card className="shadow-xs">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <Layers className="w-4 h-4 text-[#0B6E99]" />
              Físico × Trânsito × Carteira × Real por depósito
            </CardTitle>
            <CardDescription className="text-xs">
              Comparação entre depósitos — Cotia contra Itajaí, não o total.
            </CardDescription>
          </CardHeader>
          <CardContent className="h-[280px]">
            {loadingDash ? (
              <Skeleton />
            ) : dadosComparativo.length === 0 ? (
              <Vazio />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={dadosComparativo} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                  <XAxis dataKey="deposito" tick={{ fontSize: 10 }} interval={0} />
                  <YAxis tick={{ fontSize: 10 }} />
                  <ReTooltip formatter={(v: number) => formatNumber(v)} />
                  <Legend wrapperStyle={{ fontSize: 10 }} />
                  <Bar dataKey="Em Estoque" fill={ROLAND_BLUE} />
                  <Bar dataKey="Estoque em Trânsito" fill={AMBER_ACCENT} />
                  <Bar dataKey="Pedidos em Aberto" fill={SLATE_MUTED} />
                  <Bar dataKey="Estoque Real" fill={EMERALD_OK} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card className="shadow-xs">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-[#0B6E99]" />
              Vendas por mês
            </CardTitle>
            <CardDescription className="text-xs">
              Série da base de vendas (últimos 12 meses). Não confundir com a Última Venda do item.
            </CardDescription>
          </CardHeader>
          <CardContent className="h-[280px]">
            {loadingVendas ? (
              <Skeleton />
            ) : dadosVendas.length === 0 ? (
              <Vazio />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={dadosVendas} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                  <XAxis dataKey="mes" tick={{ fontSize: 10 }} />
                  <YAxis tick={{ fontSize: 10 }} tickFormatter={(v) => formatNumber(v / 1000)} />
                  <ReTooltip formatter={(v: number) => formatCurrency(v)} />
                  <Line
                    type="monotone"
                    dataKey="Total"
                    stroke={ROLAND_BLUE}
                    strokeWidth={2}
                    dot={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>

      {/* ---------------- alertas ---------------- */}
      {dash && dash.negativos.length > 0 && (
        <Card className="shadow-xs border-red-200">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2 text-red-700">
              <AlertTriangle className="w-4 h-4" />
              Estoque real negativo ({dash.negativos.length})
            </CardTitle>
            <CardDescription className="text-xs">
              Itens cuja coluna Estoque Real é negativa em algum depósito — normalmente pedido
              confirmado sem saldo físico correspondente.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="max-h-[160px] overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-red-50">
                  <tr className="text-red-800">
                    <th className="text-left p-1.5 font-semibold">Item</th>
                    <th className="text-left p-1.5 font-semibold">Descrição</th>
                    <th className="text-left p-1.5 font-semibold">Depósito</th>
                    <th className="text-right p-1.5 font-semibold">Estoque Real</th>
                  </tr>
                </thead>
                <tbody>
                  {dash.negativos.slice(0, 40).map((n, i) => (
                    <tr
                      key={n.codigo_item + '-' + n.deposito + '-' + i}
                      className="border-t border-red-100"
                    >
                      <td className="p-1.5 font-mono">{n.codigo_item}</td>
                      <td className="p-1.5 truncate max-w-[280px]">{n.descricao_item}</td>
                      <td className="p-1.5">{n.nome || 'Depósito ' + n.deposito}</td>
                      <td className="p-1.5 text-right font-semibold text-red-600">
                        {formatNumber(n.real)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ---------------- matriz / relatório ---------------- */}
      {aba === 'matriz' && (
        <Card className="shadow-xs">
          <CardHeader className="pb-2 flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle className="text-sm">Posição por item</CardTitle>
              <CardDescription className="text-xs">
                Uma linha por item, com os indicadores abertos por depósito e o Total ao final.
                {matriz && ` ${formatNumber(matriz.totalItens)} itens no recorte.`}
              </CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant={detalhar ? 'default' : 'outline'}
                className="h-7 text-[11px]"
                onClick={() => setDetalhar((d) => !d)}
              >
                {detalhar ? 'Resumir' : 'Detalhar trânsito e carteira'}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-100 text-slate-600">
                    <th
                      className="text-left p-2 font-semibold sticky left-0 bg-slate-100 z-10 cursor-pointer whitespace-nowrap"
                      onClick={() => ordenar('codigo_item')}
                    >
                      <span className="inline-flex items-center gap-1">
                        Item <IconeOrdem campo="codigo_item" />
                      </span>
                    </th>
                    <th
                      className="text-left p-2 font-semibold cursor-pointer min-w-[220px]"
                      onClick={() => ordenar('descricao_item')}
                    >
                      <span className="inline-flex items-center gap-1">
                        Descrição <IconeOrdem campo="descricao_item" />
                      </span>
                    </th>
                    <th className="text-left p-2 font-semibold">Indicador</th>
                    {depositosVisiveis.map((d) => (
                      <th
                        key={d.codigo}
                        className="text-right p-2 font-semibold whitespace-nowrap"
                        title={d.nomeCadastrado === false ? 'Depósito sem nome cadastrado' : d.nome}
                      >
                        {d.rotulo}
                      </th>
                    ))}
                    <th
                      className="text-right p-2 font-bold text-[#0B6E99] cursor-pointer whitespace-nowrap bg-blue-50"
                      title="Soma dos depósitos exibidos"
                      onClick={() => ordenar('total_em_estoque')}
                    >
                      <span className="inline-flex items-center gap-1">
                        Total <IconeOrdem campo="total_em_estoque" />
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {loadingMatriz ? (
                    <tr>
                      <td
                        colSpan={5 + depositosVisiveis.length}
                        className="p-8 text-center text-slate-400"
                      >
                        <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2" />
                        Carregando posição de estoque…
                      </td>
                    </tr>
                  ) : !matriz || matriz.itens.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5 + depositosVisiveis.length}
                        className="p-8 text-center text-slate-400"
                      >
                        <div>Nenhum item encontrado com os filtros atuais.</div>
                        {situacao !== '' && (
                          <div className="text-[11px] mt-1">
                            O filtro de <strong>Situação</strong> está ativo — escolha{' '}
                            <strong>Todos</strong> para ampliar a lista.
                          </div>
                        )}
                      </td>
                    </tr>
                  ) : (
                    matriz.itens.map((item, idx) => (
                      <LinhaItem
                        key={item.codigo_item}
                        item={item}
                        depositos={depositosVisiveis}
                        indicadores={indicadoresVisiveis}
                        zebra={idx % 2 === 1}
                      />
                    ))
                  )}
                </tbody>
                {matriz && matriz.itens.length > 0 && (
                  <tfoot>
                    <tr className="bg-slate-100 font-bold text-slate-700">
                      <td className="p-2 sticky left-0 bg-slate-100" colSpan={3}>
                        TOTAL DO RECORTE
                      </td>
                      {depositosVisiveis.map((d) => {
                        const dep = dash?.porDeposito.find((x) => x.deposito === d.codigo)
                        return (
                          <td key={d.codigo} className="p-2 text-right text-[11px]">
                            <div>{dep ? formatNumber(dep.em_estoque) : '—'}</div>
                            {detalhar && (
                              <div className="text-[10px] font-normal text-slate-500">
                                {dep ? formatNumber(dep.transito) : '—'} /{' '}
                                {dep ? formatNumber(dep.aberto) : '—'}
                              </div>
                            )}
                            <div className="text-[10px] font-normal text-emerald-700">
                              {dep ? formatNumber(dep.real) : '—'}
                            </div>
                          </td>
                        )
                      })}
                      <td className="p-2 text-right bg-blue-50">
                        {formatNumber(matriz.totais.em_estoque)}
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>

            {/* paginação */}
            {matriz && matriz.totalPaginas > 1 && (
              <div className="flex items-center justify-between p-2 border-t border-slate-200 text-xs">
                <div className="flex items-center gap-2 text-slate-500">
                  <span>
                    Página {matriz.pagina} de {matriz.totalPaginas}
                  </span>
                  <select
                    value={porPagina}
                    onChange={(e) => {
                      setPorPagina(Number(e.target.value))
                      setPagina(1)
                    }}
                    className="h-7 px-1 border border-slate-300 rounded text-xs"
                  >
                    {[25, 50, 100, 200].map((n) => (
                      <option key={n} value={n}>
                        {n} por página
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2"
                    disabled={matriz.pagina <= 1}
                    onClick={() => setPagina((p) => Math.max(1, p - 1))}
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2"
                    disabled={matriz.pagina >= matriz.totalPaginas}
                    onClick={() => setPagina((p) => Math.min(matriz.totalPaginas, p + 1))}
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* ---------------- relatório: maior valor imobilizado ---------------- */}
      <Card className="shadow-xs">
        <CardHeader className="pb-2 flex-row items-start justify-between space-y-0 gap-3">
          <div>
            <CardTitle className="text-sm flex items-center gap-2">
              <Wallet className="w-4 h-4 text-[#0B6E99]" />
              Maior valor imobilizado (custo × quantidade)
            </CardTitle>
            <CardDescription className="text-xs">
              Onde está concentrado o dinheiro parado. Clique em qualquer coluna para classificar.
              {valorTotal > 0 && ` ${formatNumber(valorTotal)} itens no recorte.`}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <select
              value={valorTopN}
              onChange={(e) => setValorTopN(Number(e.target.value) as 20 | 50 | 100 | 0)}
              className="h-7 px-1 border border-slate-300 rounded text-xs bg-white"
              title="Quantidade de linhas exibidas (a exportação leva o recorte inteiro)"
            >
              <option value={20}>20 linhas</option>
              <option value={50}>50 linhas</option>
              <option value={100}>100 linhas</option>
              <option value={0}>Todas</option>
            </select>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs gap-1.5"
              onClick={exportarValor}
              disabled={loadingValor || exportando || valorTotal === 0}
            >
              {exportando ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              {exportando ? 'Exportando…' : 'Exportar CSV'}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-slate-500 bg-slate-100">
                <tr>
                  <th
                    className="text-left p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('codigo_item')}
                    title="Classificar por código"
                  >
                    <span className="inline-flex items-center gap-1">
                      Item <IconeOrdemValor campo="codigo_item" />
                    </span>
                  </th>
                  <th
                    className="text-left p-2 font-semibold cursor-pointer min-w-[240px] select-none"
                    onClick={() => ordenarValor('descricao_item')}
                    title="Classificar por descrição"
                  >
                    <span className="inline-flex items-center gap-1">
                      Descrição <IconeOrdemValor campo="descricao_item" />
                    </span>
                  </th>
                  <th
                    className="text-left p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('nome_grupo')}
                    title="Classificar por grupo"
                  >
                    <span className="inline-flex items-center gap-1">
                      Grupo <IconeOrdemValor campo="nome_grupo" />
                    </span>
                  </th>
                  <th
                    className="text-left p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('nome_subgrupo')}
                    title="Classificar por subgrupo"
                  >
                    <span className="inline-flex items-center gap-1">
                      Subgrupo <IconeOrdemValor campo="nome_subgrupo" />
                    </span>
                  </th>
                  <th
                    className="text-right p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('custo_item')}
                    title="Classificar por custo unitário"
                  >
                    <span className="inline-flex items-center gap-1 justify-end">
                      Custo Unit. <IconeOrdemValor campo="custo_item" />
                    </span>
                  </th>
                  <th
                    className="text-right p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('qtd')}
                    title="Classificar por quantidade em estoque"
                  >
                    <span className="inline-flex items-center gap-1 justify-end">
                      Qtd <IconeOrdemValor campo="qtd" />
                    </span>
                  </th>
                  <th
                    className="text-right p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('transito')}
                    title="Classificar por estoque em trânsito"
                  >
                    <span className="inline-flex items-center gap-1 justify-end">
                      Trânsito <IconeOrdemValor campo="transito" />
                    </span>
                  </th>
                  <th
                    className="text-right p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('aberto')}
                    title="Classificar por pedidos em aberto"
                  >
                    <span className="inline-flex items-center gap-1 justify-end">
                      Pedidos <IconeOrdemValor campo="aberto" />
                    </span>
                  </th>
                  <th
                    className="text-right p-2 font-semibold cursor-pointer whitespace-nowrap select-none"
                    onClick={() => ordenarValor('real')}
                    title="Classificar por estoque real"
                  >
                    <span className="inline-flex items-center gap-1 justify-end">
                      Estoque Real <IconeOrdemValor campo="real" />
                    </span>
                  </th>
                  <th
                    className="text-right p-2 font-bold text-[#0B6E99] cursor-pointer whitespace-nowrap select-none bg-blue-50"
                    onClick={() => ordenarValor('valor')}
                    title="Classificar por valor imobilizado"
                  >
                    <span className="inline-flex items-center gap-1 justify-end">
                      Valor (custo) <IconeOrdemValor campo="valor" />
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {loadingValor ? (
                  <tr>
                    <td colSpan={10} className="p-8 text-center text-slate-400">
                      <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2" />
                      Carregando o relatório…
                    </td>
                  </tr>
                ) : valorExibido.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="p-8 text-center text-slate-400">
                      Nenhum item com valor de estoque no recorte atual.
                    </td>
                  </tr>
                ) : (
                  valorExibido.map((t) => (
                    <tr key={t.codigo_item} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="p-1.5 font-mono whitespace-nowrap">{t.codigo_item}</td>
                      <td className="p-1.5">
                        <div className="truncate max-w-[340px]" title={t.descricao_item}>
                          {t.descricao_item}
                        </div>
                      </td>
                      <td className="p-1.5">
                        <Badge variant="outline" className="text-[10px] whitespace-nowrap">
                          {t.nome_grupo || '—'}
                        </Badge>
                      </td>
                      <td className="p-1.5 text-[11px] text-slate-500 whitespace-nowrap">
                        {t.nome_subgrupo || '—'}
                      </td>
                      <td className="p-1.5 text-right tabular-nums whitespace-nowrap">
                        {formatCurrency(t.custo_item)}
                      </td>
                      <td className="p-1.5 text-right tabular-nums">{formatNumber(t.qtd)}</td>
                      <td className="p-1.5 text-right tabular-nums text-amber-700">
                        {formatNumber(t.transito)}
                      </td>
                      <td className="p-1.5 text-right tabular-nums text-slate-600">
                        {formatNumber(t.aberto)}
                      </td>
                      <td
                        className={cn(
                          'p-1.5 text-right tabular-nums',
                          t.real < 0 && 'text-red-600 font-semibold',
                        )}
                      >
                        {formatNumber(t.real)}
                      </td>
                      <td className="p-1.5 text-right font-semibold tabular-nums bg-blue-50/40">
                        {formatCurrency(t.valor)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {!loadingValor && valorExibido.length > 0 && (
                <tfoot>
                  <tr className="bg-slate-100 font-bold text-slate-700">
                    <td className="p-2" colSpan={4}>
                      TOTAL DO RECORTE{' '}
                      <span className="font-normal text-slate-500">
                        ({valorExibido.length} de {valorTotal} itens exibidos)
                      </span>
                    </td>
                    <td className="p-2 text-right">—</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(totaisValor.qtd)}</td>
                    {/* Trânsito, Pedidos e Estoque Real por depósito já aparecem
                        na matriz acima; repetir aqui somaria recortes diferentes. */}
                    <td className="p-2 text-right">—</td>
                    <td className="p-2 text-right">—</td>
                    <td className="p-2 text-right">—</td>
                    <td className="p-2 text-right tabular-nums bg-blue-50">
                      {formatCurrency(totaisValor.valor)}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

/* ---------------------------- subcomponentes ---------------------------- */

function KpiSimples({
  titulo,
  valor,
  icone,
  cor,
  ajuda,
  loading,
}: {
  titulo: string
  valor: string
  icone: React.ReactNode
  cor: string
  ajuda?: string
  loading?: boolean
}) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-3 shadow-xs">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
        <span style={{ color: cor }}>{icone}</span>
        <span className="truncate">{titulo}</span>
      </div>
      <div className="mt-1 text-lg font-bold text-slate-900 tabular-nums">
        {loading ? <span className="text-slate-300">—</span> : valor}
      </div>
      {ajuda && <div className="text-[10px] text-slate-400 truncate">{ajuda}</div>}
    </div>
  )
}

function LinhaItem({
  item,
  depositos,
  indicadores,
  zebra,
}: {
  item: EstoqueRealItem
  depositos: DepositoInfo[]
  indicadores: ReadonlyArray<(typeof INDICADORES)[number]>
  zebra: boolean
}) {
  const totalPorIndicador: Record<ChaveIndicador, number> = {
    em_estoque: item.total_em_estoque,
    transito: item.total_transito,
    aberto: item.total_aberto,
    real: item.total_real,
  }

  return (
    <>
      {indicadores.map((ind, i) => (
        <tr
          key={item.codigo_item + '-' + ind.chave}
          className={cn(
            'border-t border-slate-100 text-[11px]',
            zebra ? 'bg-slate-50/60' : 'bg-white',
            i === 0 && 'border-t-slate-300',
          )}
        >
          {i === 0 && (
            <td
              className={cn(
                'p-2 font-mono font-semibold sticky left-0 z-10 whitespace-nowrap',
                zebra ? 'bg-slate-50' : 'bg-white',
              )}
              rowSpan={indicadores.length}
            >
              <div>{item.codigo_item}</div>
              {item.ultima_venda && (
                <div className="text-[9px] font-normal text-slate-400">
                  últ. venda {formatDate(item.ultima_venda)}
                </div>
              )}
            </td>
          )}
          {i === 0 && (
            <td
              className={cn('p-2', zebra ? 'bg-slate-50' : 'bg-white')}
              rowSpan={indicadores.length}
            >
              <div className="truncate max-w-[340px]" title={item.descricao_item}>
                {item.descricao_item}
              </div>
              <div className="text-[9px] text-slate-400">
                {item.nome_grupo}
                {item.nome_subgrupo ? ' · ' + item.nome_subgrupo : ''}
              </div>
            </td>
          )}
          <td className="p-2 whitespace-nowrap">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: ind.cor }} />
              {ind.rotulo}
            </span>
          </td>
          {depositos.map((d) => {
            const v = item.por_deposito[d.codigo]
            // Chave ausente = item sem linha no depósito -> "—" (não é zero).
            const valor = v ? v[ind.chave] : undefined
            const negativo = typeof valor === 'number' && valor < 0
            return (
              <td
                key={d.codigo}
                className={cn(
                  'p-2 text-right tabular-nums',
                  negativo && 'text-red-600 font-semibold',
                  valor === undefined && 'text-slate-300',
                )}
                title={valor === undefined ? 'Item sem linha neste depósito' : undefined}
              >
                {valorCelula(valor)}
              </td>
            )
          })}
          <td
            className={cn(
              'p-2 text-right font-semibold tabular-nums bg-blue-50/60',
              totalPorIndicador[ind.chave] < 0 && 'text-red-600',
            )}
          >
            {formatNumber(totalPorIndicador[ind.chave])}
          </td>
        </tr>
      ))}
    </>
  )
}

function Skeleton() {
  return (
    <div className="h-full flex items-center justify-center text-slate-300">
      <RefreshCw className="w-5 h-5 animate-spin" />
    </div>
  )
}

function Vazio() {
  return (
    <div className="h-full flex items-center justify-center text-xs text-slate-400">
      Sem dados para o recorte selecionado.
    </div>
  )
}
