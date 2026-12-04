import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Info,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import {
  fetchEstoqueRealArvore,
  type DepositoInfo,
  type EstoqueRealFiltros,
  type EstoqueRealArvoreResult,
} from '@/services/estoqueReal'
import {
  achatar,
  caminhosDasFolhas,
  casaBusca,
  DIMENSOES,
  FILTROS_SALDO,
  hierarquiaDaUrl,
  hierarquiaParaUrl,
  montarArvore,
  normalizar,
  passaSaldo,
  prepararLinhas,
  ROTULO_SALDO,
  todosOsIds,
  tokensBusca,
  trocarNivel,
  type Dimensao,
  type FiltroSaldo,
  type Hierarquia,
  type LinhaPreparada,
  type NoArvore,
} from '@/lib/estoqueArvore'
import { formatNumber } from '@/lib/formatters'
import { isAbortLikeError } from '@/lib/abort'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

const ROLAND_BLUE = '#0B6E99'
const AMBER_ACCENT = '#D97706'
const SLATE_MUTED = '#64748B'
const EMERALD_OK = '#10B981'

/** Limite de linhas renderizadas com busca ativa (sem isso, "pe" casa milhares). */
const LIMITE_BUSCA = 200

/**
 * Modo RELATÓRIO do Estoque Real — árvore colapsável tipo tabela dinâmica.
 *
 * Níveis reordenáveis: Depósito › Categoria › Grupo, em qualquer ordem. O item
 * é sempre a folha. Toda a montagem (árvore, subtotais, filtro de saldo, busca)
 * acontece em memória sobre o array de folhas que o servidor devolve — é o que
 * permite reordenar sem consultar o banco de novo.
 */
export default function RelatorioEstoqueReal({
  filtros,
  depositosGlobais,
}: {
  filtros: EstoqueRealFiltros
  depositosGlobais: DepositoInfo[]
}) {
  const [dados, setDados] = useState<EstoqueRealArvoreResult | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [erro, setErro] = useState<string | null>(null)

  const [hierarquia, setHierarquia] = useState<Hierarquia>(() =>
    hierarquiaDaUrl(new URLSearchParams(window.location.search).get('h')),
  )
  const [saldo, setSaldo] = useState<FiltroSaldo>(() => {
    const v = new URLSearchParams(window.location.search).get('saldo')
    return v === 'gt0' || v === 'neq0' || v === 'lt0' ? v : 'todos'
  })
  const [busca, setBusca] = useState('')
  const [abertos, setAbertos] = useState<Set<string>>(new Set())
  const [usouExpansao, setUsouExpansao] = useState(false)
  const [mostrarMais, setMostrarMais] = useState(false)

  // ---------------------------------------------------------------- carga
  useEffect(() => {
    const ctrl = new AbortController()
    setCarregando(true)
    setErro(null)
    fetchEstoqueRealArvore({ filters: filtros, signal: ctrl.signal })
      .then((r) => setDados(r))
      .catch((err) => {
        if (!isAbortLikeError(err)) {
          console.error('relatório estoque real:', err)
          setErro('Não foi possível carregar o relatório.')
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCarregando(false)
      })
    return () => ctrl.abort()
  }, [filtros])

  // ------------------------------------------------------- URL do estado
  // Só a hierarquia e o filtro de saldo vão para a URL: um link compartilhado
  // não deve abrir filtrado por um termo de busca de outra pessoa.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    params.set('h', hierarquiaParaUrl(hierarquia))
    if (saldo === 'todos') params.delete('saldo')
    else params.set('saldo', saldo)
    window.history.replaceState({}, '', window.location.pathname + '?' + params.toString())
  }, [hierarquia, saldo])

  // ----------------------------------------------------------- derivação
  const depositos = dados?.depositos?.length ? dados.depositos : depositosGlobais

  const rotuloDeposito = useCallback(
    (codigo: string) => {
      const d = depositos.find((x) => x.codigo === codigo)
      return d ? d.rotulo : 'Depósito ' + codigo
    },
    [depositos],
  )

  const linhas = useMemo<LinhaPreparada[]>(() => prepararLinhas(dados?.linhas || []), [dados])

  const tokens = useMemo(() => tokensBusca(busca), [busca])
  const buscaAtiva = tokens.length > 0

  // Busca ativa SUSPENDE o filtro de saldo. Motivo: o uso mais comum do filtro
  // é justamente achar o item que zerou — se a busca respeitasse "Saldo ≠ 0",
  // procurar esse item devolveria vazio. Busca é "achar", filtro é "esconder".
  const filtradas = useMemo(() => {
    if (buscaAtiva) return linhas.filter((l) => casaBusca(l, tokens))
    if (saldo === 'todos') return linhas
    return linhas.filter((l) => passaSaldo(l, saldo))
  }, [linhas, buscaAtiva, tokens, saldo])

  const { raiz, total } = useMemo(
    () => montarArvore(filtradas, hierarquia, rotuloDeposito),
    [filtradas, hierarquia, rotuloDeposito],
  )

  // Estado inicial da expansão: SOMENTE o primeiro depósito da lista aberto,
  // UM nível (suas categorias visíveis, cada categoria recolhida; demais
  // depósitos recolhidos). Abrir tudo entrega milhares de linhas; fechar tudo
  // entrega só a lista de depósitos.
  const expandiu = useRef(false)
  useEffect(() => {
    if (expandiu.current || usouExpansao || !dados) return
    const primeiro = raiz.filhos[0]
    if (!primeiro) return
    expandiu.current = true
    if (primeiro.filhos.length === 0) return
    setAbertos(new Set([primeiro.id]))
  }, [dados, raiz, usouExpansao])

  // Busca ativa abre o caminho até cada item encontrado, ignorando o colapso.
  const abertosEfetivos = useMemo(() => {
    if (!buscaAtiva) return abertos
    const caminhos = caminhosDasFolhas(raiz, (no) =>
      no.linha ? casaBusca(no.linha, tokens) : false,
    )
    return new Set([...abertos, ...caminhos])
  }, [abertos, buscaAtiva, raiz, tokens])

  const limite = buscaAtiva && !mostrarMais ? LIMITE_BUSCA : undefined
  const { nos, truncado } = useMemo(
    () => achatar(raiz, abertosEfetivos, limite),
    [raiz, abertosEfetivos, limite],
  )

  useEffect(() => {
    setMostrarMais(false)
  }, [busca])

  // ------------------------------------------------------------ interação
  const alternar = (id: string) => {
    setUsouExpansao(true)
    setAbertos((atual) => {
      const novo = new Set(atual)
      if (novo.has(id)) novo.delete(id)
      else novo.add(id)
      return novo
    })
  }

  const expandirTudo = () => {
    setUsouExpansao(true)
    setAbertos(new Set(todosOsIds(raiz)))
  }

  const recolherTudo = () => {
    setUsouExpansao(true)
    setAbertos(new Set())
  }

  const mudarNivel = (indice: number, dim: Dimensao) => {
    setHierarquia((atual) => trocarNivel(atual, indice, dim))
  }

  const contador = buscaAtiva
    ? `${formatNumber(filtradas.length)} de ${formatNumber(linhas.length)} linhas (busca)`
    : saldo === 'todos'
      ? `${formatNumber(linhas.length)} de ${formatNumber(linhas.length)} linhas`
      : `${formatNumber(filtradas.length)} de ${formatNumber(linhas.length)} linhas`

  // ---------------------------------------------------------------- render
  return (
    <div className="space-y-3">
      {/* ---------------- controles ---------------- */}
      <div className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-white p-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-slate-600">Níveis:</span>
          {hierarquia.map((dim, i) => (
            <div key={i} className="flex items-center gap-1">
              <span className="text-[10px] text-slate-400">{i + 1}</span>
              <select
                value={dim}
                onChange={(e) => mudarNivel(i, e.target.value as Dimensao)}
                className="h-7 px-1.5 text-xs border border-slate-300 rounded-md bg-white text-slate-700"
                title="Ordem dos níveis. Trocar aqui permuta com o nível que já tem a dimensão."
              >
                {DIMENSOES.map((d) => (
                  <option key={d.chave} value={d.chave}>
                    {d.rotulo}
                  </option>
                ))}
              </select>
            </div>
          ))}
          <div className="flex items-center gap-1 ml-1">
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-1.5 text-[11px] gap-1"
              onClick={expandirTudo}
              title="Abrir todos os níveis"
            >
              <ChevronsUpDown className="w-3.5 h-3.5" /> Expandir
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-1.5 text-[11px] gap-1"
              onClick={recolherTudo}
              title="Fechar todos os níveis"
            >
              <ChevronsDownUp className="w-3.5 h-3.5" /> Recolher
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className="text-xs font-semibold text-slate-600"
            title="Saldo é a coluna Estoque Real da planilha. Não é calculado."
          >
            {ROTULO_SALDO}:
          </span>
          {FILTROS_SALDO.map((f) => (
            <button
              key={f.chave}
              type="button"
              disabled={buscaAtiva}
              onClick={() => setSaldo(f.chave)}
              title={buscaAtiva ? 'Busca ativa — o filtro de saldo é ignorado' : undefined}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs font-medium border transition-colors',
                saldo === f.chave && !buscaAtiva
                  ? 'bg-[#0B6E99] text-white border-[#0B6E99]'
                  : 'bg-white text-slate-600 border-slate-300 hover:border-[#0B6E99]',
                buscaAtiva && 'opacity-40 cursor-not-allowed',
              )}
            >
              {f.rotulo}
            </button>
          ))}
          {buscaAtiva && (
            <span className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5">
              busca ativa — filtro de saldo ignorado
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setBusca('')
              }}
              placeholder="Buscar item (código, descrição, categoria, grupo)"
              className="h-8 w-full pl-7 pr-7 text-xs border border-slate-300 rounded-md bg-white"
            />
            {busca && (
              <button
                type="button"
                onClick={() => setBusca('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                title="Limpar busca (Esc)"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <Badge variant="outline" className="font-mono font-normal">
            {contador}
          </Badge>
          {total.sem_saldo > 0 && (
            <Badge
              variant="outline"
              className="font-normal border-amber-300 text-amber-800 bg-amber-50"
              title="Linhas com Estoque Real nulo: aparecem como — e não entram em soma nem no filtro de saldo."
            >
              {formatNumber(total.sem_saldo)} sem saldo
            </Badge>
          )}
          {carregando && <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-400" />}
        </div>

        <div className="flex items-start gap-1.5 text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-md p-2">
          <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-400" />
          <span>
            Clique em um nó para abrir. O subtotal de cada nó é a soma dos itens visíveis abaixo
            dele; <strong>Saldo</strong> é a coluna Estoque Real da planilha e não é recalculado. Nó
            sem item visível não aparece.
          </span>
        </div>
      </div>

      {/* ---------------- tabela ---------------- */}
      <div className="rounded-lg border border-slate-200 bg-white shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-slate-100 text-slate-600">
                <th className="text-left p-2 font-semibold sticky left-0 bg-slate-100 z-10 min-w-[320px]">
                  Estrutura
                </th>
                <th className="text-right p-2 font-semibold whitespace-nowrap min-w-[110px]">
                  <span style={{ color: ROLAND_BLUE }}>Em Estoque</span>
                </th>
                <th className="text-right p-2 font-semibold whitespace-nowrap min-w-[130px]">
                  <span style={{ color: AMBER_ACCENT }}>Pedido (trânsito)</span>
                </th>
                <th className="text-right p-2 font-semibold whitespace-nowrap min-w-[140px]">
                  <span style={{ color: SLATE_MUTED }}>Confirmado (carteira)</span>
                </th>
                <th className="text-right p-2 font-semibold whitespace-nowrap min-w-[140px]">
                  <span style={{ color: EMERALD_OK }}>{ROTULO_SALDO}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {carregando && !dados ? (
                <tr>
                  <td colSpan={5} className="p-8 text-center text-slate-400">
                    <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2" />
                    Carregando relatório…
                  </td>
                </tr>
              ) : erro ? (
                <tr>
                  <td colSpan={5} className="p-8 text-center text-red-600">
                    <AlertTriangle className="w-5 h-5 mx-auto mb-2" />
                    {erro}
                  </td>
                </tr>
              ) : nos.length === 0 ? (
                <tr>
                  <td colSpan={5} className="p-8 text-center text-slate-400">
                    {buscaAtiva ? (
                      <div>
                        <div>
                          Nenhum item encontrado para <strong>“{busca}”</strong>.
                        </div>
                        <button
                          type="button"
                          onClick={() => setBusca('')}
                          className="text-[11px] mt-1 text-[#0B6E99] underline"
                        >
                          Limpar busca
                        </button>
                      </div>
                    ) : (
                      <div>Nenhuma linha no recorte atual.</div>
                    )}
                  </td>
                </tr>
              ) : (
                nos.map((no, idx) => (
                  <LinhaNo
                    key={no.id}
                    no={no}
                    aberto={abertosEfetivos.has(no.id)}
                    onAlternar={alternar}
                    tokens={tokens}
                    zebra={idx % 2 === 1}
                  />
                ))
              )}
            </tbody>
            {nos.length > 0 && (
              <tfoot>
                <tr className="bg-slate-100 font-bold text-slate-800 border-t-2 border-slate-300">
                  <td className="p-2 sticky left-0 bg-slate-100">
                    TOTAL
                    <span className="ml-1.5 text-[10px] font-normal text-slate-500">
                      {formatNumber(total.folhas)} linhas visíveis
                    </span>
                  </td>
                  <td className="p-2 text-right tabular-nums">{formatNumber(total.em_estoque)}</td>
                  <td className="p-2 text-right tabular-nums">{formatNumber(total.transito)}</td>
                  <td className="p-2 text-right tabular-nums">{formatNumber(total.aberto)}</td>
                  <td
                    className={cn(
                      'p-2 text-right tabular-nums',
                      total.saldo < 0 ? 'text-red-600' : 'text-emerald-700',
                    )}
                  >
                    {formatNumber(total.saldo)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>

        {truncado && (
          <div className="flex items-center justify-between gap-2 border-t border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-800">
            <span>
              Mostrando as primeiras {formatNumber(LIMITE_BUSCA)} linhas de{' '}
              {formatNumber(filtradas.length)}.
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-6 text-[11px]"
              onClick={() => setMostrarMais(true)}
            >
              Mostrar todas
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

/* ------------------------------ linha da árvore ------------------------------ */

function LinhaNo({
  no,
  aberto,
  onAlternar,
  tokens,
  zebra,
}: {
  no: NoArvore
  aberto: boolean
  onAlternar: (id: string) => void
  tokens: string[]
  zebra: boolean
}) {
  const temFilhos = no.filhos.length > 0
  const ehItem = no.dimensao === 'item'
  const recuo = (no.nivel - 1) * 14
  const sub = no.sub

  return (
    <tr
      className={cn(
        'border-t border-slate-100',
        ehItem ? 'text-[11px]' : 'text-xs font-semibold',
        ehItem ? (zebra ? 'bg-slate-50/60' : 'bg-white') : 'bg-slate-50',
        temFilhos && 'cursor-pointer hover:bg-blue-50/50',
      )}
      onClick={temFilhos ? () => onAlternar(no.id) : undefined}
    >
      <td className="p-2 sticky left-0" style={{ paddingLeft: 8 + recuo }}>
        <div className="flex items-start gap-1">
          <span className="w-3.5 shrink-0 mt-0.5 text-slate-400">
            {temFilhos ? (
              aberto ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )
            ) : null}
          </span>
          {ehItem ? (
            <span className="min-w-0">
              <span className="font-mono font-normal text-slate-500">{no.valor}</span>
              <span className="mx-1 text-slate-300">·</span>
              <span className="font-normal text-slate-700">
                <Destaque texto={no.rotulo} tokens={tokens} />
              </span>
            </span>
          ) : (
            <span className="min-w-0 flex items-center gap-1.5">
              <span className="text-slate-900">
                {no.dimensao === 'categoria' ? 'Categoria: ' : ''}
                {no.dimensao === 'grupo' ? 'Grupo: ' : ''}
                {no.rotulo}
              </span>
              <span className="text-[10px] font-normal text-slate-400">
                {formatNumber(sub.folhas)}
              </span>
            </span>
          )}
        </div>
      </td>
      <td className="p-2 text-right tabular-nums font-normal text-slate-700">
        {formatNumber(sub.em_estoque)}
      </td>
      <td className="p-2 text-right tabular-nums font-normal text-slate-700">
        {formatNumber(sub.transito)}
      </td>
      <td className="p-2 text-right tabular-nums font-normal text-slate-700">
        {formatNumber(sub.aberto)}
      </td>
      <td
        className={cn(
          'p-2 text-right tabular-nums',
          sub.sem_saldo > 0 && sub.folhas === sub.sem_saldo
            ? 'font-normal text-slate-400'
            : sub.saldo < 0
              ? 'font-semibold text-red-600'
              : 'font-normal text-slate-700',
        )}
        title={sub.sem_saldo > 0 ? `${sub.sem_saldo} linha(s) sem saldo (—)` : undefined}
      >
        {sub.sem_saldo > 0 && sub.folhas === sub.sem_saldo ? '—' : formatNumber(sub.saldo)}
      </td>
    </tr>
  )
}

/**
 * Realça o termo buscado no rótulo do item.
 *
 * Compara PALAVRA a palavra no texto normalizado: acento e caixa não atrapalham,
 * e o recorte nunca cai no meio de uma palavra por causa da diferença de
 * comprimento entre "ç" e "c" (o erro clássico de recortar pelo índice do texto
 * normalizado).
 */
function Destaque({ texto, tokens }: { texto: string; tokens: string[] }) {
  if (tokens.length === 0 || !texto) return <>{texto}</>

  const partes: Array<{ t: string; marca: boolean }> = []
  const palavras = texto.split(/(\s+)/)

  for (let i = 0; i < palavras.length; i++) {
    const palavra = palavras[i]
    if (!palavra.trim()) {
      partes.push({ t: palavra, marca: false })
      continue
    }
    const norm = normalizar(palavra)
    const marca = tokens.some((t) => t.length >= 2 && norm.indexOf(t) >= 0)
    partes.push({ t: palavra, marca })
  }

  return (
    <>
      {partes.map((p, i) =>
        p.marca ? (
          <mark key={i} className="bg-amber-200 text-slate-900 rounded-sm px-0.5">
            {p.t}
          </mark>
        ) : (
          <span key={i}>{p.t}</span>
        ),
      )}
    </>
  )
}
