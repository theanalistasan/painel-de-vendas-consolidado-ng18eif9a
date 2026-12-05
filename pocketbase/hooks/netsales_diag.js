// GET /backend/v1/netsales/diag_notas — por que o UPSERT quer inserir 1.488?
// Compara nota por nota: quantas linhas no staging x no netsales.
routerAdd('GET', '/backend/v1/netsales/diag_notas', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // Notas do staging com contagem
  const st = arrayOf(new DynamicModel({ ch: '', n: '', merc: '' }))
  $app
    .db()
    .newQuery(
      'SELECT chave AS ch, COUNT(*) AS n, COALESCE(SUM(mercadoria),0) AS merc ' +
        'FROM netsales_staging_cursor GROUP BY chave ORDER BY chave LIMIT 40',
    )
    .all(st)

  const notas = []
  for (let i = 0; i < st.length; i++) {
    const ch = String(st[i].ch || '')
    const qtdStg = parseInt(st[i].n, 10) || 0

    const ns = arrayOf(new DynamicModel({ n: '', merc: '' }))
    $app
      .db()
      .newQuery(
        'SELECT COUNT(*) AS n, COALESCE(SUM(valor_mercadoria),0) AS merc ' +
          'FROM netsales WHERE chave_documento = {:c}',
      )
      .bind({ c: ch })
      .all(ns)
    const qtdNs = ns.length ? parseInt(ns[0].n, 10) || 0 : 0

    // Itens do staging ausentes no netsales (mesma chave)
    const dif = arrayOf(new DynamicModel({ item: '', merc: '' }))
    $app
      .db()
      .newQuery(
        'SELECT s.item AS item, s.mercadoria AS merc FROM netsales_staging_cursor s ' +
          'WHERE s.chave = {:c} AND NOT EXISTS (' +
          'SELECT 1 FROM netsales n WHERE n.chave_documento = {:c} ' +
          'AND n.codigo_item = s.item) ORDER BY s.item',
      )
      .bind({ c: ch })
      .all(dif)
    const faltam = []
    for (let k = 0; k < dif.length; k++) {
      faltam.push({ item: dif[k].item, mercadoria: r2(dif[k].merc) })
    }

    notas.push({
      chave: ch,
      linhas_staging: qtdStg,
      linhas_netsales: qtdNs,
      merc_staging: r2(st[i].merc),
      itens_ausentes_no_netsales: faltam.length,
      amostra_ausentes: faltam.slice(0, 5),
    })
  }

  // Totais
  const tot = arrayOf(new DynamicModel({ stg: '' }))
  $app.db().newQuery('SELECT COUNT(*) AS stg FROM netsales_staging_cursor').all(tot)
  const totStg = tot.length ? parseInt(tot[0].stg, 10) || 0 : 0

  return e.json(200, {
    success: true,
    total_staging: totStg,
    notas: notas,
  })
})

// ─────────────────────────────────────────────────────────────────────────
// GET/POST /backend/v1/netsales/diag_impostos
//
// DIAGNOSTICO READ-ONLY (pedido do Silvio, 05/12/2026). NAO grava nada.
//
// PERGUNTA QUE ELE RESPONDE: a INV4 tem uma linha por tributo para cada item
// da nota (ICMS numa, PIS em outra, COFINS em outra...). Hoje o coletor soma
// tudo num unico numero `impostos` e DESCARTA o tipo. Antes de separar por
// tributo, precisamos saber QUAIS codigos de imposto existem nas nossas notas
// e qual o nome de cada um — e, sobretudo, se a soma dos codigos EXCLUIDOS
// hoje (40, 41, 42) estava mesmo fora do liquido, ou se aquilo era tributo
// de verdade que ficou faltando.
//
// O que ele devolve, para uma amostra de notas:
//   - cada codigo de imposto (staType), o nome (se OSTA for legivel) e quanto
//     vale naquela linha do item;
//   - a soma de TODOS os codigos x a soma SEM os excluidos (40/41/42), para
//     comparar com o `impostos` que esta gravado hoje;
//   - o cabecalho da nota (DocTotal, VatSum, TotalExpenses, linhas) para
//     localizar de onde sairia o frete.
//
// Body opcional: {"docs":[12345,12346]} (DocEntry). Sem body, pega 4 notas
// recentes da base.
// ─────────────────────────────────────────────────────────────────────────
routerAdd('POST', '/backend/v1/netsales/diag_impostos', (e) => {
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

  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // ── Quais notas examinar ──
  let docs = []
  if (Array.isArray(body.docs) && body.docs.length) {
    for (let i = 0; i < body.docs.length; i++) {
      const d = parseInt(body.docs[i], 10)
      if (d > 0) docs.push(d)
    }
  } else {
    const dv = arrayOf(new DynamicModel({ d: '' }))
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT chave_documento AS d FROM netsales ' +
          "WHERE docdate >= '2026-12-01' AND docdate <= '2026-12-31 23:59:59' " +
          'ORDER BY chave_documento DESC LIMIT 4',
      )
      .all(dv)
    for (let i = 0; i < dv.length; i++) {
      const d = parseInt(dv[i].d, 10)
      if (d > 0) docs.push(d)
    }
  }
  if (!docs.length) {
    return e.json(200, { success: false, motivo: 'nenhuma nota encontrada' })
  }

  // ── Service Layer: login ──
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
  const slCall = (method, path, bodyObj, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 60 }
    if (bodyObj !== undefined && bodyObj !== null) opts.body = JSON.stringify(bodyObj)
    const res = $http.send(opts)
    let json = null
    try {
      json = res.json
    } catch (_) {
      json = null
    }
    return { status: Number(res.statusCode) || 0, json: json, raw: String(res.raw || '') }
  }
  const logout = () => {
    try {
      slCall('POST', '/Logout', null, 20)
    } catch (_) {}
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
    if (!sid) return e.json(502, { success: false, etapa: 'login', motivo: 'sem SessionId' })
  } catch (err) {
    return e.json(502, {
      success: false,
      etapa: 'login',
      motivo: String(err.message || err).slice(0, 200),
    })
  }

  // ── Consultas salvas (criadas e REMOVIDAS no fim — nao ficam no ERP) ──
  const COD_TRIB = 'NSV_DG_T'
  const COD_HEAD = 'NSV_DG_H'
  const COD_NOME = 'NSV_DG_N'

  const SQL_TRIB =
    'SELECT T4."LineNum" AS "linha", T4."StaType" AS "tipo", ' +
    'SUM(T4."TaxSum") AS "valor" ' +
    'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
    'GROUP BY T4."LineNum", T4."StaType" ' +
    'ORDER BY T4."LineNum", T4."StaType"'

  const SQL_HEAD =
    'SELECT T0."DocEntry" AS "doc", T0."DocNum" AS "numero", ' +
    'T0."DocTotal" AS "doctotal", T0."VatSum" AS "vatsum", ' +
    'T0."TotalExpenses" AS "despesas", T0."DiscSum" AS "desconto" ' +
    'FROM "OINV" T0 WHERE T0."DocEntry" = :pd'

  // Nomes dos codigos de imposto (OSTA). Se a tabela estiver bloqueada, o
  // chamador recebe o erro e seguimos so com os codigos.
  const SQL_NOME =
    'SELECT T0."StaType" AS "codigo", T0."StaTypeName" AS "nome" ' +
    'FROM "OSTA" T0 ORDER BY T0."StaType"'

  const criarConsulta = (cod, nome, sql) => {
    // Remove se ja existir, para nao dar -2035 'entry already exists'.
    try {
      slCall('DELETE', "/SQLQueries('" + cod + "')", null, 25)
    } catch (_) {}
    const c = slCall('POST', '/SQLQueries', { SqlCode: cod, SqlName: nome, SqlText: sql }, 40)
    return c.status === 201 || c.status === 200 || c.status === 204
  }
  const apagarConsulta = (cod) => {
    try {
      slCall('DELETE', "/SQLQueries('" + cod + "')", null, 25)
    } catch (_) {}
  }
  const listar = (cod, param) => {
    const r = slCall('POST', "/SQLQueries('" + cod + "')/List", { ParamList: param }, 45)
    if (r.status !== 200) return { ok: false, http: r.status, raw: r.raw.slice(0, 200) }
    try {
      return { ok: true, value: JSON.parse(r.raw || '{}').value || [] }
    } catch (_) {
      return { ok: false, http: r.status, motivo: 'JSON invalido' }
    }
  }

  const out = { success: true, docs: docs, notas: [] }
  const avisos = []

  // Nomes: best-effort, nao interrompe.
  let nomes = {}
  let nomesOk = false
  if (criarConsulta(COD_NOME, 'NetSales Diag Nomes', SQL_NOME)) {
    const nr = listar(COD_NOME, '')
    if (nr.ok) {
      nomesOk = true
      for (let i = 0; i < nr.value.length; i++) {
        const c = String(nr.value[i].codigo || '')
        if (c) nomes[c] = String(nr.value[i].nome || '')
      }
    } else {
      avisos.push('OSTA ilegivel via SQL (' + nr.http + ')')
    }
    apagarConsulta(COD_NOME)
  } else {
    avisos.push('nao foi possivel criar a consulta de nomes (OSTA)')
  }

  if (!criarConsulta(COD_TRIB, 'NetSales Diag Tributos', SQL_TRIB)) {
    logout()
    return e.json(502, { success: false, etapa: 'consulta_tributos' })
  }
  if (!criarConsulta(COD_HEAD, 'NetSales Diag Cabecalho', SQL_HEAD)) {
    apagarConsulta(COD_TRIB)
    logout()
    return e.json(502, { success: false, etapa: 'consulta_cabecalho' })
  }

  for (let n = 0; n < docs.length; n++) {
    const doc = docs[n]
    const param = "pd='" + String(doc) + "'"

    const tr = listar(COD_TRIB, param)
    const hr = listar(COD_HEAD, param)

    const porLinha = {}
    let somaTodos = 0
    let somaSem = 0
    const tiposVistos = {}

    if (tr.ok) {
      for (let i = 0; i < tr.value.length; i++) {
        const linha = parseInt(tr.value[i].linha, 10) || 0
        const tipo = String(tr.value[i].tipo || '')
        const valor = parseFloat(tr.value[i].valor) || 0
        if (!porLinha[linha]) porLinha[linha] = []
        porLinha[linha].push({
          tipo: tipo,
          nome: nomes[tipo] || '',
          valor: r2(valor),
        })
        somaTodos += valor
        tiposVistos[tipo] = true
        // Os tres codigos excluidos hoje pela formula do liquido.
        if (tipo !== '40' && tipo !== '41' && tipo !== '42') somaSem += valor
      }
    }

    // O que esta gravado hoje na base para esta nota (soma dos `impostos`).
    let gravadoHoje = null
    try {
      const gv = arrayOf(new DynamicModel({ s: '', c: '' }))
      $app
        .db()
        .newQuery(
          'SELECT COALESCE(SUM(impostos),0) AS s, COUNT(*) AS c FROM netsales ' +
            'WHERE chave_documento = {:c}',
        )
        .bind({ c: String(doc) })
        .all(gv)
      if (gv.length) {
        gravadoHoje = { soma: r2(gv[0].s), linhas: parseInt(gv[0].c, 10) || 0 }
      }
    } catch (_) {}

    let cabecalho = null
    if (hr.ok && hr.value.length) {
      const h = hr.value[0]
      cabecalho = {
        doc: h.doc,
        numero: h.numero,
        doctotal: r2(h.doctotal),
        vatsum: r2(h.vatsum),
        despesas: r2(h.despesas),
        desconto: r2(h.desconto),
      }
    }

    const linhasOut = []
    const chavesLinha = Object.keys(porLinha)
      .map((x) => parseInt(x, 10))
      .sort((a, b) => a - b)
    for (let i = 0; i < chavesLinha.length; i++) {
      const ln = chavesLinha[i]
      linhasOut.push({ linha: ln, tributos: porLinha[ln] })
    }

    out.notas.push({
      doc: doc,
      consulta_tributos_ok: tr.ok,
      consulta_cabecalho_ok: hr.ok,
      cabecalho: cabecalho,
      linhas: linhasOut.slice(0, 8),
      total_linhas_com_tributo: linhasOut.length,
      soma_todos_os_codigos: r2(somaTodos),
      soma_sem_40_41_42: r2(somaSem),
      diferenca_dos_excluidos: r2(somaTodos - somaSem),
      gravado_hoje_na_base: gravadoHoje,
    })
  }

  // Quais codigos apareceram em todas as notas examinadas.
  const tiposGlobais = {}
  for (let i = 0; i < out.notas.length; i++) {
    const ln = out.notas[i].linhas || []
    for (let j = 0; j < ln.length; j++) {
      const tr = ln[j].tributos || []
      for (let k = 0; k < tr.length; k++) {
        const t = tr[k]
        if (!tiposGlobais[t.tipo]) tiposGlobais[t.tipo] = { nome: t.nome, ocorrencias: 0, soma: 0 }
        tiposGlobais[t.tipo].ocorrencias++
        tiposGlobais[t.tipo].soma = r2(tiposGlobais[t.tipo].soma + t.valor)
      }
    }
  }

  apagarConsulta(COD_TRIB)
  apagarConsulta(COD_HEAD)
  logout()

  out.codigos_de_imposto_vistos = tiposGlobais
  out.nomes_disponiveis = nomesOk
  out.avisos = avisos
  return e.json(200, out)
})
