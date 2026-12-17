// GET /backend/v1/monitor/ac_metricas — a métrica que o painel vai usar.
//
// TESE: se o AutoCommit falha, o ApprovalRequest fica Status='arsApproved' mas
// o ObjectEntry (documento resultante) continua 0/vazio. Ou seja, da para medir
// o FATO, nao so o sintoma.
//
// Aqui eu testo essa tese e meço:
//   1. ApprovalRequests por Status (OData)
//   2. arsApproved com ObjectEntry vazio  <-- o sinal de falha
//   3. idade dos aprovados sem documento
//   4. drafts parados por tipo (ODRF)
//   5. volume diario de documentos reais (baseline)
//
// SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/monitor/ac_metricas', (e) => {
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
      const r = $http.send({ url: SAP_URL + path, method: 'GET', headers: hdr, timeout: to || 45 })
      const st = Number(r.statusCode) || 0
      let j = null
      try {
        j = JSON.parse(String(r.raw || '{}'))
      } catch (_) {}
      return { status: st, json: j, raw: String(r.raw || '') }
    } catch (err) {
      return { status: -1, json: null, raw: String(err.message || err) }
    }
  }

  const out = {}

  // ── 1) contagem por status ──
  const status = ['arsPending', 'arsApproved', 'arsRejected', 'arsCancelled', 'arsGenerate']
  out.por_status = {}
  for (let i = 0; i < status.length; i++) {
    // $count nao e confiavel em toda versao; pagino por $top=1 e leio o header
    // via totalCount quando o SL devolve odata.count
    const r = g("/ApprovalRequests?$top=1&$filter=Status eq '" + status[i] + "'", 40)
    let n = null
    if (r.status === 200) {
      if (r.json && typeof r.json['@odata.count'] === 'number') n = r.json['@odata.count']
      else if (r.json && r.json.value) n = r.json.value.length > 0 ? '>=1' : 0
    }
    out.por_status[status[i]] = { status_http: r.status, total: n }
  }

  // ── 2) APROVADOS SEM DOCUMENTO: o sinal de falha ──
  // ObjectEntry = documento gerado. Se o AutoCommit rodou, vem preenchido.
  const abertos = g(
    "/ApprovalRequests?$top=20&$filter=Status eq 'arsApproved'&$orderby=CreationDate asc",
    50,
  )
  out.aprovados_amostra = { status_http: abertos.status }
  if (abertos.status === 200 && abertos.json && abertos.json.value) {
    const vals = abertos.json.value
    const semDoc = []
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i]
      const oe = v.ObjectEntry
      const vazio = oe === 0 || oe === null || oe === undefined || String(oe) === ''
      if (vazio) {
        semDoc.push({
          Code: v.Code,
          ObjectType: v.ObjectType,
          DraftEntry: v.DraftEntry,
          ObjectEntry: oe,
          CreationDate: v.CreationDate,
          CreationTime: v.CreationTime,
          Status: v.Status,
          IsDraft: v.IsDraft,
        })
      }
    }
    out.aprovados_amostra.lidos = vals.length
    out.aprovados_amostra.sem_documento = semDoc.length
    out.aprovados_amostra.exemplos = semDoc.slice(0, 6)
    out.aprovados_amostra.mais_antigo = vals.length
      ? {
          Code: vals[0].Code,
          ObjectEntry: vals[0].ObjectEntry,
          CreationDate: vals[0].CreationDate,
          CreationTime: vals[0].CreationTime,
          Status: vals[0].Status,
        }
      : null
  }

  // ── 3) total real: varre paginas de aprovados e conta sem documento ──
  // Limitado a 200 registros (10 paginas) para caber no gateway.
  let totalAprov = 0
  let totalSemDoc = 0
  let paginasLidas = 0
  let temMais = true
  let skip = 0
  while (temMais && paginasLidas < 10) {
    const r = g(
      '/ApprovalRequests?$top=20&$skip=' +
        skip +
        "&$filter=Status eq 'arsApproved'&$orderby=Code asc",
      50,
    )
    paginasLidas++
    if (r.status !== 200 || !r.json || !r.json.value || !r.json.value.length) {
      temMais = false
      break
    }
    const vals = r.json.value
    totalAprov += vals.length
    for (let i = 0; i < vals.length; i++) {
      const oe = vals[i].ObjectEntry
      if (oe === 0 || oe === null || oe === undefined || String(oe) === '') totalSemDoc++
    }
    skip += 20
    if (vals.length < 20) temMais = false
  }
  out.varredura = {
    paginas: paginasLidas,
    aprovados_lidos: totalAprov,
    aprovados_sem_documento: totalSemDoc,
    tem_mais: temMais,
  }

  // ── 4) drafts (esbocos) por tipo ──
  const dr = g('/Drafts?$top=5', 40)
  out.drafts = { status_http: dr.status }
  if (dr.status === 200 && dr.json && dr.json.value && dr.json.value.length) {
    out.drafts.campos = Object.keys(dr.json.value[0])
  }

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, metricas: out })
})
