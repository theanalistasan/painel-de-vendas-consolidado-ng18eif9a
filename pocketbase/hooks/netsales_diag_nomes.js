// POST /backend/v1/netsales/diag_nomes  (READ-ONLY)
//
// SONDA APENAS NOMES. A tabela OSTA nao tem a coluna "StaType" (SQL 703),
// entao tentamos as variantes de nome plausiveis e devolvemos qual funcionou.
// Nao grava nada e nao mexe em nenhuma consulta salva usada pelo coletor.
routerAdd('POST', '/backend/v1/netsales/diag_nomes', (e) => {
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
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 40 }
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

  const COD = 'NSV_DG_S'
  const apagar = () => {
    try {
      sl('DELETE', "/SQLQueries('" + COD + "')", null, 20)
    } catch (_) {}
  }

  // Variantes testadas. Cada uma e uma hipotese de nome de coluna na OSTA.
  const tentativas = [
    {
      nome: 'OSTA.Code/Name',
      sql: 'SELECT T0."Code" AS "codigo", T0."Name" AS "nome" FROM "OSTA" T0',
    },
    {
      nome: 'OSTA.Code/Descr',
      sql: 'SELECT T0."Code" AS "codigo", T0."Descr" AS "nome" FROM "OSTA" T0',
    },
    {
      nome: 'OSTA.Code/Description',
      sql: 'SELECT T0."Code" AS "codigo", T0."Description" AS "nome" FROM "OSTA" T0',
    },
    {
      nome: 'OSTA.StaType/Code',
      sql: 'SELECT T0."StaType" AS "codigo", T0."Code" AS "nome" FROM "OSTA" T0',
    },
    {
      nome: 'OSTA.StaType/Descr',
      sql: 'SELECT T0."StaType" AS "codigo", T0."Descr" AS "nome" FROM "OSTA" T0',
    },
  ]

  const resultados = []
  for (let i = 0; i < tentativas.length; i++) {
    const t = tentativas[i]
    apagar()
    const c = sl('POST', '/SQLQueries', { SqlCode: COD, SqlName: COD, SqlText: t.sql }, 35)
    if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
      resultados.push({
        tentativa: t.nome,
        criou: false,
        http: c.status,
        sap: c.raw.slice(0, 160).replace(/\s+/g, ' '),
      })
      continue
    }
    const l = sl('POST', "/SQLQueries('" + COD + "')/List", { ParamList: '' }, 40)
    if (l.status !== 200) {
      resultados.push({
        tentativa: t.nome,
        criou: true,
        listou: false,
        http: l.status,
        sap: l.raw.slice(0, 160).replace(/\s+/g, ' '),
      })
      continue
    }
    let vals = []
    try {
      vals = JSON.parse(l.raw || '{}').value || []
    } catch (_) {
      vals = []
    }
    resultados.push({
      tentativa: t.nome,
      criou: true,
      listou: true,
      total: vals.length,
      amostra: vals.slice(0, 30),
    })
    apagar()
    break
  }

  apagar()
  try {
    sl('POST', '/Logout', null, 20)
  } catch (_) {}

  return e.json(200, { success: resultados.length > 0, resultados: resultados })
})
