// GET /backend/v1/monitor/ac_sintaxe — descobre a sintaxe de $filter que o
// Service Layer aceita para ApprovalRequests.Status, e mede o sinal de falha.
//
// O QUE QUERO PROVAR: um ApprovalRequest aprovado cujo ObjectEntry (documento
// gerado) esta vazio/0 = o AutoCommit nao converteu o esboco em pedido.
// Isso transforma o monitor em medicao de FATO, nao de sintoma.
//
// Sintaxe de enum no SL varia: as vezes com aspas, as vezes sem.
// SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/monitor/ac_sintaxe', (e) => {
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
      let err = ''
      if (st >= 400) {
        if (j && j.error && j.error.message) err = String(j.error.message.value || '')
        else err = String(r.raw || '').slice(0, 160)
      }
      return { status: st, json: j, err: err }
    } catch (ex) {
      return { status: -1, json: null, err: String(ex.message || ex) }
    }
  }

  const out = { variantes: {} }

  // ── Variantes de sintaxe do filtro ──
  const variantes = [
    { nome: 'aspas', q: "/ApprovalRequests?$top=3&$filter=Status eq 'arsApproved'" },
    { nome: 'sem_aspas', q: '/ApprovalRequests?$top=3&$filter=Status eq arsApproved' },
    { nome: 'sem_filter', q: '/ApprovalRequests?$top=3' },
    { nome: 'skip_only', q: '/ApprovalRequests?$top=3&$skip=0' },
    { nome: 'count', q: '/ApprovalRequests/$count' },
  ]
  for (let i = 0; i < variantes.length; i++) {
    const v = variantes[i]
    const r = g(v.q, 40)
    const o = { http: r.status, err: r.err }
    if (r.status === 200 && r.json && r.json.value) {
      o.itens = r.json.value.length
      o.status_dos_itens = r.json.value.map((x) => x.Status)
    }
    if (r.status === 200 && typeof r.json === 'number') o.count = r.json
    out.variantes[v.nome] = o
  }

  // ── Varredura sem filtro: pagina e conta por status, e acha aprovados sem doc ──
  const stats = {}
  const semDoc = []
  let lidos = 0
  let skip = 0
  let paginas = 0
  let continuar = true
  while (continuar && paginas < 12) {
    const r = g('/ApprovalRequests?$top=20&$skip=' + skip + '&$orderby=Code desc', 50)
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
      const oe = v.ObjectEntry
      const vazio = oe === 0 || oe === null || oe === undefined || String(oe) === ''
      if (st === 'arsApproved' && vazio && semDoc.length < 15) {
        semDoc.push({
          Code: v.Code,
          ObjectType: v.ObjectType,
          DraftEntry: v.DraftEntry,
          ObjectEntry: oe,
          CreationDate: v.CreationDate,
          CreationTime: v.CreationTime,
          IsDraft: v.IsDraft,
        })
      }
      if (st === 'arsApproved' && vazio) out._nSemDoc = (out._nSemDoc || 0) + 1
    }
    if (vals.length < 20) continuar = false
    skip += 20
  }

  out.varredura = {
    paginas: paginas,
    lidos: lidos,
    por_status: stats,
    aprovados_sem_documento: out._nSemDoc || 0,
    exemplos: semDoc,
  }
  delete out._nSemDoc

  // ── Amostra completa de um ApprovalRequest (todos os campos) ──
  const um = g('/ApprovalRequests?$top=1&$orderby=Code desc', 40)
  if (um.status === 200 && um.json && um.json.value && um.json.value.length) {
    const v = um.json.value[0]
    out.exemplo_campos = Object.keys(v)
    out.exemplo = {
      Code: v.Code,
      Status: v.Status,
      ObjectType: v.ObjectType,
      ObjectEntry: v.ObjectEntry,
      DraftEntry: v.DraftEntry,
      DraftType: v.DraftType,
      IsDraft: v.IsDraft,
      CreationDate: v.CreationDate,
      CreationTime: v.CreationTime,
      CurrentStage: v.CurrentStage,
      ApprovalTemplatesID: v.ApprovalTemplatesID,
    }
  }

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, sintaxe: out })
})
