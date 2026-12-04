import { useEffect, useMemo, useState } from 'react'
import {
  Loader2,
  RefreshCw,
  Search,
  Download,
  ShieldCheck,
  AlertTriangle,
  Users,
  CalendarDays,
  MapPin,
  FileText,
  ChevronUp,
  ChevronDown,
} from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import { exportToCSV } from '@/lib/formatters'
import {
  fetchRegistrosGarantia,
  csvRelatorioTecnico,
  protocoloDe,
  dataBr,
  telefoneBr,
  ufDe,
  modeloDe,
  familiaDe,
  ranking,
  tendenciaDiaria,
  type RegistroGarantia,
} from '@/services/registroGarantia'

/**
 * REGISTRO DE GARANTIA — Relatorio Tecnico.
 *
 * Espelho da aba "Registros de Garantia" da area restrita do FGE.
 * Os dados vem ao vivo; nada e copiado. Os numeros aqui tem de bater com os de
 * la — por isso as derivacoes (UF por CEP, perfil PF/PJ, fallback de modelo)
 * foram copiadas do admin_data.js e nao reinventadas.
 *
 * O que NAO entra, de proposito: o botao de reenviar e-mail interno. Aquilo e
 * acao do FGE (dispara e-mail pela conta deles), nao leitura de relatorio.
 */

const POR_PAGINA = 10

type Ordem = 'recentes' | 'antigos' | 'cliente'

export default function RelatorioTecnicoGarantia() {
  const { toast } = useToast()
  const [registros, setRegistros] = useState<RegistroGarantia[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erro, setErro] = useState<{ codigo: string; message: string } | null>(null)
  const [lidoEm, setLidoEm] = useState<string>('')

  // Filtros
  const [busca, setBusca] = useState('')
  const [periodo, setPeriodo] = useState<'todos' | '7' | '30'>('todos')
  const [familia, setFamilia] = useState('todas')
  const [uf, setUf] = useState('todas')
  const [consent, setConsent] = useState<'todos' | 'sim' | 'nao'>('todos')
  const [ordem, setOrdem] = useState<Ordem>('recentes')
  const [pagina, setPagina] = useState(1)

  const carregar = async () => {
    setCarregando(true)
    setErro(null)
    try {
      const res = await fetchRegistrosGarantia()
      setRegistros(res.registros)
      setLidoEm(res.meta.lido_em)
    } catch (err) {
      const e = err as { codigo?: string; message?: string }
      setErro({
        codigo: e?.codigo || 'falha',
        message: e?.message || 'Nao foi possivel ler os registros de garantia.',
      })
    } finally {
      setCarregando(false)
    }
  }

  useEffect(() => {
    carregar()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Opcoes dos filtros saem dos proprios dados — nunca de lista fixa.
  const familias = useMemo(() => {
    const s = new Set<string>()
    registros.forEach((r) => s.add(familiaDe(r)))
    return Array.from(s).sort((a, b) => a.localeCompare(b))
  }, [registros])

  const ufs = useMemo(() => {
    const s = new Set<string>()
    registros.forEach((r) => s.add(ufDe(r)))
    return Array.from(s).sort((a, b) => a.localeCompare(b))
  }, [registros])

  const filtrados = useMemo(() => {
    const agora = Date.now()
    const termo = busca.trim().toLowerCase()
    const soDigitos = termo.replace(/\D/g, '')

    const base = registros.filter((r) => {
      if (periodo !== 'todos') {
        const dias = periodo === '7' ? 7 : 30
        const criado = new Date(r.created).getTime()
        if (!criado || agora - criado > dias * 86400000) return false
      }
      if (familia !== 'todas' && familiaDe(r) !== familia) return false
      if (uf !== 'todas' && ufDe(r) !== uf) return false
      if (consent === 'sim' && !r.consent_marketing) return false
      if (consent === 'nao' && r.consent_marketing) return false

      if (!termo) return true
      const alvo = [
        r.owner_name,
        r.owner_email,
        r.reseller_name,
        r.serial_number,
        modeloDe(r),
        r.invoice_number,
        r.owner_document,
        protocoloDe(r),
        r.address_city,
      ]
        .join(' ')
        .toLowerCase()
      if (alvo.includes(termo)) return true
      // Documento/telefone: comparar so os digitos pega "12345678900" com ou sem mascara.
      if (soDigitos.length >= 4) {
        const digitos = (r.owner_document + ' ' + r.owner_phone).replace(/\D/g, '')
        if (digitos.includes(soDigitos)) return true
      }
      return false
    })

    const ordenado = [...base]
    ordenado.sort((a, b) => {
      if (ordem === 'cliente') return String(a.owner_name).localeCompare(String(b.owner_name))
      const da = new Date(a.created).getTime() || 0
      const db = new Date(b.created).getTime() || 0
      return ordem === 'recentes' ? db - da : da - db
    })
    return ordenado
  }, [registros, busca, periodo, familia, uf, consent, ordem])

  useEffect(() => {
    setPagina(1)
  }, [busca, periodo, familia, uf, consent, ordem])

  const totalPaginas = Math.max(1, Math.ceil(filtrados.length / POR_PAGINA))
  const paginaAtual = Math.min(pagina, totalPaginas)
  const visiveis = filtrados.slice((paginaAtual - 1) * POR_PAGINA, paginaAtual * POR_PAGINA)

  // KPIs — sempre do conjunto COMPLETO, como no FGE (nao do recorte filtrado).
  const kpis = useMemo(() => {
    const agora = Date.now()
    const total = registros.length
    const ultimos7 = registros.filter(
      (r) => agora - (new Date(r.created).getTime() || 0) <= 7 * 86400000,
    ).length
    const ultimos30 = registros.filter(
      (r) => agora - (new Date(r.created).getTime() || 0) <= 30 * 86400000,
    ).length
    const comConsent = registros.filter((r) => r.consent_marketing).length
    return {
      total,
      ultimos7,
      ultimos30,
      comConsent,
      adesao: total > 0 ? Math.round((comConsent / total) * 100) : 0,
    }
  }, [registros])

  const topModelos = useMemo(() => ranking(registros, modeloDe).slice(0, 7), [registros])
  const topFamilias = useMemo(() => ranking(registros, familiaDe).slice(0, 7), [registros])
  const topUfs = useMemo(() => ranking(registros, ufDe).slice(0, 7), [registros])
  const topRevendas = useMemo(
    () => ranking(registros, (r) => r.reseller_name || 'Direta / Nao especificada').slice(0, 7),
    [registros],
  )
  const topTecnologias = useMemo(
    () => ranking(registros, (r) => r.technology || 'Nao especificada').slice(0, 7),
    [registros],
  )
  const serie = useMemo(() => tendenciaDiaria(registros, 30), [registros])
  const maxSerie = Math.max(1, ...serie.map((s) => s.qtd))

  const exportar = () => {
    if (!filtrados.length) return
    exportToCSV(
      `registro-garantia-tecnico-${new Date().toISOString().slice(0, 10)}`,
      csvRelatorioTecnico(filtrados),
    )
    toast({
      title: 'CSV gerado',
      description: `${filtrados.length} registro(s) no recorte atual.`,
    })
  }

  if (carregando) {
    return (
      <div className="flex flex-col items-center justify-center py-24 gap-3">
        <Loader2 className="w-8 h-8 text-[#0B6E99] animate-spin" />
        <p className="text-sm text-slate-500">Lendo os registros do Formulario de Garantia...</p>
      </div>
    )
  }

  if (erro) {
    const semChave = erro.codigo === 'sem_chave' || erro.codigo === 'rota_ausente'
    return (
      <Card className="max-w-2xl mx-auto">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <AlertTriangle className="w-5 h-5 text-amber-500" />
            {semChave ? 'Integracao ainda nao configurada' : 'Nao foi possivel ler os registros'}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-slate-600">{erro.message}</p>
          {semChave && (
            <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
              A tela esta pronta. Falta a credencial de leitura do Formulario de Garantia no Painel
              de Vendas. Enquanto ela nao existir, esta area fica vazia — e proposital: nenhum dado
              e copiado, entao sem leitura nao ha o que mostrar.
            </p>
          )}
          <Button variant="outline" size="sm" onClick={carregar}>
            <RefreshCw className="w-4 h-4 mr-2" />
            Tentar novamente
          </Button>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="space-y-5">
      {/* Cabecalho */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">
            Registro de Garantia — Relatorio Tecnico
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Leitura ao vivo do Formulario de Garantia de Equipamento
            {lidoEm ? ` · lido em ${new Date(lidoEm).toLocaleString('pt-BR')}` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={carregar}>
            <RefreshCw className="w-4 h-4 mr-2" />
            Atualizar
          </Button>
          <Button size="sm" onClick={exportar} disabled={!filtrados.length}>
            <Download className="w-4 h-4 mr-2" />
            Exportar CSV
          </Button>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <KpiCard
          titulo="Total de Registros"
          valor={kpis.total}
          icone={<FileText className="w-4 h-4" />}
        />
        <KpiCard
          titulo="Ultimos 7 dias"
          valor={kpis.ultimos7}
          icone={<CalendarDays className="w-4 h-4" />}
        />
        <KpiCard
          titulo="Ultimos 30 dias"
          valor={kpis.ultimos30}
          icone={<CalendarDays className="w-4 h-4" />}
        />
        <KpiCard
          titulo="Com Consentimento"
          valor={kpis.comConsent}
          icone={<ShieldCheck className="w-4 h-4" />}
        />
        <KpiCard
          titulo="Adesao LGPD"
          valor={`${kpis.adesao}%`}
          icone={<ShieldCheck className="w-4 h-4" />}
          destaque
        />
      </div>

      {/* Rankings + tendencia */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card className="lg:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">Tendencia diaria — ultimos 30 dias</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-end gap-1 h-32">
              {serie.map((d) => (
                <div key={d.dia} className="flex-1 flex flex-col items-center gap-1 group relative">
                  {d.qtd > 0 && (
                    <span className="absolute -top-5 text-[10px] font-bold text-[#0B6E99]">
                      {d.qtd}
                    </span>
                  )}
                  <div className="w-full bg-slate-100 rounded-t-sm h-28 flex items-end">
                    <div
                      style={{ height: `${(d.qtd / maxSerie) * 100}%` }}
                      className="w-full bg-gradient-to-t from-[#003399] to-blue-500 rounded-t"
                      title={`${d.rotulo}: ${d.qtd} registro(s)`}
                    />
                  </div>
                  <span className="text-[9px] text-slate-400 rotate-45 origin-left">
                    {d.rotulo}
                  </span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm flex items-center gap-2">
              <Users className="w-4 h-4 text-[#0B6E99]" />
              Modelos mais registrados
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {topModelos.length === 0 && <p className="text-xs text-slate-400">Sem dados.</p>}
            {topModelos.map((m) => (
              <BarraRanking key={m.nome} nome={m.nome} qtd={m.qtd} max={topModelos[0]?.qtd || 1} />
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <CardRanking
          titulo="Familias"
          itens={topFamilias}
          icone={<FileText className="w-4 h-4" />}
        />
        <CardRanking titulo="Estados (UF)" itens={topUfs} icone={<MapPin className="w-4 h-4" />} />
        <CardRanking titulo="Revendas" itens={topRevendas} icone={<Users className="w-4 h-4" />} />
        <CardRanking
          titulo="Tecnologias"
          itens={topTecnologias}
          icone={<FileText className="w-4 h-4" />}
        />
      </div>

      {/* Filtros */}
      <Card>
        <CardContent className="pt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <Input
                value={busca}
                onChange={(e) => setBusca(e.target.value)}
                placeholder="Cliente, e-mail, revenda, serial, modelo, NF, documento, protocolo..."
                className="pl-9 h-9 text-sm"
              />
            </div>
            <Select value={periodo} onValueChange={(v) => setPeriodo(v as typeof periodo)}>
              <SelectTrigger className="h-9 w-[150px] text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Todo o periodo</SelectItem>
                <SelectItem value="7">Ultimos 7 dias</SelectItem>
                <SelectItem value="30">Ultimos 30 dias</SelectItem>
              </SelectContent>
            </Select>
            <Select value={familia} onValueChange={setFamilia}>
              <SelectTrigger className="h-9 w-[160px] text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="todas">Todas as familias</SelectItem>
                {familias.map((f) => (
                  <SelectItem key={f} value={f}>
                    {f}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={uf} onValueChange={setUf}>
              <SelectTrigger className="h-9 w-[120px] text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="todas">Todas as UF</SelectItem>
                {ufs.map((u) => (
                  <SelectItem key={u} value={u}>
                    {u}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={consent} onValueChange={(v) => setConsent(v as typeof consent)}>
              <SelectTrigger className="h-9 w-[170px] text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Consentimento: todos</SelectItem>
                <SelectItem value="sim">Com consentimento</SelectItem>
                <SelectItem value="nao">Sem consentimento</SelectItem>
              </SelectContent>
            </Select>
            <Select value={ordem} onValueChange={(v) => setOrdem(v as Ordem)}>
              <SelectTrigger className="h-9 w-[160px] text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="recentes">Mais recentes</SelectItem>
                <SelectItem value="antigos">Mais antigos</SelectItem>
                <SelectItem value="cliente">Cliente (A-Z)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <p className="text-xs text-slate-500">
            {filtrados.length} de {registros.length} registro(s) no recorte.
          </p>
        </CardContent>
      </Card>

      {/* Tabela */}
      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr className="text-left text-slate-600">
                  <th className="px-3 py-2.5 font-semibold">Protocolo</th>
                  <th className="px-3 py-2.5 font-semibold">Data</th>
                  <th className="px-3 py-2.5 font-semibold">Cliente</th>
                  <th className="px-3 py-2.5 font-semibold">Contato p/ Instalacao</th>
                  <th className="px-3 py-2.5 font-semibold">Documento</th>
                  <th className="px-3 py-2.5 font-semibold">Equipamento &amp; SN</th>
                  <th className="px-3 py-2.5 font-semibold">Revenda</th>
                  <th className="px-3 py-2.5 font-semibold">Localidade</th>
                  <th className="px-3 py-2.5 font-semibold">NF-e</th>
                  <th className="px-3 py-2.5 font-semibold">LGPD</th>
                </tr>
              </thead>
              <tbody>
                {visiveis.length === 0 && (
                  <tr>
                    <td colSpan={10} className="px-3 py-10 text-center text-slate-400">
                      Nenhum registro no recorte atual.
                    </td>
                  </tr>
                )}
                {visiveis.map((r) => (
                  <tr key={r.id} className="border-b border-slate-100 hover:bg-slate-50/70">
                    <td className="px-3 py-2.5 font-mono text-[11px] text-[#0B6E99]">
                      {protocoloDe(r)}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{dataBr(r.created)}</td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-slate-800">{r.owner_name}</div>
                      <div className="text-[11px] text-slate-500">{r.owner_email}</div>
                      {r.owner_phone && (
                        <div className="text-[11px] text-slate-500">
                          {telefoneBr(r.owner_phone)}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      {r.contact_name ? (
                        <>
                          <div className="text-slate-700">{r.contact_name}</div>
                          {r.contact_phone && (
                            <div className="text-[11px] text-slate-500">
                              {telefoneBr(r.contact_phone)}
                            </div>
                          )}
                          {r.contact_email && (
                            <div className="text-[11px] text-slate-500">{r.contact_email}</div>
                          )}
                        </>
                      ) : (
                        <span className="text-slate-300">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{r.owner_document || '—'}</td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-slate-800">{modeloDe(r)}</div>
                      <div className="text-[11px] text-slate-500 font-mono">
                        {r.serial_number || '—'}
                      </div>
                      <div className="text-[11px] text-slate-400">{familiaDe(r)}</div>
                    </td>
                    <td className="px-3 py-2.5">{r.reseller_name || '—'}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {r.address_city ? `${r.address_city} / ${ufDe(r)}` : ufDe(r)}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {r.invoice_number || '—'}
                      {r.has_invoice_file && (
                        <span className="ml-1 text-[10px] text-emerald-600" title="Nota anexada">
                          ●
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      {r.consent_marketing ? (
                        <Badge
                          variant="outline"
                          className="text-[10px] border-emerald-300 text-emerald-700 bg-emerald-50"
                        >
                          Sim
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[10px] text-slate-500">
                          Nao
                        </Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Paginacao */}
          {totalPaginas > 1 && (
            <div className="flex items-center justify-between px-3 py-2.5 border-t border-slate-200">
              <p className="text-xs text-slate-500">
                Pagina {paginaAtual} de {totalPaginas}
              </p>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={paginaAtual <= 1}
                  onClick={() => setPagina(paginaAtual - 1)}
                >
                  <ChevronUp className="w-3.5 h-3.5 -rotate-90" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={paginaAtual >= totalPaginas}
                  onClick={() => setPagina(paginaAtual + 1)}
                >
                  <ChevronDown className="w-3.5 h-3.5 -rotate-90" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function KpiCard({
  titulo,
  valor,
  icone,
  destaque,
}: {
  titulo: string
  valor: number | string
  icone: React.ReactNode
  destaque?: boolean
}) {
  return (
    <Card className={destaque ? 'border-[#0B6E99]/40 bg-[#0B6E99]/5' : ''}>
      <CardContent className="pt-4 pb-3">
        <div className="flex items-center gap-2 text-slate-500 text-[11px] font-medium uppercase tracking-wide">
          <span className={destaque ? 'text-[#0B6E99]' : 'text-slate-400'}>{icone}</span>
          <span className="truncate">{titulo}</span>
        </div>
        <p className="text-2xl font-bold text-slate-900 mt-1.5">{valor}</p>
      </CardContent>
    </Card>
  )
}

function BarraRanking({ nome, qtd, max }: { nome: string; qtd: number; max: number }) {
  return (
    <div>
      <div className="flex items-center justify-between text-[11px] mb-0.5">
        <span className="text-slate-600 truncate pr-2" title={nome}>
          {nome}
        </span>
        <span className="font-bold text-slate-800 shrink-0">{qtd}</span>
      </div>
      <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
        <div
          className="h-full bg-[#0B6E99] rounded-full"
          style={{ width: `${Math.max(4, (qtd / max) * 100)}%` }}
        />
      </div>
    </div>
  )
}

function CardRanking({
  titulo,
  itens,
  icone,
}: {
  titulo: string
  itens: Array<{ nome: string; qtd: number }>
  icone: React.ReactNode
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-xs flex items-center gap-2 text-slate-700">
          <span className="text-[#0B6E99]">{icone}</span>
          {titulo}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-1.5">
        {itens.length === 0 && <p className="text-[11px] text-slate-400">Sem dados.</p>}
        {itens.map((i) => (
          <BarraRanking key={i.nome} nome={i.nome} qtd={i.qtd} max={itens[0]?.qtd || 1} />
        ))}
      </CardContent>
    </Card>
  )
}
