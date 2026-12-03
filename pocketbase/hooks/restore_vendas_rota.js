// restore_vendas_rota.js — rota TEMPORARIA e RESUMAVEL de restauracao de vendas.
//
// CONTEXTO (incidente 03/12/2026): a consolidacao gravou 143.061 linhas em
// vendas_staging e o swap falhou, deixando vendas com apenas 5.000 linhas.
// O diagnostico (/backend/v1/diag/staging) provou que o staging NAO tem id
// duplicado: 143.061 linhas, 143.061 ids distintos, 0 ids repetidos.
//
// CAUSA REAL DA FALHA: o step do swap leva 157-192s, mas o cliente HTTP
// abortava em 90s e reenviava. Duas execucoes concorrentes do swap rodaram
// juntas (dois "vendas zerada em blocos" com 4ms de diferenca no log): uma
// apagou o que a outra tinha acabado de inserir e a insercao colidiu em
// UNIQUE vendas.id. Nao e' defeito de dado — e' falta de idempotencia.
//
// ESTA ROTA e' idempotente e resumivel:
//   - progresso em restore_progress (id=1): last_rowid + inserted
//   - primeira chamada (reset=true) zera vendas em blocos e zera o progresso
//   - cada chamada insere UM bloco de linhas com rowid > last_rowid, em ordem,
//     usando INSERT OR IGNORE (defesa extra contra colisao)
//   - chamar de novo continua de onde parou; um timeout nao corrompe nada
//   - quando nao ha mais linhas, devolve done=true
//
// Acesso: admin|servico. REMOVER este arquivo (e o segredo/admin) ao terminar.
//
// Regra de escopo do JSVM: tudo dentro do callback.
routerAdd('POST', '/backend/v1/restore/vendas', (e) => {
  // --- autorizacao (inline) ---
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      const r = String(e.auth.get('role') || '')
      if (r === 'admin' || r === 'servico') autorizado = true
    } catch (_) {}
  }
  if (!autorizado) throw new ApiError(403, 'Acesso restrito.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }
  const RESET = body.reset === true
  const BLOCO = Math.min(Math.max(parseInt(body.bloco, 10) || 10000, 1000), 50000)
  const JANELA = '2019-01-01'

  const toInt = (v) => {
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  // --- tabela de progresso ---
  $app
    .db()
    .newQuery(
      'CREATE TABLE IF NOT EXISTS restore_progress (' +
        'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
        'last_rowid INTEGER DEFAULT 0, ' +
        'inserted INTEGER DEFAULT 0, ' +
        'total_staging INTEGER DEFAULT 0, ' +
        'started_at TEXT, updated_at TEXT, finished_at TEXT)',
    )
    .execute()
  $app
    .db()
    .newQuery(
      'INSERT OR IGNORE INTO restore_progress (id, last_rowid, inserted, total_staging, started_at, updated_at, finished_at) ' +
        "VALUES (1, 0, 0, 0, '', '', '')",
    )
    .execute()

  const agora = new Date().toISOString()

  // --- total do staging (para relatorio) ---
  const qTotal = arrayOf(new DynamicModel({ n: '' }))
  $app
    .db()
    .newQuery(
      'SELECT COUNT(*) AS n FROM vendas_staging ' +
        "WHERE SUBSTR(TRIM(COALESCE(data_lancamento,'')),1,10) >= {:j}",
    )
    .bind({ j: JANELA })
    .all(qTotal)
  const totalStaging = qTotal.length ? toInt(qTotal[0].n) : 0

  // --- RESET: zera vendas e o progresso ---
  if (RESET) {
    let apagadas = 0
    for (let volta = 0; volta < 200; volta++) {
      $app
        .db()
        .newQuery('DELETE FROM vendas WHERE rowid IN (SELECT rowid FROM vendas LIMIT {:n})')
        .bind({ n: 20000 })
        .execute()
      const rest = arrayOf(new DynamicModel({ n: '' }))
      $app.db().newQuery('SELECT changes() AS n').all(rest)
      // changes() nao e' confiavel aqui; conta o que sobrou
      const cnt = arrayOf(new DynamicModel({ n: '' }))
      $app.db().newQuery('SELECT COUNT(*) AS n FROM vendas').all(cnt)
      const sobrou = cnt.length ? toInt(cnt[0].n) : 0
      apagadas = 500000 - sobrou
      if (sobrou === 0) break
    }
    $app
      .db()
      .newQuery(
        'UPDATE restore_progress SET last_rowid = 0, inserted = 0, total_staging = {:t}, ' +
          "started_at = {:now}, updated_at = {:now}, finished_at = '' WHERE id = 1",
      )
      .bind({ t: totalStaging, now: agora })
      .execute()
    console.log('[restore_vendas] RESET concluido — vendas zerada, staging=' + totalStaging)
  }

  // --- estado atual ---
  const prog = arrayOf(new DynamicModel({ last_rowid: '', inserted: '', started_at: '' }))
  $app
    .db()
    .newQuery(
      'SELECT COALESCE(last_rowid,0) AS last_rowid, COALESCE(inserted,0) AS inserted, ' +
        "COALESCE(started_at,'') AS started_at FROM restore_progress WHERE id = 1",
    )
    .all(prog)
  const lastRowid = prog.length ? toInt(prog[0].last_rowid) : 0
  const insertedAntes = prog.length ? toInt(prog[0].inserted) : 0

  // --- proximo bloco: descobre o rowid final do bloco ---
  const faixa = arrayOf(new DynamicModel({ r: '' }))
  $app
    .db()
    .newQuery(
      'SELECT rowid AS r FROM vendas_staging ' +
        "WHERE rowid > {:last} AND SUBSTR(TRIM(COALESCE(data_lancamento,'')),1,10) >= {:j} " +
        'ORDER BY rowid ASC LIMIT {:n}',
    )
    .bind({ last: lastRowid, j: JANELA, n: BLOCO })
    .all(faixa)

  if (!faixa.length) {
    $app
      .db()
      .newQuery(
        'UPDATE restore_progress SET updated_at = {:now}, finished_at = {:now} WHERE id = 1',
      )
      .bind({ now: agora })
      .execute()
    const cnt = arrayOf(new DynamicModel({ n: '' }))
    $app.db().newQuery('SELECT COUNT(*) AS n FROM vendas').all(cnt)
    const emVendas = cnt.length ? toInt(cnt[0].n) : 0
    console.log('[restore_vendas] CONCLUIDO — vendas=' + emVendas + ' staging=' + totalStaging)
    return e.json(200, {
      done: true,
      vendas_linhas: emVendas,
      staging_total: totalStaging,
      igual: emVendas === totalStaging,
      last_rowid: lastRowid,
    })
  }

  const novoLast = toInt(faixa[faixa.length - 1].r)

  // --- insere o bloco (INSERT OR IGNORE = defesa contra colisao) ---
  $app
    .db()
    .newQuery(
      'INSERT OR IGNORE INTO vendas (' +
        'id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, ' +
        'data_lancamento, ultima_data_vencimento, docto_origem_destino, ' +
        'data_origem_destino, condicao_pagamento, codigo_cliente, ' +
        'nome_cliente, numero_linha, codigo_item, descricao_item, ' +
        'quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis, ' +
        'cofins, ipi, icms_partilha, total_linha, utilizacao, ' +
        'nome_vendedor, custo_item, nome_filial, conta, estado, cidade, ' +
        'grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, ' +
        'numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete, ' +
        'total_nf_novo, valor_liquido, custo_total, classificacao, ' +
        'vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
        'tem_netsales, status_cadastro, tipo_pn, tipo_cliente, ' +
        'data_carga, created, updated) ' +
        'SELECT ' +
        'id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, ' +
        'data_lancamento, ultima_data_vencimento, docto_origem_destino, ' +
        'data_origem_destino, condicao_pagamento, codigo_cliente, ' +
        'nome_cliente, numero_linha, codigo_item, descricao_item, ' +
        'quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis, ' +
        'cofins, ipi, icms_partilha, total_linha, utilizacao, ' +
        'nome_vendedor, custo_item, nome_filial, conta, estado, cidade, ' +
        'grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, ' +
        'numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete, ' +
        'total_nf_novo, valor_liquido, custo_total, classificacao, ' +
        'vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
        'tem_netsales, status_cadastro, tipo_pn, tipo_cliente, ' +
        'data_carga, created, updated ' +
        'FROM vendas_staging ' +
        'WHERE rowid > {:last} AND rowid <= {:novoLast} ' +
        "AND SUBSTR(TRIM(COALESCE(data_lancamento,'')),1,10) >= {:j} " +
        'ORDER BY rowid ASC',
    )
    .bind({ last: lastRowid, novoLast: novoLast, j: JANELA })
    .execute()

  const cntV = arrayOf(new DynamicModel({ n: '' }))
  $app.db().newQuery('SELECT COUNT(*) AS n FROM vendas').all(cntV)
  const emVendas = cntV.length ? toInt(cntV[0].n) : 0

  $app
    .db()
    .newQuery(
      'UPDATE restore_progress SET last_rowid = {:l}, inserted = {:i}, ' +
        'total_staging = {:t}, updated_at = {:now} WHERE id = 1',
    )
    .bind({
      l: novoLast,
      i: emVendas,
      t: totalStaging,
      now: new Date().toISOString(),
    })
    .execute()

  console.log(
    '[restore_vendas] bloco ate rowid ' + novoLast + ' — vendas=' + emVendas + '/' + totalStaging,
  )

  return e.json(200, {
    done: false,
    vendas_linhas: emVendas,
    staging_total: totalStaging,
    last_rowid: novoLast,
    faltam: Math.max(0, totalStaging - emVendas),
    inicio_bloco: lastRowid,
  })
})
