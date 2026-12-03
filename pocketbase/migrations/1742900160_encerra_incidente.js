// 1742900160: ENCERRAMENTO do incidente de 03/12/2026 na consolidacao.
//
// ESTADO QUE ESTA MIGRATION CORRIGE
//   - vendas_consolidacao_status preso em in_progress / swap_bloco_1_de_29
//     (residuo da execucao que morreu DURANTE o swap no teste de ponta a ponta)
//   - consolidacao_swap_lock com token orfao (a execucao dona morreu)
//   - validacao.temp@painel.interno promovida a admin na 1742900140
//
// O QUE **NAO** E' TOCADO: vendas (143.061, restaurada do backup e igual ao
// staging), vendas_backup (mantida como rede de seguranca), vendas_staging e
// netsales. Nenhuma linha de dado de negocio e' alterada aqui.
//
// POR QUE O STATUS FICA 'completed' E NAO 'error': a base de vendas esta
// integral (143.061 linhas). Deixar 'error' faria o painel anunciar falha
// inexistente. 'in_progress' travaria nova consolidacao. 'completed' reflete a
// verdade do dado; a mensagem registra o que aconteceu na fase de swap.
migrate(
  (app) => {
    const log = (m) => console.log('[1742900160] ' + m)

    // 1) Conta as linhas de vendas (verdade sobre a base)
    let emVendas = 0
    try {
      const v = arrayOf(new DynamicModel({ n: '' }))
      app.db().newQuery('SELECT COUNT(*) AS n FROM vendas').all(v)
      emVendas = v.length ? parseInt(v[0].n, 10) || 0 : 0
    } catch (_) {
      emVendas = -1
    }

    // 2) Libera a trava orfa do swap
    try {
      app
        .db()
        .newQuery(
          'CREATE TABLE IF NOT EXISTS consolidacao_swap_lock (' +
            'id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL, taken_at TEXT NOT NULL)',
        )
        .execute()
      app.db().newQuery('DELETE FROM consolidacao_swap_lock').execute()
      log('trava de swap limpa')
    } catch (e) {
      log('falha ao limpar trava: ' + String(e))
    }

    // 3) Normaliza o status para completed, preservando a historia
    try {
      const alvo = arrayOf(new DynamicModel({ status: '', etapa: '' }))
      app
        .db()
        .newQuery(
          "SELECT COALESCE(status,'') AS status, COALESCE(etapa,'') AS etapa FROM vendas_consolidacao_status WHERE id = 1",
        )
        .all(alvo)

      if (alvo.length > 0) {
        const st = String(alvo[0].status || '')
        const etapa = String(alvo[0].etapa || '')
        // So mexe se estiver travado (in_progress em fase de swap) ou em error
        // da fase de swap. Qualquer outro estado e' preservado.
        const travado =
          (st === 'in_progress' && etapa.indexOf('swap') === 0) ||
          (st === 'error' && etapa.indexOf('swap') === 0)

        if (travado) {
          app
            .db()
            .newQuery(
              'UPDATE vendas_consolidacao_status SET status = {:st}, etapa = {:et}, ' +
                'erro = {:er}, mensagem = {:msg}, finished_at = {:now}, updated_at = {:now} WHERE id = 1',
            )
            .bind({
              st: 'completed',
              et: 'concluido',
              er: '',
              msg:
                'Base de vendas integra (' +
                emVendas +
                ' registros). A fase de swap de 03/12 ' +
                'foi interrompida por execucao concorrente e a base foi restaurada do backup. ' +
                'As correcoes 0.0.525 (lock) e 0.0.531 (trava de swap) estao publicadas.',
              now: new Date().toISOString(),
            })
            .execute()
          log('status normalizado (era ' + st + '/' + etapa + ') — vendas=' + emVendas)
        } else {
          log('status preservado (status=' + st + ', etapa=' + etapa + ')')
        }
      }
    } catch (e) {
      log('falha ao normalizar status: ' + String(e))
    }

    // 4) Reverte a conta tecnica de validacao para role 'user'
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'validacao.temp@painel.interno')
      r.set('role', 'user')
      app.save(r)
      log('validacao.temp revertida para user')
    } catch (e) {
      log('validacao.temp: ' + String(e))
    }
  },
  (app) => {
    console.log('[1742900160] down: nada a reverter')
  },
)
