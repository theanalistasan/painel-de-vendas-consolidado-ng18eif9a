// 1742900300: diagnóstico do lock de consolidação (incidente 20:32 UTC de 04/12).
//
// RODA AO VIVO contra o banco REAL — loga o estado completo de
// vendas_consolidacao_status, consolidacao_swap_lock, vendas_staging e
// contagens de integridade (vendas, netsales). SÓ LOGA: nenhuma escrita.
//
// Motivo: db_query não alcança tabelas SQLite internas (só coleções). O mesmo
// padrão das migrations de diagnóstico anteriores (1742900100, 1742900110).
migrate(
  (app) => {
    const log = (tag, v) => console.log('[diag-lock] ' + tag + ' ' + String(v))

    try {
      const rows = arrayOf(
        new DynamicModel({
          status: '',
          etapa: '',
          lote_atual: '',
          total_lotes: '',
          registros_processados: '',
          total_registros: '',
          mensagem: '',
          erro: '',
          data_carga: '',
          started_at: '',
          updated_at: '',
          finished_at: '',
        }),
      )
      app
        .db()
        .newQuery(
          "SELECT COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
            'COALESCE(lote_atual, 0) AS lote_atual, COALESCE(total_lotes, 0) AS total_lotes, ' +
            'COALESCE(registros_processados, 0) AS registros_processados, ' +
            'COALESCE(total_registros, 0) AS total_registros, ' +
            "COALESCE(mensagem, '') AS mensagem, COALESCE(erro, '') AS erro, " +
            "COALESCE(data_carga, '') AS data_carga, COALESCE(started_at, '') AS started_at, " +
            "COALESCE(updated_at, '') AS updated_at, COALESCE(finished_at, '') AS finished_at " +
            'FROM vendas_consolidacao_status WHERE id = 1',
        )
        .all(rows)
      log(
        'RESULTADO status_id1 =',
        rows.length > 0
          ? JSON.stringify({
              status: String(rows[0].status || ''),
              etapa: String(rows[0].etapa || ''),
              lote_atual: String(rows[0].lote_atual),
              total_lotes: String(rows[0].total_lotes),
              registros_processados: String(rows[0].registros_processados),
              total_registros: String(rows[0].total_registros),
              mensagem: String(rows[0].mensagem || ''),
              erro: String(rows[0].erro || ''),
              data_carga: String(rows[0].data_carga || ''),
              started_at: String(rows[0].started_at || ''),
              updated_at: String(rows[0].updated_at || ''),
              finished_at: String(rows[0].finished_at || ''),
            })
          : 'SEM LINHA id=1',
      )
    } catch (e1) {
      log('ERRO status_id1 =', String(e1))
    }

    try {
      const lock = arrayOf(new DynamicModel({ token: '', taken_at: '' }))
      app
        .db()
        .newQuery(
          "SELECT COALESCE(token, '') AS token, COALESCE(taken_at, '') AS taken_at " +
            'FROM consolidacao_swap_lock WHERE id = 1',
        )
        .all(lock)
      log(
        'RESULTADO swap_lock =',
        lock.length > 0
          ? 'token=' + String(lock[0].token || '') + ' taken_at=' + String(lock[0].taken_at || '')
          : 'VAZIO (sem linha)',
      )
    } catch (e2) {
      log('ERRO swap_lock =', String(e2))
    }

    try {
      const st = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM vendas_staging').all(st)
      log('RESULTADO vendas_staging =', st.length > 0 ? String(st[0].c) : '?')
    } catch (e3) {
      log('ERRO vendas_staging =', String(e3))
    }

    try {
      const v = arrayOf(new DynamicModel({ c: '', ult: '' }))
      app
        .db()
        .newQuery("SELECT COUNT(*) AS c, COALESCE(MAX(data_lancamento), '') AS ult FROM vendas")
        .all(v)
      log(
        'RESULTADO vendas =',
        v.length > 0 ? 'count=' + String(v[0].c) + ' ultima_data=' + String(v[0].ult || '') : '?',
      )
    } catch (e4) {
      log('ERRO vendas =', String(e4))
    }

    try {
      const n = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM netsales').all(n)
      log('RESULTADO netsales =', n.length > 0 ? String(n[0].c) : '?')
    } catch (e5) {
      log('ERRO netsales =', String(e5))
    }

    try {
      const r = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM resumo_vendas_mensal').all(r)
      log('RESULTADO resumo_vendas_mensal =', r.length > 0 ? String(r[0].c) : '?')
    } catch (e6) {
      log('ERRO resumo_vendas_mensal =', String(e6))
    }

    log('RESULTADO =', 'diagnostico concluido (nenhuma escrita executada)')
  },
  (app) => {},
)
