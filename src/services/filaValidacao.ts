import pb from '@/lib/pocketbase/client'
import { ensureAuthToken } from '@/lib/pocketbase/auth-session'

// Serviço da Fila de validação (Meu Cadastro Roland — ciclo 2).
// Consumidor das rotas em pocketbase/hooks/meu_cadastro_validacao.js.

export type StatusProposta = 'pendente' | 'aprovado' | 'rejeitado'

export type AreaFila = 'Comercial/REVENDA' | 'Técnico/ATA' | 'Contábil' | 'Canais/Marketing'

export const AREAS_FILA: AreaFila[] = [
  'Comercial/REVENDA',
  'Técnico/ATA',
  'Contábil',
  'Canais/Marketing',
]

export interface PropostaFila {
  id: string
  card_code: string
  campo: string
  valor_sap: string
  valor_cliente: string
  area: string
  nome_cliente: string
  enviado_em: string
  status: StatusProposta | ''
  aprovador: string
  motivo_rejeicao: string
  atualizado_em: string
}

export interface ContadoresFila {
  porArea: Record<string, number>
  porStatus: Record<string, number>
}

export interface FilaResult {
  propostas: PropostaFila[]
  contadores: ContadoresFila
}

export interface ImportResultado {
  importados: number
  atualizados: number
  ignorados: number
  erros: string[]
  contadores: ContadoresFila
}

const BASE = '/backend/v1/meu-cadastro/fila'

const postJson = async (url: string, body: unknown): Promise<any> => {
  await ensureAuthToken()
  return pb.send(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// Lê a fila (lista + contadores). `area` e `status` são opcionais.
export async function fetchFilaValidacao(opts?: {
  area?: string
  status?: string
}): Promise<FilaResult> {
  await ensureAuthToken()
  const params = new URLSearchParams()
  if (opts?.area) params.set('area', opts.area)
  if (opts?.status) params.set('status', opts.status)
  const qs = params.toString()
  const res = await pb.send<FilaResult>(BASE + (qs ? '?' + qs : ''), { method: 'GET' })
  return {
    propostas: res?.propostas ?? [],
    contadores: res?.contadores ?? { porArea: {}, porStatus: {} },
  }
}

// Importa as propostas parseadas do CSV (o painel faz o parse client-side).
export async function importarPropostas(
  rows: Array<{
    card_code: string
    campo: string
    valor_sap: string
    valor_cliente: string
    area: string
    enviado_em: string
    nome_cliente?: string
  }>,
): Promise<ImportResultado> {
  const res = await postJson(BASE + '/import', { rows })
  return {
    importados: res?.importados ?? 0,
    atualizados: res?.atualizados ?? 0,
    ignorados: res?.ignorados ?? 0,
    erros: res?.erros ?? [],
    contadores: res?.contadores ?? { porArea: {}, porStatus: {} },
  }
}

// Aprovação em lote — SÓ marca status/aprovador/data. NÃO grava no SAP.
export async function aprovarPropostas(
  ids: string[],
): Promise<{ aprovadas: number; falhas: string[]; contadores: ContadoresFila }> {
  const res = await postJson(BASE + '/aprovar', { ids })
  return {
    aprovadas: res?.aprovadas ?? 0,
    falhas: res?.falhas ?? [],
    contadores: res?.contadores ?? { porArea: {}, porStatus: {} },
  }
}

// Rejeita UMA proposta — motivo obrigatório (validado também no backend).
export async function rejeitarProposta(
  id: string,
  motivo: string,
): Promise<{ contadores: ContadoresFila }> {
  const res = await postJson(BASE + '/rejeitar', { id, motivo })
  return { contadores: res?.contadores ?? { porArea: {}, porStatus: {} } }
}

// ---------------------------------------------------------------------------
// Parser de CSV client-side (com aspas e vírgula dentro de campo; ; ou ,).
// Colunas esperadas: card_code, campo, valor_sap, valor_cliente, area,
// enviado_em — mais a opcional nome_cliente (nada é inventado).
// ---------------------------------------------------------------------------
export function parseCsvPropostas(text: string): {
  rows: Array<Record<string, string>>
  erros: string[]
} {
  const erros: string[] = []
  const clean = text.replace(/^\uFEFF/, '')
  const linhas = clean.split(/\r?\n/).filter((l) => l.trim() !== '')
  if (linhas.length === 0) return { rows: [], erros: ['Arquivo vazio.'] }

  const sep =
    (linhas[0].match(/;/g)?.length ?? 0) > (linhas[0].match(/,/g)?.length ?? 0) ? ';' : ','

  const parseLinha = (linha: string): string[] => {
    const out: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < linha.length; i++) {
      const ch = linha[i]
      if (inQuotes) {
        if (ch === '"') {
          if (linha[i + 1] === '"') {
            cur += '"'
            i++
          } else inQuotes = false
        } else cur += ch
      } else if (ch === '"') inQuotes = true
      else if (ch === sep) {
        out.push(cur)
        cur = ''
      } else cur += ch
    }
    out.push(cur)
    return out.map((v) => v.trim())
  }

  const header = parseLinha(linhas[0]).map((h) =>
    h
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, ''),
  )
  const idx = (nome: string) => header.indexOf(nome)
  const obrigatorias = ['card_code', 'campo', 'valor_sap', 'valor_cliente', 'area', 'enviado_em']
  for (const o of obrigatorias) {
    if (idx(o) < 0) erros.push('Coluna ausente no CSV: ' + o)
  }
  if (erros.length > 0) return { rows: [], erros }

  const rows: Array<Record<string, string>> = []
  for (let i = 1; i < linhas.length; i++) {
    const vals = parseLinha(linhas[i])
    const row: Record<string, string> = {
      card_code: vals[idx('card_code')] ?? '',
      campo: vals[idx('campo')] ?? '',
      valor_sap: vals[idx('valor_sap')] ?? '',
      valor_cliente: vals[idx('valor_cliente')] ?? '',
      area: vals[idx('area')] ?? '',
      enviado_em: vals[idx('enviado_em')] ?? '',
    }
    const iNome = idx('nome_cliente')
    if (iNome >= 0 && vals[iNome]) row.nome_cliente = vals[iNome]
    rows.push(row)
  }
  return { rows, erros }
}
