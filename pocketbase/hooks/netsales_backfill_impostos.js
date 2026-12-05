// POST /backend/v1/netsales/backfill_impostos
//
// Preenche as colunas de imposto POR CODIGO (imp_10 .. imp_42) em `netsales` e
// `vendas` a partir da INV4 do SAP, para um periodo.
//
// De-para provado em 05/12/2026 pelo XML da NF 88238:
//   10=ICMS · 16=IPI · 19=PIS · 21=COFINS · 40=CBS · 41=IBS
//
// NAO toca em valor_liquido: a formula continua a mesma (exclui 40/41/42).
//
// Body: {"de":"2026-12-01","ate":"2026-12-31","limite":40}
routerAdd('POST', '/backend/v1/netsales/backfill_impostos', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    if (k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}
  const IMP = [
    '10',
    '13',
    '16',
    '19',
    '21',
    '24',
    '25',
    '26',
    '27',
    '28',
    '29',
    '30',
    '39',
    '40',
    '41',
    '42',
  ]

  const anoAtual = new Date().getFullYear()
  const de = String(body.de || anoAtual + '-12-01')
  const ate = String(body.ate || anoAtual + '-12-31')
  const limite = Math.min(Math.max(parseInt(body.limite, 10) || 40, 1), 80)

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  let sid = ''
  const sl = (method, path, bodyObj, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 45 }
    if (bodyObj !== undefined && bodyObj !== null) opts.body = JSON.stringify(bodyObj)
    const res = $http.send(opts)
    return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
  }

  const slDel = (path, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const res = $http.send({
      url: SAP_URL + path,
      method: 'DELETE',
      headers: headers,
      timeout: timeout || 25,
    })
    return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
  }

  try {
    if (!SAP_USER || !SAP_PASS) {
      return e.json(500, { success: false, etapa: 'segredos', erro: 'SAP sem credencial' })
    }

    const loginRes = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (loginRes.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', http: loginRes.statusCode })
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''

    // Consulta propria (o COD real e escolhido na rotacao abaixo pelo -2035).
    const SQL =
      'SELECT T4."LineNum" AS "linha", T4."StaType" AS "tipo", SUM(T4."TaxSum") AS "valor" ' +
      'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
      'GROUP BY T4."LineNum", T4."StaType"'

    // A consulta salva pode ficar orfa no SAP quando uma execucao morre no meio
    // (o DELETE nao passa e o POST devolve -2035 'entry already exists').
    // Solucao: rotacionar entre 5 codigos — sempre existe um livre, e o orfao
    // nao bloqueia mais a rodada.
    let codUsado = ''
    let statusCriacao = 0
    let sapErro = ''
    for (let ci = 1; ci <= 5 && !codUsado; ci++) {
      const cand = 'NSV_BF' + ci
      try {
        slDel("/SQLQueries('" + cand + "')", 20)
      } catch (_) {}
      const cr = sl('POST', '/SQLQueries', { SqlCode: cand, SqlName: cand, SqlText: SQL }, 40)
      statusCriacao = cr.status
      if (cr.status === 201 || cr.status === 200 || cr.status === 204) {
        codUsado = cand
      } else {
        sapErro = String(cr.raw).slice(0, 200)
      }
    }
    if (!codUsado) {
      try {
        sl('POST', '/Logout', null, 15)
      } catch (_) {}
      return e.json(502, {
        success: false,
        etapa: 'criar_consulta',
        http: statusCriacao,
        sap: sapErro,
        aviso: 'os 5 codigos de consulta estao presos no SAP',
      })
    }
    const COD = codUsado

    // Documentos do periodo que ainda estao sem os codigos.
    const dv = arrayOf(new DynamicModel({ d: '' }))
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT chave_documento AS d FROM netsales ' +
          'WHERE docdate >= {:de} AND docdate <= {:ate} ' +
          'AND (imp_10 IS NULL OR imp_10 = 0) ORDER BY chave_documento ASC LIMIT {:lim}',
      )
      .bind({ de: de, ate: ate + ' 23:59:59', lim: limite })
      .all(dv)

    let notasOk = 0
    let linhasAtualizadas = 0
    let falhas = 0
    const erros = []

    for (let i = 0; i < dv.length; i++) {
      const doc = String(dv[i].d || '')
      if (!doc) continue

      const rr = sl(
        'POST',
        "/SQLQueries('" + COD + "')/List",
        { ParamList: "pd='" + doc + "'" },
        40,
      )
      if (rr.status !== 200) {
        falhas++
        if (erros.length < 3) erros.push('doc ' + doc + ': HTTP ' + rr.status)
        continue
      }

      let lns = []
      try {
        lns = JSON.parse(rr.raw || '{}').value || []
      } catch (_) {
        lns = []
      }

      // Uma transacao por nota. SET fixo com os 16 campos: sem SQL dinamico.
      try {
        $app.runInTransaction((tx) => {
          for (let k = 0; k < lns.length; k++) {
            const ln = parseInt(lns[k].linha, 10) || 0
            const tipo = String(lns[k].tipo || '').trim()
            const valor = parseFloat(lns[k].valor) || 0
            if (IMP.indexOf(tipo) < 0) continue

            const sets = []
            const params = { ch: doc, li: ln }
            for (let b = 0; b < IMP.length; b++) {
              const cod = IMP[b]
              if (cod !== tipo) continue
              sets.push('imp_' + cod + ' = {:v}')
              params.v = valor
            }
            if (!sets.length) continue
            const sql =
              'UPDATE netsales SET ' +
              sets.join(', ') +
              ' WHERE chave_documento = {:ch} AND numero_linha = {:li}'
            tx.db().newQuery(sql).bind(params).execute()

            const sqlV =
              'UPDATE vendas SET ' +
              sets.join(', ') +
              ' WHERE numero_sap = {:ch} AND numero_linha = {:li}'
            tx.db().newQuery(sqlV).bind(params).execute()
            linhasAtualizadas++
          }
        })
        notasOk++
      } catch (txErr) {
        falhas++
        if (erros.length < 3) {
          erros.push('doc ' + doc + ': ' + String(txErr.message || txErr).slice(0, 120))
        }
      }
    }

    try {
      slDel("/SQLQueries('" + COD + "')", 20)
      sl('POST', '/Logout', null, 15)
    } catch (_) {}

    const rest = arrayOf(new DynamicModel({ c: '' }))
    $app
      .db()
      .newQuery(
        'SELECT COUNT(DISTINCT chave_documento) AS c FROM netsales ' +
          'WHERE docdate >= {:de} AND docdate <= {:ate} AND (imp_10 IS NULL OR imp_10 = 0)',
      )
      .bind({ de: de, ate: ate + ' 23:59:59' })
      .all(rest)

    return e.json(200, {
      success: true,
      periodo: { de: de, ate: ate },
      notas_processadas: dv.length,
      notas_ok: notasOk,
      linhas_atualizadas: linhasAtualizadas,
      falhas: falhas,
      erros: erros,
      notas_restantes: rest.length ? parseInt(rest[0].c, 10) || 0 : 0,
    })
  } catch (err) {
    try {
      slDel("/SQLQueries('NSV_BF_T')", 15)
      sl('POST', '/Logout', null, 15)
    } catch (_) {}
    return e.json(500, {
      success: false,
      etapa: 'excecao',
      erro: String(err && err.message ? err.message : err).slice(0, 400),
    })
  }
})
