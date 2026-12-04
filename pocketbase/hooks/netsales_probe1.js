// POST /backend/v1/netsales/probe1 — UM teste, devolve o erro exato do Service Layer.
// Temporario, so para descobrir a construcao aceita. Remover depois.
routerAdd('GET', '/backend/v1/netsales/probe1', (e) => {
  if (!e.auth) {
    throw new ApiError(401, 'Autenticação obrigatória.')
  }
  const role = String(e.auth.get('role') || '')
  if (role !== 'admin' && role !== 'servico') {
    throw new ApiError(403, 'Somente administradores.')
  }

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  let sid = ''
  try {
    const login = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 60,
    })
    if (login.statusCode !== 200) {
      return e.json(502, {
        etapa: 'login',
        status: login.statusCode,
        raw: String(login.raw || '').slice(0, 200),
      })
    }
    sid = String(login.json.SessionId)
  } catch (err) {
    return e.json(502, { etapa: 'login', error: String(err.message || err) })
  }

  const CODIGO = 'NSV_PR1'
  const chamar = (method, path, body) => {
    const opts = {
      url: SAP_URL + path,
      method: method,
      headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
      timeout: 90,
    }
    if (body !== undefined && body !== null) opts.body = JSON.stringify(body)
    const res = $http.send(opts)
    let j = null
    try {
      j = res.json
    } catch (_) {}
    let msg = String(res.raw || '')
    try {
      if (j && j.error && j.error.message && j.error.message.value) msg = j.error.message.value
    } catch (_) {}
    return { status: res.statusCode, msg: String(msg).slice(0, 500), json: j }
  }

  // SQL baseado na consulta oficial NSV2 do ERP: LEFT JOIN + GROUP BY (sem subquery)
  const sql =
    'SELECT TOP 19 ' +
    'T0."DocNum" AS "DocNum", T0."DocEntry" AS "DocEntry", T0L."LineNum" AS "LineNum", ' +
    'T0."DocDate" AS "DocDate", T0."CardCode" AS "CardCode", T0."CardName" AS "CardName", ' +
    'T0L."ItemCode" AS "ItemCode", T2B."ItmsGrpNam" AS "ItmsGrpNam", ' +
    'T0L."Quantity" AS "Quantity", T0L."OpenQty" AS "OpenQty", T0L."Price" AS "Price", ' +
    'T0L."LineTotal" AS "LineTotal", T0L."StockValue" AS "StockValue", ' +
    'T0L."VatSum" AS "VatSum", T0L."DistribSum" AS "DistribSum", T0L."StckDstSum" AS "StckDstSum", ' +
    'T0."Serial" AS "Serial", T0."U_RSD_VENDEDORREVENDA" AS "Revenda", T70."SlpName" AS "SlpName", ' +
    'T90."Name" AS "Municipio", T80."StateS" AS "Estado", ' +
    'T0L."Usage" AS "Usage", T0L."CFOPCode" AS "CFOPCode", SUM(T4."TaxSum") AS "Impostos" ' +
    'FROM "INV1" T0L ' +
    'INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
    'INNER JOIN "OITM" T2 ON T2."ItemCode" = T0L."ItemCode" ' +
    'INNER JOIN "OITB" T2B ON T2B."ItmsGrpCod" = T2."ItmsGrpCod" ' +
    'INNER JOIN "OCRD" T7 ON T7."CardCode" = T0."CardCode" ' +
    'LEFT JOIN "INV12" T80 ON T80."DocEntry" = T0."DocEntry" ' +
    'LEFT JOIN "OSLP" T70 ON T70."SlpCode" = T0."SlpCode" ' +
    'LEFT JOIN "OCNT" T90 ON T90."AbsId" = T80."CountyS" ' +
    'LEFT JOIN "INV4" T4 ON T4."DocEntry" = T0L."DocEntry" AND T4."LineNum" = T0L."LineNum" ' +
    'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte ' +
    'AND T0."CANCELED" = \'N\' AND T0."isIns" != \'Y\' AND T0."Model" IN (39, 46) ' +
    'AND T0L."LineStatus" = \'O\' AND T0L."OpenQty" > 0 AND T0L."Usage" != 13 ' +
    'AND (T0."DocEntry" > :pdoc OR (T0."DocEntry" = :pdoc AND T0L."LineNum" > :plin)) ' +
    'GROUP BY T0."DocNum", T0."DocEntry", T0L."LineNum", T0."DocDate", T0."CardCode", ' +
    'T0."CardName", T0L."ItemCode", T2B."ItmsGrpNam", T0L."Quantity", T0L."OpenQty", ' +
    'T0L."Price", T0L."LineTotal", T0L."StockValue", T0L."VatSum", T0L."DistribSum", ' +
    'T0L."StckDstSum", T0."Serial", T0."U_RSD_VENDEDORREVENDA", T70."SlpName", ' +
    'T90."Name", T80."StateS", T0L."Usage", T0L."CFOPCode" ' +
    'ORDER BY T0."DocEntry", T0L."LineNum"'

  const r = { sql_chars: sql.length }

  // 1) apaga o codigo de teste se existir
  r.delete = chamar('DELETE', "/SQLQueries('" + CODIGO + "')").status

  // 2) cria
  const c = chamar('POST', '/SQLQueries', {
    SqlCode: CODIGO,
    SqlName: 'Probe 1',
    SqlText: sql,
  })
  r.criar_status = c.status
  r.criar_msg = c.msg

  // 3) se criou, executa uma pagina
  if (c.status === 201 || c.status === 200 || c.status === 204) {
    const lst = chamar('POST', "/SQLQueries('" + CODIGO + "')/List", {
      ParamList: "dts='2026-12-01'&dte='2026-12-31'&pdoc=-1&plin=-1",
    })
    r.listar_status = lst.status
    r.listar_msg = lst.msg
    r.linhas = lst.json && lst.json.value ? lst.json.value.length : 0
    r.primeira = lst.json && lst.json.value && lst.json.value.length ? lst.json.value[0] : null
    chamar('DELETE', "/SQLQueries('" + CODIGO + "')")
  }

  chamar('POST', '/Logout', null)
  return e.json(200, r)
})
