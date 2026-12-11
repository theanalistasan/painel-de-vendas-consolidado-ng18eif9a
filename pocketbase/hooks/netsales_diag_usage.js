// POST /backend/v1/netsales/diag_usage  (SOMENTE LEITURA no SAP)
//
// PERGUNTA DO SILVIO (11/12/2026): "fiz uma pesquisa no NetSales e RacNew e no
// campo Usage nao aparece 36". O print do relatorio mostra a coluna Usage so com
// TEXTOS (VENDA DE MERCADORIA, VENDA CONSUMO, SERVIÇOS PRESTADOS...).
//
// MAS a nossa base tem 2.129 linhas com `usage = '36'` desde 03/11/2026, gravadas
// pelo coletor (netsales_cursor.js), que le `T0L."Usage"` da INV1.
//
// DUAS HIPOTESES, e esta rota decide entre elas:
//   (A) A INV1."Usage" guarda o CODIGO e o relatorio traduz para o nome. Entao o
//       mapa 36 -> VENDA DE MERCADORIA esta certo e o defeito e so nosso (o
//       coletor deveria traduzir igual ao relatorio).
//   (B) A INV1."Usage" NAO vale 36 nessas notas — o 36 veio de outro lugar
//       (coluna deslocada / alias trocado). Entao o mapa esta ERRADO e nao pode
//       ficar publicado: rotularia dado errado como venda.
//
// Body opcional: {"doc": 96660} (DocEntry). Sem body, usa as notas de dezembro
// que estao na nossa base com usage '36'.
routerAdd('POST', '/backend/v1/netsales/diag_usage', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }

  // ── Notas a examinar: as que NA NOSSA base estao marcadas como '36' ──
  const alvo = arrayOf(new DynamicModel({ d: '' }))
  if (body.doc) {
    const d = parseInt(body.doc, 10)
    if (d > 0) {
      // insere manualmente para manter o mesmo formato
      $app
        .db()
        .newQuery('SELECT ' + d + ' AS d')
        .all(alvo)
    }
  } else {
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT chave_documento AS d FROM netsales ' +
          'WHERE TRIM(COALESCE(usage, "")) = "36" ' +
          'AND docdate >= "2026-12-01" ORDER BY chave_documento DESC LIMIT 3',
      )
      .all(alvo)
  }
  const docs = []
  for (let i = 0; i < alvo.length; i++) {
    const d = parseInt(alvo[i].d, 10)
    if (d > 0) docs.push(d)
  }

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
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 60 }
    if (bodyObj !== undefined && bodyObj !== null) opts.body = JSON.stringify(bodyObj)
    try {
      const res = $http.send(opts)
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  try {
    const lg = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (lg.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', http: lg.statusCode })
    }
    sid = lg.json && lg.json.SessionId ? String(lg.json.SessionId) : ''
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', erro: String(err.message || err) })
  }

  const out = { success: true, docs: docs, sonda: {}, notas: [], avisos: [] }

  const criar = (cod, nome, sql) => {
    try {
      sl('DELETE', "/SQLQueries('" + cod + "')", null, 20)
    } catch (_) {}
    return sl('POST', '/SQLQueries', { SqlCode: cod, SqlName: nome, SqlText: sql }, 40)
  }
  const apagar = (cod) => {
    try {
      sl('DELETE', "/SQLQueries('" + cod + "')", null, 20)
    } catch (_) {}
  }
  const criou = (r) => r.status === 201 || r.status === 200 || r.status === 204
  const listar = (cod, param) => {
    const r = sl('POST', "/SQLQueries('" + cod + "')/List", { ParamList: param || '' }, 60)
    if (r.status !== 200) return { ok: false, http: r.status, raw: String(r.raw).slice(0, 300) }
    try {
      return { ok: true, value: JSON.parse(r.raw || '{}').value || [] }
    } catch (_) {
      return { ok: false, http: r.status, motivo: 'JSON invalido' }
    }
  }

  // ─── 1) O QUE A INV1 GUARDA: distribuicao de Usage em dezembro ───
  const COD_D = 'NSV_DG_U1'
  const SQL_D =
    'SELECT T0L."Usage" AS "uso", COUNT(*) AS "linhas" ' +
    'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
    'WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
    'AND T0."CANCELED" = \'N\' ' +
    'GROUP BY T0L."Usage" ORDER BY COUNT(*) DESC'
  const rcD = criar(COD_D, 'Diag Usage Dist', SQL_D)
  if (criou(rcD)) {
    const r = listar(COD_D, "de='2026-12-01'&ate='2026-12-31 23:59:59'")
    out.sonda.distribuicao_dez = r.ok ? r.value : { erro: r }
    apagar(COD_D)
  } else {
    out.sonda.distribuicao_dez = {
      criar_http: rcD.status,
      sap: String(rcD.raw || '').slice(0, 240),
    }
  }

  // ─── 2) As notas da nossa base: qual Usage a INV1 devolve linha a linha ───
  if (docs.length) {
    const COD_N = 'NSV_DG_U2'
    const SQL_N =
      'SELECT TOP 30 T0L."DocEntry" AS "doc", T0L."LineNum" AS "linha", ' +
      'T0L."Usage" AS "uso", T0L."ItemCode" AS "item", T0L."Quantity" AS "qtd" ' +
      'FROM "INV1" T0L WHERE T0L."DocEntry" = :pd ORDER BY T0L."LineNum"'
    const rcN = criar(COD_N, 'Diag Usage Nota', SQL_N)
    if (criou(rcN)) {
      for (let i = 0; i < docs.length; i++) {
        const r = listar(COD_N, "pd='" + String(docs[i]) + "'")
        out.notas.push({
          doc: docs[i],
          ok: r.ok,
          linhas: r.ok ? r.value : null,
          erro: r.ok ? null : r,
        })
      }
      apagar(COD_N)
    } else {
      out.avisos.push(
        'consulta por nota recusada: HTTP ' + rcN.status + ' ' + String(rcN.raw).slice(0, 200),
      )
    }
  }

  // ─── 3) A TABELA DE NOMES: qual tabela traduz o codigo ───
  // Tentativas em ordem. A primeira que responder diz qual e a fonte oficial.
  const tentativas = [
    {
      cod: 'OUSG',
      sql: 'SELECT TOP 60 T0."Code" AS "codigo", T0."Name" AS "nome" FROM "OUSG" T0 ORDER BY T0."Code"',
    },
    { cod: 'OITM', sql: '' },
  ]
  out.sonda.tabela_de_nomes = {}
  const rcG = criar('NSV_DG_U3', 'Diag Usage Nomes', tentativas[0].sql)
  if (criou(rcG)) {
    const r = listar('NSV_DG_U3', '')
    if (r.ok) {
      out.sonda.tabela_de_nomes.OUSG = r.value
    } else {
      out.sonda.tabela_de_nomes.OUSG = { erro: r }
    }
    apagar('NSV_DG_U3')
  } else {
    out.sonda.tabela_de_nomes.OUSG = {
      criar_http: rcG.status,
      sap: String(rcG.raw || '').slice(0, 240),
    }
  }

  // ─── 4) O SQL DO PROPRIO RELATORIO, se estiver acessivel ───
  // O relatorio que o Silvio abre e uma consulta salva no SAP. Se conseguirmos
  // ler o texto dela, vemos de onde vem o NOME que aparece na coluna Usage.
  const lst = sl('GET', '/SQLQueries?$top=200&$select=SqlCode,SqlName', null, 60)
  if (lst.status === 200) {
    let arr = []
    try {
      arr = JSON.parse(lst.raw || '{}').value || []
    } catch (_) {
      arr = []
    }
    const achadas = []
    for (let i = 0; i < arr.length; i++) {
      const nm = String(arr[i].SqlName || '')
      const cd = String(arr[i].SqlCode || '')
      if (/net.?sales/i.test(nm) || /net.?sales/i.test(cd)) achadas.push({ codigo: cd, nome: nm })
    }
    out.consultas_net_sales = achadas.slice(0, 6)
    // Le o texto da primeira que parecer o relatorio v4.
    if (achadas.length) {
      const alvoQ = achadas[0]
      const det = sl('GET', "/SQLQueries('" + alvoQ.codigo + "')", null, 40)
      if (det.status === 200) {
        try {
          const j = JSON.parse(det.raw || '{}')
          out.sql_do_relatorio = {
            codigo: alvoQ.codigo,
            nome: alvoQ.nome,
            texto: String(j.SqlText || '').slice(0, 4000),
          }
        } catch (_) {
          out.sql_do_relatorio = { codigo: alvoQ.codigo, erro: 'JSON invalido' }
        }
      } else {
        out.sql_do_relatorio = {
          codigo: alvoQ.codigo,
          http: det.status,
          raw: String(det.raw).slice(0, 300),
        }
      }
    }
  } else {
    out.avisos.push(
      'listagem de SQLQueries HTTP ' + lst.status + ' ' + String(lst.raw).slice(0, 200),
    )
  }

  try {
    sl('POST', '/Logout', null, 15)
  } catch (_) {}

  return e.json(200, out)
})
