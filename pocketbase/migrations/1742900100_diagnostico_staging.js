// 1742900100: DIAGNOSTICO do vendas_staging (incidente 03/12/2026, swap falhou).
//
// CONTEXTO: a consolidacao de 21:16Z gravou os 72 lotes no staging (143.061
// linhas) e falhou no primeiro bloco do swap com
// "UNIQUE constraint failed: vendas.id (1555)". A tabela vendas ficou com
// apenas 5.000 linhas (o primeiro bloco inserido). Esta migration NAO ALTERA
// NADA: apenas mede e registra em log o que existe no staging, para decidir a
// restauracao com fato em vez de suposicao.
//
// Perguntas que ela responde:
//   1. Quantas linhas o staging tem e quantos `id` distintos.
//   2. Quais ids aparecem repetidos e quantas vezes.
//   3. Duas linhas do mesmo id sao IDENTICAS (import empilhado) ou DIFERENTES
//      (dado legitimo distinto)? Isso decide se dedupe por id e' seguro.
//   4. Qual coluna e' o PK de vendas e se id e' INTEGER ou TEXT.
migrate(
  (app) => {
    const log = (m) => console.log('[diag_staging] ' + m)

    try {
      // Schema das duas tabelas (para saber o tipo de id)
      const ddl = arrayOf(new DynamicModel({ name: '', sql: '' }))
      app
        .db()
        .newQuery(
          "SELECT name, COALESCE(sql, '') AS sql FROM sqlite_master " +
            "WHERE type = 'table' AND name IN ('vendas_staging', 'vendas')",
        )
        .all(ddl)
      for (let i = 0; i < ddl.length; i++) {
        log('DDL ' + ddl[i].name + ': ' + String(ddl[i].sql).replace(/\s+/g, ' ').slice(0, 400))
      }
    } catch (e) {
      log('DDL falhou: ' + String(e))
    }

    let total = 0
    let distintos = 0
    try {
      const t = arrayOf(new DynamicModel({ n: '', d: '' }))
      app.db().newQuery('SELECT COUNT(*) AS n, COUNT(DISTINCT id) AS d FROM vendas_staging').all(t)
      total = t.length ? parseInt(t[0].n, 10) || 0 : 0
      distintos = t.length ? parseInt(t[0].d, 10) || 0 : 0
      log(
        'staging linhas=' +
          total +
          ' ids_distintos=' +
          distintos +
          ' excedente=' +
          (total - distintos),
      )
    } catch (e) {
      log('contagem falhou: ' + String(e))
    }

    try {
      const v = arrayOf(new DynamicModel({ n: '' }))
      app.db().newQuery('SELECT COUNT(*) AS n FROM vendas').all(v)
      log('vendas linhas_atuais=' + (v.length ? String(v[0].n) : '?'))
    } catch (e) {
      log('contagem vendas falhou: ' + String(e))
    }

    try {
      const grupos = arrayOf(new DynamicModel({ n: '' }))
      app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS n FROM (SELECT id FROM vendas_staging GROUP BY id HAVING COUNT(*) > 1)',
        )
        .all(grupos)
      log('ids_repetidos=' + (grupos.length ? String(grupos[0].n) : '?'))
    } catch (e) {
      log('grupos falhou: ' + String(e))
    }

    // Top 10 ids repetidos, com a contagem
    try {
      const top = arrayOf(new DynamicModel({ id: '', qtd: '' }))
      app
        .db()
        .newQuery(
          'SELECT id, COUNT(*) AS qtd FROM vendas_staging GROUP BY id ' +
            'HAVING COUNT(*) > 1 ORDER BY COUNT(*) DESC, id LIMIT 10',
        )
        .all(top)
      for (let i = 0; i < top.length; i++) {
        log('repetido id=' + String(top[i].id) + ' ocorrencias=' + String(top[i].qtd))
      }
      if (!top.length) log('nenhum id repetido encontrado')
    } catch (e) {
      log('top repetidos falhou: ' + String(e))
    }

    // As linhas de um mesmo id sao identicas? Compara pelo conjunto de colunas
    // de negocio (sem rowid) usando GROUP BY de tudo.
    try {
      const g = arrayOf(new DynamicModel({ n: '' }))
      app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS n FROM (SELECT id FROM vendas_staging GROUP BY id ' +
            'HAVING COUNT(*) > 1 AND COUNT(DISTINCT ' +
            "COALESCE(codigo_item,'')||'|'||COALESCE(numero_documento_netsales,'')||'|'||" +
            "COALESCE(numero_nfe,'')||'|'||COALESCE(numero_linha,'')||'|'||" +
            "COALESCE(total_linha,'')||'|'||COALESCE(data_lancamento,'')||'|'||" +
            "COALESCE(quantidade,''))) > 1",
        )
        .all(g)
      log(
        'ids_repetidos_com_conteudo_DIFERENTE=' +
          (g.length ? String(g[0].n) : '?') +
          ' (o restante sao duplicatas identicas)',
      )
    } catch (e) {
      log('comparacao de conteudo falhou: ' + String(e))
    }

    // Faixa da janela ativa (o swap filtra por ela)
    try {
      const w = arrayOf(new DynamicModel({ n: '' }))
      app
        .db()
        .newQuery(
          "SELECT COUNT(*) AS n FROM vendas_staging WHERE SUBSTR(TRIM(COALESCE(data_lancamento,'')),1,10) >= '2019-01-01'",
        )
        .all(w)
      log('linhas_na_janela_2019+=' + (w.length ? String(w[0].n) : '?'))
    } catch (e) {
      log('janela falhou: ' + String(e))
    }
  },
  (app) => {
    console.log('[diag_staging] down: nada a reverter')
  },
)
