// Coletor de NetSales com CURSOR RESUMIVEL — uma rota, tudo inline.
//
// O JSVM do PocketBase executa cada callback num pool separado: funcoes e
// variaveis de TOPO nao sao acessiveis dentro do handler. Por isso tudo mora
// dentro do corpo do routerAdd, e cada passo reabre a sua unica rota.
//
// POST /backend/v1/netsales/cursor
//   { acao: "iniciar", ano, mes }   abre uma rodada nova
//   { acao: "step" }                processa ~40s e devolve a posicao
//   { acao: "status" }              le o estado
//
// ─────────────────────────────────────────────────────────────────────────────
// POR QUE O CURSOR (medido em 04/12/2026)
// ─────────────────────────────────────────────────────────────────────────────
// Dezembro/2026 tem ~1.790 linhas / 19 por pagina = ~95 paginas na consulta
// principal + as de imposto. Numa requisicao so, o gateway corta em ~60s (504).
// O cursor guarda a posicao (DocEntry, LineNum) e cada chamada continua de onde
// a anterior parou. Nada e reenviado.
//
// SQL VERIFICADO contra o validador do Service Layer (bisseccao degrau a degrau):
//   201 PASSA: AS "alias", INNER JOIN, WHERE com :placeholder, keyset com OR,
//              SUM + GROUP BY
//   701 RECUSA: SUBCQUERY ESCALAR (SELECT SUM...)  <-- a causa do dia inteiro
// Portanto o imposto vem em consulta separada com GROUP BY, casado em JS por
// (DocEntry, LineNum).
//
// ARMADILHA 704: o Service Layer casa o ParamList com as OCORRENCIAS do
// placeholder. :pd aparece 2x -> mandar pd duas vezes.
routerAdd('POST', '/backend/v1/netsales/cursor', (e) => {
  // ── autorizacao ──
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
    const v = $secrets.get('NSV_VALIDACAO_KEY') || ''
    if (!ok && v && (e.request.header.get('X-Nsv-Key') || '') === v) ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}
  const acao = String(body.acao || 'status')

  // ── DDL: tabelas do cursor (idempotente) ──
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

  // ── leitura do estado ──
  const lst = arrayOf(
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
      'SELECT status, de, ate, ultimo_doc, ultimo_linha, linhas_lidas, imposto_doc, ' +
        'imposto_linha, impostos_feitos, principal_feitos, data_carga, iniciado_em, ' +
        'atualizado_em, erro FROM netsales_cursor WHERE id = 1',
    )
    .all(lst)
  const R = lst.length ? lst[0] : null
  const estado = () => {
    if (!R) return { status: 'idle', linhas_lidas: 0 }
    return {
      status: String(R.status || 'idle'),
      de: String(R.de || ''),
      ate: String(R.ate || ''),
      ultimo_doc: parseInt(R.ultimo_doc, 10) || -1,
      ultimo_linha: parseInt(R.ultimo_linha, 10) || -1,
      linhas_lidas: parseInt(R.linhas_lidas, 10) || 0,
      imposto_doc: parseInt(R.imposto_doc, 10) || -1,
      imposto_linha: parseInt(R.imposto_linha, 10) || -1,
      impostos_feitos: parseInt(R.impostos_feitos, 10) || 0,
      principal_feitos: parseInt(R.principal_feitos, 10) || 0,
      data_carga: String(R.data_carga || ''),
      iniciado_em: String(R.iniciado_em || ''),
      atualizado_em: String(R.atualizado_em || ''),
      erro: String(R.erro || ''),
    }
  }

  if (acao === 'status') {
    return e.json(200, { success: true, estado: estado() })
  }

  // ── INICIAR ──
  if (acao === 'iniciar') {
    const ano = parseInt(body.ano || '2026', 10)
    const mes = parseInt(body.mes || '12', 10)
    if (!ano || ano < 2015 || !mes || mes < 1 || mes > 12) {
      return e.json(400, { success: false, error: 'ano/mes invalidos' })
    }
    const pad2 = (n) => (n < 10 ? '0' + n : String(n))
    const de = ano + '-' + pad2(mes) + '-01'
    const ate = ano + '-' + pad2(mes) + '-' + pad2(new Date(ano, mes, 0).getDate())
    const agora = new Date().toISOString()

    $app.db().newQuery('DELETE FROM netsales_staging_cursor').execute()
    $app
      .db()
      .newQuery(
        "UPDATE netsales_cursor SET status = 'coletando', de = {:de}, ate = {:ate}, " +
          'ultimo_doc = -1, ultimo_linha = -1, linhas_lidas = 0, ' +
          'imposto_doc = -1, imposto_linha = -1, impostos_feitos = 0, principal_feitos = 0, ' +
          "data_carga = {:agora}, iniciado_em = {:agora}, atualizado_em = {:agora}, erro = '' " +
          'WHERE id = 1',
      )
      .bind({ de: de, ate: ate, agora: agora })
      .execute()

    return e.json(200, {
      success: true,
      message: 'Rodada iniciada: ' + de + '..' + ate,
      estado: { status: 'coletando', de: de, ate: ate, linhas_lidas: 0 },
    })
  }

  // ── STEP ──
  if (acao !== 'step') {
    return e.json(400, { success: false, error: 'acao invalida: use iniciar | step | status' })
  }

  const E = estado()
  if (E.status === 'idle') {
    return e.json(400, { success: false, error: 'nenhuma rodada iniciada', estado: E })
  }
  if (E.status === 'erro') {
    return e.json(200, { success: false, concluido: true, estado: E })
  }
  if (E.status === 'concluido') {
    return e.json(200, { success: true, concluido: true, estado: E })
  }

  const t0 = Date.now()
  const LIMITE_MS = 40000

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_URL || !SAP_DB || !SAP_USER || !SAP_PASS) {
    return e.json(500, { success: false, error: 'segredos SAP incompletos' })
  }

  let sid = ''
  try {
    const login = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 40,
    })
    if (login.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', status: login.statusCode })
    }
    sid = String(login.json.SessionId)
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', error: String(err.message || err) })
  }

  const esc = (v) => String(v).replace(/'/g, "''")

  // O SAP devolve DocDate como '2026-12-01' mas as vezes vem '20261201'.
  // Normaliza para ISO (AAAA-MM-DD) para casar com netsales.docdate.
  const isoData = (v) => {
    const s = String(v || '').trim()
    if (!s) return ''
    if (s.length >= 10 && s.charAt(4) === '-') return s.slice(0, 10)
    if (s.length === 8 && /^[0-9]{8}$/.test(s)) {
      return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8)
    }
    return s.slice(0, 10)
  }
  const sl = (path, payload, timeout) => {
    try {
      const res = $http.send({
        url: SAP_URL + path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        body: JSON.stringify(payload),
        timeout: timeout || 45,
      })
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }
  const slGet = (path, timeout) => {
    try {
      const res = $http.send({
        url: SAP_URL + path,
        method: 'GET',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: timeout || 30,
      })
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  // DELETE no Service Layer (usado para recriar consulta quando o SQL muda).
  // Sem passar pelo sl(), que sempre manda body: DELETE com body da erro.
  const slDel = (path, timeout) => {
    try {
      const res = $http.send({
        url: SAP_URL + path,
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: timeout || 30,
      })
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  // ── SQL (verificado em PRD) ──
  const COD_P = 'NSV_CP7'
  const COD_I = 'NSV_CUR_I'

  // Imposto POR DOCUMENTO: SUM do INV4 com todos os staType exceto 40/41/42.
  // Por que nao o TaxTotal do OData: ele e IGUAL ao VatSum (medido em 04/12 —
  // vat 15.236,81 e impostos 15.236,81, identicos). Somar VatSum e subtrair
  // TaxTotal anula e o Liquido vira a mercadoria. A formula do Neo precisa do
  // total de todos os tributos, que so existe no INV4.
  // Uma chamada por documento (DocEntry e unico) — nao multiplica linha.
  const COD_INV4 = 'NSV_CT7'
  const sqlT =
    'SELECT T4."LineNum" AS "linha", SUM(T4."TaxSum") AS "impostos" ' +
    'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
    'AND T4."staType" NOT IN (40,41,42) ' +
    'GROUP BY T4."LineNum"'

  const sqlP =
    'SELECT TOP 19 ' +
    'T0."DocEntry" AS "chave", T0."DocNum" AS "numero", T0."DocDate" AS "docdate", ' +
    'T0."CardCode" AS "cliente", T0."CardName" AS "nome_cliente", T0."Serial" AS "serial", ' +
    'T0."U_RSD_VENDEDORREVENDA" AS "revenda", T70."SlpName" AS "vendedor_revenda", ' +
    'T0L."LineNum" AS "linha", T0L."ItemCode" AS "item", T0L."Quantity" AS "qtd", ' +
    'T0L."OpenQty" AS "openqty", T0L."Price" AS "preco", T0L."LineTotal" AS "mercadoria", ' +
    'T0L."VatSum" AS "vat", T0L."DistribSum" AS "distrib", T0L."StckDstSum" AS "stckdst", ' +
    'T0L."StockValue" AS "custo", T0L."Usage" AS "usage", T0L."CFOPCode" AS "cfop", ' +
    'T2B."ItmsGrpNam" AS "grupo_item", T90."Name" AS "municipio", T80."StateS" AS "estado" ' +
    'FROM "INV1" T0L ' +
    'INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
    'LEFT JOIN "OITM" T2 ON T2."ItemCode" = T0L."ItemCode" ' +
    'LEFT JOIN "OITB" T2B ON T2B."ItmsGrpCod" = T2."ItmsGrpCod" ' +
    'LEFT JOIN "INV12" T80 ON T80."DocEntry" = T0."DocEntry" ' +
    'LEFT JOIN "OSLP" T70 ON T70."SlpCode" = T0."SlpCode" ' +
    'LEFT JOIN "OCNT" T90 ON T90."AbsId" = T80."CountyS" ' +
    'WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
    'AND T0."CANCELED" = \'N\' ' +
    'AND T0L."LineStatus" = \'O\' AND T0L."OpenQty" > 0 AND T0L."Usage" != 13 ' +
    // Usage = 36 e o codigo de "VENDA DE MERCADORIA" no SAP (medido 04/12:
    // 136 das 141 linhas). 64 e 70 sao outras operacoes e nao entram no
    // relatorio oficial. Filtrar por igualdade, nao por diferenca de 13.
    'AND T0L."Usage" = 36 ' +
    // CFOP de VENDA — filtro fechado pelo Matrix em 03/12/2026.
    // Sem ele entram 186 linhas de remessa por mes (R$ 451.785,99 em nov).
    // Foi o que fez 162 linhas de dezembro virarem 68.
    "AND T0L.\"CFOPCode\" IN ('5102','5117','5119','5403','5922','5923','5933'," +
    "'6102','6108','6117','6403','6922','6923','5000','6933','7102','7933') " +
    'AND (T0."DocEntry" > :pd OR (T0."DocEntry" = :pd AND T0L."LineNum" > :pl)) ' +
    'ORDER BY T0."DocEntry", T0L."LineNum"'

  // ── IMPOSTOS: via OData $filter, nao por SQLQuery ──
  // Por que nao SQL: o INNER JOIN com OINV multiplica linhas do INV4 (varios
  // staType por linha), entao a chave (DocEntry, LineNum) repete e o keyset
  // NUNCA avanca — travou 11 chamadas seguidas em 04/12. Sem o join, a
  // varredura comeca em DocEntry -1 e caminha por ~175 mil linhas desde 2019.
  // O OData resolve os dois: filtra por DocEntry do documento e pagina por $skip.
  // Os DocEntry do mes ja estao em netsales_staging_cursor.

  // (sqlI nao e mais usada)
  const sqlI = ''

  // Garante a consulta salva. IMPORTANTE: se ela ja existe COM OUTRO SQL, apaga
  // e recria. So verificar a existencia deixava o SQL antigo em pe e a mudanca
  // de filtro nunca chegava ao ERP (162 linhas em vez de 68 em 04/12).
  const garantir = (cod, nome, sql) => {
    const at = slGet("/SQLQueries('" + cod + "')", 25)
    if (at.status === 200) {
      let igual = false
      try {
        const j = JSON.parse(at.raw || '{}')
        const norm = (s) =>
          String(s || '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase()
        igual = norm(j.SqlText) === norm(sql)
      } catch (_) {}
      if (igual) return true
      // SQL mudou: precisa sair a antiga ANTES do POST, senao volta -2035
      // 'entry already exists' — foi o 502 de 04/12 16:15.
      const d = slDel("/SQLQueries('" + cod + "')", 30)
      if (!(d.status === 200 || d.status === 204)) {
        console.error(
          '[netsales_cursor] delete ' + cod + ' HTTP ' + d.status + ' ' + d.raw.slice(0, 120),
        )
        return false
      }
    }
    const c = sl('/SQLQueries', { SqlCode: cod, SqlName: nome, SqlText: sql }, 40)
    if (!(c.status === 201 || c.status === 200 || c.status === 204)) {
      console.error(
        '[netsales_cursor] criar ' + cod + ' HTTP ' + c.status + ' ' + c.raw.slice(0, 200),
      )
      return false
    }
    return true
  }
  if (!garantir(COD_P, 'NetSales Cursor P', sqlP)) {
    return e.json(502, { success: false, etapa: 'consulta_principal' })
  }
  if (!garantir(COD_INV4, 'NetSales Cursor T', sqlT)) {
    return e.json(502, { success: false, etapa: 'consulta_tributos' })
  }

  let pd = E.ultimo_doc
  let pl = E.ultimo_linha
  let lidas = E.linhas_lidas
  let paginas = 0
  let erro = ''

  // ── FASE 1: principal ──
  if (E.principal_feitos !== 1) {
    while (Date.now() - t0 < LIMITE_MS) {
      const param =
        "de='" +
        esc(E.de) +
        "'&ate='" +
        esc(E.ate) +
        "'&pd='" +
        esc(pd) +
        "'&pd='" +
        esc(pd) +
        "'&pl='" +
        esc(pl) +
        "'"
      const r = sl("/SQLQueries('" + COD_P + "')/List", { ParamList: param }, 40)
      paginas++
      if (r.status !== 200) {
        erro = 'principal p' + paginas + ' HTTP ' + r.status + ' ' + r.raw.slice(0, 120)
        break
      }
      let vals = []
      try {
        vals = JSON.parse(r.raw || '{}').value || []
      } catch (_) {}

      if (!vals.length) {
        $app.db().newQuery('UPDATE netsales_cursor SET principal_feitos = 1 WHERE id = 1').execute()
        break
      }

      $app.runInTransaction((tx) => {
        for (let i = 0; i < vals.length; i++) {
          const it = vals[i]
          tx.db()
            .newQuery(
              'INSERT OR IGNORE INTO netsales_staging_cursor (chave, linha, numero, docdate, ' +
                'cliente, nome_cliente, serial, revenda, vendedor_revenda, item, qtd, openqty, ' +
                'preco, mercadoria, vat, distrib, stckdst, custo, usage, cfop, grupo_item, ' +
                'municipio, estado, impostos, data_carga) VALUES ' +
                '({:ch},{:li},{:nu},{:dc},{:cl},{:nc},{:se},{:rv},{:vr},{:it},{:qd},{:oq},' +
                '{:pr},{:me},{:va},{:di},{:sd},{:cu},{:us},{:cf},{:gi},{:mu},{:es},0,{:dg})',
            )
            .bind({
              ch: parseInt(it.chave, 10) || 0,
              li: parseInt(it.linha, 10) || 0,
              nu: String(it.numero || ''),
              dc: isoData(it.docdate),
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
              dg: E.data_carga,
            })
            .execute()
        }
      })

      for (let i = 0; i < vals.length; i++) {
        const d = parseInt(vals[i].chave, 10)
        const l = parseInt(vals[i].linha, 10)
        if (d > pd || (d === pd && l > pl)) {
          pd = d
          pl = l
        }
      }
      lidas += vals.length
      $app
        .db()
        .newQuery(
          'UPDATE netsales_cursor SET ultimo_doc = {:d}, ultimo_linha = {:l}, ' +
            'linhas_lidas = {:n}, atualizado_em = {:a} WHERE id = 1',
        )
        .bind({ d: pd, l: pl, n: lidas, a: new Date().toISOString() })
        .execute()
    }
  }

  if (erro) {
    $app
      .db()
      .newQuery("UPDATE netsales_cursor SET status = 'erro', erro = {:e} WHERE id = 1")
      .bind({ e: erro.slice(0, 400) })
      .execute()
    try {
      $http.send({
        url: SAP_URL + '/Logout',
        method: 'POST',
        headers: { Cookie: 'B1SESSION=' + sid },
        timeout: 15,
      })
    } catch (_) {}
    return e.json(200, {
      success: false,
      concluido: true,
      erro: erro,
      estado: estado(),
      ms: Date.now() - t0,
    })
  }

  // Rele: a fase 1 pode ter marcado principal_feitos nesta mesma chamada
  const lst2 = arrayOf(new DynamicModel({ p: '', i: '', id: '', il: '' }))
  $app
    .db()
    .newQuery(
      'SELECT principal_feitos AS p, impostos_feitos AS i, imposto_doc AS id, ' +
        'imposto_linha AS il FROM netsales_cursor WHERE id = 1',
    )
    .all(lst2)
  const pp = lst2.length ? parseInt(lst2[0].p, 10) || 0 : 0
  const ii = lst2.length ? parseInt(lst2[0].i, 10) || 0 : 0

  // ── FASE 2: impostos (so depois do principal) ──
  if (false && pp === 1 && ii !== 1) {
    let idD = lst2.length ? parseInt(lst2[0].id, 10) || -1 : -1
    let idL = lst2.length ? parseInt(lst2[0].il, 10) || -1 : -1
    let pagI = 0
    while (Date.now() - t0 < LIMITE_MS) {
      const param =
        "de='" +
        esc(E.de) +
        "'&ate='" +
        esc(E.ate) +
        "'&pd='" +
        esc(idD) +
        "'&pd='" +
        esc(idD) +
        "'&pl='" +
        esc(idL) +
        "'"
      const r = sl("/SQLQueries('" + COD_I + "')/List", { ParamList: param }, 40)
      pagI++
      if (r.status !== 200) {
        erro = 'impostos p' + pagI + ' HTTP ' + r.status + ' ' + r.raw.slice(0, 120)
        break
      }
      let vals = []
      try {
        vals = JSON.parse(r.raw || '{}').value || []
      } catch (_) {}
      if (!vals.length) {
        $app.db().newQuery('UPDATE netsales_cursor SET impostos_feitos = 1 WHERE id = 1').execute()
        break
      }
      $app.runInTransaction((tx) => {
        for (let i = 0; i < vals.length; i++) {
          tx.db()
            .newQuery(
              'UPDATE netsales_staging_cursor SET impostos = {:im} WHERE chave = {:ch} AND linha = {:li}',
            )
            .bind({
              im: parseFloat(vals[i].impostos) || 0,
              ch: parseInt(vals[i].chave, 10) || 0,
              li: parseInt(vals[i].linha, 10) || 0,
            })
            .execute()
        }
      })
      for (let i = 0; i < vals.length; i++) {
        const d = parseInt(vals[i].chave, 10)
        const l = parseInt(vals[i].linha, 10)
        if (d > idD || (d === idD && l > idL)) {
          idD = d
          idL = l
        }
      }
      $app
        .db()
        .newQuery(
          'UPDATE netsales_cursor SET imposto_doc = {:d}, imposto_linha = {:l}, ' +
            'atualizado_em = {:a} WHERE id = 1',
        )
        .bind({ d: idD, l: idL, a: new Date().toISOString() })
        .execute()
    }
  }

  // ── FASE 2 (OData): imposto por documento ──
  // GET /Invoices(DocEntry) ja traz DocumentLines[].TaxTotal calculado pelo SAP
  // (medido: 17,58 e 35,43 em notas de dezembro). O keyset por SQL nao servia:
  // o INV4 nao tem data e o INNER JOIN com OINV multiplica linha e trava o cursor.
  if (pp === 1 && ii !== 1) {
    const pend = arrayOf(new DynamicModel({ chave: '' }))
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT chave FROM netsales_staging_cursor WHERE impostos = 0 ORDER BY chave ASC',
      )
      .all(pend)

    for (let i2 = 0; i2 < pend.length; i2++) {
      if (Date.now() - t0 > LIMITE_MS) break
      const doc = parseInt(pend[i2].chave, 10) || 0
      if (!doc) continue
      // Imposto REAL: SUM do INV4 por linha, todos os staType exceto 40/41/42.
      // NAO usar TaxTotal do OData: ele e igual ao VatSum, entao somar VatSum e
      // subtrair TaxTotal anula e o Liquido vira a mercadoria (medido 04/12).
      // Uma chamada por DocEntry nao multiplica linha: filtra por chave unica.
      const rd = sl(
        "/SQLQueries('" + COD_INV4 + "')/List",
        { ParamList: "pd='" + esc(doc) + "'" },
        30,
      )
      if (rd.status !== 200) continue
      let lns = []
      try {
        lns = JSON.parse(rd.raw || '{}').value || []
      } catch (_) {
        lns = []
      }
      $app.runInTransaction((tx) => {
        for (let k2 = 0; k2 < lns.length; k2++) {
          tx.db()
            .newQuery(
              'UPDATE netsales_staging_cursor SET impostos = {:im} WHERE chave = {:ch} AND linha = {:li}',
            )
            .bind({
              im: parseFloat(lns[k2].impostos) || 0,
              ch: doc,
              li: parseInt(lns[k2].linha, 10) || 0,
            })
            .execute()
        }
        tx.db()
          .newQuery(
            'UPDATE netsales_staging_cursor SET impostos = -1 WHERE chave = {:ch} AND impostos = 0',
          )
          .bind({ ch: doc })
          .execute()
      })
    }

    const rest = arrayOf(new DynamicModel({ c: '' }))
    $app
      .db()
      .newQuery('SELECT COUNT(DISTINCT chave) AS c FROM netsales_staging_cursor WHERE impostos = 0')
      .all(rest)
    if ((rest.length ? parseInt(rest[0].c, 10) || 0 : 0) === 0) {
      $app.db().newQuery('UPDATE netsales_cursor SET impostos_feitos = 1 WHERE id = 1').execute()
    }
  }

  try {
    $http.send({
      url: SAP_URL + '/Logout',
      method: 'POST',
      headers: { Cookie: 'B1SESSION=' + sid },
      timeout: 15,
    })
  } catch (_) {}

  // ── conclusao ──
  const lst3 = arrayOf(new DynamicModel({ i: '', n: '' }))
  $app
    .db()
    .newQuery('SELECT impostos_feitos AS i, linhas_lidas AS n FROM netsales_cursor WHERE id = 1')
    .all(lst3)
  const imFeitos = lst3.length ? parseInt(lst3[0].i, 10) || 0 : 0

  if (imFeitos === 1) {
    $app
      .db()
      .newQuery(
        "UPDATE netsales_cursor SET status = 'concluido', atualizado_em = {:a} WHERE id = 1",
      )
      .bind({ a: new Date().toISOString() })
      .execute()
    const cnt = arrayOf(new DynamicModel({ c: '' }))
    $app.db().newQuery('SELECT COUNT(*) AS c FROM netsales_staging_cursor').all(cnt)
    const totalStaging = cnt.length ? parseInt(cnt[0].c, 10) || 0 : 0
    console.log('[netsales_cursor] concluido: ' + totalStaging + ' linhas em staging')
    return e.json(200, {
      success: true,
      concluido: true,
      estado: estado(),
      total_staging: totalStaging,
      ms: Date.now() - t0,
    })
  }

  return e.json(200, {
    success: true,
    concluido: false,
    paginas: paginas,
    estado: estado(),
    ms: Date.now() - t0,
  })
})
