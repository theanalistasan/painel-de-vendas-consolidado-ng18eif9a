// Serviço da Fila de Pendências (Meu Cadastro Roland) — camada frontend.

import pb from '../lib/pocketbase/client'
import { ensureAuthToken } from '../lib/pocketbase/auth-session'

export const DATA_MEDICAO_PENDENCIAS = '18/12/2026'
/** Precedência das abas: ATA > REVENDA > FINANCEIRO (que inclui os "outros"). */
export type AreaFila = 'ATA' | 'REVENDA' | 'FINANCEIRO'
export type CanalDisparo = 'email' | 'whatsapp'
export type StatusPendencia = 'pendente' | 'solicitado' | 'atualizado'

/** Medições fixas da base (SAP 18/12/2026, autorização Silvio) — NÃO recalcular. */
export const MEDICAO_POR_AREA: Record<AreaFila, number> = {
  ATA: 74,
  REVENDA: 136,
  FINANCEIRO: 12813,
}

export const AREAS: AreaFila[] = ['ATA', 'REVENDA', 'FINANCEIRO']

/** Formata CNPJ (só dígitos) em 00.000.000/0001-00; vazio/invalido devolve vazio. */
export function formatarCnpj(cnpj: string): string {
  const d = String(cnpj || '').replace(/\D/g, '')
  if (d.length !== 14) return ''
  return d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5')
}

export interface RegistroPendencia {
  id: string
  card_code: string
  nome_cliente: string
  cnpj: string
  area: string
  email: string
  celular: string
  status: StatusPendencia
  canal: string
  tentativas: number
  ultima_solicitacao: string
  criado_em: string
  // Lado SAP (importado nos lotes — não lido ao vivo da Service Layer).
  sap_razao?: string
  sap_logradouro?: string
  sap_numero?: string
  sap_bairro?: string
  sap_municipio?: string
  sap_uf?: string
  sap_cep?: string
  sap_telefone?: string
  sap_celular?: string
  sap_email?: string
  // Lado Receita Federal / Correios.
  rf_razao?: string
  rf_fantasia?: string
  rf_situacao?: string
  rf_natureza?: string
  rf_porte?: string
  rf_capital?: string
  rf_abertura?: string
  rf_cnae?: string
  rf_logradouro?: string
  rf_numero?: string
  rf_bairro?: string
  rf_municipio?: string
  rf_uf?: string
  rf_cep?: string
  rf_telefone?: string
  rf_email?: string
  // Flags de divergência ('S'/'N') + total, prontos na carga.
  div_cep?: string
  div_logradouro?: string
  div_bairro?: string
  div_municipio?: string
  div_uf?: string
  div_nome?: string
  n_divergencias?: number
  // Aprovação (botão do drawer).
  aprovado_por?: string
  aprovado_em?: string
}

export interface ContadoresPendencias {
  porArea: Record<string, number>
  porStatus: Record<string, number>
  porCanal: Record<string, number>
  porStatusPorArea: Record<string, Record<string, number>>
  /** Contador do filtro de contato (telefone/e-mail SAP x Receita). */
  porContato?: {
    telefoneDiferente: number
    telefoneIgual: number
    receitaSemTelefone: number
    sapSemTelefone: number
    emailDiferente: number
    contatoDiferente: number
  }
}

/** Filtro de contato da fila: telefone (ou e-mail) diferente/igual à Receita. */
export type FiltroContato = '' | 'diferente' | 'igual' | 'sem_receita'

export interface PendenciasResult {
  registros: RegistroPendencia[]
  contadores: ContadoresPendencias
  total: number
  page: number
  perPage: number
}

export interface DisparoResultado {
  atualizado?: boolean
  criado?: boolean
  tentativas?: number
  status?: string
  canal?: string
  ultima_solicitacao?: string
}

export interface DisparoMassaResultado {
  criados: number
  atualizados: number
  falhas: string[]
}

export type OrdenacaoPendencias = 'recentes' | 'divergencias'

/** Colunas ordenáveis pelos cabeçalhos clicáveis (whitelist do backend). */
export type ColunaOrdenavel =
  | 'card_code'
  | 'cnpj'
  | 'cliente'
  | 'email'
  | 'celular'
  | 'status'
  | 'tentativas'
  | 'ultima_solicitacao'
export type DirecaoOrdem = 'asc' | 'desc'

/** Colunas sap_* RELIDAS do BP na Service Layer após o PATCH (gravado:true) —
 *  o drawer do olho usa para deixar de ser retrato da carga. */
export interface SapRelido {
  sap_telefone?: string
  sap_celular?: string
  sap_email?: string
  sap_razao?: string
  sap_logradouro?: string
  sap_numero?: string
  sap_bairro?: string
  sap_municipio?: string
  sap_uf?: string
  sap_cep?: string
  div_nome?: string
  n_divergencias?: number
}

/** Um item de BPAddresses do SAP (cobrança ou entrega). */
export interface EnderecoSapBloco {
  nome: string
  tipo: string
  logradouro: string
  numero: string
  bairro: string
  municipio: string
  uf: string
  cep: string
}

/** GET /fila-pendencias/enderecos-sap — lê o BP AO VIVO na Service Layer. */
export interface EnderecosSapResultado {
  ok: boolean
  card_code: string
  billto_default?: string
  shipto_default?: string
  /** Endereço principal = cobrança (BilltoDefault / primeiro bo_BillTo). */
  principal?: EnderecoSapBloco | null
  /** Endereço de entrega (ShipToDefault / primeiro bo_ShipTo). */
  entrega?: EnderecoSapBloco | null
  /** true = sem registro ShipTo OU ShipTo sem nenhum campo preenchido. */
  entrega_vazia?: boolean
  tem_registro_shipto?: boolean
  total_enderecos?: number
  sap_status?: number
  erro?: string
}

/** POST /fila-pendencias/enderecos/transferir — entrega vazia recebe o
 *  endereço divergente do SAP e o principal recebe o da Receita. */
export interface TransferirEnderecoResultado {
  ok: boolean
  gravado: boolean
  card_code: string
  erro?: string
  sap_status?: number
  status?: string
  aprovado_por?: string
  aprovado_em?: string
  principal?: EnderecoSapBloco
  entrega?: EnderecoSapBloco
  entrega_vazia?: boolean
  shipto_default?: string
  billto_default?: string
  sap_relido?: SapRelido
  log_ids?: string[]
}

export interface AprovarSapResultado {
  ok: boolean
  gravado: boolean
  card_code: string
  /** rf_* + contato (email/telefone/celular) gravados no SAP (só em gravado:true). */
  campos?: string[]
  /** Status HTTP do último PATCH na Service Layer (só em gravado:true). */
  sap_status?: number
  status?: string
  aprovado_por?: string
  aprovado_em?: string
  /** Releitura do BP após o 204 (só em gravado:true). */
  sap_relido?: SapRelido
  /** Mensagem do SAP quando gravado:false (200 — o fluxo tratou o erro). */
  erro?: string
  aviso?: string
}

/** Campos da coluna Receita que o drawer pode mandar gravar no SAP. */
export type CampoAprovavel =
  | 'rf_logradouro'
  | 'rf_numero'
  | 'rf_bairro'
  | 'rf_municipio'
  | 'rf_uf'
  | 'rf_cep'
  | 'rf_telefone'
  | 'rf_email'

export interface ImportPendenciasResultado {
  inseridos: number
  atualizados: number
  ignorados: number
  porArea: Record<string, number>
  erros: string[]
  dryRun: boolean
}

export interface LinhaImportPendencias {
  card_code: string
  nome_cliente?: string
  cnpj?: string
  area: string
  email?: string
  celular?: string
}

/** Mascara e-mail: mantém usuário parcial + domínio (ex.: "te***@dominio.com"). */
export function mascararEmail(email: string): string {
  const v = String(email || '').trim()
  if (!v) return ''
  const at = v.indexOf('@')
  if (at <= 0) return v.slice(0, 2) + '***'
  const usuario = v.slice(0, at)
  const dominio = v.slice(at)
  const visivel = usuario.slice(0, Math.min(2, usuario.length))
  return visivel + '***' + dominio
}

/** Mascara celular: mantém DDD + 4 últimos dígitos (ex.: "(27) *****3600"). */
export function mascararCelular(cel: string): string {
  const digitos = String(cel || '').replace(/\D/g, '')
  if (!digitos) return ''
  const fim = digitos.slice(-4)
  const ddd = digitos.length > 8 ? '(' + digitos.slice(0, 2) + ') ' : ''
  const meio = digitos.length > 4 ? '*****' : ''
  return ddd + meio + fim
}

/** Formata data ISO da coleção (ou vazio) em dd/mm/aaaa hh:mm. */
export function formatarDataPendencia(iso: string): string {
  const v = String(iso || '').trim()
  if (!v) return '—'
  const d = new Date(v)
  if (isNaN(d.getTime())) return v
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    pad(d.getDate()) +
    '/' +
    pad(d.getMonth() + 1) +
    '/' +
    d.getFullYear() +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  )
}

function tratarErro(err: unknown, fallback: string): never {
  if (
    err &&
    typeof err === 'object' &&
    'status' in err &&
    (err as { status?: number }).status === 0
  ) {
    throw new Error('Backend indisponível — verifique sua conexão e tente novamente.')
  }
  const msg = err instanceof Error ? err.message : String(err)
  throw new Error(msg || fallback)
}

/** Lista PAGINADA (server-side) + contadores GROUP BY (sem carregar 13 mil linhas). */
export async function fetchPendencias(opts: {
  page?: number
  perPage?: number
  area?: AreaFila | 'TODAS' | ''
  status?: string
  canal?: string
  ordenacao?: OrdenacaoPendencias
  /** Busca (CNPJ com/sem pontuação OU CardCode case-insensitive, trecho). */
  q?: string
  /** Cabeçalho clicável: coluna (whitelist do backend) + direção. */
  ordenar_por?: ColunaOrdenavel | ''
  ordem?: DirecaoOrdem
  /** Só quem tem telefone (ou e-mail) diferente/igual à Receita. */
  contato?: FiltroContato
}): Promise<PendenciasResult> {
  try {
    await ensureAuthToken()
    const query: Record<string, string> = {
      page: String(opts.page && opts.page > 0 ? opts.page : 1),
      perPage: String(opts.perPage && opts.perPage > 0 ? opts.perPage : 50),
    }
    if (opts.area && opts.area !== 'TODAS') query.area = opts.area
    if (opts.status) query.status = opts.status
    if (opts.canal) query.canal = opts.canal
    if (opts.ordenacao) query.ordenacao = opts.ordenacao
    if (opts.q) query.q = opts.q
    if (opts.contato) query.contato = opts.contato
    if (opts.ordenar_por) {
      query.ordenar_por = opts.ordenar_por
      query.ordem = opts.ordem || 'asc'
    }
    return await pb.send<PendenciasResult>(
      '/backend/v1/meu-cadastro/fila-pendencias?' + new URLSearchParams(query).toString(),
      {
        method: 'GET',
      },
    )
  } catch (err) {
    tratarErro(err, 'Falha ao carregar a fila de pendências')
  }
}

/** Contadores puros (GROUP BY no servidor) — para atualizar os cartões. */
export async function fetchContadoresPendencias(): Promise<ContadoresPendencias> {
  const r = await fetchPendencias({ page: 1, perPage: 1 })
  return r.contadores
}

/** Aprova e grava no SAP de verdade (Opção B): PATCH na Service Layer nos dois
 *  caminhos (cabeçalho do BP + BPAddresses 'Faturamento') só com os campos
 *  escolhidos; o backend grava o snapshot de reversão antes e só marca
 *  status='atualizado' quando o SAP devolve 200/204. */
export async function aprovarPendenciaNoSap(
  cardCode: string,
  campos: Partial<Record<CampoAprovavel, string>>,
  contato?: { email?: string; telefone?: string; celular?: string },
): Promise<AprovarSapResultado> {
  try {
    await ensureAuthToken()
    return await pb.send<AprovarSapResultado>(
      '/backend/v1/meu-cadastro/fila-pendencias/aprovar-sap',
      {
        method: 'POST',
        body: JSON.stringify({ card_code: cardCode, campos, contato }),
      },
    )
  } catch (err) {
    tratarErro(err, 'Falha ao aprovar a pendência')
  }
}

/** Endereços do BP AO VIVO (Service Layer): cobrança (principal) e entrega
 *  (bo_ShipTo/ShipToDefault), com entrega_vazia para o botão de transferência. */
export async function fetchEnderecosSap(cardCode: string): Promise<EnderecosSapResultado> {
  try {
    await ensureAuthToken()
    return await pb.send<EnderecosSapResultado>(
      '/backend/v1/meu-cadastro/fila-pendencias/enderecos-sap?card_code=' +
        encodeURIComponent(cardCode),
      { method: 'GET' },
    )
  } catch (err) {
    tratarErro(err, 'Falha ao ler os endereços no SAP')
  }
}

/** Transfere: passa o endereço divergente do SAP para a entrega (vazia) e
 *  grava o da Receita no principal. O backend relê o BP e confere. */
export async function transferirEnderecoParaEntrega(
  cardCode: string,
): Promise<TransferirEnderecoResultado> {
  try {
    await ensureAuthToken()
    return await pb.send<TransferirEnderecoResultado>(
      '/backend/v1/meu-cadastro/fila-pendencias/enderecos/transferir',
      {
        method: 'POST',
        body: JSON.stringify({ card_code: cardCode }),
      },
    )
  } catch (err) {
    tratarErro(err, 'Falha ao transferir o endereço para a entrega')
  }
}

/** Registra 1 disparo (intenção) — não envia nada de verdade nesta rodada. */
export async function dispararPendencia(
  cardCode: string,
  canal: CanalDisparo,
): Promise<DisparoResultado> {
  try {
    await ensureAuthToken()
    return await pb.send<DisparoResultado>('/backend/v1/meu-cadastro/fila-pendencias/disparar', {
      method: 'POST',
      body: JSON.stringify({ card_code: cardCode, canal }),
    })
  } catch (err) {
    tratarErro(err, 'Falha ao registrar o disparo')
  }
}

/** N disparos, 1 a 1 (intenção, sem envio real nesta rodada). */
export async function dispararPendenciasEmMassa(
  itens: { card_code: string; canal: CanalDisparo }[],
): Promise<DisparoMassaResultado> {
  try {
    await ensureAuthToken()
    return await pb.send<DisparoMassaResultado>(
      '/backend/v1/meu-cadastro/fila-pendencias/disparar-em-massa',
      {
        method: 'POST',
        body: JSON.stringify({ itens }),
      },
    )
  } catch (disparoEmMassaErro) {
    tratarErro(disparoEmMassaErro, 'Falha ao registrar os disparos em massa')
  }
}

/** Carga de lotes do SAP (até 500 linhas, dryRun valida sem gravar). */
export async function importarPendencias(
  rows: LinhaImportPendencias[],
  dryRun = false,
): Promise<ImportPendenciasResultado> {
  try {
    await ensureAuthToken()
    return await pb.send<ImportPendenciasResultado>(
      '/backend/v1/meu-cadastro/fila-pendencias/import',
      {
        method: 'POST',
        body: JSON.stringify({ rows, dryRun }),
      },
    )
  } catch (err) {
    tratarErro(err, 'Falha na importação da fila de pendências')
  }
}
