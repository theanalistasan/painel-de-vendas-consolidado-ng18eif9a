import { useEffect, useMemo, useState } from 'react'
import {
  Loader2,
  RefreshCw,
  Search,
  Download,
  AlertTriangle,
  Mail,
  Phone,
  Building2,
  User,
  ShieldCheck,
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
  csvMarketing,
  dataBr,
  telefoneBr,
  ufDe,
  modeloDe,
  familiaDe,
  tecnologiaDe,
  perfilDe,
  ranking,
  type RegistroGarantia,
} from '@/services/registroGarantia'

/**
 * REGISTRO DE GARANTIA — Marketing (Leads).
 *
 * Espelho da aba "Area de Marketing" do FGE. Nao existe colecao de leads la:
 * lead = registro de garantia com `consent_marketing = true`. Esta tela aplica
 * exatamente esse recorte — e nada alem dele.
 *
 * LGPD: o consentimento e a base legal. Por isso a tela NAO tem acao de enviar
 * e-mail em massa nem de exportar quem nao consentiu. O CSV daqui so existe
 * porque as linhas em tela ja passaram pelo filtro de consentimento.
 *
 * Registros com e-mail @rolanddg.com.br (testes internos) sao escondidos no
 * servidor, no hook fge_garantia.js, e nao apenas nesta tela.
 */

const POR_PAGINA = 10

export default function MarketingGarantia() {
  const { toast } = useToast()
  const [registros, setRegistros] = useState<RegistroGarantia[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erro, setErro] = useState<{ codigo: string; message: string } | null>(null)
  const [internosOcultos, setInternosOcultos] = useState(0)
  const [lidoEm, setLidoEm] = useState('')

  const [busca, setBusca] = useState('')
  const [perfil, setPerfil] = useState<'todos' | 'PF' | 'PJ'>('todos')
  const [familia, setFamilia] = useState('todas')
  const [uf, setUf] = useState('todas')
  const [pagina, setPagina] = useState(1)

  const carregar = async () => {
    setCarregando(true)
    setErro(null)
    try {
      const res = await fetchRegistrosGarantia()
      setRegistros(res.registros)
      setInternosOcultos(res.meta.internos_ocultos || 0)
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

  /** O recorte de marketing: SOMENTE quem consentiu. Esta linha e a LGPD. */
  const leads = useMemo(() => registros.filter((r) => r.consent_marketing === true), [registros])

  const familias = useMemo(() => {
    const s = new Set<string>()
    leads.forEach((r) => s.add(familiaDe(r)))
    return Array.from(s).sort((a, b) => a.localeCompare(b))
  }, [leads])

  const ufs = useMemo(() => {
    const s = new Set<string>()
    leads.forEach((r) => s.add(ufDe(r)))
    return Array.from(s).sort((a, b) => a.localeCompare(b))
  }, [leads])

  const filtrados = useMemo(() => {
    const termo = busca.trim().toLowerCase()
    const base = leads.filter((r) => {
      if (perfil !== 'todos' && perfilDe(r) !== perfil) return false
      if (familia !== 'todas' && familiaDe(r) !== familia) return false
      if (uf !== 'todas' && ufDe(r) !== uf) return false
      if (!termo) return true
      return [r.owner_name, r.owner_email, r.owner_phone, r.address_city, modeloDe(r), familiaDe(r)]
        .join(' ')
        .toLowerCase()
        .includes(termo)
    })
    return [...base].sort(
      (a, b) => (new Date(b.created).getTime() || 0) - (new Date(a.created).getTime() || 0),
    )
  }, [leads, busca, perfil, familia, uf])

  useEffect(() => {
    setPagina(1)
  }, [busca, perfil, familia, uf])

  const totalPaginas = Math.max(1, Math.ceil(filtrados.length / POR_PAGINA))
  const paginaAtual = Math.min(pagina, totalPaginas)
  const visiveis = filtrados.slice((paginaAtual - 1) * POR_PAGINA, paginaAtual * POR_PAGINA)

  const stats = useMemo(() => {
    const pj = leads.filter((r) => perfilDe(r) === 'PJ').length
    return { total: leads.length, pf: leads.length - pj, pj }
  }, [leads])

  const topModelos = useMemo(() => ranking(leads, modeloDe).slice(0, 7), [leads])
  const topEstados = useMemo(() => ranking(leads, ufDe).slice(0, 7), [leads])

  const exportar = () => {
    if (!filtrados.length) return
    exportToCSV(
      `registro-garantia-marketing-${new Date().toISOString().slice(0, 10)}`,
      csvMarketing(filtrados),
    )
    toast({
      title: 'CSV gerado',
      description: `${filtrados.length} lead(s) com consentimento no recorte atual.`,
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">
            Registro de Garantia — Marketing (Leads)
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Somente registros com consentimento LGPD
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

      {/* Base legal — sempre visivel, nao em tooltip */}
      <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2">
        <ShieldCheck className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
        <p className="text-[11px] text-emerald-900 leading-relaxed">
          Esta lista mostra apenas quem marcou o consentimento de marketing no formulario, com a
          data e o texto do aceite guardados. Quem revoga o consentimento sai daqui na proxima
          leitura — o Painel nao guarda copia do registro.
        </p>
      </div>

      <div className="grid grid-cols-3 gap-3">
        <Card>
          <CardContent className="pt-4 pb-3">
            <div className="flex items-center gap-2 text-slate-500 text-[11px] font-medium uppercase">
              <Mail className="w-3.5 h-3.5 text-slate-400" />
              Leads com consentimento
            </div>
            <p className="text-2xl font-bold text-slate-900 mt-1.5">{stats.total}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3">
            <div className="flex items-center gap-2 text-slate-500 text-[11px] font-medium uppercase">
              <User className="w-3.5 h-3.5 text-slate-400" />
              Pessoa Fisica
            </div>
            <p className="text-2xl font-bold text-slate-900 mt-1.5">{stats.pf}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3">
            <div className="flex items-center gap-2 text-slate-500 text-[11px] font-medium uppercase">
              <Building2 className="w-3.5 h-3.5 text-slate-400" />
              Pessoa Juridica
            </div>
            <p className="text-2xl font-bold text-slate-900 mt-1.5">{stats.pj}</p>
          </CardContent>
        </Card>
      </div>

      {stats.total === 0 && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-3">
          <p className="text-xs text-slate-600">
            Nenhum registro com consentimento de marketing
            {internosOcultos > 0
              ? ` — ${internosOcultos} registro(s) interno(s) da Roland DG foram ocultados desta area.`
              : '.'}{' '}
            Assim que um cliente real aceitar, ele aparece aqui automaticamente.
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs text-slate-700">Modelos de interesse</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {topModelos.length === 0 && <p className="text-[11px] text-slate-400">Sem dados.</p>}
            {topModelos.map((m) => (
              <div key={m.nome} className="flex items-center justify-between text-[11px]">
                <span className="text-slate-600 truncate pr-2">{m.nome}</span>
                <span className="font-bold text-slate-800">{m.qtd}</span>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs text-slate-700">Estados (UF)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {topEstados.length === 0 && <p className="text-[11px] text-slate-400">Sem dados.</p>}
            {topEstados.map((m) => (
              <div key={m.nome} className="flex items-center justify-between text-[11px]">
                <span className="text-slate-600">{m.nome}</span>
                <span className="font-bold text-slate-800">{m.qtd}</span>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="pt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <Input
                value={busca}
                onChange={(e) => setBusca(e.target.value)}
                placeholder="Nome, e-mail, telefone, cidade, modelo, familia..."
                className="pl-9 h-9 text-sm"
              />
            </div>
            <Select value={perfil} onValueChange={(v) => setPerfil(v as typeof perfil)}>
              <SelectTrigger className="h-9 w-[140px] text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Todos os perfis</SelectItem>
                <SelectItem value="PF">Pessoa Fisica</SelectItem>
                <SelectItem value="PJ">Pessoa Juridica</SelectItem>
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
          </div>
          <p className="text-xs text-slate-500">
            {filtrados.length} de {stats.total} lead(s) no recorte.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr className="text-left text-slate-600">
                  <th className="px-3 py-2.5 font-semibold">Cliente</th>
                  <th className="px-3 py-2.5 font-semibold">Documento</th>
                  <th className="px-3 py-2.5 font-semibold">Contato</th>
                  <th className="px-3 py-2.5 font-semibold">Localidade</th>
                  <th className="px-3 py-2.5 font-semibold">Equipamento</th>
                  <th className="px-3 py-2.5 font-semibold">Data da Compra</th>
                  <th className="px-3 py-2.5 font-semibold">Consentimento</th>
                </tr>
              </thead>
              <tbody>
                {visiveis.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-10 text-center text-slate-400">
                      Nenhum lead no recorte atual.
                    </td>
                  </tr>
                )}
                {visiveis.map((r) => (
                  <tr key={r.id} className="border-b border-slate-100 hover:bg-slate-50/70">
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`text-[9px] font-bold px-1 py-0.5 rounded ${
                            perfilDe(r) === 'PJ'
                              ? 'bg-indigo-50 text-indigo-700'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {perfilDe(r)}
                        </span>
                        <span className="font-medium text-slate-800 truncate" title={r.owner_name}>
                          {r.owner_name}
                        </span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{r.owner_document || '—'}</td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1 text-[11px] text-slate-600">
                        <Mail className="w-3 h-3 text-slate-400" />
                        <span className="truncate">{r.owner_email || '—'}</span>
                      </div>
                      {r.owner_phone && (
                        <div className="flex items-center gap-1 text-[11px] text-slate-500">
                          <Phone className="w-3 h-3 text-slate-400" />
                          {telefoneBr(r.owner_phone)}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {r.address_city ? `${r.address_city} / ${ufDe(r)}` : ufDe(r)}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-slate-800">{modeloDe(r)}</div>
                      <div className="text-[11px] text-slate-500">{familiaDe(r)}</div>
                      <div className="text-[11px] text-slate-400">{tecnologiaDe(r)}</div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {dataBr(r.purchase_date) || '—'}
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge
                        variant="outline"
                        className="text-[10px] border-emerald-300 text-emerald-700 bg-emerald-50"
                        title={r.consent_text || undefined}
                      >
                        {dataBr(r.consent_at) || 'Sim'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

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
