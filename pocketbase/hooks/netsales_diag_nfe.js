// POST /backend/v1/netsales/diag_nfe  (READ-ONLY)
//
// Abre UMA nota fiscal e devolve os dois lados, para o de-para dos codigos:
//   1) o que esta na base (`netsales`): item, linha, quantidade, mercadoria, impostos
//   2) o que a INV4 do SAP tem por (LineNum, StaType): o valor de cada tributo
//
// Com o XML em maos, o valor de cada StaType casa com ICMS/PIS/COFINS/IPI/IBS/CBS
// e o codigo deixa de ser numero solto.
//
// ARMADILHA: `desc` e palavra reservada no SQLite e derrubava a rota com 400
// (a mensagem generica escondia). Alias tem de ser outro: `descr`.
//
// Body: {"numero":"88238"}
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

  // ── lado 1: a base ──
  const base = arrayOf(
    new DynamicModel({
      chave: '',
      linha: '',
      item: '',
      descr: '',
      qtd: '',
      merc: '',
      vat: '',
      impostos: '',
      liq: '',
      data: '',
    }),
  )
  $app
    .db()
    .newQuery(
      'SELECT chave_documento AS chave, numero_linha AS linha, codigo_item AS item, ' +
        "COALESCE(descrip,'') AS descr, quantidade AS qtd, valor_mercadoria AS merc, " +
        'vat AS vat, impostos AS impostos, valor_liquido AS liq, docdate AS data ' +
        'FROM netsales WHERE numero_documento = {:n} ORDER BY numero_linha ASC',
    )
    .bind({ n: numero })
    .all(base)

  const linhasBase = []
  let doc = 0
  for (let i = 0; i < base.length; i++) {
    const b = base[i]
    const d = parseInt(b.chave, 10) || 0
    if (!doc && d) doc = d
    linhasBase.push({
      linha: parseInt(b.linha, 10) || 0,
      item: String(b.item || ''),
      descricao: String(b.descr || ''),
      quantidade: parseFloat(b.qtd) || 0,
      mercadoria: Math.round((parseFloat(b.merc) || 0) * 100) / 100,
      vat: Math.round((parseFloat(b.vat) || 0) * 100) / 100,
      impostos: Math.round((parseFloat(b.impostos) || 0) * 100) / 100,
      valor_liquido: Math.round((parseFloat(b.liq) || 0) * 100) / 100,
      docdate: String(b.data || ''),
    })
  }

  if (!doc) {
    return e.json(404, {
      success: false,
      erro: 'NF ' + numero + ' nao encontrada em netsales',
      linhas_base: linhasBase,
    })
  }

  // ── lado 2: a INV4 do SAP ──
  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_USER || !SAP_PASS) {
    return e.json(500, { success: false, motivo: 'segredos SAP ausentes', doc: doc })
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

  try {
    const loginRes = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (loginRes.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', http: loginRes.statusCode, doc: doc })
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', erro: String(err.message || err) })
  }

  const COD = 'NSV_DGN_T'
  const SQL =
    'SELECT T4."LineNum" AS "linha", T4."StaType" AS "tipo", SUM(T4."TaxSum") AS "valor" ' +
    'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
    'GROUP BY T4."LineNum", T4."StaType" ORDER BY T4."LineNum", T4."StaType"'

  const slDel = (path, timeout) => {
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (sid) headers.Cookie = 'B1SESSION=' + sid
      const res = $http.send({
        url: SAP_URL + path,
        method: 'DELETE',
        headers: headers,
        timeout: timeout || 25,
      })
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  try {
    slDel("/SQLQueries('" + COD + "')", 20)
  } catch (_) {}
  const c = sl('POST', '/SQLQueries', { SqlCode: COD, SqlName: COD, SqlText: SQL }, 40)
  if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
    try {
      slDel("/SQLQueries('" + COD + "')", 20)
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
    return e.json(502, { success: false, etapa: 'consulta', sap: c.raw.slice(0, 300), doc: doc })
  }

  const r = sl("/SQLQueries('" + COD + "')/List", { ParamList: "pd='" + doc + "'" }, 60)
  try {
    slDel("/SQLQueries('" + COD + "')", 20)
    sl('POST', '/Logout', null, 20)
  } catch (_) {}

  if (r.status !== 200) {
    return e.json(502, {
      success: false,
      etapa: 'listar',
      http: r.status,
      sap: r.raw.slice(0, 300),
    })
  }

  let vals = []
  try {
    vals = JSON.parse(r.raw || '{}').value || []
  } catch (_) {
    vals = []
  }

  // Agrupa por linha do item: { linha: { "10": 1.23, ... } }
  const porLinha = {}
  const somaPorCodigo = {}
  for (let i = 0; i < vals.length; i++) {
    const ln = parseInt(vals[i].linha, 10) || 0
    const tipo = String(vals[i].tipo || '').trim()
    const valor = Math.round((parseFloat(vals[i].valor) || 0) * 100) / 100
    if (!porLinha[ln]) porLinha[ln] = {}
    porLinha[ln][tipo] = valor
    if (!somaPorCodigo[tipo]) somaPorCodigo[tipo] = 0
    somaPorCodigo[tipo] = Math.round((somaPorCodigo[tipo] + valor) * 100) / 100
  }

  const linhasInv4 = []
  const chavesLinha = Object.keys(porLinha)
  chavesLinha.sort(function (a, b) {
    return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0)
  })
  for (let i = 0; i < chavesLinha.length; i++) {
    linhasInv4.push({
      linha: parseInt(chavesLinha[i], 10) || 0,
      tributos: porLinha[chavesLinha[i]],
    })
  }

  return e.json(200, {
    success: true,
    numero: numero,
    doc_entry: doc,
    linhas_base: linhasBase,
    linhas_inv4: linhasInv4,
    soma_por_codigo: somaPorCodigo,
  })
})
