// PROBE — descobre empiricamente o que o validador de SQL do Service Layer aceita.
// Roda cada variante contra POST/PATCH /SQLQueries e devolve o resultado de cada uma.
// SOMENTE diagnosticO: nao le dados de negocio, nao grava nada no painel.
// Remover depois da validacao.
routerAdd('GET', '/backend/v1/netsales/probe', (e) => {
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
  const slCall = (method, path, body, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 60 }
    if (body !== undefined && body !== null) opts.body = JSON.stringify(body)
    const res = $http.send(opts)
    let json = null
    try {
      json = res.json
    } catch (pErr) {
      json = null
    }
    return { status: res.statusCode, json: json, raw: String(res.raw || '') }
  }

  try {
    const login = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 60,
    })
    if (login.statusCode !== 200) {
      return e.json(502, { etapa: 'login', status: login.statusCode })
    }
    sid = String(login.json.SessionId)
  } catch (err) {
    return e.json(502, { etapa: 'login', error: String(err.message || err) })
  }

  const CODIGO = 'NSV_PROBE'
  // Extrai a mensagem curta do erro do Service Layer
  const resumo = (r) => {
    if (r.status === 200 || r.status === 201 || r.status === 204) return 'OK'
    let msg = r.raw
    try {
      const j = r.json
      if (j && j.error && j.error.message && j.error.message.value) msg = j.error.message.value
    } catch (_) {}
    return r.status + ': ' + String(msg).slice(0, 180)
  }

  const testar = (nome, sql) => {
    const out = { nome: nome, chars: sql.length, resultado: '' }
    try {
      // apaga a consulta de teste e recria (o codigo e sempre o mesmo)
      slCall('DELETE', "/SQLQueries('" + CODIGO + "')", null, 30)
      const c = slCall(
        'POST',
        '/SQLQueries',
        {
          SqlCode: CODIGO,
          SqlName: 'Probe',
          SqlText: sql,
        },
        60,
      )
      out.resultado = resumo(c)
      if (c.status === 201 || c.status === 200 || c.status === 204) {
        // ja que passou, executa 1 pagina para provar que roda de verdade
        const lst = slCall(
          'POST',
          "/SQLQueries('" + CODIGO + "')/List",
          {
            ParamList: "dts='2026-12-01'&dte='2026-12-31'&pdoc=-1&plin=-1",
          },
          90,
        )
        out.executou = resumo(lst)
        out.linhas = lst.json && lst.json.value ? lst.json.value.length : 0
      }
    } catch (tErr) {
      out.resultado = 'EXCECAO: ' + String(tErr.message || tErr).slice(0, 160)
    }
    return out
  }

  const varia = []

  varia.push(testar('1_tabela_simples', 'SELECT TOP 5 T0."DocEntry" AS "DocEntry" FROM "OINV" T0'))

  varia.push(
    testar(
      '2_com_data',
      'SELECT TOP 5 T0."DocEntry" AS "DocEntry", T0."DocDate" AS "DocDate" FROM "OINV" T0 ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte',
    ),
  )

  varia.push(
    testar(
      '3_join_inv1',
      'SELECT TOP 5 T0."DocEntry" AS "DocEntry", T0L."LineNum" AS "LineNum" FROM "INV1" T0L ' +
        'INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte',
    ),
  )

  varia.push(
    testar(
      '4_join_oitm_oitb',
      'SELECT TOP 5 T0."DocEntry" AS "DocEntry", T2."ItmsGrpCod" AS "ItmsGrpCod", ' +
        'T2B."ItmsGrpNam" AS "ItmsGrpNam" FROM "INV1" T0L ' +
        'INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
        'INNER JOIN "OITM" T2 ON T2."ItemCode" = T0L."ItemCode" ' +
        'INNER JOIN "OITB" T2B ON T2B."ItmsGrpCod" = T2."ItmsGrpCod" ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte',
    ),
  )

  varia.push(
    testar(
      '5_subquery_sum_inv4',
      'SELECT TOP 5 T0L."DocEntry" AS "DocEntry", ' +
        '(SELECT SUM(T4."TaxSum") FROM "INV4" T4 WHERE T4."DocEntry" = T0L."DocEntry") AS "Impostos" ' +
        'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte',
    ),
  )

  varia.push(
    testar(
      '6_subquery_not_in',
      'SELECT TOP 5 T0L."DocEntry" AS "DocEntry", ' +
        '(SELECT SUM(T4."TaxSum") FROM "INV4" T4 WHERE T4."DocEntry" = T0L."DocEntry" ' +
        'AND T4."staType" NOT IN (40,41,42)) AS "Impostos" ' +
        'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte',
    ),
  )

  varia.push(
    testar(
      '7_cfop_in_lista',
      'SELECT TOP 5 T0L."DocEntry" AS "DocEntry", T0L."CFOPCode" AS "CFOPCode" ' +
        'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte AND T0L."CFOPCode" IN (\'5102\',\'6102\')',
    ),
  )

  varia.push(
    testar(
      '8_diferente_de',
      'SELECT TOP 5 T0."DocEntry" AS "DocEntry" FROM "OINV" T0 ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte ' +
        'AND T0."CANCELED" = \'N\' AND T0."isIns" != \'Y\'',
    ),
  )

  varia.push(
    testar(
      '9_keyset_or',
      'SELECT TOP 5 T0."DocEntry" AS "DocEntry", T0L."LineNum" AS "LineNum" ' +
        'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
        'WHERE T0."DocDate" >= :dts AND T0."DocDate" <= :dte ' +
        'AND (T0."DocEntry" > :pdoc OR (T0."DocEntry" = :pdoc AND T0L."LineNum" > :plin))',
    ),
  )

  varia.push(
    testar(
      '10_or_cancelado_c_e_y',
      'SELECT TOP 5 T0."DocEntry" AS "DocEntry" FROM "OINV" T0 ' + 'WHERE T0."CANCELED" <> \'N\'',
    ),
  )

  // limpa a consulta de teste
  slCall('DELETE', "/SQLQueries('" + CODIGO + "')", null, 30)
  slCall('POST', '/Logout', null, 20)

  const passaram = []
  for (let i = 0; i < varia.length; i++) {
    if (varia[i].resultado === 'OK') passaram.push(varia[i].nome)
  }

  return e.json(200, {
    success: true,
    passaram: passaram,
    total_passaram: passaram.length,
    total_testes: varia.length,
    detalhe: varia,
  })
})
