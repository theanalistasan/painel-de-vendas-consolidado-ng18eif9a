import React, { useMemo, useState, useEffect, useRef } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { formatCurrency, formatNumber } from '@/lib/formatters'
import { cn } from '@/lib/utils'
import type { ValorImobilizadoItem } from '@/services/estoqueReal'

/**
 * Hierarquia do relatório "Maior valor imobilizado":
 * Grupo → Depósito → Subgrupo → Descrição → itens.
 *
 * O nível Depósito (pedido do Silvio, 14/12) fica logo abaixo do Grupo, para
 * responder "quais itens deste grupo estão em cada depósito?". Ele foi posto
 * em segundo nível, e não no fim, porque a pergunta que a tela responde é de
 * onde está o dinheiro imobilizado: grupo define o tipo de material, depósito
 * define onde ele está parado.
 *
 * ⚠ INVARIANTE: o total de um nó é sempre a soma dos seus filhos, e o TOTAL DO
 * RECORTE é a soma dos totais por ITEM (não dos nós de depósito). Um item que
 * existe em dois depósitos aparece nos dois ramos; somar os ramos contaria o
 * item duas vezes. Por isso o rodapé soma os itens distintos, e cada nó de
 * depósito mostra a sua própria carga.
 */

type Totais = {
  qtd: number
  transito: number
  aberto: number
  real: number
  valor: number
}

type NoDescricao = Totais & {
  id: string
  nome: string
  itens: number
  linhas: ValorImobilizadoItem[]
}

type NoSubgrupo = Totais & {
  id: string
  nome: string
  itens: number
  descricoes: NoDescricao[]
}

type NoDeposito = Totais & {
  id: string
  nome: string
  itens: number
  subgrupos: NoSubgrupo[]
}

type NoGrupo = Totais & {
  id: string
  nome: string
  itens: number
  depositos: NoDeposito[]
}

const GRUPO_VAZIO = '— (sem grupo)'
const SUBGRUPO_VAZIO = '— (sem subgrupo)'
const DEPOSITO_VAZIO = '— (sem depósito)'

const ZERO: Totais = { qtd: 0, transito: 0, aberto: 0, real: 0, valor: 0 }

const soma = (n: Totais): Totais => ({
  qtd: n.qtd,
  transito: n.transito,
  aberto: n.aberto,
  real: n.real,
  valor: n.valor,
})

function somarTotais(
  alvo: { itens: number } & Totais,
  v: { qtd: number; transito: number; aberto: number; real: number; valor: number },
) {
  alvo.itens += 1
  alvo.qtd += v.qtd || 0
  alvo.transito += v.transito || 0
  alvo.aberto += v.aberto || 0
  alvo.real += v.real || 0
  alvo.valor += v.valor || 0
}

/**
 * Monta a árvore a partir da lista de itens, cada um com a sua quebra por
 * depósito. Um item aparece em cada depósito onde tem linha; o nó de depósito
 * acumula apenas aqueles valores (não o total do item), senão o item seria
 * contado uma vez por depósito dentro do próprio depósito.
 */
function montarArvore(itens: ValorImobilizadoItem[]): NoGrupo[] {
  const gruposMap = new Map<string, NoGrupo>()

  for (const t of itens) {
    const gNome = (t.nome_grupo || '').trim() || GRUPO_VAZIO
    const sNome = (t.nome_subgrupo || '').trim() || SUBGRUPO_VAZIO

    // Quebra por depósito: se o backend não mandou (item antigo em cache ou
    // sem linha em OITW), cai num único nó "sem depósito" com o total do item,
    // para nenhum valor sumir da árvore.
    const quebra =
      Array.isArray(t.por_deposito) && t.por_deposito.length > 0
        ? t.por_deposito
        : [
            {
              deposito: '',
              qtd: t.qtd || 0,
              transito: t.transito || 0,
              aberto: t.aberto || 0,
              real: t.real || 0,
              valor: t.valor || 0,
            },
          ]

    let g = gruposMap.get(gNome)
    if (!g) {
      g = {
        id: 'g:' + gNome,
        nome: gNome,
        itens: 0,
        ...ZERO,
        depositos: [],
      }
      gruposMap.set(gNome, g)
    }
    // O grupo acumula o item UMA vez, com o total dele.
    somarTotais(g, t)

    for (const d of quebra) {
      const dNome = (d.deposito || '').trim()
      const dChave = dNome || DEPOSITO_VAZIO
      let noDep = g.depositos.find((x) => x.nome === dChave)
      if (!noDep) {
        noDep = {
          id: g.id + '|dep:' + dChave,
          nome: dChave,
          itens: 0,
          ...ZERO,
          subgrupos: [],
        }
        g.depositos.push(noDep)
      }
      somarTotais(noDep, d)

      let s = noDep.subgrupos.find((x) => x.nome === sNome)
      if (!s) {
        s = {
          id: noDep.id + '|s:' + sNome,
          nome: sNome,
          itens: 0,
          ...ZERO,
          descricoes: [],
        }
        noDep.subgrupos.push(s)
      }
      somarTotais(s, d)

      const dDesc = (t.descricao_item || '').trim() || '— (sem descrição)'
      let desc = s.descricoes.find((x) => x.nome === dDesc)
      if (!desc) {
        desc = {
          id: s.id + '|d:' + dDesc,
          nome: dDesc,
          itens: 0,
          ...ZERO,
          linhas: [],
        }
        s.descricoes.push(desc)
      }
      somarTotais(desc, d)
      // A folha leva SÓ os valores daquele depósito — é o que a linha exibe.
      desc.linhas.push({
        ...t,
        qtd: d.qtd,
        transito: d.transito,
        aberto: d.aberto,
        real: d.real,
        valor: d.valor,
      })
    }
  }

  // Ordenação por Valor (custo) DESC em todos os níveis: primeiro o que mais
  // imobiliza dinheiro — o mesmo critério do relatório plano.
  const ordem = (a: { valor: number; nome: string }, b: { valor: number; nome: string }) =>
    b.valor - a.valor || a.nome.localeCompare(b.nome, 'pt-BR')

  return Array.from(gruposMap.values())
    .sort(ordem)
    .map((g) => ({
      ...soma(g),
      id: g.id,
      nome: g.nome,
      itens: g.itens,
      depositos: g.depositos.sort(ordem).map((nd) => ({
        ...soma(nd),
        id: nd.id,
        nome: nd.nome,
        itens: nd.itens,
        subgrupos: nd.subgrupos.sort(ordem).map((s) => ({
          ...soma(s),
          id: s.id,
          nome: s.nome,
          itens: s.itens,
          descricoes: s.descricoes.sort(ordem).map((d) => ({
            ...soma(d),
            id: d.id,
            nome: d.nome,
            itens: d.itens,
            linhas: d.linhas.sort(
              (a, b) => b.valor - a.valor || a.codigo_item.localeCompare(b.codigo_item),
            ),
          })),
        })),
      })),
    }))
}

export type ValorImobilizadoArvoreProps = {
  itens: ValorImobilizadoItem[]
  loading: boolean
  /** Depósitos selecionados no filtro — usado só para rótulo amigável. */
  depositos?: Array<{ codigo: string; rotulo: string; nome: string }>
}

export function ValorImobilizadoArvore({ itens, loading, depositos }: ValorImobilizadoArvoreProps) {
  const grupos = useMemo(() => montarArvore(itens), [itens])

  const rotuloDeposito = (codigo: string) => {
    if (!codigo) return DEPOSITO_VAZIO
    const d = (depositos || []).find((x) => x.codigo === codigo)
    if (d) return d.rotulo || d.nome || codigo
    return 'Depósito ' + codigo
  }

  // Estado inicial: só o primeiro Grupo aberto (um nível), os demais recolhidos
  // — mesmo comportamento da árvore do Relatório. Expandido por completo, um
  // recorte inteiro entregaria milhares de linhas.
  const [abertos, setAbertos] = useState<Set<string>>(new Set())
  const inicializou = useRef(false)
  useEffect(() => {
    if (inicializou.current || loading || grupos.length === 0) return
    inicializou.current = true
    const primeiro = grupos[0]
    if (primeiro && primeiro.depositos.length > 0) setAbertos(new Set([primeiro.id]))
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
      for (const nd of g.depositos) {
        ids.push(nd.id)
        for (const s of nd.subgrupos) {
          ids.push(s.id)
          for (const d of s.descricoes) ids.push(d.id)
        }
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

  // O rodapé soma os ITENS (não os nós de depósito): um item em dois depósitos
  // apareceria duas vezes se somássemos os ramos.
  const totQtd = itens.reduce((acc, t) => acc + (t.qtd || 0), 0)
  const totValor = itens.reduce((acc, t) => acc + (t.valor || 0), 0)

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
        <span className="ml-2 text-[10px] text-slate-400">
          Hierarquia: Grupo → Depósito → Subgrupo → Descrição → item
        </span>
      </div>
      <table className="w-full text-xs">
        <thead className="text-slate-500 bg-slate-100">
          <tr>
            <th className="text-left p-2 font-semibold min-w-[300px]">
              Grupo / Depósito / Subgrupo / Descrição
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
              rotuloDeposito={rotuloDeposito}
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
            <td className="p-2 text-right tabular-nums">{formatNumber(totQtd)}</td>
            {/* Trânsito, Pedidos e Estoque Real por depósito aparecem na matriz;
                repetir aqui somaria recortes diferentes. */}
            <td className="p-2 text-right">—</td>
            <td className="p-2 text-right">—</td>
            <td className="p-2 text-right">—</td>
            <td className="p-2 text-right tabular-nums bg-blue-50">{formatCurrency(totValor)}</td>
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
  rotuloDeposito,
}: {
  grupo: NoGrupo
  abertos: Set<string>
  onAlternar: (id: string) => void
  zebra: boolean
  rotuloDeposito: (codigo: string) => string
}) {
  const aberto = abertos.has(grupo.id)
  return (
    <>
      <LinhaNivel
        id={grupo.id}
        nivel={1}
        rotulo={grupo.nome}
        itens={grupo.itens}
        totais={soma(grupo)}
        temFilhos={grupo.depositos.length > 0}
        aberto={aberto}
        onAlternar={onAlternar}
        bg={zebra ? 'bg-slate-50' : 'bg-white'}
        forte
      />
      {aberto &&
        grupo.depositos.map((nd) => (
          <DepositoLinhas
            key={nd.id}
            deposito={nd}
            abertos={abertos}
            onAlternar={onAlternar}
            rotulo={rotuloDeposito(nd.nome)}
          />
        ))}
    </>
  )
}

function DepositoLinhas({
  deposito,
  abertos,
  onAlternar,
  rotulo,
}: {
  deposito: NoDeposito
  abertos: Set<string>
  onAlternar: (id: string) => void
  rotulo: string
}) {
  const aberto = abertos.has(deposito.id)
  return (
    <>
      <LinhaNivel
        id={deposito.id}
        nivel={2}
        rotulo={'Depósito ' + rotulo}
        itens={deposito.itens}
        totais={soma(deposito)}
        temFilhos={deposito.subgrupos.length > 0}
        aberto={aberto}
        onAlternar={onAlternar}
        bg="bg-blue-50/40"
      />
      {aberto &&
        deposito.subgrupos.map((s) => (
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
  subgrupo: NoSubgrupo
  abertos: Set<string>
  onAlternar: (id: string) => void
}) {
  const aberto = abertos.has(subgrupo.id)
  return (
    <>
      <LinhaNivel
        id={subgrupo.id}
        nivel={3}
        rotulo={subgrupo.nome}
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
  descricao: NoDescricao
  abertos: Set<string>
  onAlternar: (id: string) => void
}) {
  const aberto = abertos.has(descricao.id)
  return (
    <>
      <LinhaNivel
        id={descricao.id}
        nivel={4}
        rotulo={descricao.nome}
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
  itens,
  totais,
  temFilhos,
  aberto,
  onAlternar,
  bg,
  forte,
}: {
  id: string
  nivel: 1 | 2 | 3 | 4
  rotulo: string
  itens: number
  totais: Totais
  temFilhos: boolean
  aberto: boolean
  onAlternar: (id: string) => void
  bg: string
  forte?: boolean
}) {
  const recuo = (nivel - 1) * 16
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
