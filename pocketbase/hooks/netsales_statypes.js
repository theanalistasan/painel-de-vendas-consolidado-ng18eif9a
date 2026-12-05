// GET /backend/v1/netsales/statypes — dicionario dos tipos de imposto do INV4.
//
// Responde duas perguntas:
//   1. Quais staType existem e quanto somam (por mes)
//   2. Que nome cada codigo tem (o alias)
//
// Fontes tentadas, em ordem (a primeira que responder ganha):
//   a) OData /TaxTypes          — entidade REST, sem validador de SQL
//   b) SQLQuery em "OSTT"       — tabela de Tax Types do SAP B1
//   c) OData /TaxInvoiceTypes   — variacao
//
// SOMENTE LEITURA: nao grava nada, cria e apaga consulta descartavel.
routerAdd('GET', '/backend/v1/netsales/statypes', (e) => {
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

  const getRaw = (path, to) => {
    try {
      const r = $http.send({ url: SAP_URL + path, method: 'GET', headers: hdr, timeout: to || 40 })
      return { status: Number(r.statusCode) || 0, raw: String(r.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }
  const postRaw = (path, body, to) => {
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
  const delRaw = (path, to) => {
    try {
      const r = $http.send({
        url: SAP_URL + path,
        method: 'DELETE',
        headers: hdr,
        timeout: to || 25,
      })
      return { status: Number(r.statusCode) || 0, raw: String(r.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  const out = { de: de, ate: ate, fontes: {}, nomes: {}, distribuicao: [] }

  // ── (a) OData /TaxTypes ──
  const tt = getRaw('/TaxTypes?$top=100', 40)
  out.fontes.TaxTypes = { status: tt.status }
  if (tt.status === 200) {
    try {
      const j = JSON.parse(tt.raw)
      const vals = j.value || []
      out.fontes.TaxTypes.itens = vals.length
      for (let i = 0; i < vals.length; i++) {
        const v = vals[i]
        // o campo de id muda de nome conforme a entidade; tentamos os comuns
        const codigo = v.Code !== undefined ? v.Code : v.AbsId !== undefined ? v.AbsId : v.Type
        const nome =
          v.Name !== undefined ? v.Name : v.Description !== undefined ? v.Description : ''
        if (codigo !== undefined) out.nomes[String(codigo)] = String(nome)
      }
    } catch (_) {}
  }

  // ── (b) SQLQuery em OSTT ──
  const stamp = String(Date.now()).slice(-8)
  const codTT = 'TT' + stamp
  const sqlTT =
    'SELECT TOP 100 T0."AbsId" AS "codigo", T0."Name" AS "nome" FROM "OSTT" T0 ORDER BY T0."AbsId"'
  const cTT = postRaw('/SQLQueries', { SqlCode: codTT, SqlName: 'TT probe', SqlText: sqlTT }, 50)
  out.fontes.OSTT = { criar: cTT.status }
  if (cTT.status === 201 || cTT.status === 200 || cTT.status === 204) {
    const lst = postRaw("/SQLQueries('" + codTT + "')/List", { ParamList: '' }, 50)
    out.fontes.OSTT.listar = lst.status
    if (lst.status === 200) {
      try {
        const j = JSON.parse(lst.raw)
        const vals = j.value || []
        out.fontes.OSTT.itens = vals.length
        for (let i = 0; i < vals.length; i++) {
          const cod = String(vals[i].codigo)
          if (out.nomes[cod] === undefined || !out.nomes[cod]) {
            out.nomes[cod] = String(vals[i].nome || '')
          }
        }
        out.fontes.OSTT.amostra = vals.slice(0, 5)
      } catch (_) {}
    }
    delRaw("/SQLQueries('" + codTT + "')", 25)
  } else {
    out.fontes.OSTT.msg = cTT.raw.slice(0, 200)
  }

  // ── (c) distribuicao real de staType no INV4 no periodo ──
  const codD = 'TD' + stamp
  const sqlD =
    'SELECT TOP 50 T4."staType" AS "sta_type", COUNT(*) AS "linhas", ' +
    'SUM(T4."TaxSum") AS "valor" FROM "INV4" T4 ' +
    'INNER JOIN "OINV" T0 ON T0."DocEntry" = T4."DocEntry" ' +
    'WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
    'GROUP BY T4."staType" ORDER BY T4."staType"'
  const cD = postRaw('/SQLQueries', { SqlCode: codD, SqlName: 'TD probe', SqlText: sqlD }, 50)
  if (cD.status === 201 || cD.status === 200 || cD.status === 204) {
    const lst = postRaw(
      "/SQLQueries('" + codD + "')/List",
      { ParamList: "de='" + de + "'&ate='" + ate + "'" },
      60,
    )
    if (lst.status === 200) {
      try {
        const j = JSON.parse(lst.raw)
        const vals = j.value || []
        for (let i = 0; i < vals.length; i++) {
          out.distribuicao.push({
            sta_type: parseInt(vals[i].sta_type, 10),
            linhas: parseInt(vals[i].linhas, 10) || 0,
            valor: Math.round((parseFloat(vals[i].valor) || 0) * 100) / 100,
          })
        }
      } catch (_) {}
    } else {
      out.distribuicao_erro = 'listar HTTP ' + lst.status + ' ' + lst.raw.slice(0, 150)
    }
    delRaw("/SQLQueries('" + codD + "')", 25)
  } else {
    out.distribuicao_erro = 'criar HTTP ' + cD.status + ' ' + cD.raw.slice(0, 200)
  }

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, resultado: out })
})
