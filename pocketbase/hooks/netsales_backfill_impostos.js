// POST /backend/v1/netsales/backfill_impostos
//
// Preenche imp_10..imp_42 em `netsales` e `vendas` a partir da INV4 do SAP.
//
// De-para provado em 05/12/2026 pelo XML da NF 88238:
//   10=ICMS · 16=IPI · 19=PIS · 21=COFINS · 40=CBS · 41=IBS
//
// ESTRATEGIA: uma consulta POR NOTA (DocEntry), sem JOIN.
// Medido em 05/12: o INNER JOIN com INV1/OINV faz o Service Layer travar
// (60 notas -> 504 em 120s; 3 notas -> 504). Por nota, sem JOIN, cada chamada
// leva ~3s e devolve os tributos certos.
//
// CHAVE DE CASAMENTO: (chave_documento, numero_linha).
// Funciona para as linhas do coletor Service Layer, onde numero_linha E o
// INV1.LineNum. Para linhas antigas de planilha (numero_linha = ocorrencia)
// o casamento pode nao pegar — por isso a rota informa `sem_casamento`.
//
// Contorna o -2035 (consulta orfa presa no SAP) rotacionando 6 codigos.
// NAO toca em valor_liquido: so grava as colunas novas de tributo.
//
// Body: {"de":"2026-11-01","ate":"2026-11-30","limite":25}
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
  const limiteDocs = Math.min(Math.max(parseInt(body.limite, 10) || 25, 1), 40)
  const t0 = Date.now()
  const LIMITE_MS = 95000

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
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 30 }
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
      timeout: timeout || 20,
    })
    return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
  }

  try {
    if (!SAP_USER || !SAP_PASS) {
      return e.json(500, { success: false, etapa: 'segredos', erro: 'SAP sem credencial' })
    }

    // ── 0. notas pendentes do periodo, da propria base ──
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
        itens_atualizados: 0,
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
      timeout: 40,
    })
    if (loginRes.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', http: loginRes.statusCode })
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''

    // ── 2. consulta: tributo por linha, SEM JOIN ──
    const SQL =
      'SELECT T4."LineNum" AS "linha", T4."StaType" AS "tipo", SUM(T4."TaxSum") AS "valor" ' +
      'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
      'GROUP BY T4."LineNum", T4."StaType"'

    // Cria a consulta uma vez, rotacionando codigo se houver orfao (-2035).
    let codUsado = ''
    let sapErro = ''
    for (let ci = 1; ci <= 6 && !codUsado; ci++) {
      const cand = 'NSV_BFN' + ci
      try {
        slDel("/SQLQueries('" + cand + "')", 18)
      } catch (_) {}
      const cr = sl('POST', '/SQLQueries', { SqlCode: cand, SqlName: cand, SqlText: SQL }, 35)
      if (cr.status === 201 || cr.status === 200 || cr.status === 204) codUsado = cand
      else sapErro = String(cr.raw).slice(0, 200)
    }
    if (!codUsado) {
      try {
        sl('POST', '/Logout', null, 12)
      } catch (_) {}
      return e.json(502, { success: false, etapa: 'criar_consulta', sap: sapErro })
    }

    let itensAtualizados = 0
    let notasOk = 0
    let semCasamento = 0
    const erros = []

    for (let i = 0; i < docs.length; i++) {
      if (Date.now() - t0 > LIMITE_MS) break
      const doc = String(docs[i])

      const rr = sl(
        'POST',
        "/SQLQueries('" + codUsado + "')/List",
        { ParamList: "pd='" + doc + "'" },
        25,
      )
      if (rr.status !== 200) {
        if (erros.length < 3) erros.push('doc ' + doc + ': HTTP ' + rr.status)
        continue
      }

      let lns = []
      try {
        lns = JSON.parse(rr.raw || '{}').value || []
      } catch (_) {
        lns = []
      }

      // Agrupa por linha: { linha: { '10': v, '16': v, ... } }
      const porLinha = {}
      for (let k = 0; k < lns.length; k++) {
        const ln = parseInt(lns[k].linha, 10) || 0
        const tp = String(lns[k].tipo || '').trim()
        const vl = parseFloat(lns[k].valor) || 0
        if (IMP.indexOf(tp) < 0) continue
        if (!porLinha[ln]) porLinha[ln] = {}
        porLinha[ln][tp] = Math.round(vl * 100) / 100
      }

      const linhas = Object.keys(porLinha)
      let gravou = 0
      for (let a = 0; a < linhas.length; a++) {
        const ln = parseInt(linhas[a], 10) || 0
        const m = porLinha[linhas[a]]
        const sets = []
        const params = { ch: doc, li: ln }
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
          })
          gravou++
          itensAtualizados++
        } catch (_) {}
      }
      if (gravou > 0) notasOk++
      else if (linhas.length > 0) semCasamento++
    }

    try {
      slDel("/SQLQueries('" + codUsado + "')", 18)
      sl('POST', '/Logout', null, 12)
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
      notas_processadas: docs.length,
      notas_ok: notasOk,
      itens_atualizados: itensAtualizados,
      sem_casamento: semCasamento,
      erros: erros,
      notas_restantes: rest.length ? parseInt(rest[0].c, 10) || 0 : 0,
      ms: Date.now() - t0,
    })
  } catch (err) {
    try {
      slDel("/SQLQueries('NSV_BFN1')", 15)
      sl('POST', '/Logout', null, 12)
    } catch (_) {}
    return e.json(500, {
      success: false,
      etapa: 'excecao',
      erro: String(err && err.message ? err.message : err).slice(0, 400),
    })
  }
})
