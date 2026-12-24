import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  fetchVisaoGeralIndicadores,
  type IndicadorCartao,
  type IndicadorEtapaCalculada,
} from '@/services/meuCadastro'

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

const EtapaLinha: React.FC<{ etapa: EtapaReal }> = ({ etapa }) => (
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
      <StatusBadge status={etapa.status} />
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
  const [calculadoEm, setCalculadoEm] = useState<string>('')
  const [carregando, setCarregando] = useState<boolean>(false)
  const [erro, setErro] = useState<string>('')
  const [jaCalculou, setJaCalculou] = useState<boolean>(false)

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
            <EtapaLinha key={etapa.numero} etapa={etapa} />
          ))}
        </CardContent>
      </Card>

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
