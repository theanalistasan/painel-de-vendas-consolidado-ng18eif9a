import { useCallback, useEffect, useState } from 'react'
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Eye,
  History,
  Send,
  TriangleAlert,
  Users,
} from 'lucide-react'
import { CabecalhoOrdenavel } from '@/components/CabecalhoOrdenavel'
import { FilaPendenciasBarraBusca } from '@/components/FilaPendenciasBarraBusca'
import type { ColunaOrdenavel, DirecaoOrdem } from '@/services/filaPendencias'
import { useToast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Progress } from '@/components/ui/progress'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ComparacaoDrawer } from '@/components/ComparacaoPendenciaDrawer'
import { cn } from '@/lib/utils'
import {
  AREAS,
  DATA_MEDICAO_PENDENCIAS,
  type FiltroContato,
  fetchPendencias,
  formatarCnpj,
  formatarDataPendencia,
  MEDICAO_POR_AREA,
  mascararCelular,
  mascararEmail,
  type AreaFila,
  type CanalDisparo,
  type OrdenacaoPendencias,
  type PendenciasResult,
  type RegistroPendencia,
} from '@/services/filaPendencias'
import { dispararPendencia, dispararPendenciasEmMassa } from '@/services/filaPendencias'

const AVISO_DISPARO =
  'Nesta rodada o disparo só REGISTRA a intenção (tentativas, última solicitação, status e canal). O envio real por e-mail/WhatsApp é integração de um ciclo posterior.'

const FILTROS_STATUS = [
  { id: 'todos', label: 'Todos os status' },
  { id: 'pendente', label: 'Pendente' },
  { id: 'solicitado', label: 'Solicitado' },
  { id: 'atualizado', label: 'Atualizado' },
] as const

const FILTROS_CANAL = [
  { id: 'todos', label: 'Todos os canais' },
  { id: 'email', label: 'E-mail' },
  { id: 'whatsapp', label: 'WhatsApp' },
] as const

const FILTROS_CONTATO = [
  { id: 'todos', label: 'Contato: todos' },
  { id: 'diferente', label: 'Telefone diferente da Receita' },
  { id: 'igual', label: 'Telefone igual à Receita' },
  { id: 'sem_receita', label: 'Receita sem telefone' },
] as const

const FILTROS_ORDENACAO = [
  { id: 'recentes', label: 'Mais recentes' },
  { id: 'divergencias', label: 'Mais divergências' },
] as const

const PER_PAGE = 50

interface CartaoDef {
  chave: string
  label: string
  valor: number | string
  destaque?: boolean
}

const CartaoResumo: React.FC<{ def: CartaoDef }> = ({ def }) => (
  <div
    className={cn(
      'rounded-xl border px-3.5 py-3',
      def.destaque ? 'border-[#0B6E99]/30 bg-[#0B6E99]/5' : 'border-slate-100 bg-slate-50/60',
    )}
  >
    <p className="text-[10px] uppercase tracking-wide text-slate-400 font-bold truncate">
      {def.label}
    </p>
    <p className="text-lg font-extrabold text-[#0B6E99]">{def.valor}</p>
  </div>
)

const badgeStatus = (s: string) => {
  if (s === 'solicitado') return <Badge className="bg-[#0B6E99]">solicitado</Badge>
  if (s === 'atualizado') return <Badge className="bg-emerald-600">atualizado</Badge>
  return <Badge variant="outline">pendente</Badge>
}

const CanalChip: React.FC<{ canal: string }> = ({ canal }) => {
  if (!canal) return <span className="text-xs text-slate-400">—</span>
  return (
    <Badge variant="outline" className="text-[10px] font-bold gap-1">
      {canal === 'email' ? 'E-mail' : canal === 'whatsapp' ? 'WhatsApp' : canal}
    </Badge>
  )
}

export default function FilaPendencias() {
  const { toast } = useToast()
  const [areaAtiva, setAreaAtiva] = useState<AreaFila>('ATA')
  const [resultado, setResultado] = useState<PendenciasResult>({
    registros: [],
    contadores: { porArea: {}, porStatus: {}, porCanal: {}, porStatusPorArea: {} },
    total: 0,
    page: 1,
    perPage: PER_PAGE,
  })
  const [carregando, setCarregando] = useState(true)
  const [page, setPage] = useState(1)
  const [statusFiltro, setStatusFiltro] = useState<string>('todos')
  const [canalFiltro, setCanalFiltro] = useState<string>('todos')
  const [contatoFiltro, setContatoFiltro] = useState<string>('todos')
  // Seletor "Mais recentes / Mais divergências" (server-side).
  const [ordenacao, setOrdenacao] = useState<OrdenacaoPendencias>('recentes')
  // Ordenação por cabeçalho (server-side): '' = padrão (Mais recentes).
  const [colunaOrden, setColunaOrden] = useState<ColunaOrdenavel | ''>('')
  const [direcaoOrden, setDirecaoOrden] = useState<DirecaoOrdem>('asc')
  // Busca (CNPJ com/sem pontuação ou CardCode) — aplicada NO SERVIDOR (q).
  const [busca, setBusca] = useState('')
  const [comparacaoAberta, setComparacaoAberta] = useState<RegistroPendencia | null>(null)
  const [selecionados, setSelecionados] = useState<Set<string>>(new Set())
  const [disparoAberto, setDisparoAberto] = useState<RegistroPendencia | null>(null)
  const [historicoAberto, setHistoricoAberto] = useState<RegistroPendencia | null>(null)
  const [massaAberta, setMassaAberta] = useState(false)
  const [canalMassa, setCanalMassa] = useState<CanalDisparo>('email')
  const [progresso, setProgresso] = useState<{ atual: number; total: number } | null>(null)
  const [processando, setProcessando] = useState(false)

  // Descrição da área ativa (precedência ATA > REVENDA > FINANCEIRO/outros).
  const DESCRICAO_AREA: Record<AreaFila, string> = {
    ATA: 'Clientes de ATA (lojas próprias / B2B direto).',
    REVENDA: 'Clientes de revendas autorizadas Roland DG.',
    FINANCEIRO: 'Demais áreas (FINANCEIRO e não classificadas).',
  }
  const areaDef = { id: areaAtiva, label: areaAtiva, descricao: DESCRICAO_AREA[areaAtiva] }

  const carregar = useCallback(async () => {
    setCarregando(true)
    try {
      const res = await fetchPendencias({
        page,
        perPage: PER_PAGE,
        area: areaAtiva,
        status: statusFiltro !== 'todos' ? statusFiltro : '',
        canal: canalFiltro !== 'todos' ? canalFiltro : '',
        contato: (contatoFiltro !== 'todos' ? contatoFiltro : '') as FiltroContato,
        ordenacao,
        q: busca.trim(),
        ordenar_por: colunaOrden,
        ordem: colunaOrden ? direcaoOrden : 'asc',
      })
      setResultado(res)
    } catch (err) {
      console.error('[fila-pendencias] erro ao carregar:', err)
      toast({
        title: 'Erro ao carregar a fila de pendências',
        description: err instanceof Error ? err.message : 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setCarregando(false)
    }
  }, [
    page,
    areaAtiva,
    statusFiltro,
    canalFiltro,
    contatoFiltro,
    busca,
    ordenacao,
    colunaOrden,
    direcaoOrden,
    toast,
  ])

  useEffect(() => {
    carregar()
  }, [carregar])

  // Troca de aba/filtro volta para a página 1.
  useEffect(() => {
    setPage(1)
  }, [
    areaAtiva,
    statusFiltro,
    canalFiltro,
    contatoFiltro,
    busca,
    ordenacao,
    colunaOrden,
    direcaoOrden,
  ])

  // Cabeçalho clicável: 1º clique asc, 2º inverte (desc), 3º volta ao padrão.
  const alternarOrdenacaoColuna = (coluna: ColunaOrdenavel) => {
    if (colunaOrden !== coluna) {
      setColunaOrden(coluna)
      setDirecaoOrden('asc')
    } else if (direcaoOrden === 'asc') {
      setDirecaoOrden('desc')
    } else {
      setColunaOrden('')
      setDirecaoOrden('asc')
    }
  }

  const registros = resultado.registros
  const total = resultado.total || 0
  const totalPaginas = Math.max(1, Math.ceil(total / (resultado.perPage || PER_PAGE)))

  const todosVisiveisMarcados =
    registros.length > 0 && registros.every((r) => selecionados.has(r.id))

  const toggleTodos = () => {
    setSelecionados((prev) => {
      const next = new Set(prev)
      if (todosVisiveisMarcados) {
        registros.forEach((r) => next.delete(r.id))
      } else {
        registros.forEach((r) => next.add(r.id))
      }
      return next
    })
  }

  const toggleUm = (id: string) => {
    setSelecionados((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const confirmarDisparoUnico = async (canal: CanalDisparo) => {
    if (!disparoAberto) return
    setProcessando(true)
    try {
      await dispararPendencia(disparoAberto.card_code, canal)
      toast({
        title: 'Solicitação registrada',
        description: 'Intenção registrada no painel — sem envio real nesta rodada.',
      })
      setDisparoAberto(null)
      await carregar()
    } catch (err) {
      toast({
        title: 'Erro ao registrar o disparo',
        description: err instanceof Error ? err.message : 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setProcessando(false)
    }
  }

  const confirmarDisparoMassa = async () => {
    const alvos = Array.from(selecionados)
    if (alvos.length === 0) return
    setProcessando(true)
    setProgresso({ atual: 0, total: alvos.length })
    try {
      // Disparo 1 a 1 (barra de progresso real), cada um é um POST pequeno.
      let ok = 0
      let falhou = 0
      for (let i = 0; i < alvos.length; i++) {
        try {
          await dispararPendencia(alvos[i], canalMassa)
          ok++
        } catch {
          falhou++
        }
        setProgresso({ atual: i + 1, total: alvos.length })
      }
      toast({
        title: 'Disparo em massa concluído',
        description: ok + ' registro(s), ' + falhou + ' falha(s) — sem envio real nesta rodada.',
      })
      setMassaAberta(false)
      setSelecionados(new Set())
      await carregar()
    } finally {
      setProcessando(false)
      setProgresso(null)
    }
  }

  // Cartões: medição fixa (Silvio 18/12) + contadores DA COLEÇÃO da aba ativa
  // (porStatusPorArea — GROUP BY no servidor, sem carregar 13 mil linhas).
  const contadoresContato = resultado.contadores.porContato
  const contadoresArea = resultado.contadores.porStatusPorArea?.[areaAtiva] || {}
  const cartoes: CartaoDef[] = [
    { chave: 'total', label: 'Total na área (medição)', valor: MEDICAO_POR_AREA[areaAtiva] },
    {
      chave: 'pendentes',
      label: 'Pendentes (coleção)',
      valor: contadoresArea['pendente'] ?? 0,
    },
    {
      chave: 'solicitados',
      label: 'Solicitados (coleção)',
      valor: contadoresArea['solicitado'] ?? 0,
    },
    {
      chave: 'atualizados',
      label: 'Atualizados (coleção)',
      valor: contadoresArea['atualizado'] ?? 0,
    },
  ]

  return (
    <div className="space-y-6 w-full min-w-0 overflow-x-hidden">
      {/* Cabeçalho */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <Users className="w-5 h-5 text-[#0B6E99]" aria-hidden="true" />
          <h2 className="text-lg font-extrabold text-slate-900 tracking-tight">
            Meu Cadastro Roland — Fila de Pendências
          </h2>
          <Badge
            variant="outline"
            className="text-[11px] font-bold bg-slate-50 text-slate-600 border-slate-200 gap-1.5"
          >
            <CalendarDays className="w-3.5 h-3.5" aria-hidden="true" />
            Medição de {DATA_MEDICAO_PENDENCIAS}
          </Badge>
        </div>
        <p className="text-sm text-slate-500 max-w-3xl">
          Clientes que precisam atualizar o cadastro, por área. A lista abaixo vem da coleção
          pendencia_cadastro (carregada do SAP), paginada no servidor; os cartões Pendentes /
          Solicitados / Atualizados contam a coleção da área ativa.
        </p>
      </div>

      {/* Aviso: disparo = intenção, sem envio real */}
      <div
        role="note"
        className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3"
      >
        <TriangleAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
        <p className="text-xs text-amber-800">{AVISO_DISPARO}</p>
      </div>

      {/* Abas de área (precedência ATA > REVENDA > FINANCEIRO) */}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Área da fila">
        {AREAS.map((a) => (
          <button
            key={a}
            type="button"
            role="tab"
            aria-selected={areaAtiva === a}
            onClick={() => {
              setAreaAtiva(a)
              setSelecionados(new Set())
            }}
            className={cn(
              'rounded-full px-4 py-1.5 text-xs font-bold border transition-colors',
              areaAtiva === a
                ? 'bg-[#0B6E99] text-white border-[#0B6E99]'
                : 'bg-white text-slate-600 border-slate-200 hover:border-[#0B6E99]/40 hover:text-[#0B6E99]',
            )}
          >
            {a}
          </button>
        ))}
      </div>
      <p className="text-xs text-slate-500 -mt-4">{areaDef.descricao}</p>

      {/* Cartões de resumo */}
      <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-4 gap-3">
        {cartoes.map((c) => (
          <CartaoResumo key={c.chave} def={c} />
        ))}
      </div>

      {/* Tabela */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm font-extrabold text-slate-900 tracking-tight">
                Pendências por cliente
              </CardTitle>
              <CardDescription className="text-xs text-slate-500">
                {total} registro(s) na área {areaDef?.label || areaAtiva} — página {page} de{' '}
                {totalPaginas}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <FilaPendenciasBarraBusca valor={busca} onChange={setBusca} />
              <Select value={statusFiltro} onValueChange={setStatusFiltro}>
                <SelectTrigger className="w-[170px] h-8 text-xs" aria-label="Filtrar por status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FILTROS_STATUS.map((f) => (
                    <SelectItem key={f.id} value={f.id}>
                      {f.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={canalFiltro} onValueChange={setCanalFiltro}>
                <SelectTrigger className="w-[160px] h-8 text-xs" aria-label="Filtrar por canal">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FILTROS_CANAL.map((f) => (
                    <SelectItem key={f.id} value={f.id}>
                      {f.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={contatoFiltro} onValueChange={setContatoFiltro}>
                <SelectTrigger
                  className="w-[230px] h-8 text-xs"
                  aria-label="Filtrar por contato (telefone SAP x Receita)"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FILTROS_CONTATO.map((f) => (
                    <SelectItem key={f.id} value={f.id}>
                      {f.id === 'diferente' && contadoresContato
                        ? f.label + ' (' + contadoresContato.telefoneDiferente + ')'
                        : f.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={ordenacao}
                onValueChange={(v) => setOrdenacao(v as OrdenacaoPendencias)}
              >
                <SelectTrigger className="w-[170px] h-8 text-xs" aria-label="Ordenar a lista">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FILTROS_ORDENACAO.map((f) => (
                    <SelectItem key={f.id} value={f.id}>
                      {f.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          {/* Barra de ações: selecionar todos + disparar em massa */}
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-600">
              <Checkbox
                checked={todosVisiveisMarcados}
                onCheckedChange={toggleTodos}
                aria-label="Selecionar todos os registros visíveis"
              />
              Selecionar todos ({registros.length} desta página)
            </label>
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">{selecionados.size} selecionado(s)</span>
              <Button
                size="sm"
                className="h-8 text-xs"
                disabled={selecionados.size === 0 || processando}
                onClick={() => setMassaAberta(true)}
              >
                <Send className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
                Disparar em massa
              </Button>
            </div>
          </div>

          {carregando ? (
            <div className="py-12 text-center text-sm text-slate-500">Carregando…</div>
          ) : registros.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-sm font-semibold text-slate-700">
                Nenhuma pendência registrada para esta área
              </p>
              <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                A coleção pendencia_cadastro está vazia: os registros aparecem aqui quando os lotes
                do SAP são importados (rota /fila-pendencias/import).
              </p>
            </div>
          ) : (
            <div className="border border-slate-100 rounded-lg overflow-auto max-h-[62vh]">
              <Table>
                <TableHeader className="sticky top-0 bg-white z-10">
                  <TableRow>
                    <TableHead className="w-10" aria-label="Ver comparação">
                      <Eye className="w-3.5 h-3.5 text-slate-400 mx-auto" aria-hidden="true" />
                    </TableHead>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={todosVisiveisMarcados}
                        onCheckedChange={toggleTodos}
                        aria-label="Selecionar todos os registros visíveis"
                      />
                    </TableHead>
                    <CabecalhoOrdenavel
                      coluna="card_code"
                      label="CardCode"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <CabecalhoOrdenavel
                      coluna="cnpj"
                      label="CNPJ"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <CabecalhoOrdenavel
                      coluna="cliente"
                      label="Cliente"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <CabecalhoOrdenavel
                      coluna="email"
                      label="E-mail"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <CabecalhoOrdenavel
                      coluna="celular"
                      label="Celular"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <CabecalhoOrdenavel
                      coluna="status"
                      label="Status"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <TableHead>Canal</TableHead>
                    <CabecalhoOrdenavel
                      coluna="tentativas"
                      label="Tentativas"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <CabecalhoOrdenavel
                      coluna="ultima_solicitacao"
                      label="Última solicitação"
                      colunaAtiva={colunaOrden}
                      direcao={direcaoOrden}
                      onOrdenar={alternarOrdenacaoColuna}
                    />
                    <TableHead className="text-right">Ações</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {registros.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="px-1">
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          aria-label={'Comparar cadastro de ' + (r.nome_cliente || r.card_code)}
                          title="Comparar cadastro (SAP x Receita)"
                          onClick={() => setComparacaoAberta(r)}
                        >
                          <Eye className="w-4 h-4 text-[#0B6E99]" aria-hidden="true" />
                        </Button>
                      </TableCell>
                      <TableCell>
                        <Checkbox
                          checked={selecionados.has(r.id)}
                          onCheckedChange={() => toggleUm(r.id)}
                          aria-label={'Selecionar ' + (r.nome_cliente || r.card_code)}
                        />
                      </TableCell>
                      <TableCell className="font-mono text-xs">{r.card_code}</TableCell>
                      <TableCell className="text-xs font-mono whitespace-nowrap">
                        {formatarCnpj(r.cnpj) || '—'}
                      </TableCell>
                      <TableCell className="text-xs max-w-[220px] truncate" title={r.nome_cliente}>
                        {r.nome_cliente || '—'}
                      </TableCell>
                      <TableCell className="text-xs">{mascararEmail(r.email) || '—'}</TableCell>
                      <TableCell className="text-xs">{mascararCelular(r.celular) || '—'}</TableCell>
                      <TableCell>{badgeStatus(r.status)}</TableCell>
                      <TableCell>
                        <CanalChip canal={r.canal} />
                      </TableCell>
                      <TableCell className="text-xs">{r.tentativas}</TableCell>
                      <TableCell className="text-xs whitespace-nowrap">
                        {formatarDataPendencia(r.ultima_solicitacao)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-[11px]"
                            onClick={() => setDisparoAberto(r)}
                          >
                            <Send className="w-3 h-3 mr-1" aria-hidden="true" />
                            Disparar solicitação
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 text-[11px]"
                            onClick={() => setHistoricoAberto(r)}
                          >
                            <History className="w-3 h-3 mr-1" aria-hidden="true" />
                            Ver histórico
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {/* Paginação server-side (13 mil linhas — nunca carrega tudo no cliente) */}
          <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
            <p className="text-xs text-slate-500">
              Página {page} de {totalPaginas} — {registros.length} linha(s) carregada(s)
              {total > 0 ? ' de ' + total + ' no filtro' : ''}
              {colunaOrden
                ? ' · ordenado por ' +
                  colunaOrden +
                  ' (' +
                  (direcaoOrden === 'asc' ? 'crescente' : 'decrescente') +
                  ')'
                : ''}
              {busca.trim() ? ' · busca: "' + busca.trim() + '"' : ''}
            </p>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                disabled={page <= 1 || carregando}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
                Anterior
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                disabled={page >= totalPaginas || carregando}
                onClick={() => setPage((p) => p + 1)}
              >
                Próxima
                <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Drawer: comparação SAP x Receita/Correios (olho) */}
      <ComparacaoDrawer
        open={!!comparacaoAberta}
        registro={comparacaoAberta}
        onClose={() => setComparacaoAberta(null)}
        onAprovado={() => {
          toast({
            title: 'Cadastro enviado ao SAP',
            description:
              'A gravação foi confirmada pela releitura do BusinessPartner e a fila foi atualizada.',
          })
          carregar()
        }}
      />

      {/* Diálogo: disparo único (escolhe e-mail ou WhatsApp) */}
      <Dialog open={!!disparoAberto} onOpenChange={(o) => !o && setDisparoAberto(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Disparar solicitação</DialogTitle>
            <DialogDescription>
              {disparoAberto?.nome_cliente || disparoAberto?.card_code} — escolha o canal.{' '}
              {AVISO_DISPARO}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 py-2">
            <Button
              disabled={processando || !disparoAberto?.email}
              onClick={() => confirmarDisparoUnico('email')}
            >
              <Send className="w-4 h-4 mr-2" aria-hidden="true" />
              Por e-mail {disparoAberto && !disparoAberto.email ? '(sem e-mail cadastrado)' : ''}
            </Button>
            <Button
              variant="outline"
              disabled={processando || !disparoAberto?.celular}
              onClick={() => confirmarDisparoUnico('whatsapp')}
            >
              Por WhatsApp{' '}
              {disparoAberto && !disparoAberto.celular ? '(sem celular cadastrado)' : ''}
            </Button>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDisparoAberto(null)}>
              Cancelar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Diálogo: histórico do registro */}
      <Dialog open={!!historicoAberto} onOpenChange={(o) => !o && setHistoricoAberto(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Histórico</DialogTitle>
            <DialogDescription>
              {historicoAberto?.nome_cliente || historicoAberto?.card_code}
            </DialogDescription>
          </DialogHeader>
          {historicoAberto && (
            <div className="text-xs space-y-1.5 py-2">
              <p>
                <span className="font-semibold text-slate-600">Área:</span>{' '}
                {historicoAberto.area || '—'}
              </p>
              <p>
                <span className="font-semibold text-slate-600">Tentativas:</span>{' '}
                {historicoAberto.tentativas}
              </p>
              <p>
                <span className="font-semibold text-slate-600">Última solicitação:</span>{' '}
                {formatarDataPendencia(historicoAberto.ultima_solicitacao)}
              </p>
              <p>
                <span className="font-semibold text-slate-600">Canal do último disparo:</span>{' '}
                {historicoAberto.canal
                  ? historicoAberto.canal === 'email'
                    ? 'E-mail'
                    : 'WhatsApp'
                  : '—'}
              </p>
              <p>
                <span className="font-semibold text-slate-600">Status:</span>{' '}
                {historicoAberto.status}
              </p>
              <p>
                <span className="font-semibold text-slate-600">Criado em:</span>{' '}
                {formatarDataPendencia(historicoAberto.criado_em)}
              </p>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setHistoricoAberto(null)}>
              Fechar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Diálogo: disparo em massa com barra de progresso */}
      <Dialog open={massaAberta} onOpenChange={(o) => !o && !processando && setMassaAberta(false)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Disparar em massa</DialogTitle>
            <DialogDescription>
              {selecionados.size} cliente(s) selecionado(s), disparo 1 a 1. {AVISO_DISPARO}
            </DialogDescription>
          </DialogHeader>
          <div className="py-2 space-y-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-600 w-14">Canal:</span>
              <Select value={canalMassa} onValueChange={(v) => setCanalMassa(v as CanalDisparo)}>
                <SelectTrigger
                  className="w-[180px] h-8 text-xs"
                  aria-label="Canal do disparo em massa"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="email">E-mail para todos</SelectItem>
                  <SelectItem value="whatsapp">WhatsApp para todos</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {progresso && (
              <div className="space-y-1">
                <Progress value={(progresso.atual / progresso.total) * 100} />
                <p className="text-[11px] text-slate-500">
                  {progresso.atual} de {progresso.total} processado(s)
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setMassaAberta(false)} disabled={processando}>
              Cancelar
            </Button>
            <Button
              onClick={confirmarDisparoMassa}
              disabled={processando || selecionados.size === 0}
            >
              {processando ? 'Processando…' : 'Disparar agora'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
