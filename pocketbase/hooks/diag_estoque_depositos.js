// POST /backend/v1/diag/estoque-depositos
//
// DIAGNOSTICO READ-ONLY (08/12/2026). NAO grava nada, NAO toca estoque_sap.
// Existe para responder duas perguntas do gerente comercial antes de eu
// publicar a coleta com 19 depositos:
//
//   1) A SQL com os 19 depositos e aceita pelo Service Layer? Se nao, QUAL
//      pedaco dela ele recusa (o SAP devolve a mensagem truncada, sempre no
//      mesmo ponto, entao preciso testar por partes).
//   2) Os depositos 3000.xx sao ESPELHO dos de mesmo sufixo? A comparacao
//      OnHand(01) x OnHand(3000.01) responde com dado, em vez de suposicao.
//
// Body: {"varrer": false}  -> so a verificacao de sintaxe (rapido)
//       {"varrer": true}   -> alem disso, pagina /Items e traz, por item, o
//                             saldo nos 19 depositos (prova do espelho)
//
// Autorizacao: superusuario, role admin/servico, ou X-Sap-Sync-Key.

routerAdd('POST', '/backend/v1/diag/estoque-depositos', (e) => {
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      const papel = String(e.auth.getString('role') || '').toLowerCase()
      if (papel === 'admin' || papel === 'servico') autorizado = true
    } catch (_) {}
  }
  const chaveServico = $secrets.get('SAP_SYNC_KEY') || ''
  if (!autorizado && chaveServico && e.request.header.get('X-Sap-Sync-Key') === chaveServico) {
    autorizado = true
  }
  if (!autorizado) throw new ApiError(401, 'Acesso restrito.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}
  const VARRER = body.varrer === true

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_USER || !SAP_PASS) {
    return e.json(500, { ok: false, motivo: 'segredos SAP ausentes' })
  }

  let sid = ''
  const sl = (method, path, bodyObj, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 60 }
    if (bodyObj !== undefined && bodyObj !== null) opts.body = JSON.stringify(bodyObj)
    const res = $http.send(opts)
    let json = null
    try {
      json = res.json
    } catch (_) {}
    return { status: Number(res.statusCode) || 0, json: json, raw: String(res.raw || '') }
  }
  const logout = () => {
    try {
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
  }

  // ── Login ──────────────────────────────────────────────────────────────
  try {
    const lg = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (lg.statusCode !== 200) {
      return e.json(502, { ok: false, etapa: 'login', http: lg.statusCode })
    }
    sid = lg.json && lg.json.SessionId ? String(lg.json.SessionId) : ''
  } catch (err) {
    return e.json(502, {
      ok: false,
      etapa: 'login',
      erro: String(err.message || err).slice(0, 160),
    })
  }
  if (!sid) {
    return e.json(502, { ok: false, etapa: 'login', motivo: 'sem SessionId' })
  }

  const out = { ok: true, testes: [], espelho: null, varredura: null }

  // ── PARTE 1: sintaxe da consulta, por variacao ─────────────────────────
  // O SAP recusa com 701 e devolve a mensagem truncada, entao testo por etapas
  // isolando cada diferenca entre a SQL que funciona hoje e a que eu quero.
  const COD = 'DIAG_EST'
  const criar = (sql) => {
    try {
      sl('DELETE', "/SQLQueries('" + COD + "')", null, 25)
    } catch (_) {}
    const r = sl('POST', '/SQLQueries', { SqlCode: COD, SqlName: COD, SqlText: sql }, 40)
    return r
  }
  const apagar = () => {
    try {
      sl('DELETE', "/SQLQueries('" + COD + "')", null, 25)
    } catch (_) {}
  }

  // A base que funciona hoje, para provar que o caminho esta de pe.
  const SQL_HOJE =
    'SELECT TOP 20 T1."ItemCode" AS "codigo_item", T0."WhsCode" AS "deposito", ' +
    'T0."OnHand" AS "quantidade_estoque" FROM "OITM" T1 ' +
    'LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" ' +
    "WHERE T1.\"validFor\" = 'Y' AND T0.\"WhsCode\" IN ('01','20') " +
    'ORDER BY T1."ItemCode", T0."WhsCode"'

  // Variacao A: varios depositos INTEIROS (sem filtro de movimento)
  const SQL_A =
    'SELECT TOP 20 T1."ItemCode" AS "codigo_item", T0."WhsCode" AS "deposito", ' +
    'T0."OnHand" AS "quantidade_estoque" FROM "OITM" T1 ' +
    'LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" ' +
    "WHERE T1.\"validFor\" = 'Y' AND T0.\"WhsCode\" IN ('01','20','30','11','90') " +
    'ORDER BY T1."ItemCode", T0."WhsCode"'

  // Variacao B: inclui os codigos com PONTO (3000.01 etc) — o suspeito
  const SQL_B =
    'SELECT TOP 20 T1."ItemCode" AS "codigo_item", T0."WhsCode" AS "deposito", ' +
    'T0."OnHand" AS "quantidade_estoque" FROM "OITM" T1 ' +
    'LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" ' +
    "WHERE T1.\"validFor\" = 'Y' AND T0.\"WhsCode\" IN ('01','3000.01') " +
    'ORDER BY T1."ItemCode", T0."WhsCode"'

  // Variacao C: o OR + a clausula de movimento, com IFNULL (o SAP B1 aceita)
  const SQL_C =
    'SELECT TOP 20 T1."ItemCode" AS "codigo_item", T0."WhsCode" AS "deposito", ' +
    'T0."OnHand" AS "quantidade_estoque" FROM "OITM" T1 ' +
    'LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" ' +
    "WHERE T1.\"validFor\" = 'Y' AND ( T0.\"WhsCode\" IN ('01','20') " +
    'OR ( T0."WhsCode" IN (\'30\',\'11\') AND ( IFNULL(T0."OnHand",0) <> 0 ) ) ) ' +
    'ORDER BY T1."ItemCode", T0."WhsCode"'

  // Variacao E: a MESMA clausula com COALESCE, para comparar lado a lado.
  // O diagnostico do caso C mostrou o SAP recusando COALESCE na posicao 277.
  const SQL_E =
    'SELECT TOP 20 T1."ItemCode" AS "codigo_item", T0."WhsCode" AS "deposito", ' +
    'T0."OnHand" AS "quantidade_estoque" FROM "OITM" T1 ' +
    'LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" ' +
    "WHERE T1.\"validFor\" = 'Y' AND ( T0.\"WhsCode\" IN ('01','20') " +
    'OR ( T0."WhsCode" IN (\'30\',\'11\') AND ( COALESCE(T0."OnHand",0) <> 0 ) ) ) ' +
    'ORDER BY T1."ItemCode", T0."WhsCode"'
  // Variacao D: a coluna SWW que a consulta de hoje traz e esta nao trouxe
  const SQL_D =
    'SELECT TOP 20 T1."ItemCode" AS "codigo_item", T1."SWW" AS "item_code", ' +
    'T0."WhsCode" AS "deposito" FROM "OITM" T1 ' +
    'LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" ' +
    "WHERE T1.\"validFor\" = 'Y' AND T0.\"WhsCode\" IN ('01','20') " +
    'ORDER BY T1."ItemCode", T0."WhsCode"'

  // `caso` (08/12/2026): 0=hoje, 1=A, 2=B, 3=C, 4=D, ou -1=todos.
  // Cada criacao de consulta salva no SAP leva ~3-5s; testar os 5 em sequencia
  // estourava o corte de 120s do gateway (HTTP 504). Com `caso` o chamador
  // testa UM por vez e a resposta cabe folgada.
  const CASO = body.caso === undefined || body.caso === null ? -1 : Number(body.caso)
  const casos = [
    { nome: 'hoje (2 depositos)', sql: SQL_HOJE },
    { nome: 'A: varios depositos inteiros', sql: SQL_A },
    { nome: 'B: codigo com ponto (3000.01)', sql: SQL_B },
    { nome: 'C: OR + IFNULL (movimento)', sql: SQL_C },
    { nome: 'D: coluna SWW', sql: SQL_D },
    { nome: 'E: OR + COALESCE (movimento)', sql: SQL_E },
  ]
  // Guarda contra indice fora do array: `caso` alto (ex.: 99, usado so para
  // pular os testes de sintaxe e ir direto ao volume) fazia `casos[99].sql`
  // ser undefined e o hook estourava com HTTP 400.
  const idx = Math.min(Math.max(CASO, 0), casos.length - 1)
  const de = CASO >= 0 ? idx : 0
  const ate = CASO >= 0 ? idx : casos.length - 1
  for (let i = de; i <= ate; i++) {
    const r = criar(casos[i].sql)
    const aceito = r.status === 200 || r.status === 201
    out.testes.push({
      caso: casos[i].nome,
      aceito: aceito,
      http: r.status,
      // so a mensagem do SAP, sem a SQL inteira no meio
      sap: aceito
        ? null
        : String(r.raw || '')
            .replace(/\s+/g, ' ')
            .slice(-260),
    })
    if (aceito) {
      // prova que executa, nao so que aceita
      const l = sl('POST', "/SQLQueries('" + COD + "')/List", { ParamList: '' }, 45)
      out.testes[out.testes.length - 1].executou = l.status === 200
      if (l.status === 200) {
        try {
          const v = JSON.parse(l.raw || '{}').value || []
          out.testes[out.testes.length - 1].linhas = v.length
          out.testes[out.testes.length - 1].amostra = v.slice(0, 2)
        } catch (_) {}
      } else {
        out.testes[out.testes.length - 1].erro_execucao = String(l.raw || '').slice(-200)
      }
    }
    apagar()
  }

  // ── PARTE 3: volume exato por deposito (decide se cabe nos 120s) ──────
  // Conta no SAP exatamente o que a coleta traria com a clausula nova. E o
  // numero que decide entre 1 chamada e 2 etapas — sem ele, a estimativa de
  // 8.000-16.000 linhas e chute.
  if (body.volumes === true) {
    const SQL_VOL =
      'SELECT T0."WhsCode" AS "deposito", COUNT(*) AS "linhas" ' +
      'FROM "OITM" T1 LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" ' +
      "WHERE T1.\"validFor\" = 'Y' AND ( T0.\"WhsCode\" IN ('01','20') " +
      "OR ( T0.\"WhsCode\" IN ('02','03','11','12','30','80','90','100','110'," +
      "'3000.01','3000.02','3000.03','3000.11','3000.12','3000.30','3000.80'," +
      "'3000.90','3000.100','3000.110') " +
      ' AND ( IFNULL(T0."OnHand",0) <> 0 OR IFNULL(T0."OnOrder",0) <> 0' +
      ' OR IFNULL(T0."IsCommited",0) <> 0 ) ) ) ' +
      'AND T1."MatGrp" IN (1,2,4,5,30) ' +
      'GROUP BY T0."WhsCode" ORDER BY T0."WhsCode"'
    const COD_V = 'DIAG_EST_VOL'
    try {
      sl('DELETE', "/SQLQueries('" + COD_V + "')", null, 25)
    } catch (_) {}
    const rc = sl('POST', '/SQLQueries', { SqlCode: COD_V, SqlName: COD_V, SqlText: SQL_VOL }, 40)
    if (rc.status === 200 || rc.status === 201) {
      const l = sl('POST', "/SQLQueries('" + COD_V + "')/List", { ParamList: '' }, 60)
      if (l.status === 200) {
        try {
          const v = JSON.parse(l.raw || '{}').value || []
          let soma = 0
          const porDep = []
          for (let i = 0; i < v.length; i++) {
            const n = Number(v[i].linhas || 0)
            soma += n
            porDep.push({ deposito: String(v[i].deposito), linhas: n })
          }
          out.volumes = {
            total_linhas: soma,
            paginas_necessarias: Math.ceil(soma / 20),
            segundos_estimados: Math.round((soma / 20) * 0.38), // 0,38s/pagina medido
            por_deposito: porDep,
          }
        } catch (_) {
          out.volumes = { erro: 'JSON invalido', raw: String(l.raw || '').slice(0, 200) }
        }
      } else {
        out.volumes = {
          erro: 'list falhou',
          http: l.status,
          raw: String(l.raw || '').slice(0, 200),
        }
      }
    } else {
      out.volumes = {
        erro: 'consulta recusada',
        http: rc.status,
        sap: String(rc.raw || '').slice(-250),
      }
    }
    try {
      sl('DELETE', "/SQLQueries('" + COD_V + "')", null, 25)
    } catch (_) {}
  }

  // ── PARTE 2: os 3000.xx sao espelho? ──────────────────────────────────
  // Compara OnHand do deposito fisico com o do espelho, por item. Se a maioria
  // dos itens tiver o MESMO saldo nos dois, e espelho e nao pode ser somado.
  if (VARRER) {
    const pares = [
      ['01', '3000.01'],
      ['02', '3000.02'],
      ['20', '3000.20'],
      ['30', '3000.30'],
    ]
    const comparacao = []
    let totalItens = 0

    // Uma passada em /Items traz a colecao de TODOS os depositos por item.
    let skip = 0
    const PAG = 20
    let guarda = 0
    const iguais = {}
    const diferentes = {}
    for (let p = 0; p < pares.length; p++) {
      iguais[pares[p][1]] = 0
      diferentes[pares[p][1]] = 0
    }

    while (guarda < 30) {
      // 30 paginas x 20 = 600 itens: amostra suficiente para a conclusao
      guarda++
      const r = sl(
        'GET',
        '/Items?$select=ItemCode,ItemWarehouseInfoCollection&$top=' + PAG + '&$skip=' + skip,
        60,
      )
      if (r.status !== 200) break
      let itens = []
      try {
        itens = JSON.parse(r.raw || '{}').value || []
      } catch (_) {
        break
      }
      if (!itens.length) break
      for (let i = 0; i < itens.length; i++) {
        const it = itens[i]
        const col = it.ItemWarehouseInfoCollection || []
        const saldo = {}
        for (let w = 0; w < col.length; w++) {
          saldo[String(col[w].WarehouseCode)] = Number(col[w].InStock || 0)
        }
        totalItens++
        for (let p = 0; p < pares.length; p++) {
          const fis = saldo[pares[p][0]]
          const esp = saldo[pares[p][1]]
          // so conta quando o espelho existe para o item
          if (esp === undefined) continue
          if (Number(fis || 0) === Number(esp || 0)) iguais[pares[p][1]]++
          else diferentes[pares[p][1]]++
        }
      }
      skip += PAG
    }

    for (let p = 0; p < pares.length; p++) {
      const e = iguais[pares[p][1]]
      const d = diferentes[pares[p][1]]
      comparacao.push({
        fisico: pares[p][0],
        espelho: pares[p][1],
        itens_com_espelho: e + d,
        saldo_igual: e,
        saldo_diferente: d,
        conclusao: e + d === 0 ? 'sem dado' : e / (e + d) > 0.9 ? 'ESPELHO' : 'independente',
      })
    }
    out.espelho = { itens_lidos: totalItens, pares: comparacao }
  }

  logout()
  return e.json(200, out)
})
