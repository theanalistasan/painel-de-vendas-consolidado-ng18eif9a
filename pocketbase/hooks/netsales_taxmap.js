// GET /backend/v1/netsales/taxmap — monta o dicionario staType -> nome.
//
// staType e FK para OSTT (bloqueada, 702). Alternativa: cruzar com OSTA
// (Sales Tax Authorities) e OSTC (Tax Codes), que trazem codigo e descricao,
// e agrupar por staType no INV4 real.
//
// Somente leitura.
routerAdd('GET', '/backend/v1/netsales/taxmap', (e) => {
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

  const q = e.requestInfo().query || {}
  const de = String(q.de || '2026-11-01')
  const ate = String(q.ate || '2026-11-30')

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  let sid = ''
  try {
    const lg = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (lg.statusCode !== 200) return e.json(502, { etapa: 'login', s: lg.statusCode })
    sid = String(lg.json.SessionId)
  } catch (err) {
    return e.json(502, { etapa: 'login', e: String(err.message || err) })
  }

  const hdr = { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid }
  const post = (path, body, to) => {
    try {
      const r = $http.send({
        url: SAP_URL + path,
        method: 'POST',
        headers: hdr,
        body: JSON.stringify(body),
        timeout: to || 55,
      })
      return { status: Number(r.statusCode) || 0, raw: String(r.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }
  const del = (path) => {
    try {
      $http.send({ url: SAP_URL + path, method: 'DELETE', headers: hdr, timeout: 20 })
    } catch (_) {}
  }

  const stamp = String(Date.now()).slice(-8)
  const out = { de: de, ate: ate }

  const rodar = (codigo, sql, params) => {
    const c = post('/SQLQueries', { SqlCode: codigo, SqlName: codigo, SqlText: sql }, 55)
    if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
      return { criar: c.status, msg: c.raw.slice(0, 200), linhas: [] }
    }
    const l = post("/SQLQueries('" + codigo + "')/List", { ParamList: params || '' }, 60)
    del("/SQLQueries('" + codigo + "')")
    if (l.status !== 200)
      return { criar: 200, listar: l.status, msg: l.raw.slice(0, 150), linhas: [] }
    try {
      return { criar: 200, listar: 200, linhas: JSON.parse(l.raw).value || [] }
    } catch (_) {
      return { criar: 200, listar: 200, linhas: [] }
    }
  }

  // A) staType x StaCode (authority) x StcCode (tax code), com valores reais
  out.cruzamento = rodar(
    'TXA' + stamp,
    'SELECT TOP 60 T4."staType" AS "sta_type", T4."StaCode" AS "authority", ' +
      'T4."StcCode" AS "tax_code", T4."TaxRate" AS "rate", ' +
      'COUNT(*) AS "linhas", SUM(T4."TaxSum") AS "valor" FROM "INV4" T4 ' +
      'INNER JOIN "OINV" T0 ON T0."DocEntry" = T4."DocEntry" ' +
      'WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
      'GROUP BY T4."staType", T4."StaCode", T4."StcCode", T4."TaxRate" ' +
      'ORDER BY T4."staType", SUM(T4."TaxSum")',
    "de='" + de + "'&ate='" + ate + "'",
  )

  // B) OSTA: nome da autoridade fiscal
  out.osta = rodar(
    'TXB' + stamp,
    'SELECT TOP 100 T0."Code" AS "codigo", T0."Name" AS "nome" FROM "OSTA" T0 ORDER BY T0."Code"',
    '',
  )

  // C) OSTC: nome do codigo de imposto
  out.ostc = rodar(
    'TXC' + stamp,
    'SELECT TOP 100 T0."Code" AS "codigo", T0."Name" AS "nome" FROM "OSTC" T0 ORDER BY T0."Code"',
    '',
  )

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, resultado: out })
})
