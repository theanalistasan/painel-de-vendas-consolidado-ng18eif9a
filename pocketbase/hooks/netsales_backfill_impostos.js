// POST /backend/v1/netsales/backfill_impostos
//
// Preenche as colunas de imposto POR CODIGO (imp_10 .. imp_42) em `netsales` e
// `vendas` a partir da INV4 do SAP, para um periodo. Serve para:
//   - trazer o historico de um mes ja consolidado (a coleta nova so vale daqui
//     para frente), e
//   - recuperar periodos em que o coletor ainda descartava o tipo do tributo.
//
// NAO toca em valor_liquido: a formula do liquido continua exatamente a mesma
// (exclui 40/41/42). Esta rota so grava as colunas novas.
//
// Body: {"de":"2026-12-01","ate":"2026-12-31","limite":40}
routerAdd('POST', '/backend/v1/netsales/backfill_impostos', (e) => {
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

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }

  const IMP = [
    '10',
    '13',
    '16',
    '19',
    '21',
    '24',
    '25',
    '26',
    '27',
    '28',
    '29',
    '30',
    '39',
    '40',
    '41',
    '42',
  ]

  const anoAtual = new Date().getFullYear()
  const de = String(body.de || anoAtual + '-12-01')
  const ate = String(body.ate || anoAtual + '-12-31')
  const limite = Math.min(Math.max(parseInt(body.limite, 10) || 40, 1), 80)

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
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 45 }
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

  // Consulta PROPRIA (nao mexe na NSV_CT7 do coletor): uma linha por tributo.
  const COD = 'NSV_BF_T'
  const SQL =
    'SELECT T4."LineNum" AS "linha", T4."StaType" AS "tipo", SUM(T4."TaxSum") AS "valor" ' +
    'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
    'GROUP BY T4."LineNum", T4."StaType"'

  // DELETE sem body: o `sl` sempre manda body e o SAP recusa DELETE com corpo
  // (devolve -2035 como se a consulta ja existisse). Mesmo bug ja corrigido no
  // netsales_cursor.js com slDel.
  const slDel = (path, timeout) => {
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (sid) headers.Cookie = 'B1SESSION=' + sid
      const res = $http.send({
        url: SAP_URL + path,
        method: 'DELETE',
        headers: headers,
        timeout: timeout || 25,
      })
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  const apagar = () => {
    try {
      slDel("/SQLQueries('" + COD + "')", 25)
    } catch (_) {}
  }
  apagar()
  const c = sl('POST', '/SQLQueries', { SqlCode: COD, SqlName: COD, SqlText: SQL }, 40)
  if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
    apagar()
    try {
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
    return e.json(502, { success: false, etapa: 'consulta', sap: c.raw.slice(0, 300) })
  }

  // Documentos do periodo que ainda estao sem os codigos preenchidos.
  const dv = arrayOf(new DynamicModel({ d: '' }))
  $app
    .db()
    .newQuery(
      'SELECT DISTINCT chave_documento AS d FROM netsales ' +
        'WHERE docdate >= {:de} AND docdate <= {:ate} ' +
        'AND (imp_10 IS NULL OR imp_10 = 0) ORDER BY chave_documento ASC LIMIT {:lim}',
    )
    .bind({ de: de, ate: ate + ' 23:59:59', lim: limite })
    .all(dv)
  const docs = []
  for (let i = 0; i < dv.length; i++) {
    const d = parseInt(dv[i].d, 10)
    if (d > 0) docs.push(d)
  }

  let notasOk = 0
  let linhasAtualizadas = 0
  let falhas = 0
  const erros = []

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]
    const r = sl(
      "/SQLQueries('" + COD + "')/List",
      { ParamList: "pd='" + String(doc).replace(/'/g, "''") + "'" },
      40,
    )
    if (r.status !== 200) {
      falhas++
      if (erros.length < 3) erros.push('doc ' + doc + ': HTTP ' + r.status)
      continue
    }
    let lns = []
    try {
      lns = JSON.parse(r.raw || '{}').value || []
    } catch (_) {
      lns = []
    }

    // Agrupa por linha do item: { linha: { '10': 1.23, '16': 4.56 } }
    const porLinha = {}
    for (let k = 0; k < lns.length; k++) {
      const ln = parseInt(lns[k].linha, 10) || 0
      const tipo = String(lns[k].tipo || '').trim()
      const valor = parseFloat(lns[k].valor) || 0
      if (IMP.indexOf(tipo) < 0) continue
      if (!porLinha[ln]) porLinha[ln] = {}
      porLinha[ln][tipo] = valor
    }

    const linhas = Object.keys(porLinha)
    try {
      $app.runInTransaction((tx) => {
        for (let a = 0; a < linhas.length; a++) {
          const ln = parseInt(linhas[a], 10) || 0
          const mapa = porLinha[linhas[a]]
          // Monta o SET apenas com os codigos presentes naquela linha.
          const sets = []
          const params = { ch: String(doc), li: ln }
          for (let b = 0; b < IMP.length; b++) {
            const cod = IMP[b]
            if (mapa[cod] === undefined) continue
            sets.push('imp_' + cod + ' = {:v' + cod + '}')
            params['v' + cod] = mapa[cod]
          }
          if (!sets.length) continue
          // `netsales`: chave_documento (texto) + numero_linha (INV1.LineNum).
          tx.db()
            .newQuery(
              'UPDATE netsales SET ' +
                sets.join(', ') +
                ' WHERE chave_documento = {:ch} AND numero_linha = {:li}',
            )
            .bind(params)
            .execute()
          // `vendas`: numero_sap guarda o mesmo DocEntry.
          tx.db()
            .newQuery(
              'UPDATE vendas SET ' +
                sets.join(', ') +
                ' WHERE numero_sap = {:ch} AND numero_linha = {:li}',
            )
            .bind(params)
            .execute()
          linhasAtualizadas++
        }
      })
      notasOk++
    } catch (txErr) {
      falhas++
      if (erros.length < 3) {
        erros.push('doc ' + doc + ': ' + String(txErr.message || txErr).slice(0, 120))
      }
    }
  }

  apagar()
  try {
    sl('POST', '/Logout', null, 20)
  } catch (_) {}

  // Quantos documentos do periodo ainda restam sem codigo.
  const rest = arrayOf(new DynamicModel({ c: '' }))
  $app
    .db()
    .newQuery(
      'SELECT COUNT(DISTINCT chave_documento) AS c FROM netsales ' +
        'WHERE docdate >= {:de} AND docdate <= {:ate} AND (imp_10 IS NULL OR imp_10 = 0)',
    )
    .bind({ de: de, ate: ate + ' 23:59:59' })
    .all(rest)

  return e.json(200, {
    success: true,
    periodo: { de: de, ate: ate },
    documentos_encontrados: docs.length,
    notas_ok: notasOk,
    linhas_atualizadas: linhasAtualizadas,
    falhas: falhas,
    erros: erros,
    documentos_restantes: rest.length ? parseInt(rest[0].c, 10) || 0 : 0,
  })
})
