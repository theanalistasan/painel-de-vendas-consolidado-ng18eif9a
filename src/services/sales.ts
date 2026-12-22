import pb from '@/lib/pocketbase/client'
import { safeAuthRefresh } from '@/lib/pocketbase/auth-session'

// 0.0.510 — 409 already_running (lock CAS do backend): não é falha de rede,
// é condição esperada ("outra consolidação está em andamento"). Tipada para a
// tela Importar Dados exibir um AVISO amigável, não um erro destrutivo.
export class ConsolidacaoEmAndamentoError extends Error {
  alreadyRunning: boolean
  constructor(message?: string) {
    super(message || 'Outra consolidação está em andamento.')
    this.name = 'ConsolidacaoEmAndamentoError'
    this.alreadyRunning = true
  }
}
import type { VendasValoresFields } from '@/types/sales'
import type {
  Produto,
  VendaConsolidada,
  ImportResult,
  ConsolidarResult,
  VendaGrupoMensal,
  VendaHistoricoPeriodo,
  VendaPorAnoMes,
  ClientesAtivosEquipamentos,
  ClientesAtivosInsumos,
  CanalOption,
  DashboardPorAnoItem,
} from '@/types/sales'

export async function fetchProdutos(): Promise<Produto[]> {
  return pb.collection<Produto>('produtos').getFullList({
    sort: 'codigo_item',
  })
}

export async function fetchVendas(): Promise<VendaConsolidada[]> {
  return pb.collection<VendaConsolidada>('vendas').getFullList({
    sort: '-data_lancamento',
  })
}

export async function importProdutosApi(rows: Record<string, unknown>[]): Promise<ImportResult> {
  return pb.send<ImportResult>('/backend/v1/import/produtos', {
    method: 'POST',
    body: { rows },
  })
}

export async function importNetsalesV4Api(
  rows: Record<string, unknown>[],
  modo: 'atual' | 'historico' = 'atual',
): Promise<ImportResult> {
  return pb.send<ImportResult>('/backend/v1/import/netsales_v4', {
    method: 'POST',
    body: { rows, modo },
  })
}

export async function importCanaisClientesApi(
  rows: Record<string, unknown>[],
  options?: { clearBefore?: boolean; replace?: boolean },
): Promise<ImportResult> {
  return pb.send<ImportResult>('/backend/v1/import/canais-clientes', {
    method: 'POST',
    body: { rows, ...options },
  })
}

export async function getConsolidacaoStatusApi(): Promise<{
  success: boolean
  status: import('@/types/sales').ConsolidacaoStatus
}> {
  return pb.send<{ success: boolean; status: import('@/types/sales').ConsolidacaoStatus }>(
    '/backend/v1/vendas/consolidar/status',
    {
      method: 'GET',
    },
  )
}

export async function stepConsolidarVendasApi(): Promise<{
  success: boolean
  done?: boolean
  already_finished?: boolean
  batch_processed?: number
  total_batches?: number
  registros_processados?: number
  total_registros?: number
  status: import('@/types/sales').ConsolidacaoStatus
}> {
  return pb.send<{
    success: boolean
    done?: boolean
    already_finished?: boolean
    batch_processed?: number
    total_batches?: number
    registros_processados?: number
    total_registros?: number
    status: import('@/types/sales').ConsolidacaoStatus
  }>('/backend/v1/vendas/consolidar/step', {
    method: 'POST',
    body: {},
  })
}

export async function consolidarVendasApi(options?: {
  timeoutMs?: number
  signal?: AbortSignal
  onProgress?: (status: import('@/types/sales').ConsolidacaoStatus) => void
}): Promise<ConsolidarResult> {
  const startTime = Date.now()

  // 1. Dispara o início da consolidação
  let initRes: {
    success: boolean
    started: boolean
    already_running?: boolean
    total_batches?: number
    batch_size?: number
    total_registros?: number
    data_carga: string
    status: import('@/types/sales').ConsolidacaoStatus
    message?: string
  }

  try {
    initRes = await pb.send<{
      success: boolean
      started: boolean
      already_running?: boolean
      total_batches?: number
      batch_size?: number
      total_registros?: number
      data_carga: string
      status: import('@/types/sales').ConsolidacaoStatus
      message?: string
    }>('/backend/v1/vendas/consolidar', {
      method: 'POST',
      body: {},
    })
  } catch (initErr: unknown) {
    const errObj = initErr as {
      status?: number
      data?: { error?: string; stage?: string; message?: string; already_running?: boolean }
      response?: { error?: string; stage?: string; message?: string; already_running?: boolean }
      message?: string
    }
    const backendData = errObj?.data || errObj?.response

    // 409 already_running (lock CAS do backend, 0.0.510): NÃO é falha — é uma
    // condição esperada quando outra consolidação está em andamento. Repassada
    // como erro tipado para a tela Importar exibir como AVISO amigável.
    if (errObj?.status === 409 || backendData?.already_running) {
      throw new ConsolidacaoEmAndamentoError(backendData?.message || errObj?.message)
    }

    let msg =
      backendData?.error ||
      backendData?.message ||
      errObj?.message ||
      'Falha ao iniciar consolidação'
    const stage = backendData?.stage || 'iniciar'

    if (!msg || msg.includes('Something went wrong')) {
      try {
        const freshStatus = await getConsolidacaoStatusApi()
        if (freshStatus.status?.erro && !freshStatus.status.erro.includes('Something went wrong')) {
          msg = freshStatus.status.erro
        }
      } catch {
        /* intentionally ignored */
      }
    }

    throw new Error(`Falha na consolidação na etapa [${stage}] (início): ${msg}`)
  }

  let currentStatus = initRes.status
  if (options?.onProgress && currentStatus) {
    options.onProgress(currentStatus)
  }

  // 2. Itera executando os lotes passo a passo (cada um leva <2-5 segundos)
  // Isso impede que qualquer requisição única exceda o timeout de proxy HTTP.
  // PERF (incidente 03/12): lote do consolidador reduzido (10000 -> 2000) e
  // swap de 25000 -> 5000, então o teto precisa cobrir lotes + blocos de swap.
  // Cada requisição de swap agora rende NO MÁXIMO 2 blocos, então trocamos
  // requisições extra pelo tempo em que o banco fica livre: 400 lotes +
  // 80 blocos de swap (com 2 por requisição) = teto de segurança 520.
  const maxIterations = 520 // Teto de segurança
  // Pausa (yield) entre steps: deixa o banco respirar e o painel responder
  // entre dois lotes — a consolidação continua manual e o usuário vê o
  // progresso sem travar a navegação.
  const STEP_PAUSE_MS = 120
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  let iterations = 0

  while (iterations < maxIterations) {
    iterations++

    if (options?.signal?.aborted) {
      throw new Error('Consolidação cancelada pelo usuário.')
    }

    if (currentStatus.status === 'completed') {
      break
    }

    if (currentStatus.status === 'error') {
      const msg =
        currentStatus.erro ||
        currentStatus.mensagem ||
        `Falha na consolidação na etapa [${currentStatus.etapa || 'desconhecida'}]`
      throw new Error(msg)
    }

    // Yield entre steps (menos depois do primeiro): libera o event loop e dá
    // uma janela para que chamadas do painel (ex.: dashboard/stats) sejam
    // atendidas sem competir com a gravação do próximo lote.
    if (iterations > 1) {
      await sleep(STEP_PAUSE_MS)
    }

    try {
      const stepRes = await stepConsolidarVendasApi()
      currentStatus = stepRes.status
      if (options?.onProgress && currentStatus) {
        options.onProgress(currentStatus)
      }

      if (stepRes.done || stepRes.already_finished || currentStatus.status === 'completed') {
        break
      }
    } catch (stepErr: unknown) {
      // Extrai a resposta de erro detalhada do PocketBase / fetch
      const errObj = stepErr as {
        status?: number
        data?: {
          error?: string
          message?: string
          stage?: string
          lote?: number
          already_running?: boolean
        }
        response?: {
          error?: string
          message?: string
          stage?: string
          lote?: number
          already_running?: boolean
        }
        message?: string
      }
      const backendData = errObj?.data || errObj?.response

      // 0.0.510: 409 already_running no meio dos steps (lock CAS ou retomada
      // concorrente) também é condição esperada — repassada como aviso tipado.
      if (errObj?.status === 409 || backendData?.already_running) {
        throw new ConsolidacaoEmAndamentoError(backendData?.message || errObj?.message)
      }

      const stage = backendData?.stage || currentStatus?.etapa || 'processamento'
      const lote = backendData?.lote || (currentStatus ? currentStatus.lote_atual + 1 : 1)

      let rawMsg =
        backendData?.error ||
        backendData?.message ||
        errObj?.message ||
        'Erro desconhecido no servidor'

      // Se a mensagem for genérica como "Something went wrong.", tenta consultar o status do backend
      if (!rawMsg || rawMsg.includes('Something went wrong')) {
        try {
          const freshStatus = await getConsolidacaoStatusApi()
          if (
            freshStatus.status?.erro &&
            !freshStatus.status.erro.includes('Something went wrong')
          ) {
            rawMsg = freshStatus.status.erro
          } else if (
            freshStatus.status?.mensagem &&
            !freshStatus.status.mensagem.includes('Something went wrong')
          ) {
            rawMsg = freshStatus.status.mensagem
          }
        } catch {
          /* intentionally ignored */
        }
      }

      const specificMsg =
        rawMsg.includes(`[${stage}]`) || rawMsg.includes(`Lote`)
          ? rawMsg
          : `Falha na etapa [${stage}] (Lote ${lote}): ${rawMsg}`

      throw new Error(specificMsg)
    }
  }

  return {
    success: true,
    total_consolidado: currentStatus.registros_processados || currentStatus.total_registros || 0,
    data_carga: currentStatus.data_carga || new Date().toISOString(),
    durationMs: Date.now() - startTime,
    resumos_pendentes: true,
    message: currentStatus.mensagem || 'Consolidação concluída com sucesso.',
    status: currentStatus,
  }
}

export interface ReconstruirResumosStepOptions {
  step?:
    | 'setup'
    | 'list_anos'
    | 'vendas_mensal_init'
    | 'vendas_mensal_ano'
    | 'clientes_ativos'
    | 'vendas_uf_regiao'
    | 'all'
  ano?: number
}

export async function reconstruirResumosStepApi(
  options?: ReconstruirResumosStepOptions,
): Promise<import('../types/sales').ReconstruirResumosResult & { anos?: number[]; step?: string }> {
  const step = options?.step || 'all'
  const body: Record<string, unknown> = { step }
  if (options?.ano !== undefined) {
    body.ano = options.ano
  }

  const run = () =>
    pb.send<import('../types/sales').ReconstruirResumosResult & { anos?: number[]; step?: string }>(
      '/backend/v1/vendas/reconstruir-resumos',
      {
        method: 'POST',
        body,
      },
    )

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
        // ignora erro no refresh e prossegue com tratamento abaixo
      }
    }

    const errData =
      (err as { data?: { error?: string; stage?: string } })?.data ||
      (err as { response?: { error?: string; stage?: string } })?.response

    const specificMsg =
      errData?.error || (err as Error)?.message || 'Falha na etapa de reconstrução de resumos'

    throw new Error(specificMsg)
  }
}

export async function reconstruirResumosApi(
  onProgress?: (progress: { etapa: string; percentual: number; detalhe: string }) => void,
): Promise<import('../types/sales').ReconstruirResumosResult> {
  const startTime = Date.now()

  // Passo 1: Setup das tabelas
  onProgress?.({
    etapa: 'setup',
    percentual: 5,
    detalhe: 'Verificando tabelas e índices analíticos...',
  })
  await reconstruirResumosStepApi({ step: 'setup' })

  // Passo 2: Descobrir lista de anos da tabela vendas
  onProgress?.({
    etapa: 'list_anos',
    percentual: 10,
    detalhe: 'Identificando períodos para agregação...',
  })
  const listRes = await reconstruirResumosStepApi({ step: 'list_anos' })
  // Sem fallback fixo de anos: com a base zerada a lista vem vazia e o loop
  // simplesmente não executa — nunca processar anos que não existem na base.
  const anos = listRes.anos ?? []

  // Passo 3: Limpar resumo_vendas_mensal
  onProgress?.({
    etapa: 'vendas_mensal_init',
    percentual: 15,
    detalhe: 'Preparando resumo mensal...',
  })
  await reconstruirResumosStepApi({ step: 'vendas_mensal_init' })

  // Passo 4: Processar cada ano individualmente
  const totalAnos = anos.length
  for (let idx = 0; idx < totalAnos; idx++) {
    const ano = anos[idx]
    const pct = Math.round(15 + ((idx + 1) / totalAnos) * 55) // de 15% até 70%
    onProgress?.({
      etapa: `vendas_mensal_ano_${ano}`,
      percentual: pct,
      detalhe: `Processando resumo mensal do ano ${ano} (${idx + 1}/${totalAnos})...`,
    })
    await reconstruirResumosStepApi({ step: 'vendas_mensal_ano', ano })
  }

  // Passo 5: Clientes ativos
  onProgress?.({
    etapa: 'clientes_ativos',
    percentual: 80,
    detalhe: 'Reconstruindo série histórica de clientes ativos...',
  })
  await reconstruirResumosStepApi({ step: 'clientes_ativos' })

  // Passo 6: Vendas UF e Região
  onProgress?.({
    etapa: 'vendas_uf_regiao',
    percentual: 95,
    detalhe: 'Agrupando métricas geográficas por UF e Região...',
  })
  await reconstruirResumosStepApi({ step: 'vendas_uf_regiao' })

  const totalDuration = Date.now() - startTime
  onProgress?.({
    etapa: 'concluido',
    percentual: 100,
    detalhe: `Resumos atualizados com sucesso em ${totalDuration}ms.`,
  })

  return {
    success: true,
    message: `Resumos reconstruídos com sucesso em ${totalDuration}ms.`,
    durationMs: totalDuration,
    data_carga: new Date().toISOString(),
  }
}

export interface ResetBasesResult {
  success: boolean
  alreadyEmpty: boolean
  message: string
  counts: {
    produtos: number
    netsales: number
    vendas: number
  }
  total_removido: number
}

export async function resetBasesApi(
  password: string,
  collections?: string[],
): Promise<ResetBasesResult> {
  const body: { password: string; collections?: string[] } = { password }
  if (collections && collections.length > 0) {
    body.collections = collections
  }
  return pb.send<ResetBasesResult>('/backend/v1/admin/reset-bases', {
    method: 'POST',
    body,
  })
}

export interface CountsSummary {
  produtos: number
  netsales_v4: number
  vendas: number
  canais_clientes: number
  pedidos_abertos: number
  estoque_sap: number
  tipos_cliente?: number
  ultimaCarga: string | null
  ultimaCargaNetsalesV4?: string | null
  ultimaCargaProdutos?: string | null
  ultimaCargaPedidosAbertos?: string | null
  ultimaCargaEstoqueSap?: string | null
  ultimaCargaTiposCliente?: string | null
}
/**
 * Contagem autoritativa de registros de cada base.
 * Delega para o endpoint backend `/backend/v1/stats/counts`, que usa
 * `$app.countRecords` (contagem real do banco) por coleção.
 */
export async function getCountsSummary(): Promise<CountsSummary> {
  const run = () =>
    pb.send<{
      produtos: number
      netsales_v4?: number
      vendas: number
      canais_clientes?: number
      pedidos_abertos?: number
      estoque_sap?: number
      tipos_cliente?: number
      ultimaCarga: string
      ultimaCargaNetsalesV4?: string
      ultimaCargaProdutos?: string
      ultimaCargaPedidosAbertos?: string
      ultimaCargaEstoqueSap?: string
      ultimaCargaTiposCliente?: string
    }>('/backend/v1/stats/counts', {
      method: 'GET',
    })

  let data
  try {
    data = await run()
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status
    if (status === 401 || status === 403) {
      try {
        const refreshed = await safeAuthRefresh()
        if (refreshed && pb.authStore.isValid) {
          data = await run()
        } else {
          throw err
        }
      } catch {
        throw err
      }
    } else {
      throw err
    }
  }

  return {
    produtos: data.produtos ?? 0,
    netsales_v4: (data as unknown as Record<string, number>).netsales_v4 ?? 0,
    vendas: data.vendas ?? 0,
    canais_clientes: (data as unknown as Record<string, number>).canais_clientes ?? 0,
    pedidos_abertos: (data as unknown as Record<string, number>).pedidos_abertos ?? 0,
    estoque_sap: (data as unknown as Record<string, number>).estoque_sap ?? 0,
    tipos_cliente: (data as unknown as Record<string, number>).tipos_cliente ?? 0,
    ultimaCarga: data.ultimaCarga || null,
    ultimaCargaNetsalesV4:
      (data as unknown as Record<string, string>).ultimaCargaNetsalesV4 || null,
    ultimaCargaProdutos: data.ultimaCargaProdutos || null,
    ultimaCargaPedidosAbertos: data.ultimaCargaPedidosAbertos || null,
    ultimaCargaEstoqueSap: data.ultimaCargaEstoqueSap || null,
    ultimaCargaTiposCliente:
      (data as unknown as Record<string, string>).ultimaCargaTiposCliente || null,
  }
}

/**
 * Consulta a data_carga mais recente da coleção netsales_v4 (base única de vendas).
 */
export async function fetchUltimaCargaNetsalesV4(): Promise<string | null> {
  try {
    const records = await pb.collection('netsales_v4').getList(1, 1, {
      sort: '-data_carga',
      fields: 'data_carga',
      filter: "data_carga != ''",
    })
    if (records.items.length > 0 && records.items[0].data_carga) {
      return String(records.items[0].data_carga)
    }
  } catch (err) {
    console.warn('Erro ao buscar última carga netsales_v4:', err)
  }
  return null
}

/**
 * Consulta a data_carga mais recente da coleção produtos.
 */
export async function fetchUltimaCargaProdutos(): Promise<string | null> {
  try {
    const records = await pb.collection('produtos').getList(1, 1, {
      sort: '-data_carga',
      fields: 'data_carga',
      filter: "data_carga != ''",
    })
    if (records.items.length > 0 && records.items[0].data_carga) {
      return String(records.items[0].data_carga)
    }
  } catch (err) {
    console.warn('Erro ao buscar última carga produtos:', err)
  }
  return null
}

export interface DashboardStatsResult {
  kpis: {
    /** Valor Total de Mercadorias (soma de total_linha) */
    faturamento: number
    /** Valor Líquido Total (soma de valor_liquido) */
    valorLiquido: number
    /** Valor Total NF sem frete (MAX por numero_nfe sobre total_nf_sem_frete) */
    totalNfSemFrete: number
    /** Valor Total da NF (MAX por numero_nfe sobre total_nf_novo) */
    totalNfNovo: number
    /** Custo Total (soma de custo_total — alinhado com o quadro do JP-Class) */
    custoTotal: number
    /** Total de impostos apurados = Sem Frete − Líquido (NÃO inclui IBS/CBS) */
    impostosTotal: number
    /** Frete = Valor Total (Bruto) − Valor Total (Sem Frete) */
    freteTotal?: number
    /** IPI (imp_16): tributo somado ao valor da nota, não descontado do líquido */
    ipiTotal?: number
    /** ICMS-ST (imp_13): tributo somado ao valor da nota, não descontado do líquido */
    icmsStTotal?: number
    /** Quebra do total de impostos por código do SAP (imp_10, imp_13, ...).
     *  Só os códigos com valor; alimenta a barra empilhada dos Filtros Globais. */
    impostosPorCodigo?: Record<string, number>
    itensVendidos: number
    documentos: number
    devolucoes: number
  }
  charts: {
    vendasPorMes: Array<{
      mes: string
      faturamento: number
      liquido: number
      /** Valor Total (Bruto) = SUM(total_nf_novo) linha a linha (regra Visão Canais) */
      bruto?: number
      /** Valor Mercadoria = SUM(total_linha) — numero antigo, preservado */
      valorMercadoria?: number
      devolucoes: number
      faturamento_ano_anterior: number
      faturamento_ano_retrasado?: number
    }>
    vendasPorAno: Array<{
      ano: string
      faturamento: number
      devolucoes: number
      variacao: number | null
    }>
    grupoItem: Array<{ name: string; value: number }>
    vendasPorGrupoItemMensal: VendaGrupoMensal[]
    vendasEquipamentosPorAno?: VendaHistoricoPeriodo[] | VendaPorAnoMes[]
    vendasInsumosPorAno?: VendaHistoricoPeriodo[] | VendaPorAnoMes[]
    vendasEquipamentosHistorico?: VendaHistoricoPeriodo[]
    vendasInsumosHistorico?: VendaHistoricoPeriodo[]
    clientesAtivosEquipamentos?: ClientesAtivosEquipamentos[]
    clientesAtivosInsumos?: ClientesAtivosInsumos[]
    clientesAtivosTintas?: ClientesAtivosInsumos[]
    clientesAtivosAcessorios?: ClientesAtivosInsumos[]
    clientesAtivosPecas?: ClientesAtivosInsumos[]
    topVendedores: Array<{ name: string; total: number }>
    topClientes: Array<{ name: string; total: number }>
    estado: Array<{ uf: string; total: number }>
    revendasFaturamento?: Record<string, { faturamento: number; documentos: number; itens: number }>
    vendasPorCanal?: Array<{ canal: string; faturamento: number; clientesQtd: number }>
    vendasPorDeploy?: Array<{
      deploy: 'AGIS' | 'Roland' | 'Nenhum' | string
      faturamento: number
      label: string
    }>
    tipoDocumento?: Array<{ name: string; value: number }>
    utilizacao?: Array<{ name: string; value: number }>
    canaisSummary?: { canaisAtivos: number; clientesVinculados: number; faturamentoTotal: number }
  }
  /** Breakdown por ano dos 5 KPIs de valor (mesma base/critério dos kpis) */
  porAno?: DashboardPorAnoItem[]
  recentSales: Array<{
    id: string
    data_lancamento: string
    nome_cliente: string
    vendedor_cliente: string
    codigo_item: string
    descricao_item: string
    grupo_item: string
    quantidade: number
    total_linha: number
  }>
  filterOptions: {
    vendedorCliente: string[]
    vendedor: string[]
    grupoItem: string[]
    estado: string[]
    utilizacao: string[]
    tipoDocumento: string[]
    canais?: CanalOption[]
    canaisClientes?: import('../types/sales').CanalClienteOption[]
    inside?: string[]
    tipoCliente?: string[]
    anos: number[]
    meses: number[]
    dias: number[]
    ultimoAno?: number
    ultimoMes?: number
    maxDataLancamento?: string
  }
}

// Cache e deduplicação de requisições de dashboard stats no frontend
let pendingStatsPromise: {
  key: string
  promise: Promise<DashboardStatsResult>
} | null = null

export interface CanalComparativoItem {
  canal: string
  faturamentoAtual: number
  faturamentoAnterior: number
  diff: number
  variacaoPercentual: number | null
  clientesAtual: number
  clientesAnterior: number
}

export interface CanaisComparativoResult {
  anoAtual: number
  mesAtual: number
  anoAnterior: number
  mesAnterior: number
  ymAtual: string
  ymAnterior: string
  mesLabelAtual: string
  mesLabelAnterior: string
  mesNomeCompletoAtual: string
  mesNomeCompletoAnterior: string
  totalAtual: number
  totalAnterior: number
  diffTotal: number
  variacaoTotal: number | null
  canais: CanalComparativoItem[]
}

export async function fetchCanaisComparativo(params?: {
  filters?: Record<string, unknown>
  ano?: number
  mes?: number
  signal?: AbortSignal
}): Promise<CanaisComparativoResult> {
  const internalController = new AbortController()
  const timer = setTimeout(() => {
    internalController.abort(new Error('Tempo limite esgotado ao buscar comparativo de canais.'))
  }, 40000)

  if (params?.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer)
      const err = new Error('Requisição cancelada.')
      err.name = 'AbortError'
      throw err
    }
    params.signal.addEventListener('abort', () => internalController.abort(), { once: true })
  }

  const run = () =>
    pb.send<CanaisComparativoResult>('/backend/v1/canais/comparativo-mes', {
      method: 'POST',
      body: {
        filters: params?.filters || {},
        ano: params?.ano,
        mes: params?.mes,
      },
      signal: internalController.signal,
    })

  try {
    return await run()
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status
    if ((status === 401 || status === 403) && !internalController.signal.aborted) {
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
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchDashboardStats(
  filters?: Record<string, unknown>,
  // `parts` (2026-11-18): divide a resposta no backend. 'core' = KPIs/período/
  // opções de filtro (rápido, pinta a tela); 'charts' = só os gráficos.
  // Omitido = 'all', comportamento original (outras telas não mudam).
  options?: {
    timeoutMs?: number
    signal?: AbortSignal
    parts?: 'core' | 'charts' | 'all'
    // Lista "Vendedor > Cliente" (81,8 KB). Só o Setup pede; as demais telas
    // não a consomem e o backend não a envia por padrão.
    includeVendedorCliente?: boolean
    // 08/12/2026: as séries de 2015+ (Evolução por Ano, Tendências) saíram para
    // a página Dados Históricos. Quem não as usa manda true e deixa de pagar
    // pelas duas varreduras completas — medido em 08/12: filtro de UM DIA custa
    // 1,93 s igual a um ANO inteiro, porque o custo é fixo, não é volume.
    skipHistoricos?: boolean
  },
): Promise<DashboardStatsResult> {
  const cacheKey =
    JSON.stringify(filters || {}) +
    '|p:' +
    (options?.parts || 'all') +
    '|vc:' +
    (options?.includeVendedorCliente ? '1' : '0') +
    '|sh:' +
    (options?.skipHistoricos ? '1' : '0')

  // Se já houver uma requisição idêntica em andamento e nenhum signal customizado for passado,
  // reutiliza a promise em voo (deduplicação real no frontend)
  if (!options?.signal && pendingStatsPromise && pendingStatsPromise.key === cacheKey) {
    return pendingStatsPromise.promise
  }

  // Timeout padrão de 45 segundos no cliente para abortar e notificar erro amigável
  const timeoutMs = options?.timeoutMs || 45000
  const internalController = new AbortController()
  let isTimeoutAbort = false

  const timer = setTimeout(() => {
    isTimeoutAbort = true
    internalController.abort(
      new Error('Tempo limite de requisição excedido ao buscar estatísticas do painel.'),
    )
  }, timeoutMs)

  // Se um sinal externo for fornecido, propaga o cancelamento para o internalController
  if (options?.signal) {
    if (options.signal.aborted) {
      internalController.abort(options.signal.reason)
    } else {
      options.signal.addEventListener(
        'abort',
        () => {
          internalController.abort(options.signal?.reason)
        },
        { once: true },
      )
    }
  }

  const run = () =>
    pb.send<DashboardStatsResult>('/backend/v1/dashboard/stats', {
      method: 'POST',
      body: {
        filters: filters || {},
        ...(options?.parts && options.parts !== 'all' ? { parts: options.parts } : {}),
        ...(options?.includeVendedorCliente ? { includeVendedorCliente: true } : {}),
        ...(options?.skipHistoricos ? { skipHistoricos: true } : {}),
      },
      signal: internalController.signal,
    })

  const exec = async () => {
    try {
      return await run()
    } catch (err: unknown) {
      const status = (err as { status?: number })?.status
      if ((status === 401 || status === 403) && !internalController.signal.aborted) {
        try {
          const refreshed = await safeAuthRefresh()
          if (refreshed && pb.authStore.isValid) {
            return await run()
          }
        } catch {
          throw err
        }
      }

      if (status === 504) {
        throw new Error(
          'A consulta demorou mais do que o esperado para responder. Refine os filtros selecionados.',
        )
      }

      const isAbort =
        (err as Error)?.name === 'AbortError' ||
        String(err).includes('aborted') ||
        String(err).includes('autocancelled') ||
        internalController.signal.aborted

      if (isAbort) {
        if (isTimeoutAbort) {
          throw new Error(
            'Tempo limite esgotado ao buscar os dados do painel. Por favor, tente refinar os filtros.',
          )
        }
        const abortError = new Error('Requisição cancelada.')
        abortError.name = 'AbortError'
        throw abortError
      }

      throw err
    } finally {
      clearTimeout(timer)
      if (pendingStatsPromise && pendingStatsPromise.key === cacheKey) {
        pendingStatsPromise = null
      }
    }
  }

  const promise = exec()
  if (!options?.signal) {
    pendingStatsPromise = { key: cacheKey, promise }
  }

  return promise
}

export interface VendasListResult {
  items: (VendaConsolidada & { itens_qtd?: number } & VendasValoresFields)[]
  page: number
  perPage: number
  totalItems: number
  totalNetsales?: number
  totalPages: number
  hasMore?: boolean
  isGrouped?: boolean
}

export async function fetchVendasList(params?: {
  page?: number
  perPage?: number
  sort?: string
  sortField?: string
  sortDirection?: 'asc' | 'desc'
  filters?: Record<string, unknown>
  groupByNfe?: boolean
  /** Modo de consolidação no backend: 'nfe' | 'pedido' | 'codigo_item' */
  groupByMode?: 'nfe' | 'pedido' | 'codigo_item'
  collapsed?: boolean
  signal?: AbortSignal
}): Promise<VendasListResult> {
  const internalController = new AbortController()
  let isTimeoutAbort = false
  const timer = setTimeout(() => {
    isTimeoutAbort = true
    internalController.abort()
  }, 40000)

  if (params?.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer)
      const err = new Error('Requisição cancelada.')
      err.name = 'AbortError'
      throw err
    }
    params.signal.addEventListener('abort', () => internalController.abort())
  }

  const { signal: _s, ...bodyPayload } = params || {}

  const run = () =>
    pb.send<VendasListResult>('/backend/v1/vendas/list', {
      method: 'POST',
      body: bodyPayload,
      signal: internalController.signal,
    })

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
    if (status === 504) {
      throw new Error(
        'A consulta demorou mais do que o esperado. Por favor, refine os filtros selecionados.',
      )
    }
    const isAbort =
      (err as Error)?.name === 'AbortError' ||
      String(err).includes('aborted') ||
      String(err).includes('autocancelled') ||
      internalController.signal.aborted
    if (isAbort) {
      if (isTimeoutAbort) {
        throw new Error(
          'Tempo limite esgotado ao buscar lista de vendas. Por favor, tente refinar os filtros.',
        )
      }
      const abortError = new Error('Requisição cancelada.')
      abortError.name = 'AbortError'
      throw abortError
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Exporta o Relatório Consolidado de Vendas como CSV montado NO SERVIDOR.
 *
 * Pedido do Silvio (10/12/2026). O caminho antigo (fetchVendasExport) trazia ~75
 * campos por linha em JSON e a tela montava o CSV no navegador; com 2024+2025+
 * 2026 o recorte passava de 40 s e a tela abortava. Aqui o servidor devolve o
 * arquivo pronto — mesmas colunas, mesmo formato pt-BR (';', decimal ',',
 * data dd/mm/aaaa, BOM UTF-8).
 *
 * Busca em BLOCOS (um por ano quando há 2+ anos) e concatena: cada resposta
 * cabe no tempo do gateway. Um único arquivo é baixado, com o cabeçalho uma vez.
 *
 * Devolve quantas linhas foram exportadas (0 = nada encontrado).
 */
export async function exportVendasCsvServidor(params?: {
  filters?: Record<string, unknown>
  sort?: string
  sortField?: string
  sortDirection?: string
  signal?: AbortSignal
  onProgresso?: (rotulo: string) => void
}): Promise<number> {
  const filtros = (params?.filters || {}) as Record<string, unknown>
  const anosBrutos = Array.isArray(filtros.ano) ? (filtros.ano as unknown[]) : []
  const anos = Array.from(
    new Set(
      anosBrutos
        .map((a) => parseInt(String(a), 10))
        .filter((a) => !isNaN(a) && a >= 2000 && a <= 2100),
    ),
  ).sort((a, b) => b - a)

  // 2+ anos: uma requisição por ano (é o que cabe no gateway). 0 ou 1: uma só.
  const blocos: Record<string, unknown>[] =
    anos.length > 1 ? anos.map((a) => ({ ...filtros, ano: [String(a)] })) : [filtros]

  const url = pb.buildURL('/backend/v1/vendas/export-csv')

  let cabecalho = ''
  const corpo: string[] = []

  for (let i = 0; i < blocos.length; i++) {
    if (params?.onProgresso && blocos.length > 1) {
      params.onProgresso(`Exportando ${anos[i]} (${i + 1} de ${blocos.length})…`)
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: pb.authStore.token,
      },
      body: JSON.stringify({
        filters: blocos[i],
        sort: params?.sort,
        sortField: params?.sortField,
        sortDirection: params?.sortDirection,
      }),
      signal: params?.signal,
    })

    if (!resp.ok) {
      let detalhe = ''
      try {
        const j = await resp.json()
        detalhe = (j && (j.error || j.message)) || ''
      } catch {
        detalhe = ''
      }
      if (resp.status === 504) {
        throw new Error(
          'A exportação demorou mais do que o esperado. Refine os filtros selecionados.',
        )
      }
      throw new Error(detalhe || `Falha na exportação (HTTP ${resp.status}).`)
    }

    const txt = await resp.text()
    const semBom = txt.charCodeAt(0) === 0xfeff ? txt.substring(1) : txt
    const linhas = semBom.split('\r\n')
    if (!cabecalho) cabecalho = linhas[0] || ''
    for (let k = 1; k < linhas.length; k++) {
      if (linhas[k]) corpo.push(linhas[k])
    }
  }

  if (corpo.length === 0) return 0

  const conteudo = '\ufeff' + [cabecalho, ...corpo].join('\r\n')
  const blob = new Blob([conteudo], { type: 'text/csv;charset=utf-8;' })
  const objUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.setAttribute('href', objUrl)
  link.setAttribute(
    'download',
    `relatorio_consolidado_vendas_${new Date().toISOString().slice(0, 10)}.csv`,
  )
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(objUrl)
  return corpo.length
}

export interface VendasExportResult {
  items: (VendaConsolidada & { itens_qtd?: number } & VendasValoresFields)[]
  totalItems: number
  isGrouped?: boolean
}

export async function fetchVendasExport(params?: {
  sort?: string
  sortField?: string
  sortDirection?: 'asc' | 'desc'
  filters?: Record<string, unknown>
  groupByNfe?: boolean
  /** Modo de consolidação no backend: 'nfe' | 'pedido' | 'codigo_item' | 'jp_class' | 'tipo_cliente' */
  groupByMode?: 'nfe' | 'pedido' | 'codigo_item' | 'jp_class' | 'tipo_cliente'
  collapsed?: boolean
  signal?: AbortSignal
}): Promise<VendasExportResult> {
  const internalController = new AbortController()
  let isTimeoutAbort = false
  const timer = setTimeout(() => {
    isTimeoutAbort = true
    internalController.abort()
  }, 40000)

  if (params?.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer)
      const err = new Error('Requisição cancelada.')
      err.name = 'AbortError'
      throw err
    }
    params.signal.addEventListener('abort', () => internalController.abort())
  }

  const { signal: _s, ...bodyPayload } = params || {}

  const run = () =>
    pb.send<VendasExportResult>('/backend/v1/vendas/export', {
      method: 'POST',
      body: bodyPayload,
      signal: internalController.signal,
    })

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
    if (status === 504) {
      throw new Error(
        'A exportação de vendas demorou mais do que o esperado. Refine os filtros selecionados.',
      )
    }
    const isAbort =
      (err as Error)?.name === 'AbortError' ||
      String(err).includes('aborted') ||
      String(err).includes('autocancelled') ||
      internalController.signal.aborted
    if (isAbort) {
      if (isTimeoutAbort) {
        throw new Error(
          'Tempo limite esgotado na exportação de vendas. Por favor, refine os filtros.',
        )
      }
      const abortError = new Error('Requisição cancelada.')
      abortError.name = 'AbortError'
      throw abortError
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}
