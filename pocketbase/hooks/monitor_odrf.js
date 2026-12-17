// GET /backend/v1/monitor/odrf — descobre as colunas do ODRF (esbocos).
//
// O ODRF e a tabela dos esbocos. Preciso saber:
//   - nome certo da coluna de status
//   - quantos esbocos existem por tipo
//   - os mais antigos parados  <-- candidato a "AutoCommit falhou"
//
// A tentativa anterior deu 701 com "Status"; vou testar as variantes.
// SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/monitor/odrf', (e) => {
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

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_URL || !SAP_DB || !SAP_USER || !SAP_PASS) {
    return e.json(500, { success: false, error: 'segredos SAP incompletos' })
  }

  let sid = ''
  try {
    const lg = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (lg.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', status: lg.statusCode })
    }
    sid = String(lg.json.SessionId)
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', error: String(err.message || err) })
  }

  const hdr = { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid }
  const post = (path, body, to) => {
    try {
      const r = $http.send({
        url: SAP_URL + path,
        method: 'POST',
        headers: hdr,
        body: JSON.stringify(body),
        timeout: to || 50,
      })
      return { status: Number(r.statusCode) || 0, raw: String(r.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }
  const del = (p) => {
    try {
      $http.send({ url: SAP_URL + p, method: 'DELETE', headers: hdr, timeout: 20 })
    } catch (_) {}
  }

  const stamp = String(Date.now()).slice(-8)
  const out = { testes: {} }

  const tentar = (nome, sql, params) => {
    const cod = 'OD' + stamp + nome.slice(0, 3)
    const c = post('/SQLQueries', { SqlCode: cod, SqlName: cod, SqlText: sql }, 50)
    if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
      // extrai o codigo do erro (701 = sintaxe, 702 = tabela)
      let codigo = ''
      try {
        const j = JSON.parse(c.raw)
        codigo = j.error && j.error.code ? String(j.error.code) : ''
      } catch (_) {}
      return { criar: c.status, codigo: codigo, msg: c.raw.slice(0, 220) }
    }
    const l = post("/SQLQueries('" + cod + "')/List", { ParamList: params || '' }, 55)
    del("/SQLQueries('" + cod + "')")
    if (l.status !== 200) return { criar: 200, listar: l.status, msg: l.raw.slice(0, 180) }
    let vals = []
    try {
      vals = JSON.parse(l.raw).value || []
    } catch (_) {}
    return { criar: 200, listar: 200, n: vals.length, linhas: vals.slice(0, 15) }
  }

  // 1) colunas simples: quais existem de fato
  out.testes.colunas_basicas = tentar(
    'A',
    'SELECT TOP 3 T0."DocEntry" AS "doc", T0."ObjType" AS "objtype", ' +
      'T0."DocDate" AS "data", T0."CardCode" AS "card", T0."DocTotal" AS "total" ' +
      'FROM "ODRF" T0 ORDER BY T0."DocEntry" DESC',
    '',
  )

  // 2) variantes do campo de status
  const variantes = [
    ['Status', 'SELECT TOP 3 T0."DocEntry" AS "doc", T0."Status" AS "st" FROM "ODRF" T0'],
    ['DocStatus', 'SELECT TOP 3 T0."DocEntry" AS "doc", T0."DocStatus" AS "st" FROM "ODRF" T0'],
    [
      'DocumentStatus',
      'SELECT TOP 3 T0."DocEntry" AS "doc", T0."DocumentStatus" AS "st" FROM "ODRF" T0',
    ],
    [
      'AuthorizationStatus',
      'SELECT TOP 3 T0."DocEntry" AS "doc", T0."AuthorizationStatus" AS "st" FROM "ODRF" T0',
    ],
  ]
  for (let i = 0; i < variantes.length; i++) {
    out.testes['col_' + variantes[i][0]] = tentar('B' + String(i), variantes[i][1], '')
  }

  // 3) se "Status" for valido, agrega por tipo+status
  out.agregado = tentar(
    'C',
    'SELECT TOP 20 T0."ObjType" AS "objtype", T0."Status" AS "status", COUNT(*) AS "qtd", ' +
      'MIN(T0."DocDate") AS "mais_antigo", MAX(T0."DocDate") AS "mais_novo" ' +
      'FROM "ODRF" T0 GROUP BY T0."ObjType", T0."Status" ORDER BY COUNT(*) DESC',
    '',
  )

  // 4) total de esbocos
  out.total = tentar('D', 'SELECT COUNT(*) AS "qtd" FROM "ODRF" T0', '')

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, odrf: out })
})
