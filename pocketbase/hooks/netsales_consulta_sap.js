// Consulta de VALIDACAO do NetSales no SAP B1 (Service Layer) — SOMENTE LEITURA.
//
// Objetivo: trazer as vendas de um mes e devolver totais + amostra, para conferir
// contra o relatorio oficial antes de automatizar a carga.
//
// NAO grava nada: nao toca em `netsales`, nao cria registro, nao altera base.
// Cria/atualiza UMA consulta salva no ERP (codigo NSV_PAINEL) — e assim que o
// Service Layer executa SQL.
//
// Base do WHERE: filtro fechado pelo Matrix em 03/12/2026 (funil 2201 -> 1776).
// Os tres ramos (NF / DEVNF / NFCOMDEV) seguem o estudo do Neo.
//
// Uso: GET /backend/v1/netsales/validar?ano=2026&mes=12&amostra=5
routerAdd('GET', '/backend/v1/netsales/validar', (e) => {
  // 1) AUTORIZACAO — admin ou servico
  if (!e.auth) {
    throw new ApiError(401, 'Autenticação obrigatória.')
  }
  const role = String(e.auth.get('role') || '')
  if (role !== 'admin' && role !== 'servico') {
    throw new ApiError(403, 'Somente administradores podem executar esta consulta.')
  }

  const q = e.requestInfo().query || {}
  const ano = parseInt(q.ano || '2026', 10)
  const mes = parseInt(q.mes || '12', 10)
  const amostra = Math.min(20, Math.max(0, parseInt(q.amostra || '5', 10)))
  if (!ano || ano < 2015 || ano > 2100) {
    return e.json(400, { success: false, error: 'ano invalido' })
  }
  if (!mes || mes < 1 || mes > 12) {
    return e.json(400, { success: false, error: 'mes invalido (1-12)' })
  }

  // 2) CREDENCIAIS — vivem em $secrets, nunca no codigo nem na resposta
  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_URL || !SAP_DB || !SAP_USER || !SAP_PASS) {
    return e.json(500, {
      success: false,
      error: 'Segredos SAP_B1_URL / SAP_B1_COMPANY / SAP_B1_USER / SAP_B1_PASSWORD incompletos.',
    })
  }

  // 3) Helpers de sessao
  let sid = ''
  const slCall = (method, path, body, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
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

  // 4) LOGIN
  const tLogin = Date.now()
  try {
    const loginRes = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 60,
    })
    if (loginRes.statusCode !== 200) {
      throw new Error(
        'HTTP ' + loginRes.statusCode + ' — ' + String(loginRes.raw || '').slice(0, 300),
      )
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
    if (!sid) throw new Error('resposta sem SessionId no corpo')
  } catch (loginErr) {
    return e.json(502, {
      success: false,
      etapa: 'login',
      error: String(loginErr.message || loginErr),
    })
  }
  const msLogin = Date.now() - tLogin
  console.log('[netsales_validar] login OK em ' + msLogin + 'ms')

  const logout = () => {
    try {
      slCall('POST', '/Logout', null, 20)
    } catch (loErr) {}
  }

  const pad2 = (n) => (n < 10 ? '0' + n : String(n))
  const ultimoDia = new Date(ano, mes, 0).getDate()
  const dts = ano + '-' + pad2(mes) + '-01'
  const dte = ano + '-' + pad2(mes) + '-' + pad2(ultimoDia)

  // 5) SQL DOS TRES RAMOS
  //    Restricoes do validador do Service Layer (medidas): nunca SELECT *,
  //    nunca CASE WHEN, nunca DISTINCT, nunca comentario --, nunca nome
  //    qualificado. Top 19 e ignorado na execucao (vem sempre 20) — a
  //    paginacao e por keyset e o fim e a pagina VAZIA.
  const CFOP_VENDA =
    "'5102','5117','5119','5403','5922','5923','5933','6102','6108','6117','6403','6922','6923','5000','6933','7102','7933'"
  const CFOP_DEV = "'1202','2202','2411','1411'"

  const SQL_NF =
    'SELECT TOP 19 ' +
    'T0."DocNum" AS "DocNum", T0."DocEntry" AS "DocEntry", T0L."LineNum" AS "LineNum", ' +
    'T0."DocDate" AS "DocDate", T0."CardCode" AS "CardCode", T0."CardName" AS "CardName", ' +
    'T0L."ItemCode" AS "ItemCode", T2."ItmsGrpCod" AS "ItmsGrpCod", T2B."ItmsGrpNam" AS "ItmsGrpNam", ' +
    'T0L."Quantity" AS "Quantity", T0L."OpenQty" AS "OpenQty", T0L."Price" AS "Price", ' +
    'T0L."LineTotal" AS "LineTotal", T2."AvgPrice" AS "StockPrice", T0L."StockValue" AS "StockValue", ' +
    'T0L."VatSum" AS "VatSum", T0L."DistribSum" AS "DistribSum", T0L."StckDstSum" AS "StckDstSum", ' +
    'T0."Serial" AS "Serial", T0."U_RSD_VENDEDORREVENDA" AS "Revenda", T70."SlpName" AS "SlpName", ' +
    'T90."Name" AS "Municipio", ' +
    'SUBSTRING(T80."StateS", 1, 2) AS "Estado", ' +
    'T0L."Usage" AS "Usage", T0L."CFOPCode" AS "CFOPCode", ' +
    '(SELECT SUM(T4."TaxSum") FROM "INV4" T4 WHERE T4."DocEntry" = T0L."DocEntry" ' +
    'AND T4."LineNum" = T0L."LineNum" AND T4."staType" NOT IN (40,41,42)) AS "Impostos" ' +
    'FROM "INV1" T0L ' +
    'INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
    'INNER JOIN "OITM" T2 ON T2."ItemCode" = T0L."ItemCode" ' +
    'INNER JOIN "OITB" T2B ON T2B."ItmsGrpCod" = T2."ItmsGrpCod" ' +
    'INNER JOIN "OCRD" T7 ON T7."CardCode" = T0."CardCode" ' +
    'LEFT JOIN "INV12" T80 ON T80."DocEntry" = T0."DocEntry" ' +
    'LEFT JOIN "OSLP" T70 ON T70."SlpCode" = T0."SlpCode" ' +
    'LEFT JOIN "OCNT" T90 ON T90."AbsId" = T80."CountyS" ' +
    'WHERE T0."DocDate" >= {:dts} AND T0."DocDate" <= {:dte} ' +
    'AND T0."CANCELED" = \'N\' AND T0."isIns" != \'Y\' AND T0."Model" IN (39, 46) ' +
    'AND T0L."LineStatus" = \'O\' AND T0L."OpenQty" > 0 AND T0L."Usage" != 13 ' +
    'AND T0L."CFOPCode" IN (' +
    CFOP_VENDA +
    ') AND (T0."DocEntry" > {:pdoc} OR (T0."DocEntry" = {:pdoc} AND T0L."LineNum" > {:plin})) ' +
    'ORDER BY T0."DocEntry", T0L."LineNum"'

  const SQL_DEVNF =
    'SELECT TOP 19 ' +
    'R0."DocNum" AS "DocNum", R0."DocEntry" AS "DocEntry", R0L."LineNum" AS "LineNum", ' +
    'R0."DocDate" AS "DocDate", R0."CardCode" AS "CardCode", R0."CardName" AS "CardName", ' +
    'R0L."ItemCode" AS "ItemCode", T2."ItmsGrpCod" AS "ItmsGrpCod", T2B."ItmsGrpNam" AS "ItmsGrpNam", ' +
    'R0L."Quantity" AS "Quantity", R0L."OpenQty" AS "OpenQty", R0L."Price" AS "Price", ' +
    'R0L."LineTotal" AS "LineTotal", T2."AvgPrice" AS "StockPrice", R0L."StockValue" AS "StockValue", ' +
    'R0."DocTotal" AS "DocTotal", ' +
    'R0."Serial" AS "Serial", R0."U_RSD_VENDEDORREVENDA" AS "Revenda", T70."SlpName" AS "SlpName", ' +
    'T90."Name" AS "Municipio", ' +
    'SUBSTRING(T80."StateS", 1, 2) AS "Estado", ' +
    'R0L."Usage" AS "Usage", R0L."CFOPCode" AS "CFOPCode", ' +
    '(SELECT SUM(T4."TaxSum") FROM "RIN4" T4 WHERE T4."DocEntry" = R0L."DocEntry" ' +
    'AND T4."LineNum" = R0L."LineNum") AS "Impostos" ' +
    'FROM "RIN1" R0L ' +
    'INNER JOIN "ORIN" R0 ON R0."DocEntry" = R0L."DocEntry" ' +
    'INNER JOIN "OITM" T2 ON T2."ItemCode" = R0L."ItemCode" ' +
    'INNER JOIN "OITB" T2B ON T2B."ItmsGrpCod" = T2."ItmsGrpCod" ' +
    'INNER JOIN "OCRD" T7 ON T7."CardCode" = R0."CardCode" ' +
    'LEFT JOIN "RIN12" T80 ON T80."DocEntry" = R0."DocEntry" ' +
    'LEFT JOIN "OSLP" T70 ON T70."SlpCode" = R0."SlpCode" ' +
    'LEFT JOIN "OCNT" T90 ON T90."AbsId" = T80."CountyS" ' +
    'WHERE R0."DocDate" >= {:dts} AND R0."DocDate" <= {:dte} ' +
    'AND R0L."CFOPCode" IN (' +
    CFOP_DEV +
    ') AND (R0."DocEntry" > {:pdoc} OR (R0."DocEntry" = {:pdoc} AND R0L."LineNum" > {:plin})) ' +
    'ORDER BY R0."DocEntry", R0L."LineNum"'

  // 6) CRIA/ATUALIZA a consulta salva uma vez, depois so troca o SqlText
  const SQL_CODE = 'NSV_PAINEL'
  const setSql = (texto) => {
    const atual = slCall('GET', "/SQLQueries('" + SQL_CODE + "')", null, 60)
    if (atual.status === 200 && atual.json) {
      const mesmo =
        String(atual.json.SqlText || '')
          .replace(/\s+/g, ' ')
          .trim() === String(texto).replace(/\s+/g, ' ').trim()
      if (mesmo) return { ok: true, acao: 'reaproveitada' }
      const p = slCall('PATCH', "/SQLQueries('" + SQL_CODE + "')", { SqlText: texto }, 60)
      if (p.status === 204 || p.status === 200) return { ok: true, acao: 'atualizada' }
      return { ok: false, erro: 'PATCH ' + p.status + ' — ' + p.raw.slice(0, 200) }
    }
    const c = slCall(
      'POST',
      '/SQLQueries',
      { SqlCode: SQL_CODE, SqlName: 'NetSales Painel', SqlText: texto },
      60,
    )
    if (c.status === 201 || c.status === 200 || c.status === 204)
      return { ok: true, acao: 'criada' }
    return { ok: false, erro: 'POST ' + c.status + ' — ' + c.raw.slice(0, 300) }
  }

  const escParam = (v) => String(v).replace(/'/g, "''")

  // 7) Paginacao por keyset. Fim = pagina VAZIA (nunca len<20).
  const coletar = (sql, rotulo, maxPaginas) => {
    const conf = setSql(sql)
    if (!conf.ok) throw new Error('consulta salva [' + rotulo + ']: ' + conf.erro)

    const linhas = []
    let pdoc = -1
    let plin = -1
    let paginas = 0
    const vistos = {}
    let vazias = 0

    for (let p = 1; p <= maxPaginas; p++) {
      const param =
        "dts='" + escParam(dts) + "'&dte='" + escParam(dte) + "'&pdoc=" + pdoc + '&plin=' + plin
      const r = slCall('POST', "/SQLQueries('" + SQL_CODE + "')/List", { ParamList: param }, 120)
      paginas = p
      if (r.status !== 200) {
        throw new Error(
          '[' + rotulo + '] pagina ' + p + ' HTTP ' + r.status + ' — ' + r.raw.slice(0, 250),
        )
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) {
        vazias++
        if (vazias >= 2) break
        continue
      }
      vazias = 0
      let novas = 0
      for (let i = 0; i < vals.length; i++) {
        const it = vals[i]
        const doc = parseInt(it.DocEntry, 10)
        const lin = parseInt(it.LineNum, 10)
        const chave = rotulo + '|' + doc + '|' + lin
        if (vistos[chave]) continue
        vistos[chave] = 1
        novas++
        linhas.push(it)
        if (doc > pdoc || (doc === pdoc && lin > plin)) {
          pdoc = doc
          plin = lin
        }
      }
      if (novas === 0) break
    }
    return { linhas: linhas, paginas: paginas }
  }

  // 8) Executa os ramos
  const tColeta = Date.now()
  let nf = { linhas: [], paginas: 0 }
  let dev = { linhas: [], paginas: 0 }
  try {
    nf = coletar(SQL_NF, 'NF', 220)
    dev = coletar(SQL_DEVNF, 'DEVNF', 40)
  } catch (colErr) {
    logout()
    return e.json(502, {
      success: false,
      etapa: 'coleta',
      error: String(colErr.message || colErr),
      login_ms: msLogin,
      coleta_ms: Date.now() - tColeta,
    })
  }
  const msColeta = Date.now() - tColeta
  logout()

  // 9) Normaliza e calcula (mesmas formulas do estudo)
  const num = (v) => {
    const n = parseFloat(v)
    return isNaN(n) ? 0 : n
  }
  const grupoDoItem = (cod) => {
    const g = String(cod || '').toUpperCase()
    if (g.indexOf('TINTA') >= 0 || g.indexOf('INK') >= 0) return 'TINTAS'
    if (g.indexOf('EQUIP') >= 0 || g.indexOf('MAQ') >= 0) return 'EQUIPAMENTOS'
    if (g.indexOf('PECA') >= 0 || g.indexOf('PEÇA') >= 0) return 'PEÇAS'
    return ''
  }

  const normalizar = (it, tipo) => {
    const qtd = num(it.OpenQty) || num(it.Quantity)
    const preco = num(it.Price)
    const lineTotal = num(it.LineTotal)
    const vat = num(it.VatSum)
    const dist = num(it.DistribSum)
    const stck = num(it.StckDstSum)
    const impostos = num(it.Impostos)
    // Total NF SEM Frete = (Price x OpenQty) + VatSum  (nao e LineTotal)
    const semFrete = preco * qtd + vat
    const mercadoria = lineTotal
    // Valor Liquido = (LineTotal + VatSum + DistribSum + StckDstSum) - impostos
    const liquido = mercadoria + vat + dist + stck - impostos
    const docTotal = num(it.DocTotal)
    const nfNovo = tipo === 'DEVNF' ? -docTotal : tipo === 'NFCOMDEV' ? docTotal : semFrete
    return {
      tipo: tipo,
      doc_num: String(it.DocNum || ''),
      doc_entry: parseInt(it.DocEntry, 10),
      line_num: parseInt(it.LineNum, 10),
      doc_date: String(it.DocDate || '').slice(0, 10),
      codigo_cliente: String(it.CardCode || ''),
      nome_cliente: String(it.CardName || ''),
      codigo_item: String(it.ItemCode || ''),
      itms_grp_nam: String(it.ItmsGrpNam || ''),
      descrip: grupoDoItem(it.ItmsGrpNam),
      quantidade: qtd,
      preco_unitario: preco,
      valor_mercadoria: mercadoria,
      total_nf_sem_frete: semFrete,
      total_nf_novo: nfNovo,
      valor_liquido: liquido,
      custo_total: num(it.StockValue),
      serial: String(it.Serial || ''),
      revenda: String(it.Revenda || ''),
      vendedor_revenda: String(it.SlpName || ''),
      municipio: String(it.Municipio || ''),
      estado: String(it.Estado || ''),
      usage: String(it.Usage || ''),
      cfop: String(it.CFOPCode || ''),
      impostos: impostos,
      origem: 'SAP_B1',
    }
  }

  const linhas = []
  for (let i = 0; i < nf.linhas.length; i++) linhas.push(normalizar(nf.linhas[i], 'NF'))
  for (let i = 0; i < dev.linhas.length; i++) linhas.push(normalizar(dev.linhas[i], 'DEVNF'))

  // 10) Totais
  let somaMercadoria = 0
  let somaLiquido = 0
  let somaSemFrete = 0
  let somaNfNovo = 0
  let somaCusto = 0
  let somaImpostos = 0
  const notas = {}
  const clientes = {}
  const porGrupo = {}
  const porEstado = {}
  let qtdNf = 0
  let qtdDev = 0

  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i]
    somaMercadoria += l.valor_mercadoria
    somaLiquido += l.valor_liquido
    somaSemFrete += l.total_nf_sem_frete
    somaNfNovo += l.total_nf_novo
    somaCusto += l.custo_total
    somaImpostos += l.impostos
    notas[l.tipo + '|' + l.doc_entry] = 1
    if (l.tipo === 'NF') qtdNf++
    else qtdDev++

    const ck = l.codigo_cliente
    if (!clientes[ck]) clientes[ck] = { nome: l.nome_cliente, linhas: 0, liquido: 0 }
    clientes[ck].linhas++
    clientes[ck].liquido += l.valor_liquido

    const gk = l.descrip || 'NAO CLASSIFICADO'
    if (!porGrupo[gk]) porGrupo[gk] = { linhas: 0, liquido: 0 }
    porGrupo[gk].linhas++
    porGrupo[gk].liquido += l.valor_liquido

    const ek = l.estado || '??'
    if (!porEstado[ek]) porEstado[ek] = { linhas: 0, liquido: 0 }
    porEstado[ek].linhas++
    porEstado[ek].liquido += l.valor_liquido
  }

  const listaClientes = []
  for (const k in clientes) {
    listaClientes.push({
      codigo: k,
      nome: clientes[k].nome,
      linhas: clientes[k].linhas,
      valor_liquido: Math.round(clientes[k].liquido * 100) / 100,
    })
  }
  listaClientes.sort((a, b) => b.valor_liquido - a.valor_liquido)

  const listaGrupo = []
  for (const k in porGrupo) {
    listaGrupo.push({
      grupo: k,
      linhas: porGrupo[k].linhas,
      valor_liquido: Math.round(porGrupo[k].liquido * 100) / 100,
    })
  }
  listaGrupo.sort((a, b) => b.valor_liquido - a.valor_liquido)

  const listaEstado = []
  for (const k in porEstado) {
    listaEstado.push({
      estado: k,
      linhas: porEstado[k].linhas,
      valor_liquido: Math.round(porEstado[k].liquido * 100) / 100,
    })
  }
  listaEstado.sort((a, b) => b.valor_liquido - a.valor_liquido)

  console.log(
    '[netsales_validar] ' +
      dts +
      '..' +
      dte +
      ' -> ' +
      linhas.length +
      ' linhas (' +
      qtdNf +
      ' NF + ' +
      qtdDev +
      ' DEVNF) em ' +
      msColeta +
      'ms',
  )

  return e.json(200, {
    success: true,
    somente_leitura: true,
    periodo: { de: dts, ate: dte, ano: ano, mes: mes },
    resumo: {
      linhas: linhas.length,
      linhas_nf: qtdNf,
      linhas_devnf: qtdDev,
      notas: Object.keys(notas).length,
      clientes: Object.keys(clientes).length,
      valor_mercadoria: Math.round(somaMercadoria * 100) / 100,
      total_nf_sem_frete: Math.round(somaSemFrete * 100) / 100,
      valor_liquido: Math.round(somaLiquido * 100) / 100,
      total_nf_novo: Math.round(somaNfNovo * 100) / 100,
      custo_total: Math.round(somaCusto * 100) / 100,
      impostos: Math.round(somaImpostos * 100) / 100,
    },
    por_grupo: listaGrupo,
    por_estado: listaEstado.slice(0, 10),
    top_clientes: listaClientes.slice(0, 10),
    amostra: amostra > 0 ? linhas.slice(0, amostra) : [],
    desempenho: {
      login_ms: msLogin,
      coleta_ms: msColeta,
      paginas_nf: nf.paginas,
      paginas_devnf: dev.paginas,
    },
  })
})
