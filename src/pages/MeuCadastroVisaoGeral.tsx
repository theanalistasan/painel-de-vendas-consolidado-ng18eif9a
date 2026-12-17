import React from 'react'
import { Link } from 'react-router-dom'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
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
} from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * Meu Cadastro Roland — Visão geral.
 *
 * Exibe as 11 ETAPAS REAIS do plano de reconciliação cadastral com os valores
 * da medição real de 17/12/2026 — fixos no código, conforme decisão explícita
 * do Silvio ("Estes valores são a medição real de 17/12/2026 e podem estar no
 * código — não recalcule nem invente número"). A tela não lê de coleção e não
 * recalcula nada.
 */

type StatusEtapa = 'Concluída' | 'Pendente'

interface EtapaReal {
  numero: number
  nome: string
  status: StatusEtapa
  valorMedido: string
  detalhes: string[]
}

const DATA_MEDICAO = '17/12/2026'

const ETAPAS: EtapaReal[] = [
  {
    numero: 1,
    nome: 'Ignorar inativos e fornecedores',
    status: 'Concluída',
    valorMedido: '7.696 clientes',
    detalhes: ['base 8.902'],
  },
  {
    numero: 2,
    nome: 'Inativar CNPJ não ativo (sem valor aberto)',
    status: 'Concluída',
    valorMedido: '2.354 inativados de 2.357',
    detalhes: ['131 irregulares ativos restantes'],
  },
  {
    numero: 3,
    nome: 'Normalizar cliente potencial (cLid)',
    status: 'Concluída',
    valorMedido: '2.131 cadastros',
    detalhes: [],
  },
  {
    numero: 4,
    nome: 'Normalizar cliente sem nota',
    status: 'Concluída',
    valorMedido: '848 convertidos para cLid',
    detalhes: ['14 bloqueados pelo SAP'],
  },
  {
    numero: 5,
    nome: 'Normalizar com nota e semelhança >= 0,90',
    status: 'Pendente',
    valorMedido: '1.810 identificados',
    detalhes: [],
  },
  {
    numero: 6,
    nome: 'Sinalizar não normalizáveis com pedido aberto',
    status: 'Pendente',
    valorMedido: '1 cliente',
    detalhes: [],
  },
  {
    numero: 7,
    nome: 'Sinalizar não normalizáveis / divergentes',
    status: 'Pendente',
    valorMedido: '841 clientes',
    detalhes: [],
  },
  {
    numero: 8,
    nome: 'Normalizar endereço por CEP',
    status: 'Concluída',
    valorMedido: '4.501 normalizados',
    detalhes: ['1.413 sinalizados'],
  },
  {
    numero: 9,
    nome: 'Normalizar e-mail, telefone e celular',
    status: 'Concluída',
    valorMedido: '10.910 clientes',
    detalhes: [],
  },
  {
    numero: 10,
    nome: 'Sinalizar contato vazio ou não normalizável',
    status: 'Pendente',
    valorMedido: '1.371 clientes',
    detalhes: [],
  },
  {
    numero: 11,
    nome: 'Outros',
    status: 'Pendente',
    valorMedido: '568 CNPJ cliente e fornecedor; 265 CPF no nome; 916 com telefone compartilhado',
    detalhes: [],
  },
]

/** Números de situação do topo — medição de 17/12/2026. */
const SITUACAO = [
  { icone: Users, label: 'Clientes ativos', valor: '6.848 cCustomer + 3.435 cLid' },
  { icone: AlertTriangle, label: 'CNPJ irregular ativo', valor: '131' },
  { icone: MapPin, label: 'Endereço conferido por CEP', valor: '5.422' },
  { icone: Phone, label: 'Telefone com DDD', valor: '10.194' },
  { icone: Smartphone, label: 'Celular com DDD', valor: '4.723' },
]

const etapasConcluidas = ETAPAS.filter((e) => e.status === 'Concluída')
const etapasPendentes = ETAPAS.filter((e) => e.status === 'Pendente')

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
            Medição de {DATA_MEDICAO}
          </Badge>
        </div>
        <p className="text-sm text-slate-500 max-w-3xl">
          Painel das 11 etapas reais do plano de reconciliação cadastral, com os valores da medição
          de {DATA_MEDICAO}.
        </p>
      </div>

      {/* Situação atual — 5 números da medição */}
      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-extrabold text-slate-900 flex items-center gap-2 tracking-tight">
            <Database className="w-4 h-4 text-[#0B6E99]" aria-hidden="true" />
            Situação da base cadastral
          </CardTitle>
          <CardDescription className="text-xs text-slate-500">
            Medição de {DATA_MEDICAO} — plano de reconciliação cadastral.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
            {SITUACAO.map(({ icone: Icone, label, valor }) => (
              <div
                key={label}
                className="rounded-xl border border-slate-100 bg-slate-50/60 px-3.5 py-3"
              >
                <div className="flex items-center gap-1.5 mb-1">
                  <Icone className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                  <p className="text-[10px] uppercase tracking-wide text-slate-400 font-bold truncate">
                    {label}
                  </p>
                </div>
                <p className="text-sm font-extrabold text-[#0B6E99] break-words">{valor}</p>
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
            <span>Pendentes</span>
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
