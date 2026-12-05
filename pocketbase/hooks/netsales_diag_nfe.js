// POST /backend/v1/netsales/diag_nfe  (READ-ONLY)
//
// Desvenda os codigos de imposto de UMA nota. Faz o de-para:
//   1) acha o DocEntry pelo NUMERO da NF (OData /Invoices?$filter=DocNum eq X)
//      — nao depende de a nota estar na base do painel;
//   2) le a INV4 por (LineNum, StaType) no SAP;
//   3) se houver o array "tributos" no body (vindo do XML), compara cada codigo
//      com o valor do XML e devolve qual codigo e qual tributo.
//
// Body: {"numero":"88238", "tributos":[{"desc":"ICMS","valor":777.60}, ...]}
//
// ARMADILHAS ja pagas aqui:
//  - campo chamado `data` no DynamicModel colide: usar `dt`.
routerAdd('POST', '/backend/v1/netsales/diag_nfe', (e) => {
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
  const numero = String(body.numero || '').trim()
  if (!numero) return e.json(400, { success: false, erro: 'informe "numero" da NF' })

  const XML = []
  if (body.tributos && body.tributos.length) {
    for (let i = 0; i < body.tributos.length; i++) {
      XML.push({
        desc: String(body.tributos[i].desc || ''),
        valor: Math.round((parseFloat(body.tributos[i].valor) || 0) * 100) / 100,
      })
    }
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_USER || !SAP_PASS) {
    return e.json(500, { success: false, motivo: 'segredos SAP ausentes' })
  }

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
    // ── login ──
    try {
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
    } catch (err) {
      return e.json(502, { success: false, etapa: 'login', erro: String(err.message || err) })
    }

    // ── 1. DocEntry pelo numero da NF (OData, sem SQL) ──
    let docEntry = 0
    let docDate = ''
    let cardName = ''
    let docTotal = 0
    const urlOd =
      SAP_URL +
      '/Invoices?$select=DocEntry,DocNum,DocDate,CardName,DocTotal&$filter=DocNum eq ' +
      parseInt(numero, 10) +
      '&$top=1'
    try {
      const res = $http.send({
        url: urlOd,
        method: 'GET',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: 40,
      })
      if (res.statusCode === 200) {
        const j = JSON.parse(String(res.raw || '{}'))
        const arr = j.value || []
        if (arr.length) {
          docEntry = parseInt(arr[0].DocEntry, 10) || 0
          docDate = String(arr[0].DocDate || '')
          cardName = String(arr[0].CardName || '')
          docTotal = parseFloat(arr[0].DocTotal) || 0
        }
      }
    } catch (errOd) {
      return e.json(502, {
        success: false,
        etapa: 'buscar_nf',
        erro: String(errOd.message || errOd).slice(0, 200),
      })
    }
    if (!docEntry) {
      try {
        sl('POST', '/Logout', null, 15)
      } catch (_) {}
      return e.json(404, {
        success: false,
        erro: 'NF ' + numero + ' nao encontrada nas faturas do SAP',
      })
    }

    // ── 2. INV4 por (LineNum, StaType) ──
    const COD = 'NSV_DGN_T'
    const SQL =
      'SELECT T4."LineNum" AS "linha", T4."StaType" AS "tipo", SUM(T4."TaxSum") AS "valor" ' +
      'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
      'GROUP BY T4."LineNum", T4."StaType" ORDER BY T4."LineNum", T4."StaType"'

    try {
      slDel("/SQLQueries('" + COD + "')", 20)
    } catch (_) {}
    const c = sl('POST', '/SQLQueries', { SqlCode: COD, SqlName: COD, SqlText: SQL }, 40)
    if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
      try {
        slDel("/SQLQueries('" + COD + "')", 20)
        sl('POST', '/Logout', null, 15)
      } catch (_) {}
      return e.json(502, {
        success: false,
        etapa: 'criar_consulta',
        sap: c.raw.slice(0, 300),
        doc_entry: docEntry,
      })
    }

    // O placeholder :pd aparece 1x -> mandar pd uma vez (armadilha 704).
    const r = sl("/SQLQueries('" + COD + "')/List", { ParamList: "pd='" + docEntry + "'" }, 60)
    try {
      slDel("/SQLQueries('" + COD + "')", 20)
      sl('POST', '/Logout', null, 15)
    } catch (_) {}

    if (r.status !== 200) {
      return e.json(502, {
        success: false,
        etapa: 'listar_inv4',
        http: r.status,
        sap: r.raw.slice(0, 300),
        doc_entry: docEntry,
      })
    }

    let vals = []
    try {
      vals = JSON.parse(r.raw || '{}').value || []
    } catch (_) {
      vals = []
    }

    // ── 3. agrupa por linha e soma por codigo ──
    const porLinha = {}
    const somaPorCodigo = {}
    for (let i = 0; i < vals.length; i++) {
      const ln = parseInt(vals[i].linha, 10) || 0
      const tipo = String(vals[i].tipo || '').trim()
      const valor = Math.round((parseFloat(vals[i].valor) || 0) * 100) / 100
      if (!porLinha[ln]) porLinha[ln] = {}
      porLinha[ln][tipo] = valor
      if (somaPorCodigo[tipo] === undefined) somaPorCodigo[tipo] = 0
      somaPorCodigo[tipo] = Math.round((somaPorCodigo[tipo] + valor) * 100) / 100
    }

    const linhas = []
    const chaves = Object.keys(porLinha)
    chaves.sort(function (a, b) {
      return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0)
    })
    for (let i = 0; i < chaves.length; i++) {
      linhas.push({ linha: parseInt(chaves[i], 10) || 0, tributos: porLinha[chaves[i]] })
    }

    // ── 4. de-para: cada valor do XML contra cada codigo do SAP ──
    const casamentos = []
    if (XML.length) {
      const codigos = Object.keys(somaPorCodigo)
      for (let i = 0; i < XML.length; i++) {
        const alvo = XML[i]
        const achou = []
        for (let k = 0; k < codigos.length; k++) {
          const cod = codigos[k]
          const v = somaPorCodigo[cod]
          // tolerancia de 2 centavos por arredondamento do ERP
          if (Math.abs(v - alvo.valor) <= 0.02) achou.push(cod)
        }
        casamentos.push({ tributo: alvo.desc, valor_xml: alvo.valor, codigos_sap: achou })
      }
    }

    // ── 5. residuo: codigos do SAP que nao casaram com nenhum tributo do XML ──
    const usados = {}
    for (let i = 0; i < casamentos.length; i++) {
      for (let k = 0; k < casamentos[i].codigos_sap.length; k++) {
        usados[casamentos[i].codigos_sap[k]] = true
      }
    }
    const semPar = []
    const todos = Object.keys(somaPorCodigo)
    todos.sort(function (a, b) {
      return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0)
    })
    for (let i = 0; i < todos.length; i++) {
      if (!usados[todos[i]]) semPar.push({ codigo: todos[i], valor: somaPorCodigo[todos[i]] })
    }

    return e.json(200, {
      success: true,
      numero: numero,
      doc_entry: docEntry,
      doc_date: docDate,
      cliente: cardName,
      doc_total: docTotal,
      linhas_inv4: linhas,
      soma_por_codigo: somaPorCodigo,
      casamentos: casamentos,
      codigos_sem_par: semPar,
    })
  } catch (err) {
    // expoe o erro real em vez do 400 generico do PocketBase
    return e.json(500, {
      success: false,
      etapa: 'excecao',
      erro: String(err && err.message ? err.message : err).slice(0, 400),
    })
  }
})
