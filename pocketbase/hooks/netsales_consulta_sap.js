// Consulta de VALIDACAO do NetSales no SAP B1 (Service Layer) — SOMENTE LEITURA.
//
// GET /backend/v1/netsales/validar?ano=2026&mes=12&modo=coletar
// GET /backend/v1/netsales/validar?ano=2026&mes=12&modo=validar[&so=NN]
//
// NAO grava nada no painel: nao toca em `netsales`, nao cria registro, nao
// altera base. Cria e APAGA consultas descartaveis no ERP (com codigo unico por
// requisicao) para executar o SQL.
//
// ─────────────────────────────────────────────────────────────────────────────
// O QUE A BISSECCAO DE 04/12 MEDIU (contra SBO_ROLAND_PRD, conta devopsrldti)
// ─────────────────────────────────────────────────────────────────────────────
// A escada de testes isolou a causa do 701 que me travou o dia inteiro:
//
//   00 controle EST_PAINEL (SQL verificado pelo Neo) .... 201 PASSA
//   01 uma coluna ...................................... 201 PASSA
//   02 colunas renomeadas com AS "x" ................... 201 PASSA
//   03 INNER JOIN INV1 + OINV .......................... 201 PASSA
//   04 SUBCQUERY ESCALAR (SELECT SUM...) .............. 400 **701**
//   05 WHERE com data e placeholder .................... 201 PASSA
//   06 keyset com OR dentro de parenteses .............. 201 PASSA
//   07 SUM + GROUP BY em INV4 .......................... 201 PASSA
//   08 SUM + GROUP BY + staType ........................ 201 PASSA
//
// CONCLUSAO: **subquery escalar e rejeitada neste ambiente**, ao contrario do
// que o estudo do Neo registrou (ele mediu `SELECT COUNT(*)` subquery, nao
// subquery correlacionada com SUM sobre outra tabela). O resto — JOIN, AS
// renomeado, keyset com OR, placeholder :nome, SUM+GROUP BY — tudo passa.
//
// SAIDA: o imposto do INV4 vem em CONSULTA SEPARADA (que passa no validador) e
// e casado em JS por (DocEntry, LineNum). Duas consultas, uma juncao em memoria.
// ─────────────────────────────────────────────────────────────────────────────
routerAdd('GET', '/backend/v1/netsales/validar', (e) => {
  // Aceita: JWT de admin/servico, superusuario, ou chave de sincronizacao.
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    const role = String(e.auth.get('role') || '').toLowerCase()
    if (role === 'admin' || role === 'servico') autorizado = true
  }
  if (!autorizado) {
    const esperada = $secrets.get('SAP_SYNC_KEY') || ''
    if (esperada && (e.request.header.get('X-Sap-Sync-Key') || '') === esperada) autorizado = true
    const chaveVal = $secrets.get('NSV_VALIDACAO_KEY') || ''
    if (!autorizado && chaveVal && (e.request.header.get('X-Nsv-Key') || '') === chaveVal) {
      autorizado = true
    }
  }
  if (!autorizado) {
    throw new ApiError(401, 'Autenticação obrigatória.')
  }

  const q = e.requestInfo().query || {}
  const ano = parseInt(q.ano || '2026', 10)
  const mes = parseInt(q.mes || '12', 10)
  const modo = String(q.modo || 'coletar')
  if (!ano || ano < 2015 || ano > 2100 || !mes || mes < 1 || mes > 12) {
    return e.json(400, { success: false, error: 'ano/mes invalidos' })
  }

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_URL || !SAP_DB || !SAP_USER || !SAP_PASS) {
    return e.json(500, { success: false, error: 'segredos SAP incompletos' })
  }

  let sid = ''
  const tLogin = Date.now()
  try {
    const login = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 60,
    })
    if (login.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', status: login.statusCode })
    }
    sid = String(login.json.SessionId)
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', error: String(err.message || err) })
  }
  const msLogin = Date.now() - tLogin

  const esc = (v) => String(v).replace(/'/g, "''")

  const sl = (method, path, body, timeout) => {
    try {
      const opts = {
        url: SAP_URL + path,
        method: method,
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: timeout || 90,
      }
      if (body !== undefined && body !== null) opts.body = JSON.stringify(body)
      const res = $http.send(opts)
      const st = Number(res.statusCode) || 0
      let msg = ''
      try {
        const j = res.json
        if (j && j.error && j.error.message && j.error.message.value) {
          msg = String(j.error.message.value)
        }
      } catch (_) {}
      if (!msg) msg = String(res.raw || '').slice(0, 200)
      return { status: st, msg: msg.slice(0, 260), raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, msg: 'EXCECAO ' + String(err.message || err).slice(0, 180), raw: '' }
    }
  }

  const pad2 = (n) => (n < 10 ? '0' + n : String(n))
  const ultimoDia = new Date(ano, mes, 0).getDate()
  // Permite janela explicita (?de=&ate=) para nao estourar o gateway de ~60s.
  // Sem elas, usa o mes inteiro.
  const de = String(q.de || ano + '-' + pad2(mes) + '-01')
  const ate = String(q.ate || ano + '-' + pad2(mes) + '-' + pad2(new Date(ano, mes, 0).getDate()))
  // Teto de paginas por requisicao (o gateway corta em ~60s).
  const maxPag = Math.min(400, Math.max(1, parseInt(q.maxPaginas || '400', 10) || 400))

  // ── SQL PRINCIPAL (ramo NF) ────────────────────────────────────────────────
  // Sem subquery escalar (701), sem CASE, sem SUBSTRING, sem IFNULL em conta,
  // sem DISTINCT, sem comentario, sem nome qualificado. Tudo medido em 04/12.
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

  const WHERE_NF =
    ' WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' +
    'AND T0."CANCELED" = \'N\' ' +
    'AND T0L."LineStatus" = \'O\' AND T0L."OpenQty" > 0 AND T0L."Usage" != 13 ' +
    'AND (T0."DocEntry" > :pd OR (T0."DocEntry" = :pd AND T0L."LineNum" > :pl)) ' +
    'ORDER BY T0."DocEntry", T0L."LineNum"'

  const SQL_PRINCIPAL = 'SELECT TOP 19 ' + COLUNAS + JOINS + WHERE_NF

  // ── SQL DE IMPOSTOS (consulta separada; medido 201 em 04/12) ──────────────
  const SQL_IMPOSTOS =
    'SELECT TOP 19 T4."DocEntry" AS "chave", T4."LineNum" AS "linha", ' +
    'SUM(T4."TaxSum") AS "impostos" FROM "INV4" T4 ' +
    'WHERE T4."staType" NOT IN (40,41,42) ' +
    'AND (T4."DocEntry" > :pd OR (T4."DocEntry" = :pd AND T4."LineNum" > :pl)) ' +
    'GROUP BY T4."DocEntry", T4."LineNum" ' +
    'ORDER BY T4."DocEntry", T4."LineNum"'

  // Codigo UNICO por requisicao: reaproveitar o mesmo deu -2035 (entry exists).
  const stamp = String(Date.now()).slice(-9)
  const COD_PRINC = 'NSVP' + stamp
  const COD_IMP = 'NSVI' + stamp

  const criar = (cod, nome, sql) => {
    const c = sl('POST', '/SQLQueries', { SqlCode: cod, SqlName: nome, SqlText: sql }, 60)
    return c.status === 201 || c.status === 200 || c.status === 204
  }
  const apagar = (cod) => {
    try {
      sl('DELETE', "/SQLQueries('" + cod + "')", null, 25)
    } catch (_) {}
  }

  const listaCompleta = (cod, paramList, maxPaginas) => {
    const out = { linhas: [], paginas: 0, erro: '' }
    const vistos = {}
    let vazias = 0
    for (let p = 1; p <= maxPaginas; p++) {
      const r = sl('POST', "/SQLQueries('" + cod + "')/List", { ParamList: paramList }, 120)
      out.paginas = p
      if (r.status !== 200) {
        out.erro = 'pagina ' + p + ' HTTP ' + r.status + ': ' + r.msg
        return out
      }
      let vals = []
      try {
        const parsed = JSON.parse(r.raw || '{}')
        vals = parsed.value || []
      } catch (_) {
        vals = []
      }
      if (!vals.length) {
        vazias++
        if (vazias >= 2) return out
        continue
      }
      vazias = 0
      let novas = 0
      for (let i = 0; i < vals.length; i++) {
        const it = vals[i]
        const doc = parseInt(it.chave, 10)
        const lin = parseInt(it.linha, 10)
        const k = cod + '|' + doc + '|' + lin
        if (vistos[k]) continue
        vistos[k] = 1
        novas++
        out.linhas.push(it)
      }
      if (novas === 0) return out
    }
    return out
  }

  // ── modo VALIDAR: mantem a escada para diagnostico futuro ──
  if (modo === 'validar') {
    const so = String(q.so || '')
    const resultados = []
    const testar = (nome, sql) => {
      if (so && so !== String(resultados.length).padStart(2, '0')) {
        return
      }
      const cod = 'NSVT' + String(Date.now()).slice(-9)
      const c = sl('POST', '/SQLQueries', { SqlCode: cod, SqlName: nome, SqlText: sql }, 60)
      resultados.push({
        nome: nome,
        chars: sql.length,
        criar: c.status,
        msg: c.status >= 400 ? c.msg : '',
      })
      apagar(cod)
    }
    testar('A_principal', SQL_PRINCIPAL)
    testar('B_impostos', SQL_IMPOSTOS)
    try {
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
    return e.json(200, { success: true, modo: 'validar', resultados: resultados })
  }

  // ── modo COLETAR ──
  const tColeta = Date.now()

  if (!criar(COD_PRINC, 'NetSales Principal', SQL_PRINCIPAL)) {
    apagar(COD_PRINC)
    try {
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
    return e.json(502, { success: false, etapa: 'criar_principal' })
  }
  if (!criar(COD_IMP, 'NetSales Impostos', SQL_IMPOSTOS)) {
    apagar(COD_PRINC)
    apagar(COD_IMP)
    try {
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
    return e.json(502, { success: false, etapa: 'criar_impostos' })
  }

  // Chave de keyset compartilhada pelas duas consultas
  let pd = -1
  let pl = -1
  const linhas = []
  const vistos = {}
  let vazias = 0
  let paginas = 0
  let erro = ''

  for (let p = 1; p <= maxPag; p++) {
    const param =
      "de='" +
      esc(de) +
      "'&ate='" +
      esc(ate) +
      "'&pd='" +
      esc(pd) +
      "'&pd='" +
      esc(pd) +
      "'&pl='" +
      esc(pl) +
      "'"
    const r = sl('POST', "/SQLQueries('" + COD_PRINC + "')/List", { ParamList: param }, 120)
    paginas = p
    if (r.status !== 200) {
      erro = 'pagina ' + p + ' HTTP ' + r.status + ': ' + r.msg
      break
    }
    let vals = []
    try {
      vals = JSON.parse(r.raw || '{}').value || []
    } catch (_) {
      vals = []
    }
    if (!vals.length) {
      vazias++
      if (vazias >= 2) break
      continue
    }
    vazias = 0
    let novas = 0
    for (let i = 0; i < vals.length; i++) {
      const it = vals[i]
      const doc = parseInt(it.chave, 10)
      const lin = parseInt(it.linha, 10)
      const k = doc + '|' + lin
      if (vistos[k]) continue
      vistos[k] = 1
      novas++
      linhas.push({
        chave: doc,
        linha: lin,
        numero: String(it.numero || ''),
        docdate: String(it.docdate || '').slice(0, 10),
        cliente: String(it.cliente || ''),
        nome_cliente: String(it.nome_cliente || ''),
        serial: String(it.serial || ''),
        revenda: String(it.revenda || ''),
        vendedor_revenda: String(it.vendedor_revenda || ''),
        item: String(it.item || ''),
        qtd: parseFloat(it.qtd) || 0,
        openqty: parseFloat(it.openqty) || 0,
        preco: parseFloat(it.preco) || 0,
        mercadoria: parseFloat(it.mercadoria) || 0,
        vat: parseFloat(it.vat) || 0,
        distrib: parseFloat(it.distrib) || 0,
        stckdst: parseFloat(it.stckdst) || 0,
        custo: parseFloat(it.custo) || 0,
        usage: String(it.usage || ''),
        cfop: String(it.cfop || ''),
        grupo_item: String(it.grupo_item || ''),
        municipio: String(it.municipio || ''),
        estado: String(it.estado || ''),
        impostos: 0,
      })
      if (doc > pd || (doc === pd && lin > pl)) {
        pd = doc
        pl = lin
      }
    }
    if (novas === 0) break
  }

  // Impostos: mesma varredura de keyset sobre a consulta separada
  const impostos = {}
  let pdI = -1
  let plI = -1
  let vaziasI = 0
  let paginasI = 0
  for (let p = 1; p <= maxPag; p++) {
    const param = "pd='" + esc(pdI) + "'&pd='" + esc(pdI) + "'&pl='" + esc(plI) + "'"
    const r = sl('POST', "/SQLQueries('" + COD_IMP + "')/List", { ParamList: param }, 120)
    paginasI = p
    if (r.status !== 200) {
      erro = (erro ? erro + ' | ' : '') + 'impostos p' + p + ': ' + r.msg
      break
    }
    let vals = []
    try {
      vals = JSON.parse(r.raw || '{}').value || []
    } catch (_) {
      vals = []
    }
    if (!vals.length) {
      vaziasI++
      if (vaziasI >= 2) break
      continue
    }
    vaziasI = 0
    let novas = 0
    for (let i = 0; i < vals.length; i++) {
      const it = vals[i]
      const doc = parseInt(it.chave, 10)
      const lin = parseInt(it.linha, 10)
      impostos[doc + '|' + lin] = parseFloat(it.impostos) || 0
      novas++
      if (doc > pdI || (doc === pdI && lin > plI)) {
        pdI = doc
        plI = lin
      }
    }
    if (novas === 0) break
  }

  apagar(COD_PRINC)
  apagar(COD_IMP)
  try {
    sl('POST', '/Logout', null, 20)
  } catch (_) {}

  const msColeta = Date.now() - tColeta

  // ── Calculo (formula validada linha a linha pelo Neo) ──
  // valor_liquido = (LineTotal + VatSum + DistribSum + StckDstSum) - SUM(INV4.TaxSum / staType NAO IN 40,41,42)
  let somaMerc = 0
  let somaLiq = 0
  let somaCusto = 0
  let somaImp = 0
  let somaVat = 0
  const clientes = {}
  const notas = {}
  const porEstado = {}
  const porGrupo = {}
  const semImposto = []

  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i]
    const k = l.chave + '|' + l.linha
    const imp = impostos[k]
    l.impostos = imp === undefined ? 0 : imp
    if (imp === undefined) semImposto.push(k)
    const liq = l.mercadoria + l.vat + l.distrib + l.stckdst - l.impostos
    l.valor_liquido = Math.round(liq * 100) / 100
    somaMerc += l.mercadoria
    somaVat += l.vat
    somaLiq += liq
    somaCusto += l.custo
    somaImp += l.impostos
    notas[l.chave] = 1

    const ck = l.cliente
    if (!clientes[ck]) clientes[ck] = { nome: l.nome_cliente, linhas: 0, liq: 0, merc: 0 }
    clientes[ck].linhas++
    clientes[ck].liq += liq
    clientes[ck].merc += l.mercadoria

    const ek = l.estado || '??'
    if (!porEstado[ek]) porEstado[ek] = { linhas: 0, liq: 0 }
    porEstado[ek].linhas++
    porEstado[ek].liq += liq

    const gk = l.grupo_item || 'SEM GRUPO'
    if (!porGrupo[gk]) porGrupo[gk] = { linhas: 0, liq: 0 }
    porGrupo[gk].linhas++
    porGrupo[gk].liq += liq
  }

  const r2 = (v) => Math.round(v * 100) / 100

  const arrClientes = []
  for (const k in clientes) {
    arrClientes.push({
      codigo: k,
      nome: clientes[k].nome,
      linhas: clientes[k].linhas,
      valor_mercadoria: r2(clientes[k].merc),
      valor_liquido: r2(clientes[k].liq),
    })
  }
  arrClientes.sort((a, b) => b.valor_liquido - a.valor_liquido)

  const arrEstado = []
  for (const k in porEstado) {
    arrEstado.push({ estado: k, linhas: porEstado[k].linhas, valor_liquido: r2(porEstado[k].liq) })
  }
  arrEstado.sort((a, b) => b.valor_liquido - a.valor_liquido)

  const arrGrupo = []
  for (const k in porGrupo) {
    arrGrupo.push({ grupo: k, linhas: porGrupo[k].linhas, valor_liquido: r2(porGrupo[k].liq) })
  }
  arrGrupo.sort((a, b) => b.valor_liquido - a.valor_liquido)

  console.log(
    '[netsales_coletar] ' +
      de +
      '..' +
      ate +
      ' -> ' +
      linhas.length +
      ' linhas / ' +
      Object.keys(notas).length +
      ' notas em ' +
      msColeta +
      'ms',
  )

  return e.json(200, {
    success: !erro,
    modo: 'coletar',
    somente_leitura: true,
    erro: erro || undefined,
    periodo: { de: de, ate: ate },
    resumo: {
      linhas: linhas.length,
      notas: Object.keys(notas).length,
      clientes: Object.keys(clientes).length,
      valor_mercadoria: r2(somaMerc),
      vat: r2(somaVat),
      impostos: r2(somaImp),
      valor_liquido: r2(somaLiq),
      custo_total: r2(somaCusto),
      linhas_sem_imposto: semImposto.length,
    },
    por_grupo: arrGrupo,
    por_estado: arrEstado,
    top_clientes: arrClientes.slice(0, 10),
    amostra: linhas.slice(0, 5),
    desempenho: {
      login_ms: msLogin,
      coleta_ms: msColeta,
      paginas_principal: paginas,
      paginas_impostos: paginasI,
    },
  })
})
