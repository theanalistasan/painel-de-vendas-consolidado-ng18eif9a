import pb from '@/lib/pocketbase/client'
import { ensureAuthToken, withAuthRetry } from '@/lib/pocketbase/auth-session'

/**
 * Normalizar em lote a partir da Visão geral do Meu Cadastro (etapas 7 e 11).
 *
 * Chama POST /backend/v1/meu-cadastro/visao-geral/normalizar-lote (hook
 * meu_cadastro_normalizar_lote.js), que REUSA o processo de normalização por
 * CEP já existente do projeto (o mesmo do GET /fila-pendencias: ViaCEP ->
 * BrasilAPI, preenchendo rf_logradouro/bairro/municipio/uf vazios) sobre os
 * registros da etapa pedida, com o MESMO filtro base da Visão geral
 * (Ativo + Cliente em tipos_cliente, CNPJ de 14 dígitos, sem fornecedor/PF).
 *
 * Ação que altera muitos registros — só roda sob clique do usuário.
 */

export interface NormalizarLoteResult {
  etapa: number
  total: number
  normalizados: number
  sem_dados: number
  falhas: number
  erros?: string[]
}

export type NormalizarLoteEtapa = 7 | 11

export async function normalizarLoteEtapa(
  etapa: NormalizarLoteEtapa,
): Promise<NormalizarLoteResult> {
  await ensureAuthToken()
  return await withAuthRetry(() =>
    pb.send<NormalizarLoteResult>('/backend/v1/meu-cadastro/visao-geral/normalizar-lote', {
      method: 'POST',
      body: { etapa },
    }),
  )
}
