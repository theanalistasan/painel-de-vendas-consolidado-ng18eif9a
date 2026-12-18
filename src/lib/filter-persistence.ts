import type { FilterState } from '@/types/sales'

const STORAGE_KEY = 'paineis_vendas_filters'

const EMPTY_FILTERS: FilterState = {
  dataDe: '',
  dataAte: '',
  vendedorCliente: [],
  vendedor: [],
  grupoItem: [],
  estado: [],
  utilizacao: [],
  tipoDocumento: [],
  canal: [],
  canalClientes: [],
  deploy: [],
  inside: [],
  tipoCliente: [],
  search: '',
  ano: [],
  mes: [],
  dia: [],
}

/**
 * Grupos padrão solicitados para inicialização do Dashboard:
 * "EQUIPAMENTOS", "ACESSÓRIOS", "TINTAS" e "PEÇAS" (alinhados em maiúsculas com a base de dados)
 */
export const DEFAULT_GRUPOS_ITEM: string[] = ['EQUIPAMENTOS', 'ACESSÓRIOS', 'TINTAS', 'PEÇAS']

/**
 * Utilização padrão: as opções que INICIAM com "VENDA" (padrão pedido pelo
 * Silvio em 11/12/2026 — 6 opções). Fica aqui, no padrão estático, porque a
 * sessão é gravada pela PRIMEIRA tela que monta depois do login (a Visão
 * Geral), antes de qualquer opção dinâmica da base existir.
 */
export const DEFAULT_SERVICOS_UTILIZACAO: string[] = [
  'SERVIÇOS PRESTADOS',
  'SERVIÇOS EXPORTACAO',
  'SERV. ROLAND CARE',
]

export const DEFAULT_UTILIZACAO_VENDA: string[] = [
  'VENDA CONSUMO',
  'VENDA DE MERCADORIA',
  'VENDA ENTREGA FUTURA',
  'VENDA LEASING',
  'VENDA NAO CONTRIBUIN',
  'VENDA P/ INDUSTRIAL.',
  // SERVICOS entram no padrao desde 18/12/2026 (Reforma Tributaria, pedido do
  // Silvio). Sem isto as linhas voltam para `vendas` mas NAO aparecem na tela,
  // porque o filtro de Utilizacao so aceita o que comeca com 'VENDA'.
  // 'SERVIÇOS TOMADOS' fica FORA de proposito: e servico tomado (custo), nao
  // receita nossa.
  'SERVIÇOS PRESTADOS',
  'SERVIÇOS EXPORTACAO',
  'SERV. ROLAND CARE',
]

/**
 * Filtros padrão estáticos básicos (Padrão Geral).
 * Tipo de documento = NF; Utilização = iniciadas com "VENDA"; Grupo do Item = []
 * (vazio = TODOS os grupos).
 */
const _currentDate = new Date()
const _currentYearStr = String(_currentDate.getFullYear())
const _currentMonthStr = String(_currentDate.getMonth() + 1)

export const DEFAULT_FILTERS: FilterState = {
  dataDe: '',
  dataAte: '',
  vendedorCliente: [],
  vendedor: [],
  grupoItem: [],
  estado: [],
  utilizacao: DEFAULT_UTILIZACAO_VENDA,
  tipoDocumento: ['NF'],
  canal: [],
  canalClientes: [],
  deploy: [],
  inside: [],
  tipoCliente: [],
  search: '',
  ano: [_currentYearStr],
  mes: [_currentMonthStr],
  dia: [],
}

/**
 * Verifica se um conjunto de filtros possui ano e mês válidos e preenchidos
 */
export function hasValidPeriodFilters(filters?: FilterState | null): boolean {
  if (!filters) return false
  const hasAno =
    Array.isArray(filters.ano) && filters.ano.length > 0 && filters.ano.some((a) => !!a)
  const hasMes =
    Array.isArray(filters.mes) && filters.mes.length > 0 && filters.mes.some((m) => !!m)
  return hasAno && hasMes
}

/**
 * Constrói o estado inicial dinâmico de filtros a partir das opções da base.
 * Padrão: ano/mês corrente, tipoDocumento NF, grupoItem vazio (todos) e a
 * utilização = todas as opções que começam com "VENDA".
 */
export function buildDynamicInitialFilters(options?: {
  anos?: number[]
  meses?: number[]
  tipoDocumento?: string[]
  grupoItem?: string[]
  utilizacao?: string[]
  ultimoAno?: number
  ultimoMes?: number
  maxDataLancamento?: string
}): FilterState {
  const now = new Date()
  const currentYear = now.getFullYear()
  const currentMonth = now.getMonth() + 1

  let selectedAno = String(currentYear)
  let selectedMes = String(currentMonth)

  if (options?.anos && options.anos.length > 0 && !options.anos.includes(currentYear)) {
    const anosDisponiveis = options.anos.slice().sort((a, b) => b - a)
    selectedAno = String(anosDisponiveis[0])
    selectedMes = String(options.ultimoMes || currentMonth)
  }

  const selectedGrupos: string[] = []

  // Utilização: as opções distintas que INICIAM com "VENDA", mais as de
  // SERVIÇO aprovadas no padrão (18/12/2026, Reforma Tributária).
  // Se a base ainda não trouxe as opções, usa a lista fixa: o "Padrão Geral"
  // não pode voltar sem utilização só porque a consulta falhou.
  const rawUtilizacao = options?.utilizacao || []
  const padraoServico = new Set(DEFAULT_SERVICOS_UTILIZACAO)
  const selectedUtilizacao = rawUtilizacao.length
    ? rawUtilizacao.filter(
        (u) => u.toUpperCase().trim().startsWith('VENDA') || padraoServico.has(u.trim()),
      )
    : [...DEFAULT_UTILIZACAO_VENDA]

  const rawDocs = options?.tipoDocumento || []
  const docMatch = rawDocs.find((d) => d.toUpperCase().trim() === 'NF')
  const selectedDoc = docMatch ? [docMatch] : ['NF']

  return {
    ...EMPTY_FILTERS,
    ano: [selectedAno],
    mes: [selectedMes],
    dia: [],
    tipoDocumento: selectedDoc,
    grupoItem: selectedGrupos,
    utilizacao: selectedUtilizacao,
    canal: [],
    canalClientes: [],
    deploy: [],
    inside: [],
    tipoCliente: [],
  }
}

export const FILTERS_CHANGED_EVENT = 'paineis_vendas_filters_changed'

/**
 * Identificador do CARREGAMENTO da aplicação.
 *
 * Vive em memória do módulo: muda a cada recarregamento completo (F5, novo
 * acesso, nova aba) e permanece o mesmo durante a navegação interna (SPA),
 * que não recarrega o JS.
 *
 * PEDIDO DO SILVIO (11/12/2026): "sempre que o Painel de Vendas abrir deve
 * seguir os filtros padrões". O sessionStorage sozinho não resolve, porque
 * ele SOBREVIVE ao F5 — o usuário reabria o painel e continuava com os
 * filtros da consulta anterior. Gravando o boot junto dos filtros, um
 * carregamento novo invalida o que estava salvo e os padrões voltam a valer;
 * a navegação entre telas, que não recarrega, continua respeitando a escolha
 * do usuário.
 */
const BOOT_KEY = 'paineis_vendas_filters_boot'
const BOOT_ID = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8)

/**
 * Filtros COMPLETAMENTE vazios — o que o botão "Limpar filtros" deve deixar.
 *
 * PEDIDO DO SILVIO (11/12/2026): "a ideia do Limpar Filtros é remover todos
 * os filtros aplicados, apenas isso, para o usuário selecionar o que ele
 * quer". Não é o padrão: não liga NF, não liga as 6 VENDA, não escolhe mês —
 * devolve tudo em branco.
 */
export function buildClearedFilters(): FilterState {
  return {
    dataDe: '',
    dataAte: '',
    vendedorCliente: [],
    vendedor: [],
    grupoItem: [],
    estado: [],
    utilizacao: [],
    tipoDocumento: [],
    canal: [],
    canalClientes: [],
    deploy: [],
    inside: [],
    tipoCliente: [],
    search: '',
    ano: [],
    mes: [],
    dia: [],
  }
}

/**
 * Marcador de migração do padrão de Utilização (localStorage).
 * Aplica o padrão das 6 VENDA uma única vez por navegador em quem já tinha
 * sessão aberta; depois vale a escolha de cada um. Para reaplicar no futuro,
 * basta trocar o número em UTILIZACAO_FORCE_VERSION.
 */
const UTILIZACAO_FORCE_KEY = 'paineis_utilizacao_padrao_v'
export const UTILIZACAO_FORCE_VERSION = '2'

export function applyUtilizacaoPadraoUmaVez(filters: FilterState): FilterState {
  try {
    if (localStorage.getItem(UTILIZACAO_FORCE_KEY) === UTILIZACAO_FORCE_VERSION) {
      return filters
    }
  } catch {
    return filters
  }

  const forced: FilterState = { ...filters, utilizacao: [...DEFAULT_UTILIZACAO_VENDA] }
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(forced))
    sessionStorage.setItem(BOOT_KEY, BOOT_ID)
    localStorage.setItem(UTILIZACAO_FORCE_KEY, UTILIZACAO_FORCE_VERSION)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(FILTERS_CHANGED_EVENT, { detail: forced }))
    }
  } catch {
    // sessionStorage cheio/indisponível: não marca como aplicado
  }
  return forced
}

export function saveFiltersToSession(filters: FilterState): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(filters))
    // Sela os filtros com o CARREGAMENTO atual: ao abrir o painel de novo
    // (F5, novo acesso), o boot muda e o que estava salvo deixa de valer —
    // o painel volta aos padrões, como o Silvio pediu em 11/12/2026.
    sessionStorage.setItem(BOOT_KEY, BOOT_ID)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(FILTERS_CHANGED_EVENT, { detail: filters }))
    }
  } catch {
    // sessionStorage não disponível ou cheio — ignora silenciosamente
  }
}

export function hasSavedFiltersInSession(): boolean {
  try {
    // Filtros salvos só valem no MESMO carregamento: num painel recém-aberto
    // (ou depois de um F5) o BOOT_ID muda, isto devolve false e as telas
    // aplicam os padrões — pedido do Silvio, 11/12/2026.
    if (sessionStorage.getItem(BOOT_KEY) !== BOOT_ID) return false
    return !!sessionStorage.getItem(STORAGE_KEY)
  } catch {
    return false
  }
}

export function loadFiltersFromSession(): FilterState {
  try {
    // Carregamento novo do painel (F5, novo acesso) ou pós-logout: aplica os
    // padrões. É o que garante "ao abrir, seguir o padrão" — a sessão de
    // filtros não atravessa um recarregamento.
    if (sessionStorage.getItem(BOOT_KEY) !== BOOT_ID) {
      sessionStorage.removeItem(STORAGE_KEY)
      return applyUtilizacaoPadraoUmaVez({ ...DEFAULT_FILTERS })
    }
    const raw = sessionStorage.getItem(STORAGE_KEY)
    // Sem nada salvo dentro deste carregamento: usa os filtros padrão
    if (!raw) return { ...DEFAULT_FILTERS }
    const parsed = JSON.parse(raw) as Record<string, unknown>

    // Normalizar caso venham strings de sessões antigas
    const normalizeArray = (val: unknown): string[] => {
      if (Array.isArray(val)) return val.map(String).filter(Boolean)
      if (typeof val === 'string' && val.trim() !== '') return [val.trim()]
      if (typeof val === 'number') return [String(val)]
      return []
    }

    const parsedAno = normalizeArray(parsed.ano)
    const parsedMes = normalizeArray(parsed.mes)
    const parsedGrupoItem = normalizeArray(parsed.grupoItem)
    const parsedTipoDoc = normalizeArray(parsed.tipoDocumento)
    const parsedUtilizacao = normalizeArray(parsed.utilizacao)

    // Respeita exatamente o que o usuário definiu no estado salvo — inclusive
    // arrays vazios (ele limpou ou escolheu ver todos os períodos).
    const grupoItemMapped = parsedGrupoItem.map((g) => {
      const up = g.toUpperCase().trim()
      if (up === 'EQUIPAMENTOS') return 'EQUIPAMENTOS'
      if (up === 'ACESSÓRIOS' || up === 'ACESSORIOS') return 'ACESSÓRIOS'
      if (up === 'TINTAS') return 'TINTAS'
      if (up === 'PEÇAS' || up === 'PECAS') return 'PEÇAS'
      return g
    })

    const finalGrupoItem = grupoItemMapped

    // Migração legada: 'NF de Saída' (valor que não existe mais) vira 'NF'.
    const tipoDocPromoted =
      parsedTipoDoc.length > 0 &&
      parsedTipoDoc.every(
        (d) => d.toUpperCase().trim() === 'NF DE SAÍDA' || d.toUpperCase().trim() === 'NF DE SAIDA',
      )
        ? ['NF']
        : parsedTipoDoc

    // Migração legada: restringe a seleção às que INICIAM com "VENDA".
    // Sessões com seleção vazia (usuário limpou) permanecem vazias.
    const utilizacaoPromoted =
      parsedUtilizacao.length > 0 &&
      parsedUtilizacao.some((u) => !u.toUpperCase().trim().startsWith('VENDA'))
        ? parsedUtilizacao.filter((u) => u.toUpperCase().trim().startsWith('VENDA'))
        : parsedUtilizacao

    const merged: FilterState = {
      ...EMPTY_FILTERS,
      ...parsed,
      ano: parsedAno,
      mes: parsedMes,
      dia: normalizeArray(parsed.dia),
      vendedorCliente: normalizeArray(parsed.vendedorCliente),
      vendedor: normalizeArray(parsed.vendedor),
      grupoItem: finalGrupoItem,
      estado: normalizeArray(parsed.estado),
      utilizacao: utilizacaoPromoted,
      tipoDocumento: tipoDocPromoted,
      canal: normalizeArray(parsed.canal),
      canalClientes: normalizeArray(parsed.canalClientes),
      deploy: normalizeArray(parsed.deploy),
      inside: normalizeArray(parsed.inside),
      tipoCliente: normalizeArray(parsed.tipoCliente),
      dataDe: typeof parsed.dataDe === 'string' ? parsed.dataDe : '',
      dataAte: typeof parsed.dataAte === 'string' ? parsed.dataAte : '',
      search: typeof parsed.search === 'string' ? parsed.search : '',
    }
    return applyUtilizacaoPadraoUmaVez(merged)
  } catch {
    // sessionStorage inválido: volta aos filtros padrão
    return applyUtilizacaoPadraoUmaVez({ ...DEFAULT_FILTERS })
  }
}

export function clearFiltersFromSession(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(FILTERS_CHANGED_EVENT, { detail: null }))
    }
  } catch {
    // ignora
  }
}

// ============================================================================
// Filtro local de período do módulo JP-Class
// ============================================================================

const JPCLASS_STORAGE_KEY = 'jpclass_periodo'

/**
 * DEPRECIADO — a página /jp-class usa agora seleção múltipla de Ano/Mês,
 * persistida sob a MESMA chave "jpclass_periodo" como { anos, meses }.
 * Mantido para compatibilidade de tipos.
 */
export interface JpClassPeriodoLocal {
  /** Ano escolhido localmente (string '2026') ou '' = segue os Filtros Globais */
  ano: string
  /** Mês escolhido localmente ('1'..'12') ou '' = segue os Filtros Globais */
  mes: string
}

export const EMPTY_JPCLASS_PERIODO: JpClassPeriodoLocal = { ano: '', mes: '' }

export function saveJpClassPeriodoToSession(periodo: JpClassPeriodoLocal): void {
  try {
    sessionStorage.setItem(JPCLASS_STORAGE_KEY, JSON.stringify(periodo))
  } catch {
    // sessionStorage não disponível — ignora silenciosamente
  }
}

export function loadJpClassPeriodoFromSession(): JpClassPeriodoLocal {
  try {
    const raw = sessionStorage.getItem(JPCLASS_STORAGE_KEY)
    if (!raw) return { ...EMPTY_JPCLASS_PERIODO }
    const parsed = JSON.parse(raw) as Partial<JpClassPeriodoLocal> | null
    return {
      ano: typeof parsed?.ano === 'string' ? parsed.ano : '',
      mes: typeof parsed?.mes === 'string' ? parsed.mes : '',
    }
  } catch {
    return { ...EMPTY_JPCLASS_PERIODO }
  }
}

export function clearJpClassPeriodoFromSession(): void {
  try {
    sessionStorage.removeItem(JPCLASS_STORAGE_KEY)
  } catch {
    // ignora
  }
}

// ============================================================================
// Filtros locais da Visão Canais (Ano, Mês, Data, Nota Fiscal e Pedido)
// ============================================================================

const CANAIS_STORAGE_KEY = 'canais_filtros'

/** Filtros locais da Visão Canais persistidos em sessionStorage */
export interface CanaisFiltroLocal {
  /** Ano escolhido localmente ('2026') ou '' = segue os Filtros Globais */
  ano: string
  /** Mês escolhido localmente ('1'..'12') ou '' = segue os Filtros Globais */
  mes: string
  /** Data inicial do período (yyyy-mm-dd) ou '' = segue os Filtros Globais */
  dataDe: string
  /** Data final do período (yyyy-mm-dd) ou '' = segue os Filtros Globais */
  dataAte: string
  /** Busca textual por Nota Fiscal (numero_nfe) ou '' = segue o global */
  numeroNfe: string
  /** Busca textual por N° do Pedido (numero_documento_netsales) ou '' = segue o global */
  numeroPedido: string
  /**
   * Categoria do item (Grupo do Item). '' = todas; senão um dos grupos
   * canônicos (EQUIPAMENTOS | ACESSÓRIOS | TINTAS | PEÇAS). Adicionado em
   * 12/12/2026 a pedido do Silvio para recortar o relatório por categoria.
   */
  grupoItem: string
}

export const EMPTY_CANAIS_FILTRO_LOCAL: CanaisFiltroLocal = {
  ano: '',
  mes: '',
  dataDe: '',
  dataAte: '',
  numeroNfe: '',
  numeroPedido: '',
  grupoItem: '',
}

export function saveCanaisFiltrosToSession(filtros: CanaisFiltroLocal): void {
  try {
    sessionStorage.setItem(CANAIS_STORAGE_KEY, JSON.stringify(filtros))
  } catch {
    // sessionStorage não disponível — ignora silenciosamente
  }
}

export function loadCanaisFiltrosFromSession(): CanaisFiltroLocal {
  try {
    const raw = sessionStorage.getItem(CANAIS_STORAGE_KEY)
    if (!raw) return { ...EMPTY_CANAIS_FILTRO_LOCAL }
    const parsed = JSON.parse(raw) as Partial<CanaisFiltroLocal> | null
    return {
      ano: typeof parsed?.ano === 'string' ? parsed.ano : '',
      mes: typeof parsed?.mes === 'string' ? parsed.mes : '',
      dataDe: typeof parsed?.dataDe === 'string' ? parsed.dataDe : '',
      dataAte: typeof parsed?.dataAte === 'string' ? parsed.dataAte : '',
      numeroNfe: typeof parsed?.numeroNfe === 'string' ? parsed.numeroNfe : '',
      numeroPedido: typeof parsed?.numeroPedido === 'string' ? parsed.numeroPedido : '',
      grupoItem: typeof parsed?.grupoItem === 'string' ? parsed.grupoItem : '',
    }
  } catch {
    return { ...EMPTY_CANAIS_FILTRO_LOCAL }
  }
}

export function clearCanaisFiltrosFromSession(): void {
  try {
    sessionStorage.removeItem(CANAIS_STORAGE_KEY)
  } catch {
    // ignora
  }
}

// ============================================================================
// Filtros locais de Pedidos em Aberto
// ============================================================================

const PEDIDOS_ABERTOS_STORAGE_KEY = 'pedidos_abertos_filtros'

/** Filtros locais de Pedidos em Aberto persistidos em sessionStorage */
export interface PedidosAbertosFiltroLocal {
  /** Grupos derivados (Tintas, Acessórios, Peças, Equipamentos, Outros); [] = todos */
  grupoItem: string[]
  /** Depósitos onde o ITEM tem saldo; [] = todos. Ver regra de 09/12/2026. */
  deposito?: string[]
}

export const EMPTY_PEDIDOS_ABERTOS_FILTRO_LOCAL: PedidosAbertosFiltroLocal = {
  grupoItem: [],
  deposito: [],
}

const normalizeFiltroArray = (val: unknown): string[] => {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean)
  if (typeof val === 'string' && val.trim() !== '') return [val.trim()]
  return []
}

export function savePedidosAbertosFiltrosToSession(filtros: PedidosAbertosFiltroLocal): void {
  try {
    sessionStorage.setItem(PEDIDOS_ABERTOS_STORAGE_KEY, JSON.stringify(filtros))
  } catch {
    // sessionStorage não disponível — ignora silenciosamente
  }
}

export function loadPedidosAbertosFiltrosFromSession(): PedidosAbertosFiltroLocal {
  try {
    const raw = sessionStorage.getItem(PEDIDOS_ABERTOS_STORAGE_KEY)
    if (!raw) return { ...EMPTY_PEDIDOS_ABERTOS_FILTRO_LOCAL }
    const parsed = JSON.parse(raw) as Partial<PedidosAbertosFiltroLocal> | null
    return {
      grupoItem: normalizeFiltroArray(parsed?.grupoItem),
      deposito: normalizeFiltroArray(parsed?.deposito),
    }
  } catch {
    return { ...EMPTY_PEDIDOS_ABERTOS_FILTRO_LOCAL }
  }
}

export function clearPedidosAbertosFiltrosFromSession(): void {
  try {
    sessionStorage.removeItem(PEDIDOS_ABERTOS_STORAGE_KEY)
  } catch {
    // ignora
  }
}

// ---------------------------------------------------------------------------
// "Grupo do Item" de Pedidos em Aberto — helpers com chave própria
// ---------------------------------------------------------------------------

const PEDIDOS_ABERTOS_GRUPO_ITEM_KEY = 'pedidosabertos_grupoitem'

export function savePedidosAbertosGrupoItemToSession(grupoItem: string[]): void {
  try {
    sessionStorage.setItem(
      PEDIDOS_ABERTOS_GRUPO_ITEM_KEY,
      JSON.stringify(normalizeFiltroArray(grupoItem)),
    )
  } catch {
    // sessionStorage não disponível — ignora silenciosamente
  }
}

export function loadPedidosAbertosGrupoItemFromSession(): string[] {
  try {
    const raw = sessionStorage.getItem(PEDIDOS_ABERTOS_GRUPO_ITEM_KEY)
    if (!raw) return []
    return normalizeFiltroArray(JSON.parse(raw))
  } catch {
    return []
  }
}

export function clearPedidosAbertosGrupoItemFromSession(): void {
  try {
    sessionStorage.removeItem(PEDIDOS_ABERTOS_GRUPO_ITEM_KEY)
  } catch {
    // ignora
  }
}
