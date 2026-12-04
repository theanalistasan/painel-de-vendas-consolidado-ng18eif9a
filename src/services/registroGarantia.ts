import pb from '@/lib/pocketbase/client'
import { safeAuthRefresh } from '@/lib/pocketbase/auth-session'

/**
 * REGISTRO DE GARANTIA — espelho ao vivo da area restrita do Formulario de
 * Garantia de Equipamento (FGE, projeto Skip 55122).
 *
 * Decisao do Silvio (04/12/2026):
 *  - SEM copia local: o painel le do FGE na hora, entao nao ha defasagem.
 *  - SEM cadeado proprio: quem ja esta logado no Painel de Vendas acessa.
 *  - A aba de Marketing esconde os e-mails @rolanddg.com.br (registros de teste).
 *
 * Toda a regra de negocio do FGE (join com equipment/equipment_items, fallback
 * de modelo, deducao de UF pelo CEP, perfil PF/PJ) ja vem RESOLVIDA do outro
 * lado. Este arquivo nao recalcula nada: se recalculasse, divergiria do FGE na
 * primeira mudanca que eles fizerem.
 */

/** Um registro de garantia, como o FGE devolve. */
export interface RegistroGarantia {
  id: string
  created: string
  updated: string
  owner_name: string
  /** Documento COMPLETO formatado. O nome do campo no FGE e `owner_document_masked`,
   *  heranca de quando ele vinha mascarado — hoje e o numero inteiro. */
  owner_document: string
  owner_email: string
  owner_phone: string
  address_zip: string
  address_street: string
  address_number: string
  address_complement: string
  address_neighborhood: string
  address_city: string
  address_state: string
  purchase_date: string
  reseller_name: string
  invoice_number: string
  has_invoice_file: boolean
  contact_name: string
  contact_phone: string
  contact_email: string
  consent_marketing: boolean
  consent_at: string
  consent_text: string
  serial_number: string
  item_code: string
  commercial_name: string
  family: string
  technology: string
  category: string
}

export interface RegistroGarantiaMeta {
  total: number
  total_no_fge: number | null
  com_consentimento: number
  internos_ocultos: number
  paginas: number
  origem: string
  lido_em: string
}

export interface RegistroGarantiaResult {
  registros: RegistroGarantia[]
  meta: RegistroGarantiaMeta
}

export interface RegistroGarantiaStatus {
  configurado: boolean
  url: string
  alcance: string
  detalhe: string
}

/** Erro com codigo — a tela usa o codigo para escolher a mensagem certa. */
export class GarantiaError extends Error {
  codigo: string
  detalhe?: string
  constructor(codigo: string, message: string, detalhe?: string) {
    super(message)
    this.name = 'GarantiaError'
    this.codigo = codigo
    this.detalhe = detalhe
  }
}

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

/** Traduz a resposta de erro do backend para o erro tipado da tela. */
function paraErro(err: unknown): never {
  const e = err as {
    status?: number
    response?: { codigo?: string; message?: string; detalhe?: string }
  }
  const corpo = e?.response
  if (corpo && corpo.codigo) {
    throw new GarantiaError(corpo.codigo, corpo.message || 'Falha na integracao.', corpo.detalhe)
  }
  throw new GarantiaError(
    'falha',
    'Nao foi possivel ler os registros de garantia agora.',
    (err as Error)?.message,
  )
}

/**
 * Le todos os registros do FGE. Devolve a lista inteira (o hook ja paginou
 * contra o FGE): a tela filtra e agrega localmente, o que mantem os KPIs
 * coerentes com a tabela — dois filtros no servidor dariam numeros diferentes.
 */
export async function fetchRegistrosGarantia(options?: {
  signal?: AbortSignal
}): Promise<RegistroGarantiaResult> {
  try {
    return await withAuthRetry(() =>
      pb.send<RegistroGarantiaResult>('/backend/v1/registro-garantia/registros', {
        method: 'GET',
        signal: options?.signal,
      }),
    )
  } catch (err) {
    return paraErro(err)
  }
}

export async function fetchGarantiaStatus(options?: {
  signal?: AbortSignal
}): Promise<RegistroGarantiaStatus> {
  try {
    return await withAuthRetry(() =>
      pb.send<RegistroGarantiaStatus>('/backend/v1/registro-garantia/status', {
        method: 'GET',
        signal: options?.signal,
      }),
    )
  } catch (err) {
    return paraErro(err)
  }
}

// ---------------------------------------------------------------------------
// Derivacoes — TODAS copiadas do comportamento do admin-data do FGE, para que o
// numero daqui bata com o numero de la.
// ---------------------------------------------------------------------------

/** Protocolo publico: GAR-<id>. Nao e campo, e prefixo. */
export const protocoloDe = (r: RegistroGarantia) => 'GAR-' + r.id

/** PF quando o documento tem 14 digitos e CNPJ, senao PF. */
export function perfilDe(r: RegistroGarantia): 'PF' | 'PJ' {
  const digitos = String(r.owner_document || '').replace(/\D/g, '')
  return digitos.length === 14 ? 'PJ' : 'PF'
}

/**
 * UF como o FGE calcula: usa `address_state`; se vazio ou invalido, deduz pelo
 * primeiro digito do CEP (0-1 SP, 2 RJ, 3 MG, 4 BA, 5 PE, 6 CE, 7 DF, 8 PR, 9 RS).
 * Copiado do admin_data.js — se mudar la, muda aqui.
 */
export function ufDe(r: RegistroGarantia): string {
  let uf = String(r.address_state || '')
    .trim()
    .toUpperCase()
  if (!uf || uf.length !== 2) {
    const cep = String(r.address_zip || '').replace(/\D/g, '')
    const d = cep.charAt(0)
    if (d === '0' || d === '1') uf = 'SP'
    else if (d === '2') uf = 'RJ'
    else if (d === '3') uf = 'MG'
    else if (d === '4') uf = 'BA'
    else if (d === '5') uf = 'PE'
    else if (d === '6') uf = 'CE'
    else if (d === '7') uf = 'DF'
    else if (d === '8') uf = 'PR'
    else if (d === '9') uf = 'RS'
    else uf = 'N/I'
  }
  return uf
}

export const modeloDe = (r: RegistroGarantia) =>
  r.commercial_name || r.item_code || 'Equipamento Roland DG'
export const familiaDe = (r: RegistroGarantia) => r.family || 'Outras Linhas'
export const tecnologiaDe = (r: RegistroGarantia) => r.technology || 'Nao especificada'

/** Data no formato do painel (dd/mm/aaaa). */
export function dataBr(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  return d.toLocaleDateString('pt-BR')
}

/** Telefone com mascara progressiva, sem inventar digito que nao existe. */
export function telefoneBr(tel: string): string {
  const d = String(tel || '').replace(/\D/g, '')
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`
  return tel || ''
}

/** Contagem por chave, ordenada do maior para o menor (padrao dos rankings). */
export function ranking<T>(
  itens: T[],
  chave: (i: T) => string,
): Array<{ nome: string; qtd: number }> {
  const mapa: Record<string, number> = {}
  itens.forEach((i) => {
    const k = chave(i) || 'Nao informado'
    mapa[k] = (mapa[k] || 0) + 1
  })
  return Object.keys(mapa)
    .map((nome) => ({ nome, qtd: mapa[nome] }))
    .sort((a, b) => b.qtd - a.qtd || a.nome.localeCompare(b.nome))
}

/** Tendencia diaria dos ultimos N dias, do mais antigo para o mais novo. */
export function tendenciaDiaria(
  itens: RegistroGarantia[],
  dias = 30,
): Array<{ dia: string; rotulo: string; qtd: number }> {
  const hoje = new Date()
  hoje.setHours(0, 0, 0, 0)
  const contagem: Record<string, number> = {}
  itens.forEach((r) => {
    const iso = String(r.created || '').slice(0, 10)
    if (iso) contagem[iso] = (contagem[iso] || 0) + 1
  })
  const serie: Array<{ dia: string; rotulo: string; qtd: number }> = []
  for (let i = dias - 1; i >= 0; i--) {
    const d = new Date(hoje.getTime() - i * 86400000)
    const iso = d.toISOString().slice(0, 10)
    serie.push({
      dia: iso,
      rotulo: `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`,
      qtd: contagem[iso] || 0,
    })
  }
  return serie
}

// ---------------------------------------------------------------------------
// CSV — cabecalho e linhas com o MESMO numero de colunas.
// O CSV do FGE tem 18 cabecalhos e 21 valores por linha (desalinhado da 4a
// coluna em diante); aqui isso esta corrigido de proposito. Nao copiar o bug.
// ---------------------------------------------------------------------------

const csvCell = (v: unknown) => {
  const s = String(v ?? '')
  return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

const csvLinha = (valores: unknown[]) => valores.map(csvCell).join(';')

/**
 * Baixa um CSV ja montado, com BOM UTF-8 (o Excel pt-BR abre em colunas) e
 * separador ';'. Usado pelas duas telas de Registro de Garantia.
 *
 * Nao usa o exportToCSV de lib/formatters: aquele recebe objetos + colunas e
 * reformata numeros/datas; aqui o CSV ja sai pronto das funcoes abaixo, com as
 * colunas na ordem exata do FGE.
 */
export function baixarCSV(nomeArquivo: string, conteudo: string) {
  const csv = '\uFEFF' + conteudo
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.setAttribute('href', url)
  link.setAttribute('download', nomeArquivo.endsWith('.csv') ? nomeArquivo : `${nomeArquivo}.csv`)
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

/** CSV do Relatorio Tecnico — 18 colunas, uma por celula da tabela + rastreio. */
export function csvRelatorioTecnico(itens: RegistroGarantia[]): string {
  const cabecalho = [
    'Protocolo',
    'Data do Registro',
    'Cliente',
    'Documento',
    'E-mail',
    'Telefone',
    'Contato para Instalacao',
    'Telefone do Contato',
    'E-mail do Contato',
    'Cidade',
    'UF',
    'Revenda',
    'Equipamento',
    'Numero de Serie',
    'Familia',
    'Nota Fiscal',
    'Data da Compra',
    'Consentimento LGPD',
  ]
  const linhas = [csvLinha(cabecalho)]
  itens.forEach((r) => {
    linhas.push(
      csvLinha([
        protocoloDe(r),
        dataBr(r.created),
        r.owner_name,
        r.owner_document,
        r.owner_email,
        r.owner_phone,
        r.contact_name,
        r.contact_phone,
        r.contact_email,
        r.address_city,
        ufDe(r),
        r.reseller_name,
        modeloDe(r),
        r.serial_number,
        familiaDe(r),
        r.invoice_number,
        dataBr(r.purchase_date),
        r.consent_marketing ? 'Sim' : 'Nao',
      ]),
    )
  })
  return linhas.join('\r\n')
}

/** CSV de Marketing — 13 colunas, so quem consentiu. */
export function csvMarketing(itens: RegistroGarantia[]): string {
  const cabecalho = [
    'Nome / Razao Social',
    'E-mail',
    'Telefone',
    'Perfil',
    'Documento',
    'Cidade',
    'UF',
    'Modelo',
    'Familia',
    'Tecnologia',
    'Data da Compra',
    'Data do Consentimento',
    'Texto do Aceite',
  ]
  const linhas = [csvLinha(cabecalho)]
  itens.forEach((r) => {
    linhas.push(
      csvLinha([
        r.owner_name,
        r.owner_email,
        r.owner_phone,
        perfilDe(r),
        r.owner_document,
        r.address_city,
        ufDe(r),
        modeloDe(r),
        familiaDe(r),
        tecnologiaDe(r),
        dataBr(r.purchase_date),
        dataBr(r.consent_at),
        r.consent_text,
      ]),
    )
  })
  return linhas.join('\r\n')
}
