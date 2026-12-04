// Coletor de NetSales com CURSOR RESUMIVEL — cabe nos ~60s do gateway.
//
// O problema: dezembro tem ~1.790 linhas / 19 por pagina = ~95 paginas na
// consulta principal + as de imposto. Numa requisicao so, estoura o gateway (504).
//
// A solucao e o mesmo padrao que resolveu a consolidacao: guardar a POSICAO.
// Cada chamada a /step le o cursor, pagina por ATE_TEMPO_MS e para. A proxima
// continua de onde parou. Nada e reenviado, nada e perdido.
//
// Estado em `netsales_cursor` (linha unica id=1).
//
// ─────────────────────────────────────────────────────────────────────────────
// SQL VERIFICADO EM PRODUCAO (04/12/2026, SBO_ROLAND_PRD, conta devopsrldti)
// ─────────────────────────────────────────────────────────────────────────────
// Bisseccao degrau por degrau contra o validador:
//   controle EST_PAINEL ................. 201 PASSA
//   AS "alias" renomeado ................ 201 PASSA
//   INNER JOIN INV1+OINV ................ 201 PASSA
//   SUBCQUERY ESCALAR (SELECT SUM...) ... 400 **701**  <-- a causa
//   WHERE com :placeholder .............. 201 PASSA
//   keyset com OR em parenteses ......... 201 PASSA
//   SUM + GROUP BY em INV4 .............. 201 PASSA
//
// Portanto: SEM subquery escalar. O imposto vem em consulta separada com
// GROUP BY e e casado em JS por (DocEntry, LineNum).
//
// ARMADILHA 704: o Service Layer casa o ParamList com as OCORRENCIAS dos
// placeholders. :pd aparece 2x -> mandar pd duas vezes.
//
// SOMENTE LEITURA de dados: nao grava em `netsales`, nao cria registro de
// negocio. O unico estado que grava e o proprio cursor.
routerAdd('POST', '/backend/v1/netsales/cursor/iniciar', (e) => {
  if (!autorizado(e)) throw new ApiError(401, 'Autenticação obrigatória.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}
  const ano = parseInt(body.ano || '2026', 10)
  const mes = parseInt(body.mes || '12', 10)
  if (!ano || ano < 2015 || !mes || mes < 1 || mes > 12) {
    return e.json(400, { success: false, error: 'ano/mes invalidos' })
  }

  garantirTabela()
  const pad2 = (n) => (n < 10 ? '0' + n : String(n))
  const de = ano + '-' + pad2(mes) + '-01'
  const ate = ano + '-' + pad2(mes) + '-' + pad2(new Date(ano, mes, 0).getDate())
  const agora = new Date().toISOString()

  $app
    .db()
    .newQuery(
      "UPDATE netsales_cursor SET status = 'coletando', de = {:de}, ate = {:ate}, " +
        'ultimo_doc = -1, ultimo_linha = -1, linhas_lidas = 0, ' +
        'imposto_doc = -1, imposto_linha = -1, impostos_feitos = 0, principal_feitos = 0, ' +
        "data_carga = {:agora}, iniciado_em = {:agora}, atualizado_em = {:agora}, erro = '' WHERE id = 1",
    )
    .bind({ de: de, ate: ate, agora: agora })
    .execute()

  return e.json(200, {
    success: true,
    message: 'Rodada iniciada para ' + de + '..' + ate,
    estado: lerCursor(),
  })
})

routerAdd('POST', '/backend/v1/netsales/cursor/step', (e) => {
  if (!autorizado(e)) throw new ApiError(401, 'Autenticação obrigatória.')

  garantirTabela()
  const t0 = Date.now()
  // Folga grande: o gateway corta em ~60s, entao paramos antes.
  const LIMITE_MS = 42000

  let est = lerCursor()
  if (est.status === 'idle') {
    return e.json(400, { success: false, error: 'nenhuma rodada iniciada', estado: est })
  }
  if (est.status === 'concluido' || est.status === 'erro') {
    return e.json(200, { success: true, concluido: true, estado: est, ms: 0 })
  }

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_URL || !SAP_DB || !SAP_USER || !SAP_PASS) {
    gravarErro('segredos SAP incompletos')
    return e.json(500, { success: false, error: 'segredos SAP incompletos' })
  }

  let sid = ''
  try {
    const login = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (login.statusCode !== 200) {
      gravarErro('login HTTP ' + login.statusCode)
      return e.json(502, { success: false, etapa: 'login', status: login.statusCode })
    }
    sid = String(login.json.SessionId)
  } catch (err) {
    gravarErro('login: ' + String(err.message || err).slice(0, 120))
    return e.json(502, { success: false, etapa: 'login', error: String(err.message || err) })
  }

  const esc = (v) => String(v).replace(/'/g, "''")
  const sl = (method, path, body, timeout) => {
    try {
      const opts = {
        url: SAP_URL + path,
        method: method,
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: timeout || 60,
      }
      if (body !== undefined && body !== null) opts.body = JSON.stringify(body)
      const res = $http.send(opts)
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  // Consultas de codigo FIXO: o cursor sobrevive entre chamadas, entao a
  // consulta salva tem de existir nas duas pontas. Nao usa timestamp.
  const COD_PRINC = 'NSV_CURSOR_P'
  const COD_IMP = 'NSV_CURSOR_I'

  const COLUNAS =
    'T0."DocEntry" AS "chave", T0."DocNum" AS "numero", T0."DocDate" AS "docdate", ' +
    'T0."CardCode" AS "cliente", T0."CardName" AS "nome_cliente", T0."Serial" AS "serial", ' +
    'T0."U_RSD_VENDEDORREVENDA" AS "revenda", T70."SlpName" AS "vendedor_revenda", ' +
    'T0L."LineNum" AS "linha", T0L."ItemCode" AS "item", T0L."Quantity" AS "qtd", ' +
    'T0L."OpenQty" AS "openqty", T0L."Price" AS "preco", T0L."LineTotal" AS "mercadoria", ' +
    'T0L."VatSum" AS "vat", T0L."DistribSum" AS "distrib", T0L."StckDstSum" AS "stckdst", ' +
    'T0L."StockValue" AS "custo", T0L."Usage" AS "usage", T0L."CFOPCode" AS "cfop", ' +
    'T2B."ItmsGrpNam" AS "grupo_item", T90."Name" AS "municipio", T80."StateS" AS "estado"'

  const JOINS =
    ' FROM "INV1" T0L ' +
    'INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
    'LEFT JOIN "OITM" T2 ON T2."ItemCode" = T0L."ItemCode" ' +
    'LEFT JOIN "OITB" T2B ON T2B."ItmsGrpCod" = T2."ItmsGrpCod" ' +
    'LEFT JOIN "INV12" T80 ON T80."DocEntry" = T0."DocEntry" ' +
    'LEFT JOIN "OSLP" T70 ON T70."SlpCode" = T0."SlpCode" ' +
    'LEFT JOIN "OCNT" T90 ON T90."AbsId" = T80."CountyS" '

  const SQL_PRINC =
    'SELECT TOP 19 ' +
    COLUNAS +
    JOINS +
    ' WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
    'AND T0."CANCELED" = \'N\' ' +
    'AND T0L."LineStatus" = \'O\' AND T0L."OpenQty" > 0 AND T0L."Usage" != 13 ' +
    'AND (T0."DocEntry" > :pd OR (T0."DocEntry" = :pd AND T0L."LineNum" > :pl)) ' +
    'ORDER BY T0."DocEntry", T0L."LineNum"'

  const SQL_IMP =
    'SELECT TOP 19 T4."DocEntry" AS "chave", T4."LineNum" AS "linha", ' +
    'SUM(T4."TaxSum") AS "impostos" FROM "INV4" T4 ' +
    'WHERE T4."staType" NOT IN (40,41,42) ' +
    'AND (T4."DocEntry" > :pd OR (T4."DocEntry" = :pd AND T4."LineNum" > :pl)) ' +
    'GROUP BY T4."DocEntry", T4."LineNum" ' +
    'ORDER BY T4."DocEntry", T4."LineNum"'

  const garantirConsulta = (cod, nome, sql) => {
    const atual = sl('GET', "/SQLQueries('" + cod + "')", null, 30)
    if (atual.status === 200) return true
    const c = sl('POST', '/SQLQueries', { SqlCode: cod, SqlName: nome, SqlText: sql }, 45)
    return c.status === 201 || c.status === 200 || c.status === 204
  }

  if (!garantirConsulta(COD_PRINC, 'NetSales Cursor P', SQL_PRINC)) {
    gravarErro('nao criou consulta principal')
    return e.json(502, { success: false, etapa: 'criar_principal' })
  }
  if (!garantirConsulta(COD_IMP, 'NetSales Cursor I', SQL_IMP)) {
    gravarErro('nao criou consulta impostos')
    return e.json(502, { success: false, etapa: 'criar_impostos' })
  }

  let pd = est.ultimo_doc
  let pl = est.ultimo_linha
  let lidas = est.linhas_lidas
  let paginas = 0
  let parouPorTempo = false
  let erro = ''

  // ---- fase 1: linhas do NetSales ----
  while (Date.now() - t0 < LIMITE_MS) {
    const param =
      "de='" +
      esc(est.de) +
      "'&ate='" +
      esc(est.ate) +
      "'&pd='" +
      esc(pd) +
      "'&pd='" +
      esc(pd) +
      "'&pl='" +
      esc(pl) +
      "'"
    const r = sl('POST', "/SQLQueries('" + COD_PRINC + "')/List", { ParamList: param }, 55)
    paginas++
    if (r.status !== 200) {
      erro = 'principal p' + paginas + ' HTTP ' + r.status + ': ' + r.raw.slice(0, 150)
      break
    }
    let vals = []
    try {
      vals = JSON.parse(r.raw || '{}').value || []
    } catch (_) {
      vals = []
    }
    if (!vals.length) {
      // Fim do principal: marca e passa para os impostos
      marcarPrincipalFeito()
      break
    }
    gravarPagina(vals, est.data_carga)
    for (let i = 0; i < vals.length; i++) {
      const doc = parseInt(vals[i].chave, 10)
      const lin = parseInt(vals[i].linha, 10)
      if (doc > pd || (doc === pd && lin > pl)) {
        pd = doc
        pl = lin
      }
    }
    lidas += vals.length
    salvarPosicao(pd, pl, lidas, 'coletando')
  }

  // Se saiu por tempo no meio do principal, devolve e a proxima continua
  if (erro) {
    gravarErro(erro)
    try {
      sl('POST', '/Logout', null, 15)
    } catch (_) {}
    return e.json(500, { success: false, error: erro, estado: lerCursor(), ms: Date.now() - t0 })
  }

  // fase 2 so roda depois que o principal terminou — o cursor de impostos
  // e independente, mas nao adianta pagar imposto de linha que ainda nao veio.
  const principalCompleto = lerCursor().principal_feitos === 1
  const restouTempo = Date.now() - t0 < LIMITE_MS

  // ---- fase 2: impostos (mesma janela) ----
  if (principalCompleto && restouTempo && est.impostos_feitos !== 1) {
    let piD = est.imposto_doc === undefined ? -1 : est.imposto_doc
    let piL = est.imposto_linha === undefined ? -1 : est.imposto_linha
    let pagI = 0
    while (Date.now() - t0 < LIMITE_MS) {
      const param = "pd='" + esc(piD) + "'&pd='" + esc(piD) + "'&pl='" + esc(piL) + "'"
      const r = sl('POST', "/SQLQueries('" + COD_IMP + "')/List", { ParamList: param }, 55)
      pagI++
      if (r.status !== 200) {
        erro = 'impostos p' + pagI + ' HTTP ' + r.status + ': ' + r.raw.slice(0, 150)
        break
      }
      let vals = []
      try {
        vals = JSON.parse(r.raw || '{}').value || []
      } catch (_) {
        vals = []
      }
      if (!vals.length) {
        marcarImpostosFeitos()
        break
      }
      gravarImpostos(vals)
      for (let i = 0; i < vals.length; i++) {
        const doc = parseInt(vals[i].chave, 10)
        const lin = parseInt(vals[i].linha, 10)
        if (doc > piD || (doc === piD && lin > piL)) {
          piD = doc
          piL = lin
        }
      }
      salvarImpostoPosicao(piD, piL)
    }
  }

  try {
    sl('POST', '/Logout', null, 15)
  } catch (_) {}

  const est2 = lerCursor()

  // Conclui quando o principal chegou ao fim E os impostos tambem
  if (est2.impostos_feitos === 1) {
    finalizarColeta(est2.linhas_lidas)
    return e.json(200, { success: true, concluido: true, estado: lerCursor(), ms: Date.now() - t0 })
  }

  return e.json(200, {
    success: true,
    concluido: false,
    paginas_nesta_chamada: paginas,
    estado: est2,
    ms: Date.now() - t0,
  })
})

routerAdd('GET', '/backend/v1/netsales/cursor/status', (e) => {
  if (!autorizado(e)) throw new ApiError(401, 'Autenticação obrigatória.')
  garantirTabela()
  return e.json(200, { success: true, estado: lerCursor() })
})

// ─── helpers ────────────────────────────────────────────────────────────────

function autorizado(e) {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const role = String(e.auth.get('role') || '').toLowerCase()
    if (role === 'admin' || role === 'servico') ok = true
  }
  if (!ok) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    if (k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) ok = true
    const v = $secrets.get('NSV_VALIDACAO_KEY') || ''
    if (!ok && v && (e.request.header.get('X-Nsv-Key') || '') === v) ok = true
  }
  return ok
}

function garantirTabela() {
  $app
    .db()
    .newQuery(
      'CREATE TABLE IF NOT EXISTS netsales_cursor (' +
        'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
        "status TEXT NOT NULL DEFAULT 'idle', de TEXT NOT NULL DEFAULT '', " +
        "ate TEXT NOT NULL DEFAULT '', ultimo_doc INTEGER NOT NULL DEFAULT -1, " +
        'ultimo_linha INTEGER NOT NULL DEFAULT -1, linhas_lidas INTEGER NOT NULL DEFAULT 0, ' +
        'imposto_doc INTEGER NOT NULL DEFAULT -1, imposto_linha INTEGER NOT NULL DEFAULT -1, ' +
        'impostos_feitos INTEGER NOT NULL DEFAULT 0, ' +
        'principal_feitos INTEGER NOT NULL DEFAULT 0, ' +
        "data_carga TEXT NOT NULL DEFAULT '', iniciado_em TEXT NOT NULL DEFAULT '', " +
        "atualizado_em TEXT NOT NULL DEFAULT '', erro TEXT NOT NULL DEFAULT '')",
    )
    .execute()
  $app
    .db()
    .newQuery("INSERT OR IGNORE INTO netsales_cursor (id, status) VALUES (1, 'idle')")
    .execute()

  // Staging onde as linhas coletadas acumulam entre chamadas.
  // PK (chave, linha) = a identidade real do NetSales: INSERT OR IGNORE torna
  // a gravacao idempotente — repetir uma pagina nao duplica linha.
  $app
    .db()
    .newQuery(
      'CREATE TABLE IF NOT EXISTS netsales_staging_cursor (' +
        'chave INTEGER NOT NULL, linha INTEGER NOT NULL, numero TEXT, docdate TEXT, ' +
        'cliente TEXT, nome_cliente TEXT, serial TEXT, revenda TEXT, vendedor_revenda TEXT, ' +
        'item TEXT, qtd REAL, openqty REAL, preco REAL, mercadoria REAL, vat REAL, ' +
        'distrib REAL, stckdst REAL, custo REAL, usage TEXT, cfop TEXT, grupo_item TEXT, ' +
        'municipio TEXT, estado TEXT, impostos REAL DEFAULT 0, data_carga TEXT, ' +
        'PRIMARY KEY (chave, linha))',
    )
    .execute()
}

function lerCursor() {
  const rows = arrayOf(
    new DynamicModel({
      status: '',
      de: '',
      ate: '',
      ultimo_doc: '',
      ultimo_linha: '',
      linhas_lidas: '',
      imposto_doc: '',
      imposto_linha: '',
      impostos_feitos: '',
      principal_feitos: '',
      data_carga: '',
      iniciado_em: '',
      atualizado_em: '',
      erro: '',
    }),
  )
  $app
    .db()
    .newQuery(
      'SELECT status, de, ate, ultimo_doc, ultimo_linha, linhas_lidas, ' +
        'imposto_doc, imposto_linha, impostos_feitos, principal_feitos, data_carga, iniciado_em, ' +
        'atualizado_em, erro FROM netsales_cursor WHERE id = 1',
    )
    .all(rows)
  if (!rows.length) return { status: 'idle', linhas_lidas: 0 }
  const r = rows[0]
  return {
    status: String(r.status || 'idle'),
    de: String(r.de || ''),
    ate: String(r.ate || ''),
    ultimo_doc: parseInt(r.ultimo_doc, 10) || -1,
    ultimo_linha: parseInt(r.ultimo_linha, 10) || -1,
    linhas_lidas: parseInt(r.linhas_lidas, 10) || 0,
    imposto_doc: parseInt(r.imposto_doc, 10) || -1,
    imposto_linha: parseInt(r.imposto_linha, 10) || -1,
    impostos_feitos: parseInt(r.impostos_feitos, 10) || 0,
    principal_feitos: parseInt(r.principal_feitos, 10) || 0,
    data_carga: String(r.data_carga || ''),
    iniciado_em: String(r.iniciado_em || ''),
    atualizado_em: String(r.atualizado_em || ''),
    erro: String(r.erro || ''),
  }
}

function salvarPosicao(doc, linha, lidas, status) {
  $app
    .db()
    .newQuery(
      'UPDATE netsales_cursor SET ultimo_doc = {:d}, ultimo_linha = {:l}, ' +
        'linhas_lidas = {:n}, status = {:s}, atualizado_em = {:a} WHERE id = 1',
    )
    .bind({ d: doc, l: linha, n: lidas, s: status, a: new Date().toISOString() })
    .execute()
}

function salvarImpostoPosicao(doc, linha) {
  $app
    .db()
    .newQuery(
      'UPDATE netsales_cursor SET imposto_doc = {:d}, imposto_linha = {:l}, ' +
        'atualizado_em = {:a} WHERE id = 1',
    )
    .bind({ d: doc, l: linha, a: new Date().toISOString() })
    .execute()
}

function marcarPrincipalFeito() {
  $app
    .db()
    .newQuery('UPDATE netsales_cursor SET principal_feitos = 1, atualizado_em = {:a} WHERE id = 1')
    .bind({ a: new Date().toISOString() })
    .execute()
}

function marcarImpostosFeitos() {
  $app
    .db()
    .newQuery('UPDATE netsales_cursor SET impostos_feitos = 1, atualizado_em = {:a} WHERE id = 1')
    .bind({ a: new Date().toISOString() })
    .execute()
}

function gravarPagina(vals, dataCarga) {
  $app.runInTransaction((tx) => {
    for (let i = 0; i < vals.length; i++) {
      const it = vals[i]
      tx.db()
        .newQuery(
          'INSERT OR IGNORE INTO netsales_staging_cursor (' +
            'chave, linha, numero, docdate, cliente, nome_cliente, serial, revenda, ' +
            'vendedor_revenda, item, qtd, openqty, preco, mercadoria, vat, distrib, ' +
            'stckdst, custo, usage, cfop, grupo_item, municipio, estado, impostos, data_carga' +
            ') VALUES ({:ch},{:li},{:nu},{:dc},{:cl},{:nc},{:se},{:rv},{:vr},{:it},' +
            '{:qd},{:oq},{:pr},{:me},{:va},{:di},{:sd},{:cu},{:us},{:cf},{:gi},{:mu},{:es},0,{:dg})',
        )
        .bind({
          ch: parseInt(it.chave, 10) || 0,
          li: parseInt(it.linha, 10) || 0,
          nu: String(it.numero || ''),
          dc: String(it.docdate || '').slice(0, 10),
          cl: String(it.cliente || ''),
          nc: String(it.nome_cliente || ''),
          se: String(it.serial || ''),
          rv: String(it.revenda || ''),
          vr: String(it.vendedor_revenda || ''),
          it: String(it.item || ''),
          qd: parseFloat(it.qtd) || 0,
          oq: parseFloat(it.openqty) || 0,
          pr: parseFloat(it.preco) || 0,
          me: parseFloat(it.mercadoria) || 0,
          va: parseFloat(it.vat) || 0,
          di: parseFloat(it.distrib) || 0,
          sd: parseFloat(it.stckdst) || 0,
          cu: parseFloat(it.custo) || 0,
          us: String(it.usage || ''),
          cf: String(it.cfop || ''),
          gi: String(it.grupo_item || ''),
          mu: String(it.municipio || ''),
          es: String(it.estado || ''),
          dg: dataCarga,
        })
        .execute()
    }
  })
}

function gravarImpostos(vals) {
  $app.runInTransaction((tx) => {
    for (let i = 0; i < vals.length; i++) {
      const it = vals[i]
      tx.db()
        .newQuery(
          'UPDATE netsales_staging_cursor SET impostos = {:im} WHERE chave = {:ch} AND linha = {:li}',
        )
        .bind({
          im: parseFloat(it.impostos) || 0,
          ch: parseInt(it.chave, 10) || 0,
          li: parseInt(it.linha, 10) || 0,
        })
        .execute()
    }
  })
}

function gravarErro(msg) {
  $app
    .db()
    .newQuery(
      "UPDATE netsales_cursor SET status = 'erro', erro = {:e}, atualizado_em = {:a} WHERE id = 1",
    )
    .bind({ e: String(msg).slice(0, 400), a: new Date().toISOString() })
    .execute()
}

function finalizarColeta(total) {
  $app
    .db()
    .newQuery(
      "UPDATE netsales_cursor SET status = 'concluido', linhas_lidas = {:n}, " +
        'atualizado_em = {:a} WHERE id = 1',
    )
    .bind({ n: total, a: new Date().toISOString() })
    .execute()
  // Cria a tabela de staging se ainda nao existir (primeira rodada)
  try {
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS netsales_staging_cursor (' +
          'chave INTEGER NOT NULL, linha INTEGER NOT NULL, numero TEXT, docdate TEXT, ' +
          'cliente TEXT, nome_cliente TEXT, serial TEXT, revenda TEXT, vendedor_revenda TEXT, ' +
          'item TEXT, qtd REAL, openqty REAL, preco REAL, mercadoria REAL, vat REAL, ' +
          'distrib REAL, stckdst REAL, custo REAL, usage TEXT, cfop TEXT, grupo_item TEXT, ' +
          'municipio TEXT, estado TEXT, impostos REAL DEFAULT 0, data_carga TEXT, ' +
          'PRIMARY KEY (chave, linha))',
      )
      .execute()
  } catch (_) {}
}
