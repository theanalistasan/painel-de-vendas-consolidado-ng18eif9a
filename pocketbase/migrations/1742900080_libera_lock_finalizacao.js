// 1742900080: libera o lock de consolidacao preso na FINALIZACAO (incidente 03/12/2026, 2a ocorrencia).
//
// CONTEXTO MEDIDO EM PRODUCAO (03/12/2026):
//   A rodada iniciada 03:32:51Z gravou os 72 lotes e TERMINOU. Prova:
//   - vendas = 142.994 linhas, todas com data_carga = 03:32:51Z e origem 'Consolidado'
//   - vendas_processados = 142.994 e finished_at = 03:43:55Z
//   - netsales = 143.470 (fonte) vs vendas = 142.994 (destino): base integra, sem inflacao
//   O que faltou foi SO o consolidarLockRelease('completed') do fim; a linha id=1 de
//   vendas_consolidacao_status ficou status='in_progress', etapa='iniciando'.
//
// POR QUE A VALVULA DE 10 MIN NAO RESOLVE:
//   POST /consolidar assume o lock quando updated_at passou de STALE_MS (10 min), mas
//   ao assumir grava etapa='iniciando' e EMPURRA updated_at, re-armando o lock. O
//   /step seguinte encontra vendas_staging vazio (o swap ja rodou) e lanca
//   "Nenhum registro encontrado em staging"; o setStatus({status:'error'}) do catch
//   nao persiste. Resultado: 409 perpetuo. Log: 1 "lock abandonado" (18:03:31)
//   seguido de falhas de staging as 17:51, 18:06 e 20:09.
//
// ESTA MIGRATION so LIMPA O ESTADO PRESO. Nao toca em vendas, netsales, vendas_staging
// nem em qualquer base: apenas na linha id=1 da tabela de status da consolidacao.
//
// REGRA DE SEGURANCA (identica a 1742900060): so age quando
//   status = 'in_progress' E lote_atual >= total_lotes (a rodada terminou de gravar e
//   morreu na finalizacao). Uma consolidacao legitima em andamento (lotes pendentes e
//   fora da fase de swap) e PRESERVADA. Idempotente: se nao houver o que liberar, sai.
migrate(
  (app) => {
    let existe = false
    try {
      const check = arrayOf(new DynamicModel({ n: '' }))
      app
        .db()
        .newQuery(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'vendas_consolidacao_status'",
        )
        .all(check)
      existe = check.length > 0 && parseInt(check[0].n, 10) > 0
    } catch (_) {
      existe = false
    }
    if (!existe) {
      console.log('[1742900080] vendas_consolidacao_status ainda nao existe — nada a fazer')
      return
    }

    const alvo = arrayOf(
      new DynamicModel({ status: '', lote_atual: '', total_lotes: '', etapa: '' }),
    )
    app
      .db()
      .newQuery(
        "SELECT COALESCE(status, '') AS status, COALESCE(lote_atual, 0) AS lote_atual, " +
          "COALESCE(total_lotes, 0) AS total_lotes, COALESCE(etapa, '') AS etapa " +
          'FROM vendas_consolidacao_status WHERE id = 1',
      )
      .all(alvo)

    if (alvo.length === 0) {
      console.log('[1742900080] linha de status ausente — nada a fazer')
      return
    }

    const st = String(alvo[0].status || '')
    const loteAtual = parseInt(alvo[0].lote_atual, 10) || 0
    const totalLotes = parseInt(alvo[0].total_lotes, 10) || 0
    const etapa = String(alvo[0].etapa || '')

    if (st !== 'in_progress') {
      console.log('[1742900080] lock nao esta preso (status=' + st + ') — nada a fazer')
      return
    }

    // Preserva consolidacao legitima: lotes pendentes e fora da fase de swap.
    const emSwap = etapa.indexOf('swap') === 0
    if (!emSwap && (totalLotes === 0 || loteAtual < totalLotes)) {
      console.log(
        '[1742900080] in_progress legitimo (lote ' +
          loteAtual +
          '/' +
          totalLotes +
          ', etapa ' +
          etapa +
          ') — lock preservado',
      )
      return
    }

    app
      .db()
      .newQuery(
        'UPDATE vendas_consolidacao_status SET status = {:st}, mensagem = {:msg}, ' +
          'erro = {:err}, updated_at = {:now} WHERE id = 1',
      )
      .bind({
        st: 'error',
        msg:
          'Consolidacao anterior terminou na finalizacao (lote ' +
          loteAtual +
          '/' +
          totalLotes +
          ') e nao liberou o lock. Liberado pela migration 1742900080 — pode iniciar novamente.',
        err: 'lock preso liberado pela migration 1742900080',
        now: new Date().toISOString(),
      })
      .execute()

    console.log(
      '[1742900080] lock preso liberado (status=error) — lote ' +
        loteAtual +
        '/' +
        totalLotes +
        ', etapa ' +
        etapa,
    )
  },
  (app) => {
    // Sem down: liberar um lock nao e um estado a ser revertido.
    console.log('[1742900080] down: nada a reverter')
  },
)
