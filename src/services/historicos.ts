// SERVIÇO — Dados Históricos (08/12/2026)
//
// Endpoint próprio, separado do `dashboard_stats`. Motivo: as três séries
// históricas varrem a base de 2015 até hoje ignorando o período dos filtros
// (custo FIXO medido em 08/12/2026: 1,93 s para um único dia contra 2,0–3,5 s
// para um ano inteiro). Enquanto moravam no dashboard, toda abertura da Visão
// Geral Roland e da Visão Canais pagava por elas.
import pb from '@/lib/pocketbase/client'

export type FiltrosHistoricos = {
  ano: string[]
  mes: string[]
  tipoDocumento: string[]
  grupoItem: string[]
  utilizacao: string[]
  tipoCliente: string[]
  dataDe: string
  dataAte: string
}

export type PontoPeriodo = { periodo: string; total: number }
export type PontoAno = {
  ano: string
  faturamento: number
  valorMercadoria: number
  variacao: number | null
}

export type OpcaoUtilizacao = { valor: string; total: number }

export type DadosHistoricosResult = {
  success: boolean
  filtros_aplicados: FiltrosHistoricos
  /** Opções de utilização existentes no recorte atual (SEM o próprio filtro de
   *  utilização aplicado), para a tela montar os botões sem lista fixa. */
  opcoesUtilizacao?: OpcaoUtilizacao[]
  vendasPorAno: PontoAno[]
  vendasEquipamentosHistorico: PontoPeriodo[]
  vendasInsumosHistorico: PontoPeriodo[]
  avisos: string[]
}

export const FILTROS_HISTORICOS_VAZIOS: FiltrosHistoricos = {
  ano: [],
  mes: [],
  tipoDocumento: [],
  grupoItem: [],
  utilizacao: [],
  tipoCliente: [],
  dataDe: '',
  dataAte: '',
}

// Chave de sessão EXCLUSIVA desta tela. Não lê nem escreve
// `paineis_vendas_filters`: o Silvio pediu que os filtros de Dados Históricos
// conversem só com esta tela (08/12/2026).
export const HISTORICOS_STORAGE_KEY = 'paineis_historicos_filters'

const listaDeStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => String(x)).filter((s) => s !== '') : []

export function loadFiltrosHistoricos(): FiltrosHistoricos {
  try {
    const raw = sessionStorage.getItem(HISTORICOS_STORAGE_KEY)
    if (!raw) return { ...FILTROS_HISTORICOS_VAZIOS }
    const p = JSON.parse(raw) as Partial<FiltrosHistoricos>
    return {
      ano: listaDeStrings(p.ano),
      mes: listaDeStrings(p.mes),
      tipoDocumento: listaDeStrings(p.tipoDocumento),
      grupoItem: listaDeStrings(p.grupoItem),
      utilizacao: listaDeStrings(p.utilizacao),
      tipoCliente: listaDeStrings(p.tipoCliente),
      dataDe: typeof p.dataDe === 'string' ? p.dataDe : '',
      dataAte: typeof p.dataAte === 'string' ? p.dataAte : '',
    }
  } catch (_) {
    return { ...FILTROS_HISTORICOS_VAZIOS }
  }
}

export function saveFiltrosHistoricos(f: FiltrosHistoricos): void {
  try {
    sessionStorage.setItem(HISTORICOS_STORAGE_KEY, JSON.stringify(f))
  } catch (_) {
    // Sessão indisponível: a tela funciona, só não guarda a escolha.
  }
}

// O timeout é aplicado aqui, com AbortController — o mesmo padrão de
// `fetchDashboardStats` em services/sales.ts. `pb.send` não conhece
// `timeoutMs`, então passá-lo direto não teria efeito nenhum.
export async function fetchDadosHistoricos(
  filtros: FiltrosHistoricos,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<DadosHistoricosResult> {
  const timeoutMs = opts?.timeoutMs || 60000
  const interno = new AbortController()
  let estourouTempo = false

  const timer = setTimeout(() => {
    estourouTempo = true
    interno.abort()
  }, timeoutMs)

  if (opts?.signal) {
    if (opts.signal.aborted) interno.abort()
    else opts.signal.addEventListener('abort', () => interno.abort(), { once: true })
  }

  try {
    return await pb.send<DadosHistoricosResult>('/backend/v1/historicos/dados', {
      method: 'POST',
      body: { filters: filtros },
      signal: interno.signal,
    })
  } catch (err) {
    if (estourouTempo) {
      throw new Error(
        'Tempo limite esgotado ao buscar os dados históricos. Tente novamente em instantes.',
      )
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}
