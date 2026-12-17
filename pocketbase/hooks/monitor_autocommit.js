// GET /backend/v1/monitor/autocommit — sonda read-only do AutoCommit.
//
// A pergunta de desenho: da para observar "aprovado mas nao virou documento"?
// Se der, o painel mede o FATO. Se nao der, so da para medir sintoma indireto.
//
// Sonda quatro coisas:
//   1. /ApprovalRequests existe? quais campos? (status aprovado/pendente)
//   2. /Drafts existe? quais campos? (esboco parado)
//   3. /ApprovalTemplates traz algum indicador de auto-commit?
//   4. Esbocos antigos parados (a prova de que o commit falhou)
//
// SOMENTE LEITURA: nenhum POST/PATCH em documento.
routerAdd('GET', '/backend/v1/monitor/autocommit', (e) => {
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

  const g = (path, to) => {
    try {
      const r = $http.send({ url: SAP_URL + path, method: 'GET', headers: hdr, timeout: to || 40 })
      const st = Number(r.statusCode) || 0
      let j = null
      try {
        j = JSON.parse(String(r.raw || '{}'))
      } catch (_) {}
      let msg = ''
      if (st >= 400 && j && j.error && j.error.message) msg = String(j.error.message.value || '')
      return { status: st, json: j, msg: msg }
    } catch (err) {
      return { status: -1, json: null, msg: String(err.message || err) }
    }
  }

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

  const out = {}

  // 1) ApprovalRequests — a entidade que carrega o status de aprovacao
  const ar = g('/ApprovalRequests?$top=5', 45)
  out.approval_requests = { status: ar.status, msg: ar.msg }
  if (ar.status === 200) {
    const vals = (ar.json && ar.json.value) || []
    out.approval_requests.itens = vals.length
    out.approval_requests.campos = vals.length ? Object.keys(vals[0]) : []
    out.approval_requests.amostra = vals.slice(0, 3)
  }

  // 2) Drafts — o esboco
  const dr = g('/Drafts?$top=5&$orderby=DocDate desc', 45)
  out.drafts = { status: dr.status, msg: dr.msg }
  if (dr.status === 200) {
    const vals = (dr.json && dr.json.value) || []
    out.drafts.itens = vals.length
    out.drafts.campos = vals.length ? Object.keys(vals[0]) : []
    // so os campos que interessam, para nao poluir
    out.drafts.amostra = vals.slice(0, 3).map((v) => ({
      DocEntry: v.DocEntry,
      DocNum: v.DocNum,
      ObjType: v.ObjType,
      DocDate: v.DocDate,
      CardCode: v.CardCode,
      DocTotal: v.DocTotal,
      Status: v.Status,
      DocStatus: v.DocStatus,
      AuthorizationStatus: v.AuthorizationStatus,
    }))
  }

  // 3) ApprovalTemplates — configuracao (onde mora o auto-commit)
  const at = g('/ApprovalTemplates?$top=5', 40)
  out.approval_templates = { status: at.status, msg: at.msg }
  if (at.status === 200) {
    const vals = (at.json && at.json.value) || []
    out.approval_templates.itens = vals.length
    out.approval_templates.campos = vals.length ? Object.keys(vals[0]) : []
    out.approval_templates.amostra = vals.slice(0, 3)
  }

  // 4) Esbocos parados: quantos e os mais antigos (SQL direto)
  const stamp = String(Date.now()).slice(-8)

  const rodar = (codigo, sql, params) => {
    const c = post('/SQLQueries', { SqlCode: codigo, SqlName: codigo, SqlText: sql }, 50)
    if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
      return { criar: c.status, msg: c.raw.slice(0, 200), linhas: [] }
    }
    const l = post("/SQLQueries('" + codigo + "')/List", { ParamList: params || '' }, 55)
    del("/SQLQueries('" + codigo + "')")
    if (l.status !== 200)
      return { criar: 200, listar: l.status, msg: l.raw.slice(0, 150), linhas: [] }
    try {
      return { criar: 200, listar: 200, linhas: JSON.parse(l.raw).value || [] }
    } catch (_) {
      return { criar: 200, listar: 200, linhas: [] }
    }
  }

  // Agregado: quantos esbocos por tipo e status
  out.agregado = rodar(
    'AC1' + stamp,
    'SELECT TOP 20 T0."ObjType" AS "tipo", T0."Status" AS "status", ' +
      'COUNT(*) AS "qtd", MIN(T0."DocDate") AS "mais_antigo", MAX(T0."DocDate") AS "mais_novo" ' +
      'FROM "ODRF" T0 GROUP BY T0."ObjType", T0."Status" ORDER BY COUNT(*) DESC',
    '',
  )

  // Os mais antigos ainda abertos (candidatos a "aprovado e nao commitado")
  out.mais_antigos = rodar(
    'AC2' + stamp,
    'SELECT TOP 12 T0."DocEntry" AS "doc", T0."ObjType" AS "tipo", T0."DocDate" AS "data", ' +
      'T0."CardCode" AS "cliente", T0."DocTotal" AS "total", T0."Status" AS "status" ' +
      'FROM "ODRF" T0 WHERE T0."Status" = :st ORDER BY T0."DocDate" ASC',
    "st='O'",
  )

  // Volume recente de documentos reais (para comparar com aprovacoes)
  out.pedidos_venda_14d = rodar(
    'AC3' + stamp,
    'SELECT COUNT(*) AS "qtd", MIN(T0."DocDate") AS "de", MAX(T0."DocDate") AS "ate" ' +
      'FROM "ORDR" T0 WHERE T0."DocDate" >= :de',
    "de='" + new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10) + "'",
  )

  out.pedidos_compra_14d = rodar(
    'AC4' + stamp,
    'SELECT COUNT(*) AS "qtd", MIN(T0."DocDate") AS "de", MAX(T0."DocDate") AS "ate" ' +
      'FROM "OPOR" T0 WHERE T0."DocDate" >= :de',
    "de='" + new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10) + "'",
  )

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, sonda: out })
})
