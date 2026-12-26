import pb from '@/lib/pocketbase/client'
import { ensureAuthToken, safeAuthRefresh, withAuthRetry } from '@/lib/pocketbase/auth-session'

/** Indicadores da Visão geral calculados no servidor (hook). */
export interface IndicadorCartao {
  chave: string
  label: string
  valor: string
  detalhe?: string
}

export interface IndicadorEtapaCalculada {
  numero: number
  nome: string
  status: 'Concluída' | 'Pendente'
  valorMedido: string
  detalhes: string[]
}

export interface VisaoGeralIndicadores {
  calculado_em: string
  cartoes: IndicadorCartao[]
  etapas: IndicadorEtapaCalculada[]
  totais: { concluidas: number; pendentes: number }
  /** Progresso Total x Normalizado da fila (Ativo + Cliente) — hook calcula. */
  normalizado?: { total: number; normalizados: number; restam: number }
  base?: { total: number; porArea: Record<string, number> }
}

/**
 * GET /backend/v1/meu-cadastro/visao-geral/indicadores — o servidor calcula os
 * 5 cartões e as 11 etapas a partir das coleções reais (pendencia_cadastro -
 * que responde 403 no REST -, tipos_cliente). O frontend não calcula nada.
 */
export async function fetchVisaoGeralIndicadores(): Promise<VisaoGeralIndicadores> {
  await ensureAuthToken()
  return await pb.send<VisaoGeralIndicadores>('/backend/v1/meu-cadastro/visao-geral/indicadores', {
    method: 'GET',
  })
}

/**
 * Meu Cadastro Roland — Camada de dados (Ciclo 1).
 *
 * Lê a coleção indicador_etapa, única fonte dos 11 indicadores da Visão geral.
 * REGRA CRÍTICA: nada aqui inventa valor — enquanto a coleção estiver vazia,
 * a página mostra zero / "sem medição".
 */

export interface IndicadorEtapaRegistro {
  id: string
  etapa: string
  indicador: string
  valor: number | null
  meta: number | null
  medido_em: string | null
  created: string
  updated: string
}

export interface SeriePonto {
  medido_em: string
  valor: number
}

export interface IndicadoresResult {
  /** chave `${etapa}|${indicador}` → últimos registros (série histórica) */
  series: Record<string, IndicadorEtapaRegistro[]>
  /** data da última medição encontrada na coleção (null = sem medição) */
  ultimaMedicao: string | null
  /** true = coleção vazia / inacessível: página toda em "sem medição" */
  semMedicao: boolean
}

/**
 * Lista dos 11 indicadores da reconciliação cadastral, por etapa.
 * APENAS rótulos (constante de nomes) — não contém nenhum valor: os valores
 * nascem zerados e só são preenchidos pela coleção indicador_etapa.
 */
export const INDICADORES_RECONCILIACAO: { etapa: string; indicador: string }[] = [
  // Reconciliação
  { etapa: 'Reconciliação', indicador: 'Clientes localizados no SAP' },
  { etapa: 'Reconciliação', indicador: 'Clientes não localizados' },
  { etapa: 'Reconciliação', indicador: 'Cadastros sem revisão há mais de 12 meses' },
  { etapa: 'Reconciliação', indicador: 'Cadastros duplicados identificados' },
  { etapa: 'Reconciliação', indicador: 'Campos críticos vazios' },
  // Propostas
  { etapa: 'Propostas', indicador: 'Propostas de correção enviadas' },
  { etapa: 'Propostas', indicador: 'Propostas aprovadas pelo cliente' },
  // Portal
  { etapa: 'Portal', indicador: 'Links de acesso enviados' },
  { etapa: 'Portal', indicador: 'Links expirados' },
  { etapa: 'Portal', indicador: 'Sessões no portal' },
  // Cobrança
  { etapa: 'Cobrança', indicador: 'Vendedores pendentes de contato' },
]

export const SEM_MEDICAO = 'sem medição'

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

/** Busca os registros de indicador_etapa e monta as séries por indicador. */
export async function fetchIndicadoresEtapa(): Promise<IndicadoresResult> {
  const resultado: IndicadoresResult = {
    series: {},
    ultimaMedicao: null,
    semMedicao: true,
  }

  const run = () =>
    pb.collection('indicador_etapa').getFullList<IndicadorEtapaRegistro>({
      sort: 'medido_em',
      fields: 'id,etapa,indicador,valor,meta,medido_em,created,updated',
    })

  let registros: IndicadorEtapaRegistro[]
  try {
    registros = await withAuthRetry(run)
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status
    if (status === 401 || status === 403) {
      try {
        const refreshed = await safeAuthRefresh()
        if (refreshed && pb.authStore.isValid) {
          registros = await run()
        } else {
          return resultado
        }
      } catch {
        return resultado
      }
    } else {
      // Coleção vazia OU indisponível: em ambos os casos a página fica em
      // "sem medição" — nunca em valor inventado.
      return resultado
    }
  }

  if (!registros || registros.length === 0) return resultado

  const series: Record<string, IndicadorEtapaRegistro[]> = {}
  let ultimaMedicao: string | null = null

  for (const reg of registros) {
    const chave = `${reg.etapa}|${reg.indicador}`
    if (!series[chave]) series[chave] = []
    series[chave].push(reg)
    if (reg.medido_em && (!ultimaMedicao || reg.medido_em > ultimaMedicao)) {
      ultimaMedicao = reg.medido_em
    }
  }

  resultado.series = series
  resultado.ultimaMedicao = ultimaMedicao
  resultado.semMedicao = false
  return resultado
}

/** Série histórica de um indicador (ordenada por medido_em) para o gráfico. */
export function serieDoIndicador(
  series: Record<string, IndicadorEtapaRegistro[]>,
  etapa: string,
  indicador: string,
): SeriePonto[] {
  const registros = series[`${etapa}|${indicador}`]
  if (!registros || registros.length === 0) return []
  return registros
    .filter((r) => r.medido_em && toNum(r.valor) !== null)
    .sort((a, b) => String(a.medido_em).localeCompare(String(b.medido_em)))
    .map((r) => ({ medido_em: String(r.medido_em), valor: toNum(r.valor) as number }))
}
