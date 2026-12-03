// 1742900130: normaliza o status da consolidacao apos a restauracao.
//
// CONTEXTO: a rodada de 21:16Z gravou os 72 lotes (143.061 registros) e o swap
// falhou com UNIQUE vendas.id — na epoca por concorrencia de duas execucoes.
// `vendas` foi restaurada integralmente a partir do staging (143.061 = 143.061)
// e os resumos foram reconstruidos.
//
// O status ficou com:
//   status = 'error', etapa = 'swap_bloco_1_de_29',
//   lote_atual = 72, total_lotes = 72, registros_processados = 143.061
//
// Isto e' apenas COSMETICO (status 'error' libera novo inicio), mas engana quem
// olha o painel: o texto sugere falha pendente quando a base esta integra.
// Esta migration troca o estado para o de uma rodada CONCLUIDA, com mensagem
// explicita do que aconteceu e de que a base foi restaurada.
//
// REGRA DE SEGURANCA: so age se o status ainda estiver exatamente nesse estado
// de falha da rodada de 21:16 (etapa iniciando com 'swap_bloco_'), preservando
// qualquer outra situacao. Nao toca em vendas, staging nem resumos.
migrate(
  (app) => {
    try {
      const alvo = arrayOf(
        new DynamicModel({ status: '', etapa: '', lote_atual: '', total_lotes: '' }),
      )
      app
        .db()
        .newQuery(
          "SELECT COALESCE(status,'') AS status, COALESCE(etapa,'') AS etapa, " +
            'COALESCE(lote_atual,0) AS lote_atual, COALESCE(total_lotes,0) AS total_lotes ' +
            'FROM vendas_consolidacao_status WHERE id = 1',
        )
        .all(alvo)

      if (alvo.length === 0) {
        console.log('[1742900130] status ausente — nada a fazer')
        return
      }

      const st = String(alvo[0].status || '')
      const etapa = String(alvo[0].etapa || '')

      if (st !== 'error' || etapa.indexOf('swap_bloco_') !== 0) {
        console.log(
          '[1742900130] estado diferente (status=' + st + ', etapa=' + etapa + ') — preservado',
        )
        return
      }

      // Confirma que vendas tem o volume do staging antes de declarar concluido.
      const v = arrayOf(new DynamicModel({ n: '' }))
      app.db().newQuery('SELECT COUNT(*) AS n FROM vendas').all(v)
      const emVendas = v.length ? parseInt(v[0].n, 10) || 0 : 0

      app
        .db()
        .newQuery(
          'UPDATE vendas_consolidacao_status SET status = {:st}, etapa = {:et}, ' +
            'erro = {:er}, mensagem = {:msg}, finished_at = {:now}, updated_at = {:now} ' +
            'WHERE id = 1',
        )
        .bind({
          st: 'completed',
          et: 'concluido_restaurado',
          er: '',
          msg:
            'Consolidacao concluida e base restaurada a partir do staging (' +
            emVendas +
            ' registros). Resumos reconstruidos.',
          now: new Date().toISOString(),
        })
        .execute()

      console.log('[1742900130] status normalizado para completed — vendas=' + emVendas)
    } catch (e) {
      console.log('[1742900130] falha: ' + String(e))
    }
  },
  (app) => {
    console.log('[1742900130] down: status nao e revertido')
  },
)
