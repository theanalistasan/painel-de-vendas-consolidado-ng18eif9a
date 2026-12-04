import React, { useMemo, useState, useEffect, useRef } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { formatCurrency, formatNumber } from '@/lib/formatters'
import { cn } from '@/lib/utils'
import type { ValorImobilizadoItem } from '@/services/estoqueReal'

/**
 * Hierarquia do relatório "Maior valor imobilizado": Grupo → Subgrupo →
 * Descrição → itens. Cada nó guarda a soma de Valor (custo), Qtd e demais
 * indicadores de TODOS os itens daquele nível — assim, expandir ou recolher
 * mantém os totais do nível sempre visíveis e coerentes com o agrupamento.
 *
 * Os números vêm da lista já agregada por item (ValorImobilizadoItem), então
 * nenhuma chamada nova ao backend é necessária.
 */

type NoGrupo = {
  id: string
  nome: string
  itens: number
  qtd: number
  transito: number
  aberto: number
  real: number
  valor: number
  subgrupos: NoSubgrupo[]
}

type NoSubgrupo = {
  id: string
  nome: string
  itens: number
  qtd: number
  transito: number
  aberto: number
  real: number
  valor: number
  descricoes: NoDescricao[]
}

type NoDescricao = {
  id: string
  nome: string
  itens: number
  qtd: number
  transito: number
  aberto: number
  real: number
  valor: number
  linhas: ValorImobilizadoItem[]
}

const GRUPO_VAZIO = '— (sem grupo)'
const SUBGRUPO_VAZIO = '— (sem subgrupo)'

const soma = (n: {
  qtd: number
  transito: number
  aberto: number
  real: number
  valor: number
}) => ({
  qtd: n.qtd,
  transito: n.transito,
  aberto: n.aberto,
  real: n.real,
  valor: n.valor,
})

function somarItem(
  alvo: {
    itens: number
    qtd: number
    transito: number
    aberto: number
    real: number
    valor: number
  },
  t: ValorImobilizadoItem,
) {
  alvo.itens += 1
  alvo.qtd += t.qtd || 0
  alvo.transito += t.transito || 0
  alvo.aberto += t.aberto || 0
  alvo.real += t.real || 0
  alvo.valor += t.valor || 0
}

function montarArvore(itens: ValorImobilizadoItem[]) {
  const gruposMap = new Map<string, NoGrupo>()

  for (const t of itens) {
    const gNome = (t.nome_grupo || '').trim() || GRUPO_VAZIO
    const sNome = (t.nome_subgrupo || '').trim() || SUBGRUPO_VAZIO

    let g = gruposMap.get(gNome)
    if (!g) {
      g = {
        id: 'g:' + gNome,
        nome: gNome,
        itens: 0,
        qtd: 0,
        transito: 0,
        aberto: 0,
        real: 0,
        valor: 0,
        subgrupos: [],
      }
      gruposMap.set(gNome, g)
    }
    somarItem(g, t)

    let s = g.subgrupos.find((x) => x.nome === sNome)
    if (!s) {
      s = {
        id: g.id + '|s:' + sNome,
        nome: sNome,
        itens: 0,
        qtd: 0,
        transito: 0,
        aberto: 0,
        real: 0,
        valor: 0,
        descricoes: [],
      }
      g.subgrupos.push(s)
    }
    somarItem(s, t)

    const dNome = (t.descricao_item || '').trim() || '— (sem descrição)'
    let d = s.descricoes.find((x) => x.nome === dNome)
    if (!d) {
      d = {
        id: s.id + '|d:' + dNome,
        nome: dNome,
        itens: 0,
        qtd: 0,
        transito: 0,
        aberto: 0,
        real: 0,
        valor: 0,
        linhas: [],
      }
      s.descricoes.push(d)
    }
    somarItem(d, t)
    d.linhas.push(t)
  }

  // Ordenação por Valor (custo) DESC em todos os níveis: primeiro o que mais
  // imobiliza dinheiro — o mesmo critério do relatório plano.
  const grupos = Array.from(gruposMap.values())
    .sort((a, b) => b.valor - a.valor || a.nome.localeCompare(b.nome, 'pt-BR'))
    .map((g) => ({
      ...soma(g),
      id: g.id,
      nome: g.nome,
      itens: g.itens,
      subgrupos: g.subgrupos
        .sort((a, b) => b.valor - a.valor || a.nome.localeCompare(b.nome, 'pt-BR'))
        .map((s) => ({
          ...soma(s),
          id: s.id,
          nome: s.nome,
          itens: s.itens,
          descricoes: s.descricoes
            .sort((a, b) => b.valor - a.valor || a.nome.localeCompare(b.nome, 'pt-BR'))
            .map((d) => ({ ...soma(d), id: d.id, nome: d.nome, itens: d.itens, linhas: d.linhas })),
        })),
    }))

  return grupos
}

export type ValorImobilizadoArvoreProps = {
  itens: ValorImobilizadoItem[]
  loading: boolean
}

export function ValorImobilizadoArvore({ itens, loading }: ValorImobilizadoArvoreProps) {
  const grupos = useMemo(() => montarArvore(itens), [itens])

  // Estado inicial: só o primeiro Grupo aberto (um nível), os demais recolhidos
  // — o mesmo comportamento da árvore do Relatório. Expandido por completo, um
  // recorte inteiro entregaria milhares de linhas.
  const [abertos, setAbertos] = useState<Set<string>>(new Set())
  const inicializou = useRef(false)
  useEffect(() => {
    if (inicializou.current || loading || grupos.length === 0) return
    inicializou.current = true
    const primeiro = grupos[0]
    if (primeiro && primeiro.subgrupos.length > 0) setAbertos(new Set([primeiro.id]))
  }, [grupos, loading])

  const alternar = (id: string) => {
    setAbertos((atual) => {
      const novo = new Set(atual)
      if (novo.has(id)) novo.delete(id)
      else novo.add(id)
      return novo
    })
  }

  const expandirTudo = () => {
    const ids: string[] = []
    for (const g of grupos) {
      ids.push(g.id)
      for (const s of g.subgrupos) {
        ids.push(s.id)
        for (const d of s.descricoes) ids.push(d.id)
      }
    }
    setAbertos(new Set(ids))
  }

  const recolherTudo = () => setAbertos(new Set())

  if (loading) {
    return <div className="p-8 text-center text-slate-400">Carregando o relatório…</div>
  }

  if (grupos.length === 0) {
    return (
      <div className="p-8 text-center text-slate-400">
        Nenhum item com valor de estoque no recorte atual.
      </div>
    )
  }

  return (
    <div>
      <div className="flex items-center gap-1 pb-2">
        <button
          type="button"
          onClick={expandirTudo}
          className="text-[11px] text-slate-600 hover:text-[#0B6E99] underline-offset-2 hover:underline cursor-pointer"
        >
          Expandir todos
        </button>
        <span className="text-slate-300 text-[11px]">·</span>
        <button
          type="button"
          onClick={recolherTudo}
          className="text-[11px] text-slate-600 hover:text-[#0B6E99] underline-offset-2 hover:underline cursor-pointer"
        >
          Recolher todos
        </button>
      </div>
      <table className="w-full text-xs">
        <thead className="text-slate-500 bg-slate-100">
          <tr>
            <th className="text-left p-2 font-semibold min-w-[280px]">
              Grupo / Subgrupo / Descrição
            </th>
            <th className="text-left p-2 font-semibold whitespace-nowrap">Item (código)</th>
            <th className="text-right p-2 font-semibold whitespace-nowrap">Custo Unit.</th>
            <th className="text-right p-2 font-semibold whitespace-nowrap">Qtd</th>
            <th className="text-right p-2 font-semibold whitespace-nowrap">Trânsito</th>
            <th className="text-right p-2 font-semibold whitespace-nowrap">Pedidos</th>
            <th className="text-right p-2 font-semibold whitespace-nowrap">Estoque Real</th>
            <th className="text-right p-2 font-bold text-[#0B6E99] whitespace-nowrap bg-blue-50">
              Valor (custo)
            </th>
          </tr>
        </thead>
        <tbody>
          {grupos.map((g, gi) => (
            <GrupoLinhas
              key={g.id}
              grupo={g}
              abertos={abertos}
              onAlternar={alternar}
              zebra={gi % 2 === 1}
            />
          ))}
        </tbody>
        <tfoot>
          <tr className="bg-slate-100 font-bold text-slate-700 border-t-2 border-slate-300">
            <td className="p-2" colSpan={2}>
              TOTAL DO RECORTE{' '}
              <span className="font-normal text-slate-500">
                ({formatNumber(itens.length)} itens)
              </span>
            </td>
            <td className="p-2 text-right">—</td>
            <td className="p-2 text-right tabular-nums">
              {formatNumber(grupos.reduce((acc, g) => acc + g.qtd, 0))}
            </td>
            {/* Trânsito, Pedidos e Estoque Real por depósito já aparecem na
                matriz acima; repetir aqui somaria recortes diferentes. */}
            <td className="p-2 text-right">—</td>
            <td className="p-2 text-right">—</td>
            <td className="p-2 text-right">—</td>
            <td className="p-2 text-right tabular-nums bg-blue-50">
              {formatCurrency(grupos.reduce((acc, g) => acc + g.valor, 0))}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

function GrupoLinhas({
  grupo,
  abertos,
  onAlternar,
  zebra,
}: {
  grupo: ReturnType<typeof montarArvore>[number]
  abertos: Set<string>
  onAlternar: (id: string) => void
  zebra: boolean
}) {
  const aberto = abertos.has(grupo.id)
  const mostraItens = aberto

  return (
    <>
      <LinhaNivel
        id={grupo.id}
        nivel={1}
        rotulo={grupo.nome}
        iconeNivel="grupo"
        itens={grupo.itens}
        totais={soma(grupo)}
        temFilhos={grupo.subgrupos.length > 0}
        aberto={aberto}
        onAlternar={onAlternar}
        bg={zebra ? 'bg-slate-50' : 'bg-white'}
        forte
      />
      {mostraItens &&
        grupo.subgrupos.map((s) => (
          <SubgrupoLinhas key={s.id} subgrupo={s} abertos={abertos} onAlternar={onAlternar} />
        ))}
    </>
  )
}

function SubgrupoLinhas({
  subgrupo,
  abertos,
  onAlternar,
}: {
  subgrupo: ReturnType<typeof montarArvore>[number]['subgrupos'][number]
  abertos: Set<string>
  onAlternar: (id: string) => void
}) {
  const aberto = abertos.has(subgrupo.id)
  return (
    <>
      <LinhaNivel
        id={subgrupo.id}
        nivel={2}
        rotulo={subgrupo.nome}
        iconeNivel="subgrupo"
        itens={subgrupo.itens}
        totais={soma(subgrupo)}
        temFilhos={subgrupo.descricoes.length > 0}
        aberto={aberto}
        onAlternar={onAlternar}
        bg="bg-slate-50/70"
      />
      {aberto &&
        subgrupo.descricoes.map((d) => (
          <DescricaoLinhas key={d.id} descricao={d} abertos={abertos} onAlternar={onAlternar} />
        ))}
    </>
  )
}

function DescricaoLinhas({
  descricao,
  abertos,
  onAlternar,
}: {
  descricao: ReturnType<typeof montarArvore>[number]['subgrupos'][number]['descricoes'][number]
  abertos: Set<string>
  onAlternar: (id: string) => void
}) {
  const aberto = abertos.has(descricao.id)
  return (
    <>
      <LinhaNivel
        id={descricao.id}
        nivel={3}
        rotulo={descricao.nome}
        iconeNivel="descricao"
        itens={descricao.itens}
        totais={soma(descricao)}
        temFilhos={descricao.linhas.length > 0}
        aberto={aberto}
        onAlternar={onAlternar}
        bg="bg-white"
      />
      {aberto &&
        descricao.linhas.map((t) => (
          <tr
            key={t.codigo_item}
            className="border-t border-slate-100 text-[11px] bg-slate-50/40 hover:bg-slate-100/60"
          >
            <td className="p-1.5" />
            <td className="p-1.5 font-mono whitespace-nowrap">{t.codigo_item}</td>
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
                (t.real || 0) < 0 && 'text-red-600 font-semibold',
              )}
            >
              {formatNumber(t.real)}
            </td>
            <td className="p-1.5 text-right font-semibold tabular-nums bg-blue-50/40">
              {formatCurrency(t.valor)}
            </td>
          </tr>
        ))}
    </>
  )
}

function LinhaNivel({
  id,
  nivel,
  rotulo,
  iconeNivel,
  itens,
  totais,
  temFilhos,
  aberto,
  onAlternar,
  bg,
  forte,
}: {
  id: string
  nivel: 1 | 2 | 3
  rotulo: string
  iconeNivel: 'grupo' | 'subgrupo' | 'descricao'
  itens: number
  totais: { qtd: number; transito: number; aberto: number; real: number; valor: number }
  temFilhos: boolean
  aberto: boolean
  onAlternar: (id: string) => void
  bg: string
  forte?: boolean
}) {
  const recuo = (nivel - 1) * 16
  const rotuloPrefixo = iconeNivel === 'grupo' ? '' : iconeNivel === 'subgrupo' ? '' : ''
  return (
    <tr
      className={cn(
        'border-t border-slate-200 text-xs font-semibold cursor-pointer hover:bg-blue-50/50',
        bg,
      )}
      onClick={() => onAlternar(id)}
    >
      <td className="p-2 sticky left-0" style={{ paddingLeft: 8 + recuo }}>
        <div className="flex items-center gap-1">
          <span className="w-3.5 shrink-0 text-slate-400">
            {temFilhos ? (
              aberto ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )
            ) : null}
          </span>
          <span className={cn('text-slate-900', forte ? 'font-bold' : 'font-semibold')}>
            {rotuloPrefixo}
            {rotulo}
          </span>
          <span className="text-[10px] font-normal text-slate-400">{formatNumber(itens)}</span>
        </div>
      </td>
      <td className="p-2 text-slate-400 font-normal">—</td>
      <td className="p-2 text-right text-slate-400 font-normal">—</td>
      <td className="p-2 text-right tabular-nums text-slate-700">{formatNumber(totais.qtd)}</td>
      <td className="p-2 text-right tabular-nums text-amber-700/80">
        {formatNumber(totais.transito)}
      </td>
      <td className="p-2 text-right tabular-nums text-slate-600">{formatNumber(totais.aberto)}</td>
      <td className="p-2 text-right tabular-nums text-slate-700">{formatNumber(totais.real)}</td>
      <td className="p-2 text-right font-bold tabular-nums bg-blue-50/60 text-[#0B6E99]">
        {formatCurrency(totais.valor)}
      </td>
    </tr>
  )
}
