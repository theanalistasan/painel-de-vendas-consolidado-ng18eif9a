import type { RecordModel } from 'pocketbase'

export interface Produto extends RecordModel {
  codigo_item: string
  descricao_item: string
  grupo_item: string
  ativo: string
  origem: string
  data_carga: string
}

export interface NetSales extends RecordModel {
  tipo: string
  codigo_cliente: string
  nome_cliente: string
  grupo_cliente: string
  mercado: string
  usuario_emissor: string
  docdate: string
  chave_documento: string
  descrip: string
  itms_grp_nam: string
  codigo_item: string
  numero_documento: string
  quantidade: number
  preco_unitario: number
  valor_mercadoria: number
  total_nf_sem_frete: number
  total_nf_novo: number
  valor_liquido: number
  serial: string
  custo_total: number
  usage: string
  classificacao: string
  revenda: string
  vendedor_revenda: string
  municipio: string
  estado: string
  origem: string
  data_carga: string
}

export interface CanalCliente extends RecordModel {
  eh_canal: boolean
  deploy: string
  nome_canal: string
  nome_cliente: string
  status: string
  serie: string
  codigo_cliente: string
  contato: string
  email: string
  segmento?: string
  inside?: string
  cargo?: string
  telefone?: string
  municipio?: string
  estado?: string
  meta_valor?: number
  origem?: string
  data_carga?: string
}

export interface CanalOption {
  nome: string
  deploy?: string
}

export interface CanalClienteOption {
  nome_canal: string
  nome_cliente: string
  codigo_cliente?: string
  deploy?: string
}
export interface VendaConsolidada extends RecordModel {
  tipo_documento: string
  nf_entrega_futura: string
  numero_sap: string
  numero_nfe: string
  data_lancamento: string
  ultima_data_vencimento: string
  docto_origem_destino: string
  data_origem_destino: string
  condicao_pagamento: string
  codigo_cliente: string
  nome_cliente: string
  numero_linha: number
  codigo_item: string
  descricao_item: string
  quantidade: number
  qty_kg_lt: number
  preco_item: number
  desconto_linha: number
  icms: number
  pis: number
  cofins: number
  ipi: number
  icms_partilha: number
  total_linha: number
  utilizacao: string
  nome_vendedor: string
  custo_item: number
  nome_filial: string
  conta: string
  estado: string
  cidade: string
  // NetSales exclusive
  grupo_cliente: string
  mercado: string
  usuario_emissor_pedido: string
  itms_grp_nam: string
  numero_documento_netsales: string
  /** Serial da máquina (coluna "Nr. de Serie do Item" do export SAP). Pode vir
   *  como lista "A,B" quando a nota lançou 2 máquinas numa linha só. */
  serial_equipamento?: string
  preco_unitario: number
  total_mercadoria?: number
  total_nf_sem_frete: number
  total_nf_novo: number
  valor_liquido: number
  custo_total: number
  classificacao: string
  vendedor_revenda: string
  // Enriched
  grupo_item: string
  vendedor_cliente: string
  status_cadastro?: string
  tipo_pn?: string
  tipo_cliente?: string
  jp_class?: string
  origem: string

  tem_netsales?: boolean
  data_carga: string
  codigo_cliente_revenda?: string
  nao_comissionado?: boolean
  /** Derivado no export (não existe na base): Total NF Novo − Total NF SEM Frete.
   *  É o frete/despesas acessórias lançados na nota. */
  frete_calculado?: number | string
  /** Derivado no export: Valor Total (Sem Frete) − Valor Líquido (NET).
   *  É o total de impostos apurados na nota. */
  impostos_total?: number | string
  /** Derivado no export: Sem Frete − Mercadoria − IPI − ICMS-ST. É o resíduo
   *  que a nota cobra fora da mercadoria e dos tributos (vOutro do XML). */
  despesas_acessorias?: number | string
}

export interface FilterState {
  dataDe: string
  dataAte: string
  vendedorCliente: string[]
  vendedor: string[]
  grupoItem: string[]
  estado: string[]
  utilizacao: string[]
  canal: string[]
  canalClientes?: string[]
  deploy?: string[]
  inside?: string[]
  tipoCliente?: string[]
  search: string
  /** Anos (string[]) extraídos da Data de Lançamento, ex: ["2024", "2025"] */
  ano: string[]
  /** Meses (1-12 como string[]) */
  mes: string[]
  /** Dias (1-31 como string[]) */
  dia: string[]
  /** Tipos de documento (multi-valor) vindos de `tipo_documento` (ex: "NF de Saída", "Dev. NF", ...) */
  tipoDocumento: string[]
  /** Busca textual por Nota Fiscal (numero_nfe) — filtro local da Visão Canais */
  numeroNfe?: string
  /** Busca textual por N° do Pedido (numero_documento_netsales) — filtro local da Visão Canais */
  numeroPedido?: string
}

/** Venda mensal por grupo do item (últimos 3 meses) */
export interface VendaGrupoMensal {
  /** Mês no formato ISO "yyyy-mm", ex: "2025-06" */
  mes: string
  /** Faturamento (SUM(total_linha)) por grupo do item no mês */
  grupos: Array<{ grupo: string; total: number }>
}

/** Breakdown por ano dos KPIs de valor (resposta de /backend/v1/dashboard/stats) */
export interface DashboardPorAnoItem {
  ano: string
  valor_total_mercadorias: number
  valor_liquido_total: number
  total_nf_sem_frete: number
  total_nf_novo: number
  custo_total: number
  /** Frete do ano = total_nf_novo − total_nf_sem_frete */
  frete_total?: number
  /** IPI do ano (imp_16) */
  ipi_total?: number
  /** ICMS-ST do ano (imp_13) */
  icms_st_total?: number
}

export interface VendaHistoricoPeriodo {
  periodo: string
  total: number
}

export interface VendaPorAnoMes {
  ano: string
  valores: Array<{ mes: number; total: number }>
}

export interface ClientesAtivosEquipamentos {
  mes: string
  clientes: number
  clientesAnoAnterior: number
  clientesAnoRetrasado?: number
}

export interface ClientesAtivosInsumos {
  mes: string
  clientes: number
  clientesAnoAnterior: number
  clientesAnoRetrasado?: number
}

export interface VendaPorCanal {
  canal: string
  faturamento: number
  clientesQtd: number
}

export interface VendaPorDeploy {
  deploy: 'AGIS' | 'Roland' | 'Nenhum' | string
  faturamento: number
  label: string
}

export interface CanaisSummary {
  canaisAtivos: number
  clientesVinculados: number
  faturamentoTotal: number
}

/** Tipos de documento considerados devolução */
export const DEVOLUCAO_TIPOS = ['Dev. Entrega', 'Dev. NF', 'DEVNF'] as const

/**
 * Modos de agrupamento do Relatório Consolidado de Vendas (Visão Canais).
 * - 'flat': linhas detalhadas por item (padrão)
 * - 'comissao' / 'jp_class': agrupamentos client-side existentes
 * - 'nfe' / 'pedido': consolidação no backend — 1 linha por Nota Fiscal
 *   ou por N° do Pedido (numero_documento_netsales), via fetchVendasExport
 */
export type VendasRelatorioGroupByMode = 'flat' | 'comissao' | 'jp_class' | 'nfe' | 'pedido'

/** Campos de valor retornados pelo backend para os modos agrupados NF/Pedido */
export interface VendasValoresFields {
  /** Valor Total de Mercadorias */
  total_mercadoria?: number
  /** Valor Líquido Total */
  valor_liquido?: number
  /** Valor Total NF sem frete */
  total_nf_sem_frete?: number
  /** Valor Total da NF (Total NF Novo agregado com MAX por NF — não infla) */
  total_nf_novo?: number
}

/** Verifica se um tipo_documento é uma devolução */
export function isDevolucao(tipoDocumento: string | undefined | null): boolean {
  if (!tipoDocumento) return false
  return (DEVOLUCAO_TIPOS as readonly string[]).includes(tipoDocumento)
}

export interface JanelaDinamicaInfo {
  anoAnterior: number
  anoAtual: number
  inicioISO: string
  fimISO: string
}

export interface ImportResult {
  success: boolean
  importados: number
  atualizados: number
  mesclados?: number
  ignorados: number
  roteados_historico?: number
  historico_importados?: number
  historico_atualizados?: number
  janela?: JanelaDinamicaInfo
  erros: string[]
  avisos?: string[]
  headersRecebidos?: string[]
  data_carga: string
  message?: string
}

export interface ConsolidacaoStatus {
  status: 'idle' | 'in_progress' | 'completed' | 'error'
  etapa: string
  lote_atual: number
  total_lotes: number
  registros_processados: number
  total_registros: number
  mensagem: string
  erro?: string
  data_carga?: string
  started_at?: string
  updated_at?: string
  finished_at?: string
}

export interface ConsolidarResult {
  success: boolean
  total_consolidado: number
  data_carga: string
  durationMs?: number
  resumos_pendentes?: boolean
  message?: string
  stage?: string
  error?: string
  status?: ConsolidacaoStatus
}

export interface ReconstruirResumosResult {
  success: boolean
  message: string
  durationMs: number
  data_carga: string
  error?: string
  stage?: string
}

export interface CanalMeta {
  id: string
  nome_canal: string
  ano: number
  mes: number
  periodo: string // "YYYY-MM"
  valor_meta: number
  created?: string
  updated?: string
}

export interface CanalMetaPayload {
  nome_canal: string
  ano: number
  mes: number
  periodo?: string
  valor_meta: number
}

export interface PedidoAberto extends RecordModel {
  numero_pedido: string
  data_pedido: string
  codigo_vendedor?: string
  nome_vendedor?: string
  codigo_cliente: string
  nome_cliente: string
  usuario_emitente: string
  linha: number
  codigo_item: string
  descricao_item: string
  grupo_item: string
  qtd_solicitada: number
  status_linha: string
  qtd_aberto: number
  em_estoque: number
  em_transito: number
  /** Σ InStock nos depósitos VENDÁVEIS (20, 30) que não são o da linha.
   *  Alimenta o nó "Aberta (zero e outros depósitos)" — regra do Silvio,
   *  08/12/2026: os depósitos vendáveis são 01, 20 e 30. O 01 fica de fora
   *  deste campo porque ele é o próprio nó "Em Estoque (Depósito 01)". */
  em_estoque_outros?: number
  em_transito_outros?: number
  /** Saldo real no depósito 30 (Terceiros), lido da estoque_sap (OITW).
   *  0 = não tem no 30; > 0 = quantidade disponível para transferência.
   *  Pedido do Silvio, 09/12/2026: mostrar na coluna Estoque/Trânsito. */
  deposito_30_qtd?: number
  /** Depósito com maior saldo entre os vendáveis, para o badge
   *  "30 · Terceiros: 12 un". Vazio quando não há estoque em outro. */
  deposito_outros?: string
  deposito_outros_qtd?: number
  /** Saldo do item no depósito 01 (Cotia), lido da estoque_sap (OITW).
   *  NÃO confundir com `em_estoque`, que é o saldo do depósito DA LINHA do
   *  pedido: as linhas de envio direto (90) teriam 0 aqui mesmo com o item
   *  existindo no 01. */
  deposito_01_qtd?: number
  /** REGRA DO SILVIO (11/12/2026), que alimenta o botão "Com Estoque":
   *  true quando o item tem saldo no depósito 01 OU no 30. Derivado no
   *  backend para o front não repetir a conta em cada filtro e contador. */
  tem_estoque_1_30?: boolean
  deposito: string
  preco_unitario: number
  desconto_percentual: number
  preco_apos_desconto: number
  status: string
  valor_em_aberto: number
  nome_canal?: string
  deploy?: string
  inside?: string
  status_cadastro?: string
  tipo_pn?: string
  tipo_cliente?: string
  /** Dois grupos do Relatório de Pedidos em Aberto (14/12/2026).
   *  Calculados na coleta a partir do Department do usuário no SAP:
   *  14 = ATA · 13 = REVENDA · qualquer outro = ROLAND (interno).
   *  - grupo_emissor: do usuário que ABRIU o pedido (Orders.UserSign)
   *  - grupo_vendedor: do usuário cujo UserCode casa com o vendedor
   *    do pedido (Orders.SalesPersonCode) */
  grupo_emissor?: 'ATA' | 'REVENDA' | 'ROLAND' | string
  grupo_vendedor?: 'ATA' | 'REVENDA' | 'ROLAND' | string
  origem: string
  data_carga: string
}

export interface PedidosAbertosListResult {
  items: PedidoAberto[]
  page: number
  perPage: number
  totalItems: number
  totalPages: number
  totalValor: number
  totalQtd: number
}

export interface PedidosAbertosKpis {
  valorTotalAberto: number
  pedidosDistintos: number
  itensPendentes: number
  clientesDistintos: number
}

export interface PedidosAbertosClienteRanking {
  codigo_cliente: string
  nome_cliente: string
  nome_canal: string
  deploy: string
  inside: string
  valor_em_aberto: number
  qtd_pedidos: number
  qtd_itens: number
  venda_realizada: number
  total_potencial: number
  taxa_em_aberto: number
}

export interface PedidosAbertosStatsResult {
  kpis: PedidosAbertosKpis
  rankingClientes: PedidosAbertosClienteRanking[]
  filterOptions?: {
    canais?: CanalOption[]
    canaisClientes?: CanalClienteOption[]
    inside?: string[]
    tipoCliente?: string[]
    statusCadastro?: string[]
    tipoPn?: string[]
    categoria?: string[]
    grupoItem?: string[]
    deposito?: string[]
  }
}
