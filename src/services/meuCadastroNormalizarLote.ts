import pb from '@/lib/pocketbase/client'
import { ensureAuthToken, withAuthRetry } from '@/lib/pocketbase/auth-session'

/**
 * Normalizar NOVO em lote a partir da Visão geral do Meu Cadastro (etapas 7
 * e 11). Chama POST /backend/v1/meu-cadastro/visao-geral/normalizar-lote
 * (hook meu_cadastro_normalizar_lote.js), que consulta o CNPJ na cnpj.ws
 * (fonte principal = Receita Federal, 3 req/min), preenche os campos rf_*
 * VAZIOS, aplica a regra de semelhança (divergência real NÃO sobrescreve o
 * cadastro — vai para a Fila de Pendências) e completa DDD vazio pelo
 * município/UF (base IBGE/ANATEL). Filtro da etapa: Ativo + Cliente em
 * tipos_cliente (codigo_pn = card_code).
 *
 * UM CLIQUE = UM LOTE (máx. 3 consultas à cnpj.ws). O progresso
 * (processados/restam) e o próximo_cursor vêm no response — o cursor fica
 * na tela (sessão) e é reenviado para retomar o próximo lote. Nada de
 * cron: roda só sob clique do usuário. Nada vai ao SAP.
 */

/** Response real do hook (campos consumidos; extras ignorados). */
export interface NormalizarLoteResult {
  etapa: number
  total: number
  processados: number
  restam: number
  tem_mais?: boolean
  proximo_cursor?: string
  normalizados: number
  divergencias?: number
  ddd?: number
  sem_dados: number
  falhas: number
  parou_rate_limit?: boolean
  erros?: string[]
}

export type NormalizarLoteEtapa = 7 | 11

export async function normalizarLoteEtapa(
  etapa: NormalizarLoteEtapa,
  cursor?: string,
): Promise<NormalizarLoteResult> {
  await ensureAuthToken()
  return await withAuthRetry(() =>
    pb.send<NormalizarLoteResult>('/backend/v1/meu-cadastro/visao-geral/normalizar-lote', {
      method: 'POST',
      body: { etapa, cursor: cursor || '' },
    }),
  )
}
