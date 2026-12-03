// 1742900060: libera o lock de consolidação preso (incidente 03/12/2026).
//
// CONTEXTO: entre 03:32 e 04:20 UTC a consolidação gravou os 72 lotes e ficou
// com status 'in_progress' e lote_atual = total_lotes. As tentativas seguintes
// de POST /backend/v1/vendas/consolidar falharam com
// "deleteEmBlocos is not defined" (helpers de guarda/limpeza declarados fora do
// callback, invisíveis no JSVM), e por isso o CAS de liberação nunca rodou: o
// status ficou preso em 'in_progress' e todo novo POST responde 409.
//
// A causa de código já foi corrigida na versão publicada (helpers inline em
// cada handler). Esta migration apenas LIMPA O ESTADO PRESO — não toca em
// `vendas`, `netsales` nem em qualquer base: só na linha id=1 da tabela de
// status da própria consolidação.
//
// Regra de segurança: só age quando o lock está 'in_progress' E o lote atual
// já alcançou o total de lotes (a consolidação de fato terminou de gravar e
// morreu na finalização). Um lock 'in_progress' com lotes pendentes é uma
// consolidação legítima em andamento e é preservado. Idempotente.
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
      console.log('[1742900060] vendas_consolidacao_status ainda não existe — nada a fazer')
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
      console.log('[1742900060] linha de status ausente — nada a fazer')
      return
    }

    const st = String(alvo[0].status || '')
    const loteAtual = parseInt(alvo[0].lote_atual, 10) || 0
    const totalLotes = parseInt(alvo[0].total_lotes, 10) || 0
    const etapa = String(alvo[0].etapa || '')

    if (st !== 'in_progress') {
      console.log('[1742900060] lock não está preso (status=' + st + ') — nada a fazer')
      return
    }

    // Preserva consolidação legítima: lotes pendentes e fora da fase de swap.
    const emSwap = etapa.indexOf('swap') === 0
    if (!emSwap && (totalLotes === 0 || loteAtual < totalLotes)) {
      console.log(
        '[1742900060] in_progress legítimo (lote ' +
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
          'Consolidação anterior parada na finalização (lote ' +
          loteAtual +
          '/' +
          totalLotes +
          '). Lock liberado automaticamente — pode iniciar novamente.',
        err: 'lock preso liberado pela migration 1742900060',
        now: new Date().toISOString(),
      })
      .execute()

    console.log(
      '[1742900060] lock preso liberado (status=error) — lote ' +
        loteAtual +
        '/' +
        totalLotes +
        ', etapa ' +
        etapa,
    )
  },
  (app) => {
    // Sem down: liberar um lock não é um estado a ser revertido.
    console.log('[1742900060] down: nada a reverter')
  },
)
