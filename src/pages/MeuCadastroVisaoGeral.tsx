import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  ClipboardCheck,
  Inbox,
  CalendarDays,
  CheckCircle2,
  Clock,
  Users,
  AlertTriangle,
  MapPin,
  Phone,
  Smartphone,
  Database,
  RefreshCw,
  Wand2,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useToast } from '@/hooks/use-toast'
import {
  fetchVisaoGeralIndicadores,
  type IndicadorCartao,
  type IndicadorEtapaCalculada,
} from '@/services/meuCadastro'
import { normalizarLoteEtapa, type NormalizarLoteEtapa } from '@/services/meuCadastroNormalizarLote'

/**
 * Meu Cadastro Roland — Visão geral.
 *
 * Exibe as 11 ETAPAS e os 5 CARTÕES calculados NO SERVIDOR por
 * GET /backend/v1/meu-cadastro/visao-geral/indicadores (hook
 * meu_cadastro_visao_geral.js). A tela consome a rota no carregamento e no
 * botão "Atualizar"; os valores fixos abaixo são só o RETRATO DA ÚLTIMA
 * MEDIÇÃO CONHECIDA (22/12/2026, base da fila JÁ FILTRADA — sem fornecedor
 * CardCode F e sem a PF C00140), usados enquanto a rota não respondeu ou
 * quando ela falha — nesse caso o erro aparece e os valores antigos ficam.
 */

type StatusEtapa = 'Concluída' | 'Pendente'

interface EtapaReal {
  numero: number
  nome: string
  status: StatusEtapa
  valorMedido: string
  detalhes: string[]
}

const DATA_MEDICAO = '22/12/2026'

/** Retrato da medição de 22/12/2026 (fila filtrada) — fallback até a rota responder. */
const ETAPAS_MEDICAO: EtapaReal[] = [
  {
    numero: 1,
    nome: 'Ignorar inativos e fornecedores',
    status: 'Concluída',
    valorMedido: '7.818 na fila',
    detalhes: ['ATA 64 · REVENDA 129 · FINANCEIRO 7.625', '7.818 clientes'],
  },
  {
    numero: 2,
    nome: 'Inativar CNPJ não ativo (sem valor aberto)',
    status: 'Concluída',
    valorMedido: '2.354 inativados de 2.357',
    detalhes: ['2 falhas (PymCode) e 128 excluídos por movimento'],
  },
  {
    numero: 3,
    nome: 'Normalizar cliente potencial (cLid)',
    status: 'Concluída',
    valorMedido: '2.131 cadastros normalizados',
    detalhes: ['848 convertidos para cLid (3.435 cLid ativos)'],
  },
  {
    numero: 4,
    nome: 'Normalizar cliente sem nota',
    status: 'Concluída',
    valorMedido: '2.131 cadastros normalizados',
    detalhes: ['CEP 1.096, CardName 889, logradouro 269, bairro 202'],
  },
  {
    numero: 5,
    nome: 'Normalizar com nota e semelhança >= 0,90',
    status: 'Pendente',
    valorMedido: '725 com divergência',
    detalhes: [
      '1.824 com nota e semelhança ≥ 0,90',
      '1.099 já normalizados · 643 com telefone diferente',
    ],
  },
  {
    numero: 6,
    nome: 'Sinalizar não normalizáveis com pedido aberto',
    status: 'Pendente',
    valorMedido: '90 sem retorno da Receita',
    detalhes: ['rf_situacao vazia'],
  },
  {
    numero: 7,
    nome: 'Sinalizar não normalizáveis / divergentes',
    status: 'Pendente',
    valorMedido: '4.782 com divergência',
    detalhes: ['n_divergencias >= 1'],
  },
  {
    numero: 8,
    nome: 'Normalizar endereço por CEP',
    status: 'Concluída',
    valorMedido: '4.501 endereços (17/12) + 2.047 (22/12)',
    detalhes: ['logradouro 1.860, bairro 223, CEP 155, número 25'],
  },
  {
    numero: 9,
    nome: 'Normalizar e-mail, telefone e celular',
    status: 'Concluída',
    valorMedido: '10.910 clientes',
    detalhes: ['telefone +DDD 9.786, celular +DDD 4.275'],
  },
  {
    numero: 10,
    nome: 'Sinalizar contato vazio ou não normalizável',
    status: 'Pendente',
    valorMedido: '6 sem contato algum',
    detalhes: ['48 sem e-mail e sem celular'],
  },
  {
    numero: 11,
    nome: 'Outros',
    status: 'Pendente',
    valorMedido: '3.036 sem divergência',
    detalhes: ['n_divergencias = 0'],
  },
]

/** Números de situação do topo — medição de 22/12/2026, fila filtrada (fallback). */
const SITUACAO_MEDICAO: {
  chave: string
  icone: React.ElementType
  label: string
  valor: string
}[] = [
  {
    chave: 'clientes_ativos',
    icone: Users,
    label: 'Clientes ativos',
    valor: '6.850 cCustomer + 3.435 cLid',
  },
  {
    chave: 'cnpj_irregular',
    icone: AlertTriangle,
    label: 'CNPJ irregular ativo',
    valor: '265',
  },
  {
    chave: 'endereco_cep',
    icone: MapPin,
    label: 'Endereço conferido por CEP',
    valor: '6.761',
  },
  { chave: 'telefone_ddd', icone: Phone, label: 'Telefone com DDD', valor: '7.494' },
  { chave: 'celular_ddd', icone: Smartphone, label: 'Celular com DDD', valor: '7.594' },
]

const ICONES: Record<string, React.ElementType> = {
  clientes_ativos: Users,
  cnpj_irregular: AlertTriangle,
  endereco_cep: MapPin,
  telefone_ddd: Phone,
  celular_ddd: Smartphone,
}

/** Formata ISO do cálculo para dd/mm/aaaa hh:mm (pt-BR, hora local). */
function formatarCalculadoEm(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    pad(d.getDate()) +
    '/' +
    pad(d.getMonth() + 1) +
    '/' +
    d.getFullYear() +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  )
}

const StatusBadge: React.FC<{ status: StatusEtapa }> = ({ status }) => {
  const concluida = status === 'Concluída'
  return (
    <Badge
      className={cn(
        'text-[10px] font-bold border gap-1',
        concluida
          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
          : 'bg-amber-50 text-amber-700 border-amber-200',
      )}
      variant="outline"
    >
      {concluida ? (
        <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
      ) : (
        <Clock className="w-3 h-3" aria-hidden="true" />
      )}
      {status}
    </Badge>
  )
}

/** Etapas que oferecem o botão "Normalizar" em lote (pedidos do usuário). */
const ETAPAS_COM_NORMALIZAR: NormalizarLoteEtapa[] = [7, 11]

/** Totais acumulados dos lotes de UMA etapa nesta sessão (soma dos cliques). */
interface AcumuladoLote {
  normalizados: number
  divergencias: number
  ddd: number
  sem_dados: number
  falhas: number
}

const ACUMULADO_VAZIO: AcumuladoLote = {
  normalizados: 0,
  divergencias: 0,
  ddd: 0,
  sem_dados: 0,
  falhas: 0,
}

interface EtapaLinhaProps {
  etapa: EtapaReal
  onNormalizar?: (etapa: number) => void
  /** Lote desta etapa em execução (spinner "Normalizando…"). */
  normalizando?: boolean
  /** Qualquer lote em execução (desabilita os botões das demais etapas). */
  desabilitado?: boolean
  /** Há lote anterior desta etapa com registros restantes — botão vira "Continuar lote". */
  temMais?: boolean
  restam?: number
  onContinuar?: (etapa: number) => void
}

const EtapaLinha: React.FC<EtapaLinhaProps> = ({
  etapa,
  onNormalizar,
  normalizando,
  desabilitado,
  temMais,
  restam,
  onContinuar,
}) => (
  <div className="flex flex-col gap-2 border-b border-slate-100 py-3 last:border-b-0 sm:flex-row sm:items-start sm:justify-between">
    <div className="min-w-0 flex-1 flex items-start gap-2.5">
      <span
        className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded-full bg-slate-100 text-[11px] font-extrabold text-slate-600"
        aria-hidden="true"
      >
        {etapa.numero}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-semibold text-slate-800">{etapa.nome}</p>
        {etapa.detalhes.length > 0 && (
          <p className="text-[11px] text-slate-500 mt-0.5">{etapa.detalhes.join(' · ')}</p>
        )}
      </div>
    </div>
    <div className="flex items-center gap-3 shrink-0 sm:flex-col sm:items-end sm:gap-1.5">
      <div className="min-w-[110px]">
        <p className="text-[10px] uppercase tracking-wide text-slate-400 font-bold">Valor medido</p>
        <p className="text-sm font-extrabold text-[#0B6E99]">{etapa.valorMedido}</p>
      </div>
      <div className="flex items-center gap-1.5">
        {onNormalizar && ETAPAS_COM_NORMALIZAR.includes(etapa.numero as NormalizarLoteEtapa) && (
          <Button
            aria-label={
              normalizando
                ? 'Normalizando etapa ' + etapa.numero
                : temMais
                  ? 'Continuar lote da etapa ' + etapa.numero + (restam ? ', restam ' + restam : '')
                  : 'Normalizar etapa ' + etapa.numero
            }
            type="button"
            variant="outline"
            size="sm"
            disabled={desabilitado}
            onClick={() =>
              temMais && onContinuar ? onContinuar(etapa.numero) : onNormalizar(etapa.numero)
            }
            className="h-7 gap-1.5 text-xs font-semibold"
          >
            <Wand2
              className={cn('w-3.5 h-3.5', normalizando && 'animate-spin')}
              aria-hidden="true"
            />
            {normalizando
              ? 'Normalizando…'
              : temMais
                ? 'Continuar lote' +
                  (restam ? ' (restam ' + restam.toLocaleString('pt-BR') + ')' : '')
                : 'Normalizar'}
          </Button>
        )}
        <StatusBadge status={etapa.status} />
      </div>
    </div>
  </div>
)

const PAGINAS_FUTURAS = [
  { label: 'Fila de validação', href: '/meu-cadastro/fila-validacao' },
  { label: 'Clientes', href: '/meu-cadastro/clientes' },
  { label: 'Cobrança do vendedor', href: '/meu-cadastro/cobranca' },
  { label: 'Campanha', href: '/meu-cadastro/campanha' },
]

const MeuCadastroVisaoGeral: React.FC = () => {
  // Valores exibidos: começam no retrato da medição e são substituídos pelo
  // que a rota devolver. Se a rota falhar, os valores anteriores ficam.
  const [cartoes, setCartoes] = useState<IndicadorCartao[]>(
    SITUACAO_MEDICAO.map((s) => ({ chave: s.chave, label: s.label, valor: s.valor })),
  )
  const [etapas, setEtapas] = useState<EtapaReal[]>(ETAPAS_MEDICAO)
  // Total x Normalizado (progresso da normalização cnpj.ws na fila Ativo +
  // Cliente) — calculado no servidor; null = rota ainda não respondeu.
  const [normalizado, setNormalizado] = useState<{
    total: number
    normalizados: number
    restam: number
  } | null>(null)
  const [calculadoEm, setCalculadoEm] = useState<string>('')
  const [carregando, setCarregando] = useState<boolean>(false)
  const [erro, setErro] = useState<string>('')
  const [jaCalculou, setJaCalculou] = useState<boolean>(false)

  // Normalizar em lote (etapas 7 e 11) — confirmação, spinner, progresso do
  // lote e resultado. UM CLIQUE = UM LOTE (cnpj.ws: 3 consultas/min): o
  // response traz processados/restam/proximo_cursor; o cursor fica aqui e é
  // reenviado no próximo clique ("Continuar lote") até restam = 0.
  const { toast } = useToast()
  const [etapaConfirmando, setEtapaConfirmando] = useState<NormalizarLoteEtapa | null>(null)
  const [etapaNormalizando, setEtapaNormalizando] = useState<NormalizarLoteEtapa | null>(null)
  const [resultadoLote, setResultadoLote] = useState<{
    etapa: number
    normalizados: number
    divergencias: number
    ddd: number
    sem_dados: number
    falhas: number
    processados: number
    restam: number
    parou_rate_limit: boolean
    erros: string[]
  } | null>(null)
  // Cursor por etapa (id do último processado) + acumulado da sessão.
  const [cursors, setCursors] = useState<{ 7?: string; 11?: string }>({})
  const [acumulado, setAcumulado] = useState<Record<number, AcumuladoLote>>({})
  const [temMais, setTemMais] = useState<Record<number, boolean>>({})
  const [restamPorEtapa, setRestamPorEtapa] = useState<Record<number, number>>({})

  const confirmarNormalizar = useCallback((etapa: number) => {
    if (etapa === 7 || etapa === 11) setEtapaConfirmando(etapa)
  }, [])

  const executarNormalizar = useCallback(
    async (etapa: NormalizarLoteEtapa) => {
      setEtapaConfirmando(null)
      setResultadoLote(null)
      setEtapaNormalizando(etapa)
      try {
        // Envia o cursor da etapa: vazio = primeiro lote; preenchido = retoma
        // de onde o lote anterior parou ("Continuar lote").
        const r = await normalizarLoteEtapa(etapa, cursors[etapa])
        const novaAcum: AcumuladoLote = {
          normalizados: r.normalizados ?? 0,
          divergencias: r.divergencias ?? 0,
          ddd: r.ddd ?? 0,
          sem_dados: r.sem_dados ?? 0,
          falhas: r.falhas ?? 0,
        }
        setResultadoLote({
          etapa,
          ...novaAcum,
          processados: r.processados ?? 0,
          restam: r.restam ?? 0,
          parou_rate_limit: r.parou_rate_limit ?? false,
          erros: Array.isArray(r.erros) ? r.erros : [],
        })
        // Cursor avança para o último processado (retomada do próximo lote).
        const novoCursor = r.proximo_cursor || cursors[etapa] || ''
        if (novoCursor) setCursors((c) => ({ ...c, [etapa]: novoCursor }))
        const temMaisAgora = (r.restam ?? 0) > 0
        setTemMais((t) => ({ ...t, [etapa]: temMaisAgora }))
        setRestamPorEtapa((t) => ({ ...t, [etapa]: r.restam ?? 0 }))
        setAcumulado((a) => {
          const prev = a[etapa] || ACUMULADO_VAZIO
          return {
            ...a,
            [etapa]: {
              normalizados: prev.normalizados + novaAcum.normalizados,
              divergencias: prev.divergencias + novaAcum.divergencias,
              ddd: prev.ddd + novaAcum.ddd,
              sem_dados: prev.sem_dados + novaAcum.sem_dados,
              falhas: prev.falhas + novaAcum.falhas,
            },
          }
        })
        toast({
          title:
            'Etapa ' +
            etapa +
            ': ' +
            novaAcum.normalizados +
            ' normalizado(s)' +
            (novaAcum.falhas ? ' · ' + novaAcum.falhas + ' falha(s)' : '') +
            (novaAcum.sem_dados ? ' · ' + novaAcum.sem_dados + ' sem dados' : ''),
          description:
            'Processados ' + (r.processados ?? 0) + ' · restam ' + (r.restam ?? 0) + ' na etapa.',
        })
        // Recalcula os indicadores usando a rota existente da Visão geral.
        setCarregando(true)
        setErro('')
        try {
          const v = await fetchVisaoGeralIndicadores()
          if (Array.isArray(v.cartoes) && v.cartoes.length > 0) setCartoes(v.cartoes)
          if (Array.isArray(v.etapas) && v.etapas.length > 0) {
            setEtapas(
              v.etapas.map((e: IndicadorEtapaCalculada) => ({
                numero: e.numero,
                nome: e.nome,
                status: e.status,
                valorMedido: e.valorMedido,
                detalhes: Array.isArray(e.detalhes) ? e.detalhes : [],
              })),
            )
          }
          if (v.normalizado) setNormalizado(v.normalizado)
          if (v.calculado_em) setCalculadoEm(v.calculado_em)
          setJaCalculou(true)
        } catch {
          // Recálculo falhou: mantém os valores antigos na tela (mesmo padrão
          // do botão Atualizar) — o usuário pode clicar em Atualizar depois.
        } finally {
          setCarregando(false)
        }
      } catch (err: unknown) {
        const msg =
          err && typeof err === 'object' && 'message' in err
            ? String((err as { message?: string }).message || '')
            : ''
        setErro(
          'Falha ao normalizar a etapa ' +
            etapa +
            (msg ? ': ' + msg : '. Os valores anteriores foram mantidos.'),
        )
        toast({
          variant: 'destructive',
          title: 'Falha ao normalizar a etapa ' + etapa,
          description: msg || 'Os valores anteriores foram mantidos.',
        })
      } finally {
        setEtapaNormalizando(null)
      }
    },
    [toast, cursors],
  )

  const atualizar = useCallback(async () => {
    setCarregando(true)
    setErro('')
    try {
      const r = await fetchVisaoGeralIndicadores()
      if (Array.isArray(r.cartoes) && r.cartoes.length > 0) {
        setCartoes(r.cartoes)
      }
      if (Array.isArray(r.etapas) && r.etapas.length > 0) {
        setEtapas(
          r.etapas.map((e: IndicadorEtapaCalculada) => ({
            numero: e.numero,
            nome: e.nome,
            status: e.status,
            valorMedido: e.valorMedido,
            detalhes: Array.isArray(e.detalhes) ? e.detalhes : [],
          })),
        )
      }
      if (r.normalizado) setNormalizado(r.normalizado)
      if (r.calculado_em) setCalculadoEm(r.calculado_em)
      setJaCalculou(true)
    } catch (err: unknown) {
      const msg =
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: string }).message || '')
          : ''
      setErro(
        msg || 'Não foi possível atualizar os indicadores. Os valores anteriores foram mantidos.',
      )
    } finally {
      setCarregando(false)
    }
  }, [])

  // Consome a rota no carregamento da tela.
  useEffect(() => {
    void atualizar()
  }, [atualizar])

  const cartoesExibicao = useMemo(
    () =>
      cartoes.map((c) => ({
        ...c,
        icone: ICONES[c.chave] || Database,
      })),
    [cartoes],
  )

  const etapasConcluidas = etapas.filter((e) => e.status === 'Concluída')
  const etapasPendentes = etapas.filter((e) => e.status === 'Pendente')

  const dataLabel = calculadoEm
    ? 'Cálculo de ' + formatarCalculadoEm(calculadoEm)
    : 'Medição de ' + DATA_MEDICAO

  return (
    <div className="space-y-6 w-full min-w-0 overflow-x-hidden">
      {/* Cabeçalho */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <ClipboardCheck className="w-5 h-5 text-[#0B6E99]" aria-hidden="true" />
          <h2 className="text-lg font-extrabold text-slate-900 tracking-tight">
            Meu Cadastro Roland — Visão geral
          </h2>
          <Badge
            variant="outline"
            className="text-[11px] font-bold bg-slate-50 text-slate-600 border-slate-200 gap-1.5"
          >
            <CalendarDays className="w-3.5 h-3.5" aria-hidden="true" />
            {dataLabel}
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void atualizar()}
            disabled={carregando}
            className="h-7 gap-1.5 text-xs font-semibold"
          >
            <RefreshCw
              className={cn('w-3.5 h-3.5', carregando && 'animate-spin')}
              aria-hidden="true"
            />
            {carregando ? 'Atualizando…' : 'Atualizar'}
          </Button>
        </div>
        <p className="text-sm text-slate-500 max-w-3xl">
          Painel das 11 etapas do plano de reconciliação cadastral, calculado no servidor a partir
          das coleções reais (fila de pendências e base de tipos de cliente).
        </p>
        {erro && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700"
          >
            {erro}
          </div>
        )}
      </div>

      {/* Situação atual — 5 números */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-extrabold text-slate-900 flex items-center gap-2 tracking-tight">
            <Database className="w-4 h-4 text-[#0B6E99]" aria-hidden="true" />
            Situação da base cadastral
          </CardTitle>
          <CardDescription className="text-xs text-slate-500">
            {jaCalculou ? 'Calculado no servidor' : 'Retrato da medição de ' + DATA_MEDICAO}
            {calculadoEm ? ' em ' + formatarCalculadoEm(calculadoEm) : ''}.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
            {cartoesExibicao.map(({ chave, icone: Icone, label, valor, detalhe }) => (
              <div
                key={chave}
                className="rounded-xl border border-slate-100 bg-slate-50/60 px-3.5 py-3"
              >
                <div className="flex items-center gap-1.5 mb-1">
                  <Icone className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                  <p className="text-[10px] uppercase tracking-wide text-slate-400 font-bold truncate">
                    {label}
                  </p>
                </div>
                <p className="text-sm font-extrabold text-[#0B6E99] break-words">{valor}</p>
                {detalhe && <p className="text-[10px] text-slate-400 mt-0.5">{detalhe}</p>}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Etapas concluídas */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-1">
          <CardTitle className="text-sm font-extrabold text-slate-900 flex items-center gap-2 tracking-tight">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" aria-hidden="true" />
            <span>Concluídas</span>
            <Badge
              variant="outline"
              className="text-[10px] font-bold border-emerald-200 text-emerald-700 bg-emerald-50"
            >
              {etapasConcluidas.length} etapas
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          {etapasConcluidas.map((etapa) => (
            <EtapaLinha key={etapa.numero} etapa={etapa} />
          ))}
        </CardContent>
      </Card>

      {/* Total x Normalizado — progresso da normalização (cnpj.ws) da fila
          filtrada Ativo + Cliente; o job automático avança sozinho ao longo do
          dia e este indicador acompanha o progresso sem clicar em nada. */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardContent className="pt-4 pb-4">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex items-center gap-2">
              <Wand2 className="w-4 h-4 shrink-0 text-[#0B6E99]" aria-hidden="true" />
              <p className="text-sm font-extrabold text-slate-900 tracking-tight">
                Total x Normalizado
              </p>
              <span className="text-[11px] text-slate-400 hidden sm:inline">
                (fila Ativo + Cliente)
              </span>
            </div>
            {normalizado ? (
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                <span className="text-slate-500">
                  Total{' '}
                  <strong className="font-extrabold text-slate-900">
                    {normalizado.total.toLocaleString('pt-BR')}
                  </strong>
                </span>
                <span className="text-slate-500">
                  Normalizados{' '}
                  <strong className="font-extrabold text-emerald-600">
                    {normalizado.normalizados.toLocaleString('pt-BR')}
                  </strong>
                </span>
                <span className="text-slate-500">
                  Restam{' '}
                  <strong className="font-extrabold text-amber-600">
                    {normalizado.restam.toLocaleString('pt-BR')}
                  </strong>
                </span>
                {normalizado.total > 0 && (
                  <Badge
                    variant="outline"
                    className="text-[10px] font-bold border-slate-200 bg-slate-50 text-slate-600"
                  >
                    {Math.round((normalizado.normalizados / normalizado.total) * 100)}% concluído
                  </Badge>
                )}
              </div>
            ) : (
              <p className="text-xs text-slate-400">Sem medição — clique em Atualizar.</p>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Etapas pendentes */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-1">
          <CardTitle className="text-sm font-extrabold text-slate-900 flex items-center gap-2 tracking-tight">
            <Clock className="w-4 h-4 text-amber-600" aria-hidden="true" />
            <span>Pendentes - Clientes Ativos</span>
            <Badge
              variant="outline"
              className="text-[10px] font-bold border-amber-200 text-amber-700 bg-amber-50"
            >
              {etapasPendentes.length} etapas
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          {etapasPendentes.map((etapa) => (
            <EtapaLinha
              key={etapa.numero}
              etapa={etapa}
              onNormalizar={confirmarNormalizar}
              normalizando={etapaNormalizando === etapa.numero}
              desabilitado={etapaNormalizando !== null}
              temMais={!!temMais[etapa.numero]}
              restam={restamPorEtapa[etapa.numero]}
              onContinuar={confirmarNormalizar}
            />
          ))}
        </CardContent>
      </Card>

      {/* Resultado do último Normalizar em lote executado nesta sessão —
          progresso do lote (processados/restam) + acumulado dos lotes. */}
      {resultadoLote && (
        <div
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs font-semibold text-emerald-800 space-y-1"
        >
          <p>
            {'Etapa ' +
              resultadoLote.etapa +
              ' — processados ' +
              resultadoLote.processados.toLocaleString('pt-BR') +
              ' / restam ' +
              resultadoLote.restam.toLocaleString('pt-BR') +
              (resultadoLote.parou_rate_limit ? ' (lote pausado no limite da cnpj.ws)' : '')}
          </p>
          <p>
            {'Último lote: ' +
              resultadoLote.normalizados.toLocaleString('pt-BR') +
              ' normalizado(s)' +
              (resultadoLote.divergencias
                ? ' · ' + resultadoLote.divergencias.toLocaleString('pt-BR') + ' divergência(s)'
                : '') +
              (resultadoLote.ddd
                ? ' · ' + resultadoLote.ddd.toLocaleString('pt-BR') + ' DDD(s) preenchido(s)'
                : '') +
              (resultadoLote.sem_dados
                ? ' · ' + resultadoLote.sem_dados.toLocaleString('pt-BR') + ' sem dados'
                : '') +
              (resultadoLote.falhas
                ? ' · ' + resultadoLote.falhas.toLocaleString('pt-BR') + ' falha(s)'
                : '')}
          </p>
          {acumulado[resultadoLote.etapa] && (
            <p className="text-emerald-700">
              {'Acumulado da sessão: ' +
                acumulado[resultadoLote.etapa].normalizados.toLocaleString('pt-BR') +
                ' normalizado(s), ' +
                acumulado[resultadoLote.etapa].divergencias.toLocaleString('pt-BR') +
                ' divergência(s), ' +
                acumulado[resultadoLote.etapa].sem_dados.toLocaleString('pt-BR') +
                ' sem dado(s), ' +
                acumulado[resultadoLote.etapa].falhas.toLocaleString('pt-BR') +
                ' falha(s)'}
            </p>
          )}
          {resultadoLote.erros.length > 0 && (
            <p className="font-normal text-emerald-700">
              {'Erros: ' + resultadoLote.erros.slice(0, 3).join(' · ')}
            </p>
          )}
        </div>
      )}

      {/* Confirmação antes de executar o Normalizar em lote (milhares de registros) */}
      <AlertDialog
        open={etapaConfirmando !== null}
        onOpenChange={(open) => {
          if (!open) setEtapaConfirmando(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Normalizar etapa {etapaConfirmando ?? ''}?</AlertDialogTitle>
            <AlertDialogDescription>
              A normalização em lote consultará o CNPJ de até 3 registros por clique na cnpj.ws
              (Receita Federal, 3 consultas/minuto) nos registros da etapa {etapaConfirmando ?? ''}{' '}
              com o filtro Ativo + Cliente — só campos VAZIOS são preenchidos; divergências reais
              vão para a Fila de Pendências; nada é enviado ao SAP. Cada clique processa um lote; o
              botão "Continuar lote" retoma até zerar. Não pode ser desfeita automaticamente.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => etapaConfirmando && void executarNormalizar(etapaConfirmando)}
            >
              Normalizar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Atalhos para as próximas páginas do módulo (rotas já reservadas) */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-extrabold text-slate-900 tracking-tight">
            Páginas do módulo
          </CardTitle>
          <CardDescription className="text-xs text-slate-500">
            As próximas páginas entram em ciclos futuros.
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
    </div>
  )
}

export default MeuCadastroVisaoGeral
