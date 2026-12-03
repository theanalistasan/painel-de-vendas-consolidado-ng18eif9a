// backup_vendas_rota.js — rota TEMPORARIA de backup/restauracao de vendas.
//
// MOTIVO: vou executar a consolidacao de ponta a ponta para provar que a trava
// de swap (0.0.531) funciona. Se algo der errado, precisa existir um caminho de
// volta que nao dependa do staging.
//
// COMO FUNCIONA
//   POST /backend/v1/backup/vendas  {acao:'backup'}
//     copia vendas para vendas_backup (DROP + CREATE AS SELECT, em blocos)
//   POST /backend/v1/backup/vendas  {acao:'restaurar', bloco:N}
//     restaura em blocos resumiveis a partir de vendas_backup
//   GET  /backend/v1/backup/vendas
//     conta origem, backup e progresso
//
// SOMENTE admin|servico. REMOVER este arquivo quando o teste terminar.
//
// Regra de escopo do JSVM: tudo dentro do callback.
routerAdd('POST', '/backend/v1/backup/vendas', (e) => {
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
  const acao = String(body.acao || 'backup')
  const BLOCO = Math.min(Math.max(parseInt(body.bloco, 10) || 20000, 1000), 50000)
  const toInt = (v) => {
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }
  const contar = (tabela) => {
    try {
      const r = arrayOf(new DynamicModel({ n: '' }))
      $app
        .db()
        .newQuery('SELECT COUNT(*) AS n FROM ' + tabela)
        .all(r)
      return r.length ? toInt(r[0].n) : 0
    } catch (_) {
      return -1
    }
  }

  // ---------------- BACKUP ----------------
  if (acao === 'backup') {
    $app.db().newQuery('DROP TABLE IF EXISTS vendas_backup').execute()
    $app.db().newQuery('CREATE TABLE vendas_backup AS SELECT * FROM vendas WHERE 1 = 0').execute()
    const total = contar('vendas')
    let copiadas = 0
    for (let volta = 0; volta < 1000; volta++) {
      $app
        .db()
        .newQuery(
          'INSERT OR IGNORE INTO vendas_backup SELECT * FROM vendas ' +
            'WHERE rowid NOT IN (SELECT rowid FROM vendas LIMIT 0) ' +
            'AND rowid > (SELECT COALESCE(MAX(rowid),0) FROM vendas_backup) ' +
            'ORDER BY rowid LIMIT ' +
            BLOCO,
        )
        .execute()
      const c = contar('vendas_backup')
      if (c === copiadas) break
      copiadas = c
      if (copiadas >= total) break
    }
    console.log('[backup_vendas] backup: ' + copiadas + ' de ' + total)
    return e.json(200, { acao: 'backup', origem: total, backup: copiadas, ok: copiadas === total })
  }

  // ---------------- RESTAURAR ----------------
  if (acao === 'restaurar') {
    // tabela de progresso do restore (separada da do backup)
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS vendas_backup_progress (' +
          'id INTEGER PRIMARY KEY CHECK (id = 1), last_rowid INTEGER DEFAULT 0, ' +
          'inserted INTEGER DEFAULT 0, updated_at TEXT)',
      )
      .execute()
    $app
      .db()
      .newQuery(
        "INSERT OR IGNORE INTO vendas_backup_progress (id, last_rowid, inserted, updated_at) VALUES (1, 0, 0, '')",
      )
      .execute()

    if (body.reset === true) {
      for (let volta = 0; volta < 500; volta++) {
        $app.db().newQuery('DELETE FROM vendas').execute()
        if (contar('vendas') === 0) break
      }
      $app
        .db()
        .newQuery('UPDATE vendas_backup_progress SET last_rowid = 0, inserted = 0 WHERE id = 1')
        .execute()
    }

    const p = arrayOf(new DynamicModel({ last_rowid: '', inserted: '' }))
    $app
      .db()
      .newQuery(
        'SELECT COALESCE(last_rowid,0) AS last_rowid, COALESCE(inserted,0) AS inserted ' +
          'FROM vendas_backup_progress WHERE id = 1',
      )
      .all(p)
    const lastRowid = p.length ? toInt(p[0].last_rowid) : 0

    const faixa = arrayOf(new DynamicModel({ r: '' }))
    $app
      .db()
      .newQuery('SELECT rowid AS r FROM vendas_backup WHERE rowid > {:l} ORDER BY rowid LIMIT {:n}')
      .bind({ l: lastRowid, n: BLOCO })
      .all(faixa)

    if (!faixa.length) {
      return e.json(200, {
        acao: 'restaurar',
        done: true,
        vendas: contar('vendas'),
        backup: contar('vendas_backup'),
      })
    }

    const novoLast = toInt(faixa[faixa.length - 1].r)
    $app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO vendas SELECT * FROM vendas_backup ' +
          'WHERE rowid > {:l} AND rowid <= {:n} ORDER BY rowid',
      )
      .bind({ l: lastRowid, n: novoLast })
      .execute()
    const atual = contar('vendas')
    $app
      .db()
      .newQuery(
        'UPDATE vendas_backup_progress SET last_rowid = {:l}, inserted = {:i}, updated_at = {:now} WHERE id = 1',
      )
      .bind({ l: novoLast, i: atual, now: new Date().toISOString() })
      .execute()

    return e.json(200, {
      acao: 'restaurar',
      done: false,
      vendas: atual,
      backup: contar('vendas_backup'),
      last_rowid: novoLast,
    })
  }

  return e.json(400, { erro: 'acao invalida: use backup ou restaurar' })
})

routerAdd('GET', '/backend/v1/backup/vendas', (e) => {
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

  const cont = (t) => {
    try {
      const r = arrayOf(new DynamicModel({ n: '' }))
      $app
        .db()
        .newQuery('SELECT COUNT(*) AS n FROM ' + t)
        .all(r)
      return r.length ? parseInt(r[0].n, 10) || 0 : 0
    } catch (_) {
      return -1
    }
  }
  return e.json(200, {
    vendas: cont('vendas'),
    vendas_backup: cont('vendas_backup'),
    vendas_staging: cont('vendas_staging'),
    netsales: cont('netsales'),
  })
})
