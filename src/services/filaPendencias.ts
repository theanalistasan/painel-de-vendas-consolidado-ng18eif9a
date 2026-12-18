import pb from '@/lib/pocketbase/client'
import { ensureAuthToken } from '@/lib/pocketbase/auth-session'

/**
 * Fila de Pendências (Meu Cadastro Roland) — serviço frontend.
 *
 * Números fixos da MEDIÇÃO DE 18/12/2026 no SAP (13.023 ativos) — decisão
 * Silvio, igual à Visão geral: não recalcular, não inventar. Só os cartões
 * pendentes/solicitados/atualizados vêm da coleção pendencia_cadastro.
 */

export const DATA_MEDICAO_PENDENCIAS = '18/12/2026'

export type AreaFila = 'ata' | 'revenda' | 'financeiro'
export type CanalDisparo = 'email' | 'whatsapp'

export interface MedicaoArea {
  total: number
  comEmail: number
  comCelular: number
  disparaveis: number
  semCanal?: number
}

export const MEDICAO_POR_AREA: Record<AreaFila, MedicaoArea> = {
  ata: { total: 74, comEmail: 73, comCelular: 71, disparaveis: 74 },
  revenda: { total: 136, comEmail: 117, comCelular: 135, disparaveis: 136 },
  financeiro: {
    total: 12813,
    comEmail: 11584,
    comCelular: 10860,
    disparaveis: 12228,
    semCanal: 585,
  },
}

export const AREAS: Array<{ id: AreaFila; label: string; descricao: string }> = [
  {
    id: 'ata',
    label: 'ATA',
    descricao: 'Técnico — Properties3 = tYES',
  },
  {
    id: 'revenda',
    label: 'REVENDA',
    descricao: 'Comercial — U_TIPODECLIENTE = R e não ATA',
  },
  {
    id: 'financeiro',
    label: 'FINANCEIRO / OUTROS',
    descricao: 'Resto da base ativa',
  },
]

export interface RegistroPendencia {
  id: string
  card_code: string
  nome_cliente: string
  area: string
  email: string
  celular: string
  status: string
  canal: string
  tentativas: number
  ultima_solicitacao: string
  token: string
  token_expira_em: string
  criado_em: string
}

export interface ContadoresPendencias {
  porArea: Record<string, number>
  porStatus: Record<string, number>
  porCanal: Record<string, number>
}

export interface PendenciasResult {
  registros: RegistroPendencia[]
  contadores: ContadoresPendencias
}

export interface DisparoResultado {
  criado?: boolean
  atualizado?: boolean
  tentativas: number
  status?: string
  canal?: string
  ultima_solicitacao?: string
}

export interface DisparoMassaResultado {
  criados: number
  atualizados: number
  falhas: string[]
}

const BASE = '/backend/v1/meu-cadastro/fila-pendencias'

const postJson = async (url: string, body: unknown): Promise<any> => {
  await ensureAuthToken()
  return pb.send(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export async function fetchPendencias(opts?: {
  area?: string
  status?: string
  canal?: string
}): Promise<PendenciasResult> {
  await ensureAuthToken()
  const params = new URLSearchParams()
  if (opts?.area) params.set('area', opts.area)
  if (opts?.status) params.set('status', opts.status)
  if (opts?.canal) params.set('canal', opts.canal)
  const qs = params.toString()
  const res = await pb.send<PendenciasResult>(BASE + (qs ? '?' + qs : ''), { method: 'GET' })
  return {
    registros: res?.registros ?? [],
    contadores: res?.contadores ?? { porArea: {}, porStatus: {}, porCanal: {} },
  }
}

/** Registra UMA intenção de disparo (sem envio real — integração futura). */
export async function dispararPendencia(
  card_code: string,
  canal: CanalDisparo,
): Promise<DisparoResultado> {
  const res = await postJson(BASE + '/disparar', { card_code, canal })
  return {
    criado: res?.criado ?? false,
    atualizado: res?.atualizado ?? false,
    tentativas: res?.tentativas ?? 0,
    status: res?.status ?? 'solicitado',
    canal: res?.canal ?? canal,
    ultima_solicitacao: res?.ultima_solicitacao ?? '',
  }
}

/** Disparo em massa, 1 a 1 no servidor, com resultado agregado. */
export async function dispararPendenciasEmMassa(
  itens: Array<{ card_code: string; canal: CanalDisparo }>,
): Promise<DisparoMassaResultado> {
  const res = await postJson(BASE + '/disparar-em-massa', { itens })
  return {
    criados: res?.criados ?? 0,
    atualizados: res?.atualizados ?? 0,
    falhas: res?.falhas ?? [],
  }
}

// ---------------------------------------------------------------------------
// Máscaras de exibição — e-mail e celular NUNCA aparecem por inteiro.
// Ex.: jo***@***.com  |  (11) ****-1234
// ---------------------------------------------------------------------------
export function mascararEmail(email: string): string {
  const v = (email || '').trim()
  if (!v) return ''
  const at = v.indexOf('@')
  if (at <= 0) return '***'
  const usuario = v.slice(0, at)
  const dominio = v.slice(at + 1)
  const prefixo = usuario.slice(0, 2)
  const ponto = dominio.lastIndexOf('.')
  const dominioMask = ponto > 0 ? '***.' + dominio.slice(ponto + 1) : '***'
  return prefixo + '***@' + dominioMask
}

export function mascararCelular(celular: string): string {
  const v = (celular || '').replace(/\D/g, '')
  if (!v) return ''
  if (v.length >= 11) {
    // 11 91234-5678 → (11) ****-5678
    return '(' + v.slice(0, 2) + ') ****-' + v.slice(-4)
  }
  if (v.length >= 8) {
    return '****-' + v.slice(-4)
  }
  return '****'
}

export function formatarDataPendencia(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return iso
  return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
}
