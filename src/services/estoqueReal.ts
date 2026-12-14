import pb from '@/lib/pocketbase/client'
import { safeAuthRefresh } from '@/lib/pocketbase/auth-session'

/**
 * Área ESTOQUE REAL — visão de decisão do time Comercial.
 *
 * Regras que vêm do negócio (Silvio, 27/11) e que este arquivo apenas transporta:
 *  - Os quatro indicadores são EXIBIDOS como a planilha traz:
 *      Em Estoque · Estoque em Trânsito (coluna "Pedido") ·
 *      Pedidos em Aberto (coluna "Confirmado") · Estoque Real (coluna "Estoque Real")
 *  - Estoque Real NÃO é calculado. A soma das outras três colunas não fecha com
 *    ele, e isso é esperado.
 *  - A única agregação é o Total por item (soma dos depósitos visíveis).
 *  - Depósitos são dinâmicos: vêm da base, nunca de uma lista fixa.
 */

export interface DepositoInfo {
  codigo: string
  nome: string
  rotulo: string
  nomeCadastrado?: boolean
}

export interface EstoqueRealOpcoes {
  depositos: DepositoInfo[]
  grupos: string[]
  subgrupos: string[]
  ultimaCarga: string | null
  totalRegistros: number
}

/**
 * Situação do item — o que o Comercial quer ver no recorte. ESCOLHA ÚNICA.
 * `''` = Todos (sem filtro). Não confundir com os indicadores exibidos:
 * aqui é o critério de QUEM aparece, não o que é mostrado.
 */
export type EstoqueRealSituacao = '' | 'estoque' | 'transito' | 'aberto'

export interface EstoqueRealFiltros {
  depositos?: string[]
  grupos?: string[]
  subgrupos?: string[]
  itens?: string[]
  busca?: string
  situacao?: EstoqueRealSituacao
}

/** Os quatro valores de UM depósito para UM item. */
export interface ValoresDeposito {
  em_estoque: number
  transito: number
  aberto: number
  real: number
}

export interface EstoqueRealItem {
  codigo_item: string
  descricao_item: string
  nome_grupo: string
  nome_subgrupo: string
  custo_item: number
  ultima_venda: string
  total_em_estoque: number
  total_transito: number
  total_aberto: number
  total_real: number
  total_valor: number
  /**
   * Mapa depósito -> valores. Chave AUSENTE significa "o item não tem linha
   * naquele depósito" (a tela mostra "—"). Não confundir com zero.
   */
  por_deposito: Record<string, ValoresDeposito>
}

export interface EstoqueRealMatrizResult {
  depositos: DepositoInfo[]
  itens: EstoqueRealItem[]
  pagina: number
  porPagina: number
  totalItens: number
  totalPaginas: number
  totais: {
    em_estoque: number
    transito: number
    aberto: number
    real: number
    valor: number
  }
}

/**
 * Modo RELATÓRIO — dado PLANO (item × depósito).
 *
 * O servidor devolve as folhas sem agregação de nível, porque a hierarquia da
 * árvore é reordenável na tela: agregar por nível no SQL cravaria a ordem.
 * A montagem da árvore vive em `lib/estoqueArvore.ts`.
 */
export interface LinhaEstoqueArvore {
  codigo_item: string
  descricao_item: string
  nome_grupo: string
  nome_subgrupo: string
  deposito: string
  em_estoque: number
  transito: number
  aberto: number
  /** Coluna "Estoque Real" da planilha. NUNCA recalculado. */
  saldo: number
  /** true quando `estoque_liquido` é NULL na base: a tela mostra "—", não 0. */
  sem_saldo: boolean
}

export interface EstoqueRealArvoreResult {
  depositos: DepositoInfo[]
  linhas: LinhaEstoqueArvore[]
  totalLinhas: number
  totalItens: number
  /** Totais do recorte, do servidor: conferência do TOTAL montado na tela. */
  totais: {
    em_estoque: number
    transito: number
    aberto: number
    saldo: number
    sem_saldo: number
  }
  /** true quando o servidor cortou a lista pelo limite de segurança. */
  truncado: boolean
  ultimaCarga: string | null
}

export interface EstoqueRealDashboardResult {
  kpis: {
    itensDistintos: number
    emEstoque: number
    transito: number
    aberto: number
    real: number
    valorEstoque: number
    itensNegativos: number
    semUltimaVenda: number
  }
  porDeposito: Array<{
    deposito: string
    nome: string
    rotulo: string
    itens: number
    em_estoque: number
    transito: number
    aberto: number
    real: number
    valor: number
  }>
  valorPorGrupo: Array<{
    nome_grupo: string
    deposito: string
    valor: number
    qtd: number
    itens: number
  }>
  topValor: Array<{
    codigo_item: string
    descricao_item: string
    nome_grupo: string
    qtd: number
    real: number
    valor: number
  }>
  negativos: Array<{
    codigo_item: string
    descricao_item: string
    deposito: string
    nome: string
    real: number
  }>
}

export interface EstoqueRealVendasMesResult {
  serie: Array<{ mes: string; total: number }>
}

/** Valores de um item DENTRO de um depósito (quebra da árvore). */
export interface ValorImobilizadoDeposito {
  deposito: string
  qtd: number
  transito: number
  aberto: number
  real: number
  valor: number
}

/** Linha do relatório "Maior valor imobilizado (custo × quantidade)". */
export interface ValorImobilizadoItem {
  codigo_item: string
  descricao_item: string
  nome_grupo: string
  nome_subgrupo: string
  custo_item: number
  qtd: number
  transito: number
  aberto: number
  real: number
  valor: number
  /**
   * Quebra do item por depósito, para o nível "Depósito" da árvore.
   * A soma desta lista é igual aos campos acima (os totais do item).
   * Item sem linha em nenhum depósito vem com lista vazia.
   */
  por_deposito?: ValorImobilizadoDeposito[]
}

export interface ValorImobilizadoResult {
  itens: ValorImobilizadoItem[]
  totalItens: number
  /** true quando o servidor cortou a lista pelo `limite` pedido. */
  truncado?: boolean
  totais: { qtd: number; valor: number }
}

/** Colunas ordenáveis do relatório — usadas pelo cabeçalho e pelo CSV. */
export type ValorImobilizadoCampo =
  | 'codigo_item'
  | 'descricao_item'
  | 'nome_grupo'
  | 'nome_subgrupo'
  | 'custo_item'
  | 'qtd'
  | 'transito'
  | 'aberto'
  | 'real'
  | 'valor'

/** Repete uma chamada autenticada uma vez após refresh de sessão (padrão do projeto). */
async function withAuthRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status
    if (status === 401 || status === 403) {
      try {
        const refreshed = await safeAuthRefresh()
        if (refreshed && pb.authStore.isValid) {
          return await run()
        }
      } catch {
        throw err
      }
    }
    throw err
  }
}

export async function fetchEstoqueRealOpcoes(options?: {
  signal?: AbortSignal
}): Promise<EstoqueRealOpcoes> {
  return withAuthRetry(() =>
    pb.send<EstoqueRealOpcoes>('/backend/v1/estoque-real/opcoes', {
      method: 'GET',
      signal: options?.signal,
    }),
  )
}

export async function fetchEstoqueRealMatriz(params?: {
  filters?: EstoqueRealFiltros
  pagina?: number
  porPagina?: number
  ordenarPor?: string
  direcao?: 'asc' | 'desc'
  signal?: AbortSignal
}): Promise<EstoqueRealMatrizResult> {
  return withAuthRetry(() =>
    pb.send<EstoqueRealMatrizResult>('/backend/v1/estoque-real/matriz', {
      method: 'POST',
      body: {
        filters: params?.filters || {},
        pagina: params?.pagina ?? 1,
        porPagina: params?.porPagina ?? 50,
        ordenarPor: params?.ordenarPor || 'total_valor',
        direcao: params?.direcao || 'desc',
      },
      signal: params?.signal,
    }),
  )
}

export async function fetchEstoqueRealArvore(params?: {
  filters?: EstoqueRealFiltros
  signal?: AbortSignal
}): Promise<EstoqueRealArvoreResult> {
  return withAuthRetry(() =>
    pb.send<EstoqueRealArvoreResult>('/backend/v1/estoque-real/arvore', {
      method: 'POST',
      body: { filters: params?.filters || {} },
      signal: params?.signal,
    }),
  )
}

export async function fetchEstoqueRealDashboard(params?: {
  filters?: EstoqueRealFiltros
  signal?: AbortSignal
}): Promise<EstoqueRealDashboardResult> {
  return withAuthRetry(() =>
    pb.send<EstoqueRealDashboardResult>('/backend/v1/estoque-real/dashboard', {
      method: 'POST',
      body: { filters: params?.filters || {} },
      signal: params?.signal,
    }),
  )
}

/**
 * @param limite 0/omitido = lista completa. Com N, o servidor devolve os N
 * maiores por valor (payload pequeno). A tela usa N; a exportação usa completo.
 */
export async function fetchValorImobilizado(params?: {
  filters?: EstoqueRealFiltros
  limite?: number
  signal?: AbortSignal
}): Promise<ValorImobilizadoResult> {
  return withAuthRetry(() =>
    pb.send<ValorImobilizadoResult>('/backend/v1/estoque-real/valor-imobilizado', {
      method: 'POST',
      body: { filters: params?.filters || {}, limite: params?.limite || 0 },
      signal: params?.signal,
    }),
  )
}

export async function fetchEstoqueRealVendasMes(params?: {
  filters?: EstoqueRealFiltros
  meses?: number
  signal?: AbortSignal
}): Promise<EstoqueRealVendasMesResult> {
  return withAuthRetry(() =>
    pb.send<EstoqueRealVendasMesResult>('/backend/v1/estoque-real/vendas-mes', {
      method: 'POST',
      body: { filters: params?.filters || {}, meses: params?.meses ?? 12 },
      signal: params?.signal,
    }),
  )
}

/** Exporta a matriz (recorte inteiro, sem paginar) em CSV com ';' e vírgula decimal. */
export function estoqueRealParaCSV(depositos: DepositoInfo[], itens: EstoqueRealItem[]): string {
  const indicadores: Array<{ chave: keyof ValoresDeposito; rotulo: string }> = [
    { chave: 'em_estoque', rotulo: 'Em Estoque' },
    { chave: 'transito', rotulo: 'Estoque em Trânsito' },
    { chave: 'aberto', rotulo: 'Pedidos em Aberto' },
    { chave: 'real', rotulo: 'Estoque Real' },
  ]

  const num = (n: number) => n.toFixed(2).replace('.', ',')

  const cabecalho = [
    'Código do Item',
    'Descrição',
    'Grupo',
    'Subgrupo',
    'Indicador',
    ...depositos.map((d) => d.rotulo),
    'Total',
  ]

  const linhas: string[] = [cabecalho.join(';')]

  itens.forEach((item) => {
    indicadores.forEach((ind) => {
      const celulas = depositos.map((d) => {
        const v = item.por_deposito[d.codigo]
        // Sem linha no depósito = vazio no CSV (não é zero).
        return v ? num(v[ind.chave]) : ''
      })
      const totalMap: Record<string, number> = {
        em_estoque: item.total_em_estoque,
        transito: item.total_transito,
        aberto: item.total_aberto,
        real: item.total_real,
      }
      linhas.push(
        [
          item.codigo_item,
          '"' + String(item.descricao_item || '').replace(/"/g, '""') + '"',
          item.nome_grupo,
          item.nome_subgrupo,
          ind.rotulo,
          ...celulas,
          num(totalMap[ind.chave] ?? 0),
        ].join(';'),
      )
    })
  })

  return linhas.join('\r\n')
}

/** Número no padrão que o Excel pt-BR abre (vírgula decimal, sem milhar). */
const numeroCsv = (n: number) => (Number(n) || 0).toFixed(2).replace('.', ',')

/**
 * Exporta o relatório "Maior valor imobilizado (custo × quantidade)".
 * Uma linha por item + linha TOTAL, separador ';' e vírgula decimal — padrão
 * das exportações consolidadas do painel.
 * Respeita a ordenação aplicada na tela (o cliente reordena antes de chamar).
 */
export function valorImobilizadoParaCSV(itens: ValorImobilizadoItem[]): string {
  const cabecalho = [
    'Código do Item',
    'Descrição',
    'Grupo',
    'Subgrupo',
    'Custo Unitário',
    'Qtd em Estoque',
    'Estoque em Trânsito',
    'Pedidos em Aberto',
    'Estoque Real',
    'Valor (custo × quantidade)',
  ]

  const linhas: string[] = [cabecalho.join(';')]

  let totQtd = 0
  let totTransito = 0
  let totAberto = 0
  let totReal = 0
  let totValor = 0

  itens.forEach((t) => {
    totQtd += t.qtd || 0
    totTransito += t.transito || 0
    totAberto += t.aberto || 0
    totReal += t.real || 0
    totValor += t.valor || 0
    linhas.push(
      [
        t.codigo_item,
        '"' + String(t.descricao_item || '').replace(/"/g, '""') + '"',
        t.nome_grupo,
        t.nome_subgrupo,
        numeroCsv(t.custo_item),
        numeroCsv(t.qtd),
        numeroCsv(t.transito),
        numeroCsv(t.aberto),
        numeroCsv(t.real),
        numeroCsv(t.valor),
      ].join(';'),
    )
  })

  linhas.push(
    [
      'TOTAL',
      '"' + itens.length + ' itens"',
      '',
      '',
      '',
      numeroCsv(totQtd),
      numeroCsv(totTransito),
      numeroCsv(totAberto),
      numeroCsv(totReal),
      numeroCsv(totValor),
    ].join(';'),
  )

  return linhas.join('\r\n')
}
