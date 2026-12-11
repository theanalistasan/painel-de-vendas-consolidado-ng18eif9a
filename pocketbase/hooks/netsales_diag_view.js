// POST /backend/v1/netsales/diag_view  (SOMENTE LEITURA no SAP)
//
// CONTEXTO (11/12/2026, 17:34). O Silvio mandou o SQL do RELATORIO NetSales:
//
//   SELECT V.*, SV."Nr. de Serie do Item"
//   FROM "SBO_ROLAND_PRD"."NET_SALES_v4" V
//   LEFT JOIN SERIAIS_VENDA SV ...
//
// O SELECT nao tem NENHUM de-para de codigo: ele faz `V.*` da VIEW
// NET_SALES_v4. Ou seja, a traducao "36 -> nome" acontece DENTRO da view.
//
// Esta rota vai atras de tres coisas:
//   1) A DEFINICAO da view (DDL) — e ali que deve estar o JOIN/CASE que traduz
//      o Usage. E a fonte da verdade que falta.
//   2) Se a view e consultavel pelo Service Layer (com e sem o prefixo do
//      banco) — se for, da para ler o NOME ja traduzido direto dela.
//   3) As colunas da tabela de uso (OUSG) e seu conteudo, para achar o par
//      codigo -> descricao.
//
// Cada tentativa roda isolada: uma falhar nao derruba as outras. Nada e gravado.
routerAdd('POST', '/backend/v1/netsales/diag_view', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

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

  // Executa UMA consulta descartavel. Cria, roda e apaga — nunca deixa lixo no
  // ERP. Devolve o valor quando deu certo, ou o erro cru do SAP.
  let seq = 0
  const roda = (nome, sql, param) => {
    seq++
    const cod = 'NSV_DG_V' + seq
    try {
      sl('DELETE', "/SQLQueries('" + cod + "')", null, 15)
    } catch (_) {}
    const c = sl('POST', '/SQLQueries', { SqlCode: cod, SqlName: nome, SqlText: sql }, 40)
    if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
      try {
        sl('DELETE', "/SQLQueries('" + cod + "')", null, 15)
      } catch (_) {}
      let msg = String(c.raw || '')
      try {
        msg = String(JSON.parse(c.raw).error.message.value || msg)
      } catch (_) {}
      return { ok: false, criar_http: c.status, sap: msg.slice(0, 300) }
    }
    const l = sl('POST', "/SQLQueries('" + cod + "')/List", { ParamList: param || '' }, 70)
    try {
      sl('DELETE', "/SQLQueries('" + cod + "')", null, 15)
    } catch (_) {}
    if (l.status !== 200) {
      let msg = String(l.raw || '')
      try {
        msg = String(JSON.parse(l.raw).error.message.value || msg)
      } catch (_) {}
      return { ok: false, listar_http: l.status, sap: msg.slice(0, 300) }
    }
    try {
      const j = JSON.parse(l.raw || '{}')
      return { ok: true, value: j.value || [] }
    } catch (_) {
      return { ok: false, motivo: 'JSON invalido', raw: String(l.raw || '').slice(0, 300) }
    }
  }

  const out = { success: true, tentativas: {} }

  // ── 1) A DEFINICAO DA VIEW — o alvo principal ──
  // sys.sql_modules e a via direta para o DDL de uma view no SQL Server.
  out.tentativas.definicao_sys = roda(
    'NSV Def View',
    'SELECT TOP 1 T0."definition" AS "ddl" FROM "sys"."sql_modules" T0 ' +
      'WHERE T0."object_id" = OBJECT_ID(:pv)',
    "pv='NET_SALES_v4'",
  )
  // Fallback: OBJECT_DEFINITION (funcao nativa).
  out.tentativas.definicao_func = roda(
    'NSV Def Func',
    'SELECT TOP 1 OBJECT_DEFINITION(OBJECT_ID(:pv)) AS "ddl"',
    "pv='NET_SALES_v4'",
  )
  // Fallback 2: definicao pelo INFORMATION_SCHEMA de views.
  out.tentativas.definicao_isv = roda(
    'NSV Def ISV',
    'SELECT TOP 1 T0."VIEW_DEFINITION" AS "ddl" FROM "INFORMATION_SCHEMA"."VIEWS" T0 ' +
      'WHERE T0."TABLE_NAME" = \'NET_SALES_v4\'',
    '',
  )

  // ── 2) A VIEW E CONSULTAVEL? Se sim, lemos o NOME ja traduzido ──
  // Colunas com espaco/acento conforme o SQL do relatorio que o Silvio mandou.
  out.tentativas.view_usage = roda(
    'NSV View Usage',
    'SELECT TOP 20 V."Usage" AS "uso", V."Chave Documento" AS "chave" ' +
      'FROM "NET_SALES_v4" V ORDER BY V."Chave Documento" DESC',
    '',
  )
  // Mesma coisa com o prefixo do banco (4 partes), como no SQL dele.
  out.tentativas.view_usage_4p = roda(
    'NSV View Usage 4p',
    'SELECT TOP 20 V."Usage" AS "uso", V."Chave Documento" AS "chave" ' +
      'FROM "SBO_ROLAND_PRD"."NET_SALES_v4" V ORDER BY V."Chave Documento" DESC',
    '',
  )

  // ── 3) A TABELA DE USO: colunas e conteudo ──
  // OUSG existe (o erro anterior foi de COLUNA, nao de tabela). Descobrir as
  // colunas pelo catalogo evita chutar nome.
  out.tentativas.ousg_colunas = roda(
    'NSV OUSG Cols',
    'SELECT TOP 40 T0."COLUMN_NAME" AS "col" FROM "INFORMATION_SCHEMA"."COLUMNS" T0 ' +
      'WHERE T0."TABLE_NAME" = \'OUSG\'',
    '',
  )
  // Conteudo por AbsId/Name — os nomes mais provaveis no B1.
  out.tentativas.ousg_conteudo = roda(
    'NSV OUSG Dados',
    'SELECT TOP 60 T0."AbsId" AS "codigo", T0."Name" AS "nome" FROM "OUSG" T0 ORDER BY T0."AbsId"',
    '',
  )
  // Algumas versoes usam "U_UsageCode"/"Descr".
  out.tentativas.ousg_descr = roda(
    'NSV OUSG Descr',
    'SELECT TOP 60 T0."AbsId" AS "codigo", T0."Descr" AS "nome" FROM "OUSG" T0 ORDER BY T0."AbsId"',
    '',
  )

  // ── 4) O item: o campo Usage do cadastro (pode ter o nome do uso) ──
  out.tentativas.oinv_usage = roda(
    'NSV OINV Usage',
    'SELECT TOP 20 T0."DocEntry" AS "doc", T0L."Usage" AS "uso" ' +
      'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
      'WHERE T0."DocEntry" = :pd',
    "pd='96902'",
  )

  try {
    sl('POST', '/Logout', null, 15)
  } catch (_) {}

  return e.json(200, out)
})
