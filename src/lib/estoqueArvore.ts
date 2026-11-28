/**
 * Montagem da ÁRVORE do modo Relatório do Estoque Real.
 *
 * Por que tudo aqui é feito em memória: a hierarquia é REORDENÁVEL (o usuário
 * escolhe qual dimensão é o nível 1, 2 e 3). Se o servidor agregasse por nível,
 * a ordem ficaria cravada no SQL e cada troca de nível custaria uma consulta
 * nova. O servidor entrega as folhas cruas (item × depósito) e daqui para baixo
 * a árvore, os subtotais e os filtros são montados sobre esse array — reordenar
 * passa a ser só trocar a ordem das chaves.
 *
 * Regras de negócio que este arquivo NÃO pode violar (Silvio, 27-28/11):
 *  - `saldo` é a coluna "Estoque Real" da planilha. Nunca é calculado, e o
 *    subtotal é a soma dessa coluna — nunca `em_estoque + transito - aberto`.
 *  - `sem_saldo` (estoque_liquido NULL na base) não é zero: fica fora dos
 *    filtros de saldo e fora da soma, e a tela mostra "—".
 *  - O filtro de saldo decide se a LINHA (item × depósito) aparece, nunca se
 *    uma célula aparece: esconder a coluna de um item faria o leitor achar que
 *    o valor é zero.
 *  - Nó que fica sem nenhuma folha visível não é renderizado, e o subtotal é
 *    sempre recalculado sobre o que sobrou.
 */

export type Dimensao = 'deposito' | 'categoria' | 'grupo'

/** Ordem dos níveis, do nível 1 ao 3. Sempre uma permutação de Dimensao. */
export type Hierarquia = Dimensao[]

export type FiltroSaldo = 'todos' | 'gt0' | 'neq0' | 'lt0'

/** Uma folha = um item em um depósito. Espelha a linha de /estoque-real/arvore. */
export interface LinhaEstoque {
  codigo_item: string
  descricao_item: string
  nome_grupo: string
  nome_subgrupo: string
  deposito: string
  em_estoque: number
  transito: number
  aberto: number
  saldo: number
  /** true quando `estoque_liquido` é NULL na base (coluna ausente no arquivo). */
  sem_saldo?: boolean
}

export interface LinhaPreparada extends LinhaEstoque {
  /** Texto normalizado usado pela busca livre. */
  _busca: string
}

export interface Totais {
  em_estoque: number
  transito: number
  aberto: number
  saldo: number
  /** Quantas folhas somadas (não confundir com quantos itens). */
  folhas: number
  /** Folhas com saldo NULL — não entram em `saldo`. */
  sem_saldo: number
}

export interface NoArvore {
  /** Caminho estável (dimensão:valor/…) — é a chave de expansão. */
  id: string
  nivel: number
  dimensao: Dimensao | 'item' | 'raiz'
  /** Valor bruto da dimensão (código do depósito, nome do grupo…). */
  valor: string
  rotulo: string
  /** Só preenchido no nó de item (a folha propriamente dita). */
  linha?: LinhaPreparada
  filhos: NoArvore[]
  sub: Totais
}

export const DIMENSOES: ReadonlyArray<{ chave: Dimensao; rotulo: string }> = [
  { chave: 'deposito', rotulo: 'Depósito' },
  { chave: 'categoria', rotulo: 'Categoria' },
  { chave: 'grupo', rotulo: 'Grupo' },
]

export const HIERARQUIA_PADRAO: Hierarquia = ['deposito', 'categoria', 'grupo']

export const FILTROS_SALDO: ReadonlyArray<{ chave: FiltroSaldo; rotulo: string }> = [
  { chave: 'todos', rotulo: 'Todos' },
  { chave: 'gt0', rotulo: 'Saldo > 0' },
  { chave: 'neq0', rotulo: 'Saldo ≠ 0' },
  { chave: 'lt0', rotulo: 'Saldo < 0' },
]

/** minúsculas, sem acento, pontuação → espaço. Mesma ideia do `norm()` do importador. */
export function normalizar(valor: unknown): string {
  return String(valor ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Quebra a busca em tokens. Vazio = sem busca. */
export function tokensBusca(termo: string): string[] {
  const t = normalizar(termo)
  return t ? t.split(' ').filter(Boolean) : []
}

/**
 * Pré-computa o texto de busca de cada folha uma única vez por carga.
 * Código, descrição, categoria e grupo entram; DEPÓSITO NÃO — ele é dimensão de
 * navegação e tem filtro próprio (buscar "Itajaí" aqui devolveria o depósito
 * inteiro e confundiria "achei o item" com "achei o ramo").
 */
export function prepararLinhas(linhas: LinhaEstoque[]): LinhaPreparada[] {
  return linhas.map((l) => ({
    ...l,
    sem_saldo: l.sem_saldo === true,
    _busca: normalizar([l.codigo_item, l.descricao_item, l.nome_grupo, l.nome_subgrupo].join(' ')),
  }))
}

/**
 * O filtro de saldo decide se a FOLHA aparece. `sem_saldo` nunca passa nos três
 * estados de saldo: um NULL não é "maior que zero", não é "diferente de zero" e
 * não é "menor que zero" — ele aparece só em "Todos", com "—".
 */
export function passaSaldo(linha: LinhaPreparada, estado: FiltroSaldo): boolean {
  if (estado === 'todos') return true
  if (linha.sem_saldo) return false
  if (estado === 'gt0') return linha.saldo > 0
  if (estado === 'neq0') return linha.saldo !== 0
  if (estado === 'lt0') return linha.saldo < 0
  return true
}

/** Busca por E entre tokens: todos precisam estar presentes, em qualquer ordem. */
export function casaBusca(linha: LinhaPreparada, tokens: string[]): boolean {
  if (tokens.length === 0) return true
  for (let i = 0; i < tokens.length; i++) {
    if (linha._busca.indexOf(tokens[i]) < 0) return false
  }
  return true
}

/** Valor e rótulo de uma dimensão para uma folha. */
export function valorDimensao(
  linha: LinhaPreparada,
  dim: Dimensao,
  rotuloDeposito: (codigo: string) => string,
): { valor: string; rotulo: string } {
  if (dim === 'deposito') {
    const codigo = String(linha.deposito ?? '')
    return { valor: codigo, rotulo: codigo ? rotuloDeposito(codigo) : 'Sem depósito' }
  }
  if (dim === 'categoria') {
    const v = String(linha.nome_grupo ?? '').trim()
    return { valor: v, rotulo: v || 'Sem categoria' }
  }
  const v = String(linha.nome_subgrupo ?? '').trim()
  return { valor: v, rotulo: v || 'Sem grupo' }
}

export function totaisVazios(): Totais {
  return { em_estoque: 0, transito: 0, aberto: 0, saldo: 0, folhas: 0, sem_saldo: 0 }
}

function somarLinha(t: Totais, l: LinhaPreparada): void {
  t.em_estoque += l.em_estoque || 0
  t.transito += l.transito || 0
  t.aberto += l.aberto || 0
  if (l.sem_saldo) t.sem_saldo += 1
  else t.saldo += l.saldo || 0
  t.folhas += 1
}

function somarTotais(a: Totais, b: Totais): void {
  a.em_estoque += b.em_estoque
  a.transito += b.transito
  a.aberto += b.aberto
  a.saldo += b.saldo
  a.folhas += b.folhas
  a.sem_saldo += b.sem_saldo
}

/**
 * Monta a árvore na ordem pedida e agrega bottom-up na mesma passada.
 *
 * Ordenação dentro de cada nó: numérica quando o valor é só dígitos (depósito
 * 1 antes de 20, e não "1" antes de "20" por texto), alfabética pt-BR nos nomes.
 * Folhas de item: por código.
 */
export function montarArvore(
  linhas: LinhaPreparada[],
  ordem: Hierarquia,
  rotuloDeposito: (codigo: string) => string,
): { raiz: NoArvore; total: Totais } {
  const raiz: NoArvore = {
    id: 'raiz',
    nivel: 0,
    dimensao: 'raiz',
    valor: '',
    rotulo: 'TOTAL',
    filhos: [],
    sub: totaisVazios(),
  }

  const porId = new Map<string, NoArvore>([['raiz', raiz]])

  for (let i = 0; i < linhas.length; i++) {
    const linha = linhas[i]
    let atual = raiz
    let caminho = ''

    for (let n = 0; n < ordem.length; n++) {
      const dim = ordem[n]
      const { valor, rotulo } = valorDimensao(linha, dim, rotuloDeposito)
      caminho += dim + ':' + valor + '/'
      let filho = porId.get(caminho)
      if (!filho) {
        filho = {
          id: caminho,
          nivel: n + 1,
          dimensao: dim,
          valor,
          rotulo,
          filhos: [],
          sub: totaisVazios(),
        }
        porId.set(caminho, filho)
        atual.filhos.push(filho)
      }
      atual = filho
    }

    // Folha: item. O id inclui o depósito para o caso de o depósito NÃO estar
    // na hierarquia — sem o código do depósito, o mesmo item em dois depósitos
    // geraria dois nós com o mesmo id (expansão e keys se confundiriam).
    const noItem: NoArvore = {
      id: caminho + 'item:' + linha.codigo_item + '@' + linha.deposito,
      nivel: ordem.length + 1,
      dimensao: 'item',
      valor: linha.codigo_item,
      rotulo: linha.descricao_item || linha.codigo_item,
      linha,
      filhos: [],
      sub: totaisVazios(),
    }
    somarLinha(noItem.sub, linha)
    atual.filhos.push(noItem)

    // Agrega ao longo do caminho: raiz + cada nó ancestral desta folha.
    somarTotais(raiz.sub, noItem.sub)
    let id = caminho
    while (id) {
      const pai = porId.get(id)
      if (pai && pai !== raiz) somarTotais(pai.sub, noItem.sub)
      const partes = id.split('/').filter(Boolean)
      if (partes.length <= 1) break
      id = partes.slice(0, partes.length - 1).join('/') + '/'
    }
  }

  ordenarRecursivo(raiz)
  return { raiz, total: raiz.sub }
}

function ordenarRecursivo(no: NoArvore): void {
  if (no.filhos.length === 0) return
  const numerico = (a: NoArvore): boolean => /^\d+$/.test(a.valor)
  no.filhos.sort((a, b) => {
    if (a.dimensao === 'item' && b.dimensao === 'item') {
      return a.valor.localeCompare(b.valor, 'pt-BR')
    }
    const na = numerico(a)
    const nb = numerico(b)
    if (na && nb) return Number(a.valor) - Number(b.valor)
    if (na !== nb) return na ? -1 : 1
    return a.rotulo.localeCompare(b.rotulo, 'pt-BR')
  })
  for (let i = 0; i < no.filhos.length; i++) ordenarRecursivo(no.filhos[i])
}

/** Achata a árvore em linhas visíveis, respeitando o conjunto de nós abertos. */
export function achatar(
  raiz: NoArvore,
  abertos: Set<string>,
  limite?: number,
): { nos: NoArvore[]; truncado: boolean } {
  const nos: NoArvore[] = []
  let truncado = false

  const visitar = (no: NoArvore): void => {
    for (let i = 0; i < no.filhos.length; i++) {
      if (limite !== undefined && nos.length >= limite) {
        truncado = true
        return
      }
      const filho = no.filhos[i]
      nos.push(filho)
      if (filho.filhos.length > 0 && abertos.has(filho.id)) visitar(filho)
    }
  }

  visitar(raiz)
  return { nos, truncado }
}

/** Todos os ids de nós com filhos (para "Expandir tudo"). */
export function todosOsIds(raiz: NoArvore): string[] {
  const ids: string[] = []
  const visitar = (no: NoArvore): void => {
    for (let i = 0; i < no.filhos.length; i++) {
      const f = no.filhos[i]
      if (f.filhos.length > 0) {
        ids.push(f.id)
        visitar(f)
      }
    }
  }
  visitar(raiz)
  return ids
}

/**
 * Caminho de ids que leva até cada folha que casa com a busca — é o que faz a
 * árvore abrir sozinha até o item encontrado.
 */
export function caminhosDasFolhas(raiz: NoArvore, aceita: (n: NoArvore) => boolean): Set<string> {
  const abertos = new Set<string>()
  const visitar = (no: NoArvore, ancestrais: string[]): void => {
    for (let i = 0; i < no.filhos.length; i++) {
      const f = no.filhos[i]
      if (f.dimensao === 'item') {
        if (aceita(f)) {
          for (let a = 0; a < ancestrais.length; a++) abertos.add(ancestrais[a])
        }
        continue
      }
      ancestrais.push(f.id)
      visitar(f, ancestrais)
      ancestrais.pop()
    }
  }
  visitar(raiz, [])
  return abertos
}

/** Aplica troca de dimensão em um nível, permutando com o nível que já a tem. */
export function trocarNivel(ordem: Hierarquia, indice: number, dim: Dimensao): Hierarquia {
  const atual = ordem.slice()
  const outro = atual.indexOf(dim)
  if (outro === indice) return atual
  const tmp = atual[indice]
  atual[indice] = dim
  if (outro >= 0) atual[outro] = tmp
  return atual
}

/** Serializa/parseia a hierarquia para a URL (?h=deposito,categoria,grupo). */
export function hierarquiaParaUrl(ordem: Hierarquia): string {
  return ordem.join(',')
}

export function hierarquiaDaUrl(valor: string | null | undefined): Hierarquia {
  if (!valor) return HIERARQUIA_PADRAO.slice()
  const partes = valor
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p): p is Dimensao => p === 'deposito' || p === 'categoria' || p === 'grupo')
  if (partes.length !== 3 || new Set(partes).size !== 3) return HIERARQUIA_PADRAO.slice()
  return partes
}

/** Rótulo do saldo: nunca "Total" nem "Físico", para não sugerir fórmula. */
export const ROTULO_SALDO = 'Saldo (Estoque Real)'
