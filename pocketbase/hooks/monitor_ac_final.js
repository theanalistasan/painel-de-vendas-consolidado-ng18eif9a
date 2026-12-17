// GET /backend/v1/monitor/ac_final — o numero decisivo do monitor.
//
// MEDIDO ate aqui:
//   - ApprovalRequests existe e responde 200
//   - $count = 116.405 registros
//   - $filter=Status eq 'arsApproved' -> 400 (enum nao filtra nesta versao)
//   - $orderby=Code desc -> quebra a pagina (retorna 0)
// Portanto: paginar SEM $orderby e contar por Status em JS.
//
// A TESE DO PAINEL: aprovado com ObjectEntry vazio = AutoCommit nao converteu
// o esboco em documento. Isso e medir o FATO, nao esperar o usuario reclamar.
//
// SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/monitor/ac_final', (e) => {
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
  const maxPag = Math.min(30, Math.max(1, parseInt(q.paginas || '20', 10) || 20))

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
      const r = $http.send({ url: SAP_URL + path, method: 'GET', headers: hdr, timeout: to || 45 })
      const st = Number(r.statusCode) || 0
      let j = null
      try {
        j = JSON.parse(String(r.raw || '{}'))
      } catch (_) {}
      return { status: st, json: j }
    } catch (ex) {
      return { status: -1, json: null }
    }
  }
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
  const del = (p) => {
    try {
      $http.send({ url: SAP_URL + p, method: 'DELETE', headers: hdr, timeout: 20 })
    } catch (_) {}
  }

  const out = {}

  // ── total ──
  const c = g('/ApprovalRequests/$count', 40)
  out.total_approval_requests = typeof c.json === 'number' ? c.json : null

  // ── varredura paginada SEM $orderby ──
  const stats = {}
  const porTipo = {}
  const semDoc = []
  let lidos = 0
  let semDocN = 0
  let skip = 0
  let paginas = 0
  let continuar = true
  while (continuar && paginas < maxPag) {
    const r = g('/ApprovalRequests?$top=20&$skip=' + skip, 50)
    paginas++
    if (r.status !== 200 || !r.json || !r.json.value || !r.json.value.length) {
      continuar = false
      break
    }
    const vals = r.json.value
    lidos += vals.length
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i]
      const st = String(v.Status || '?')
      stats[st] = (stats[st] || 0) + 1
      const tp = String(v.ObjectType || '?')
      porTipo[tp] = (porTipo[tp] || 0) + 1
      const oe = v.ObjectEntry
      const vazio = oe === 0 || oe === null || oe === undefined || String(oe) === ''
      if (st === 'arsApproved' && vazio) {
        semDocN++
        if (semDoc.length < 12) {
          semDoc.push({
            Code: v.Code,
            ObjectType: v.ObjectType,
            DraftEntry: v.DraftEntry,
            ObjectEntry: oe,
            CreationDate: v.CreationDate,
            CreationTime: v.CreationTime,
          })
        }
      }
    }
    if (vals.length < 20) continuar = false
    skip += 20
  }

  out.varredura = {
    paginas: paginas,
    lidos: lidos,
    chegou_ao_fim: !continuar,
    por_status: stats,
    por_object_type: porTipo,
    aprovados_sem_documento: semDocN,
    exemplos: semDoc,
  }

  // ── ODRF: esbocos por tipo e status (a tabela real do esboco) ──
  const stamp = String(Date.now()).slice(-8)
  const rodar = (codigo, sql, params) => {
    const cr = post('/SQLQueries', { SqlCode: codigo, SqlName: codigo, SqlText: sql }, 50)
    if (!(cr.status === 201 || cr.status === 200 || cr.status === 204)) {
      return { criar: cr.status, msg: cr.raw.slice(0, 200), linhas: [] }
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

  out.odrf = rodar(
    'AF1' + stamp,
    'SELECT TOP 20 T0."ObjType" AS "objtype", T0."Status" AS "status", COUNT(*) AS "qtd", ' +
      'MIN(T0."DocDate") AS "mais_antigo", MAX(T0."DocDate") AS "mais_novo" ' +
      'FROM "ODRF" T0 GROUP BY T0."ObjType", T0."Status" ORDER BY COUNT(*) DESC',
    '',
  )

  out.odrf_abertos_antigos = rodar(
    'AF2' + stamp,
    'SELECT TOP 10 T0."DocEntry" AS "doc", T0."ObjType" AS "objtype", T0."DocDate" AS "data", ' +
      'T0."CardCode" AS "cardcode", T0."DocTotal" AS "total" FROM "ODRF" T0 ' +
      'WHERE T0."Status" = :st ORDER BY T0."DocDate" ASC',
    "st='O'",
  )

  // ── baseline: documentos reais recentes (para comparação) ──
  const seteDias = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10)
  out.pedidos_venda_7d = rodar(
    'AF3' + stamp,
    'SELECT COUNT(*) AS "qtd", MIN(T0."DocDate") AS "de", MAX(T0."DocDate") AS "ate" ' +
      'FROM "ORDR" T0 WHERE T0."DocDate" >= :de',
    "de='" + seteDias + "'",
  )
  out.pedidos_compra_7d = rodar(
    'AF4' + stamp,
    'SELECT COUNT(*) AS "qtd", MIN(T0."DocDate") AS "de", MAX(T0."DocDate") AS "ate" ' +
      'FROM "OPOR" T0 WHERE T0."DocDate" >= :de',
    "de='" + seteDias + "'",
  )

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, resultado: out })
})
