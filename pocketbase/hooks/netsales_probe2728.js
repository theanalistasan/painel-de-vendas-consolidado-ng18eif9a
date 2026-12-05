// GET /backend/v1/netsales/probe2728 — identifica os staType 27 e 28.
//
// Os dois são os unicos que ninguem nomeou. Aparecem em 46 linhas cada.
// Aqui eu varro as notas de nov/2026 que TÊM esses tipos e leio o OData da
// linha, olhando JurisdictionCode, TaxRate e os campos customizados U_TX_*,
// que no Brasil carregam o codigo fiscal (CST, cEnq, cclas).
//
// Somente leitura.
routerAdd('GET', '/backend/v1/netsales/probe2728', (e) => {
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
  const alvos = [27, 28]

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
  const get = (path, to) => {
    try {
      const r = $http.send({ url: SAP_URL + path, method: 'GET', headers: hdr, timeout: to || 45 })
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
  const out = { de: de, ate: ate, alvos: alvos }

  // 1) Quais DocEntry tem os tipos 27/28 no periodo
  const cod = 'T27' + stamp
  const sql =
    'SELECT TOP 30 T4."DocEntry" AS "doc", T4."LineNum" AS "linha", ' +
    'T4."staType" AS "statype", T4."StaCode" AS "stacode", T4."StcCode" AS "stccode", ' +
    'T4."TaxRate" AS "rate", T4."TaxSum" AS "valor", T4."BaseSum" AS "base" ' +
    'FROM "INV4" T4 INNER JOIN "OINV" T0 ON T0."DocEntry" = T4."DocEntry" ' +
    'WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
    'AND T4."staType" IN (27, 28) ' +
    'ORDER BY T4."DocEntry", T4."LineNum"'
  const c = post('/SQLQueries', { SqlCode: cod, SqlName: cod, SqlText: sql }, 55)
  if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
    out.consulta = { criar: c.status, msg: c.raw.slice(0, 300) }
    try {
      $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
    } catch (_) {}
    return e.json(200, { success: true, resultado: out })
  }
  const l = post(
    "/SQLQueries('" + cod + "')/List",
    { ParamList: "de='" + de + "'&ate='" + ate + "'" },
    60,
  )
  del("/SQLQueries('" + cod + "')")
  let linhas = []
  if (l.status === 200) {
    try {
      linhas = JSON.parse(l.raw).value || []
    } catch (_) {}
  }
  out.consulta = { criar: 200, listar: l.status, linhas: linhas.length }
  out.inv4 = linhas.slice(0, 12)

  // 2) Ler o OData de uma nota que tem cada tipo, e filtrar a jurisdição alvo
  out.detalhe = {}
  const vistos = {}
  for (let i = 0; i < linhas.length; i++) {
    const st = parseInt(linhas[i].statype, 10)
    if (vistos[st]) continue
    vistos[st] = 1
    const doc = parseInt(linhas[i].doc, 10)
    const r = get('/Invoices(' + doc + ')', 60)
    if (r.status !== 200) {
      out.detalhe['tipo_' + st] = { status: r.status, doc: doc }
      continue
    }
    try {
      const j = JSON.parse(r.raw)
      const dls = j.DocumentLines || []
      const achados = []
      for (let d = 0; d < dls.length; d++) {
        const jt = dls[d].LineTaxJurisdictions || []
        for (let k = 0; k < jt.length; k++) {
          if (parseInt(jt[k].JurisdictionType, 10) !== st) continue
          achados.push({
            linha: dls[d].LineNum,
            item: dls[d].ItemCode,
            JurisdictionCode: jt[k].JurisdictionCode,
            TaxRate: jt[k].TaxRate,
            TaxAmount: jt[k].TaxAmount,
            BaseSum: jt[k].BaseSum,
            Exempt: jt[k].Exempt,
            U_TX_cEnq: jt[k].U_TX_cEnq,
            U_TX_cclas: jt[k].U_TX_cclas,
            U_Base: jt[k].U_Base,
            U_Outros: jt[k].U_Outros,
            U_TX_TaxSum: jt[k].U_TX_TaxSum,
          })
        }
      }
      out.detalhe['tipo_' + st] = {
        status: 200,
        doc: doc,
        ocorrencias: achados.length,
        amostra: achados.slice(0, 4),
      }
    } catch (err) {
      out.detalhe['tipo_' + st] = {
        status: 200,
        erro_parse: String(err.message || err).slice(0, 100),
      }
    }
    if (Object.keys(vistos).length >= alvos.length) break
  }

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, resultado: out })
})
