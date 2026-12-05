// POST /backend/v1/netsales/backfill_impostos
//
// Preenche imp_10..imp_42 em `netsales` e `vendas` a partir da INV4 do SAP.
// De-para provado em 05/12/2026 pelo XML da NF 88238:
//   10=ICMS · 16=IPI · 19=PIS · 21=COFINS · 40=CBS · 41=IBS
//
// UMA consulta por PERIODO (nao uma por nota): o WHERE usa DocDate da OINV e o
// GROUP BY inclui DocEntry, entao o INNER JOIN nao multiplica valor. Isso evita
// a armadilha do -2035 (consulta orfa presa no SAP a cada execucao que morre).
//
// NAO toca em valor_liquido.
// Body: {"de":"2026-11-01","ate":"2026-11-30"}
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
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 60 }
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

    // SEM join: o INNER JOIN com OINV nesta consulta trava o Service Layer
    // (medido 05/12: 20 linhas em vez de 23.352). Buscamos primeiro os DocEntry
    // do periodo por OData e depois lemos a INV4 deles pelo SQL (IN com lista),
    // que e o caminho que ja funciona.
    const SQL =
      'SELECT T4."DocEntry" AS "chave", T4."LineNum" AS "linha", T4."StaType" AS "tipo", ' +
      'SUM(T4."TaxSum") AS "valor" FROM "INV4" T4 ' +
      'WHERE T4."DocEntry" IN (:lista) ' +
      'GROUP BY T4."DocEntry", T4."LineNum", T4."StaType"'

    // 1) DocEntry do periodo via OData (paginado, sem SQL).
    const docEntries = []
    let skipOd = 0
    for (let pg = 0; pg < 40; pg++) {
      // O filtro de data do Service Layer quer o formato YYYY-MM-DDTHH:MM:SS
      // SEM 'datetime'. Com 'datetime' ele devolve lista vazia (medido 05/12).
      const urlOd =
        SAP_URL +
        '/Invoices?$select=DocEntry&$filter=' +
        'DocDate ge ' +
        de +
        'T00:00:00 and DocDate le ' +
        ate +
        'T23:59:59' +
        '&$top=500&$skip=' +
        skipOd
      let lote = []
      try {
        const res = $http.send({
          url: urlOd,
          method: 'GET',
          headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
          timeout: 60,
        })
        if (res.statusCode === 200) {
          const j = JSON.parse(String(res.raw || '{}'))
          lote = j.value || []
        }
      } catch (_) {
        lote = []
      }
      if (!lote.length) break
      for (let i = 0; i < lote.length; i++) {
        const d = parseInt(lote[i].DocEntry, 10) || 0
        if (d > 0) docEntries.push(d)
      }
      if (lote.length < 500) break
      skipOd += 500
    }

    if (!docEntries.length) {
      try {
        sl('POST', '/Logout', null, 15)
      } catch (_) {}
      return e.json(200, {
        success: true,
        periodo: { de: de, ate: ate },
        linhas_sap: 0,
        notas_com_imposto: 0,
        linhas_atualizadas: 0,
        notas_restantes: 0,
        aviso: 'nenhuma fatura no periodo pelo OData',
      })
    }

    // O SQL vai com a lista literal de DocEntry (o validador do SL nao aceita
    // parametro que vira lista). Sao inteiros, sem risco de injecao.
    let listaSql = ''
    for (let i = 0; i < docEntries.length; i++) {
      if (i) listaSql += ','
      listaSql += String(docEntries[i])
    }
    const SQLF = SQL.split(':lista').join(listaSql)
    // Rotacao de codigos: um orfao preso nao bloqueia a rodada.
    let codUsado = ''
    let sapErro = ''
    for (let ci = 1; ci <= 6 && !codUsado; ci++) {
      const cand = 'NSV_BFP' + ci
      try {
        slDel("/SQLQueries('" + cand + "')", 20)
      } catch (_) {}
      const cr = sl('POST', '/SQLQueries', { SqlCode: cand, SqlName: cand, SqlText: SQLF }, 40)
      if (cr.status === 201 || cr.status === 200 || cr.status === 204) codUsado = cand
      else sapErro = String(cr.raw).slice(0, 200)
    }
    if (!codUsado) {
      try {
        sl('POST', '/Logout', null, 15)
      } catch (_) {}
      return e.json(502, { success: false, etapa: 'criar_consulta', sap: sapErro })
    }

    // Sem :placeholder nesta consulta (a lista ja vai literal).
    const rr = sl('POST', "/SQLQueries('" + codUsado + "')/List", {}, 240)
    try {
      slDel("/SQLQueries('" + codUsado + "')", 20)
      sl('POST', '/Logout', null, 15)
    } catch (_) {}

    if (rr.status !== 200) {
      return e.json(502, {
        success: false,
        etapa: 'listar',
        http: rr.status,
        sap: String(rr.raw).slice(0, 300),
      })
    }
    let vals = []
    try {
      vals = JSON.parse(rr.raw || '{}').value || []
    } catch (_) {
      vals = []
    }

    // Agrupa: chave -> linha -> { codigo: valor }
    const porNota = {}
    for (let i = 0; i < vals.length; i++) {
      const ch = String(vals[i].chave || '')
      const ln = parseInt(vals[i].linha, 10) || 0
      const tp = String(vals[i].tipo || '').trim()
      const vl = parseFloat(vals[i].valor) || 0
      if (!ch || IMP.indexOf(tp) < 0) continue
      if (!porNota[ch]) porNota[ch] = {}
      if (!porNota[ch][ln]) porNota[ch][ln] = {}
      porNota[ch][ln][tp] = Math.round(vl * 100) / 100
    }

    let linhasAtualizadas = 0
    let notas = 0
    const chaves = Object.keys(porNota)
    for (let a = 0; a < chaves.length; a++) {
      const ch = chaves[a]
      const linhas = Object.keys(porNota[ch])
      $app.runInTransaction((tx) => {
        for (let b = 0; b < linhas.length; b++) {
          const ln = parseInt(linhas[b], 10) || 0
          const mapa = porNota[ch][linhas[b]]
          const sets = []
          const params = { ch: ch, li: ln }
          for (let c = 0; c < IMP.length; c++) {
            const cod = IMP[c]
            if (mapa[cod] === undefined) continue
            sets.push('imp_' + cod + ' = {:v' + cod + '}')
            params['v' + cod] = mapa[cod]
          }
          if (!sets.length) continue
          tx.db()
            .newQuery(
              'UPDATE netsales SET ' +
                sets.join(', ') +
                ' WHERE chave_documento = {:ch} AND numero_linha = {:li}',
            )
            .bind(params)
            .execute()
          tx.db()
            .newQuery(
              'UPDATE vendas SET ' +
                sets.join(', ') +
                ' WHERE numero_sap = {:ch} AND numero_linha = {:li}',
            )
            .bind(params)
            .execute()
          linhasAtualizadas++
        }
      })
      notas++
    }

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
      linhas_sap: vals.length,
      notas_com_imposto: notas,
      linhas_atualizadas: linhasAtualizadas,
      notas_restantes: rest.length ? parseInt(rest[0].c, 10) || 0 : 0,
    })
  } catch (err) {
    try {
      slDel("/SQLQueries('NSV_BFP1')", 15)
      sl('POST', '/Logout', null, 15)
    } catch (_) {}
    return e.json(500, {
      success: false,
      etapa: 'excecao',
      erro: String(err && err.message ? err.message : err).slice(0, 400),
    })
  }
})
