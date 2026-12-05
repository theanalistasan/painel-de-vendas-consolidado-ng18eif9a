// POST /backend/v1/netsales/backfill_impostos
//
// Preenche imp_10..imp_42 em `netsales` e `vendas` a partir da INV4 do SAP.
//
// De-para provado em 05/12/2026 pelo XML da NF 88238:
//   10=ICMS · 16=IPI · 19=PIS · 21=COFINS · 40=CBS · 41=IBS
//
// CHAVE DE CASAMENTO: (DocEntry, ItemCode) — NAO (DocEntry, LineNum).
// Motivo medido: em `netsales` o `numero_linha` das linhas vindas de planilha e
// a OCORRENCIA da linha repetida (vale 1 para todas as linhas da nota), nao o
// LIN1.LineNum do SAP. Casar por LineNum nao atualizava nada no historico.
// Por isso o SQL traz o ItemCode via INV1 e o UPDATE casa por codigo_item.
//
// Contorna o -2035 (consulta orfa presa no SAP) rotacionando 6 codigos.
// NAO toca em valor_liquido: so grava as colunas novas de tributo.
//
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
  const limiteDocs = Math.min(Math.max(parseInt(body.limite, 10) || 60, 1), 150)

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
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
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

    // ── 0. notas do periodo que ainda estao sem tributo, vindas da BASE ──
    const dv = arrayOf(new DynamicModel({ d: '' }))
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT chave_documento AS d FROM netsales ' +
          'WHERE docdate >= {:de} AND docdate <= {:ate} ' +
          'AND (imp_10 IS NULL OR imp_10 = 0) ORDER BY chave_documento ASC LIMIT {:lim}',
      )
      .bind({ de: de, ate: ate + ' 23:59:59', lim: limiteDocs })
      .all(dv)

    const docs = []
    for (let i = 0; i < dv.length; i++) {
      const d = parseInt(dv[i].d, 10) || 0
      if (d > 0) docs.push(d)
    }
    if (!docs.length) {
      return e.json(200, {
        success: true,
        periodo: { de: de, ate: ate },
        notas_processadas: 0,
        notas_ok: 0,
        linhas_atualizadas: 0,
        notas_restantes: 0,
        aviso: 'nada pendente neste periodo',
      })
    }

    // ── 1. login ──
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

    // ── 2. consulta: tributo por (DocEntry, ItemCode) ──
    // O INNER JOIN com INV1 e 1:1 por (DocEntry, LineNum). O GROUP BY por
    // ItemCode soma as linhas do MESMO item na nota — que e o que o relatorio
    // mostra (uma linha por item).
    const tmpSql = function (listaStr) {
      return (
        'SELECT T4."DocEntry" AS "chave", T1."ItemCode" AS "item", ' +
        'T4."StaType" AS "tipo", SUM(T4."TaxSum") AS "valor" FROM "INV4" T4 ' +
        'INNER JOIN "INV1" T1 ON T1."DocEntry" = T4."DocEntry" AND T1."LineNum" = T4."LineNum" ' +
        'WHERE T4."DocEntry" IN (' +
        listaStr +
        ') ' +
        'GROUP BY T4."DocEntry", T1."ItemCode", T4."StaType"'
      )
    }

    // lista literal: o validador do SL nao aceita placeholder que vira lista
    let lista = ''
    for (let i = 0; i < docs.length; i++) {
      if (i) lista += ','
      lista += String(docs[i])
    }
    const SQLF = tmpSql(lista)

    let codUsado = ''
    let sapErro = ''
    for (let ci = 1; ci <= 6 && !codUsado; ci++) {
      const cand = 'NSV_BFK' + ci
      try {
        slDel("/SQLQueries('" + cand + "')", 20)
      } catch (_) {}
      const cr = sl('POST', '/SQLQueries', { SqlCode: cand, SqlName: cand, SqlText: SQLF }, 45)
      if (cr.status === 201 || cr.status === 200 || cr.status === 204) codUsado = cand
      else sapErro = String(cr.raw).slice(0, 200)
    }
    if (!codUsado) {
      try {
        sl('POST', '/Logout', null, 15)
      } catch (_) {}
      return e.json(502, { success: false, etapa: 'criar_consulta', sap: sapErro })
    }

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

    // ── 3. agrupa: chave|item -> { codigo: valor } ──
    const mapa = {}
    for (let i = 0; i < vals.length; i++) {
      const ch = String(vals[i].chave || '')
      const it = String(vals[i].item || '')
      const tp = String(vals[i].tipo || '').trim()
      const vl = parseFloat(vals[i].valor) || 0
      if (!ch || !it || IMP.indexOf(tp) < 0) continue
      const k = ch + '|' + it
      if (!mapa[k]) mapa[k] = {}
      mapa[k][tp] = Math.round(vl * 100) / 100
    }

    // ── 4. grava: UPDATE por (chave, item) — sem numero_linha ──
    let linhasAtualizadas = 0
    const chaves = Object.keys(mapa)
    for (let a = 0; a < chaves.length; a++) {
      const partes = chaves[a].split('|')
      const ch = partes[0]
      const it = partes[1]
      const m = mapa[chaves[a]]
      const sets = []
      const params = { ch: ch, it: it }
      for (let c = 0; c < IMP.length; c++) {
        const cod = IMP[c]
        if (m[cod] === undefined) continue
        sets.push('imp_' + cod + ' = {:v' + cod + '}')
        params['v' + cod] = m[cod]
      }
      if (!sets.length) continue
      try {
        $app.runInTransaction((tx) => {
          tx.db()
            .newQuery(
              'UPDATE netsales SET ' +
                sets.join(', ') +
                ' WHERE chave_documento = {:ch} AND codigo_item = {:it}',
            )
            .bind(params)
            .execute()
          tx.db()
            .newQuery(
              'UPDATE vendas SET ' +
                sets.join(', ') +
                ' WHERE numero_sap = {:ch} AND codigo_item = {:it}',
            )
            .bind(params)
            .execute()
        })
        linhasAtualizadas++
      } catch (txErr) {
        // uma linha que falha nao derruba a nota
      }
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
      notas_processadas: docs.length,
      linhas_sap: vals.length,
      itens_atualizados: linhasAtualizadas,
      notas_restantes: rest.length ? parseInt(rest[0].c, 10) || 0 : 0,
    })
  } catch (err) {
    try {
      slDel("/SQLQueries('NSV_BFK1')", 15)
      sl('POST', '/Logout', null, 15)
    } catch (_) {}
    return e.json(500, {
      success: false,
      etapa: 'excecao',
      erro: String(err && err.message ? err.message : err).slice(0, 400),
    })
  }
})
