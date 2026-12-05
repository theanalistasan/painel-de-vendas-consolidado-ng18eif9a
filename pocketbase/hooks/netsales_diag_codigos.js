// POST /backend/v1/netsales/diag_codigos  (READ-ONLY)
//
// Agrega a INV4 por codigo de imposto (StaType) num intervalo de datas, para
// descobrir o CONJUNTO COMPLETO de codigos que existem nas nossas notas.
// O JOIN com OINV e 1:1 por DocEntry (nao infla a soma); o GROUP BY e por
// StaType, entao cada tributo aparece uma vez com a soma do periodo.
//
// Body: {"de":"2026-12-01","ate":"2026-12-31"} (opcional; default = ano atual)
routerAdd('POST', '/backend/v1/netsales/diag_codigos', (e) => {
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
  } catch (_) {
    body = {}
  }

  const anoAtual = new Date().getFullYear()
  const de = String(body.de || anoAtual + '-01-01')
  const ate = String(body.ate || anoAtual + '-12-31')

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
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 60 }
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
      return e.json(502, { success: false, etapa: 'login', http: loginRes.statusCode })
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', erro: String(err.message || err) })
  }

  const COD = 'NSV_DG_C'
  const apagar = () => {
    try {
      sl('DELETE', "/SQLQueries('" + COD + "')", null, 20)
    } catch (_) {}
  }

  // Uma linha por codigo: quantas ocorrencias e quanto soma no periodo.
  const SQL =
    'SELECT T4."StaType" AS "tipo", COUNT(*) AS "ocorrencias", ' +
    'SUM(T4."TaxSum") AS "soma" ' +
    'FROM "INV4" T4 INNER JOIN "OINV" T0 ON T0."DocEntry" = T4."DocEntry" ' +
    'WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
    'AND T0."CANCELED" = \'N\' ' +
    'GROUP BY T4."StaType" ORDER BY T4."StaType"'

  apagar()
  const c = sl('POST', '/SQLQueries', { SqlCode: COD, SqlName: COD, SqlText: SQL }, 40)
  if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
    apagar()
    try {
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
    return e.json(502, {
      success: false,
      etapa: 'consulta',
      http: c.status,
      sap: c.raw.slice(0, 300),
    })
  }

  const param = "de='" + de + "'&ate='" + ate + " 23:59:59'"
  const l = sl('POST', "/SQLQueries('" + COD + "')/List", { ParamList: param }, 90)
  apagar()
  try {
    sl('POST', '/Logout', null, 20)
  } catch (_) {}

  if (l.status !== 200) {
    return e.json(502, {
      success: false,
      etapa: 'listar',
      http: l.status,
      sap: l.raw.slice(0, 300),
    })
  }

  let vals = []
  try {
    vals = JSON.parse(l.raw || '{}').value || []
  } catch (_) {
    vals = []
  }

  // A lista de codigos que o relatorio precisa ter como coluna, ordenada
  // numericamente para ficar estavel.
  const codigos = []
  const detalhe = []
  let somaTotal = 0
  for (let i = 0; i < vals.length; i++) {
    const t = String(vals[i].tipo || '')
    const s = parseFloat(vals[i].soma) || 0
    const occ = parseInt(vals[i].ocorrencias, 10) || 0
    if (!t) continue
    codigos.push(t)
    detalhe.push({
      codigo: t,
      ocorrencias: occ,
      soma: Math.round(s * 100) / 100,
    })
    somaTotal += s
  }
  codigos.sort(function (a, b) {
    return parseInt(a, 10) - parseInt(b, 10)
  })

  return e.json(200, {
    success: true,
    periodo: { de: de, ate: ate },
    total_codigos: codigos.length,
    codigos: codigos,
    detalhe: detalhe,
    soma_geral: Math.round(somaTotal * 100) / 100,
  })
})
