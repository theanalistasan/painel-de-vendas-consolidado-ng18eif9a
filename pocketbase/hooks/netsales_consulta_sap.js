// Valida o SQL de NetSales no Service Layer e, se passar, executa.
//
// Base: resposta do Neo (04/12/2026) — esqueleto VERIFICADO em PRD + rascunho do
// ramo NF. Regras que ele confirmou na prática:
//   - POST /SQLQueries CRIA a consulta salva (nao executa); executar e
//     POST /SQLQueries('CODIGO')/List com {"ParamList":"a='1'&b='2'"} (aspas simples).
//   - SessionId vem no CORPO do /Login -> Cookie: B1SESSION=<SessionId>.
//   - Teto de 20 linhas; TOP e ignorado -> TOP 19 + keyset, nunca $skip.
//   - VALIDADOR (701): SELECT *, CASE WHEN, SUBSTRING, IFNULL em conta, comentario
//     --, nome de tabela qualificado.
//   - DISTINCT passa no validador e QUEBRA na execucao.
//   - Subquery escalar e COUNT(*) FUNCIONAM.
//   - ARMADILHA 704: o Servico casa ParamList com as OCORRENCIAS dos placeholders.
//     :pd aparece 2x na condicao do keyset -> tem de mandar pd DUAS vezes.
//
// SOMENTE LEITURA no painel: nao grava em `netsales`, nao cria registro.
// Cria/apaga uma consulta descartavel no ERP para validar.
//
// GET /backend/v1/netsales/validar?ano=2026&mes=12&modo=validar|coletar
routerAdd('GET', '/backend/v1/netsales/validar', (e) => {
  // Aceita: JWT de admin/servico, superusuario, OU a chave de sincronizacao
  // (SAP_SYNC_KEY) no header X-Sap-Sync-Key — o mesmo padrao das rotas de
  // coleta manual do estoque. Evita depender de uma senha no chat.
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
    const recebida = e.request.header.get('X-Sap-Sync-Key') || ''
    if (esperada && recebida === esperada) autorizado = true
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
  const modo = String(q.modo || 'validar')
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

  // Palavra reservada + aspas: o SL quer aspas simples e '' para escapar apostrofo
  const esc = (v) => String(v).replace(/'/g, "''")

  // Chamada crua. Devolve SO escalares (evita panic de serializacao do proxy json).
  const chamar = (method, path, body, timeout) => {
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
      return { status: st, msg: msg.slice(0, 260) }
    } catch (err) {
      return { status: -1, msg: 'EXCECAO ' + String(err.message || err).slice(0, 180) }
    }
  }

  const pad2 = (n) => (n < 10 ? '0' + n : String(n))
  const ultimoDia = new Date(ano, mes, 0).getDate()
  const de = ano + '-' + pad2(mes) + '-01'
  const ate = ano + '-' + pad2(mes) + '-' + pad2(ultimoDia)

  // ---------- SQL do ramo NF ----------
  // Estrutura do esqueleto verificado (EST_PAINEL/TIPO_CLIENTE_PAINEL) + conteudo
  // do relatorio. Sem CASE, sem SUBSTRING, sem IFNULL, sem nome qualificado,
  // sem comentario, sem DISTINCT. Subquery escalar para o imposto (evita GROUP BY
  // e evita multiplicar linha pelo INV4).
  const COLUNAS_NF =
    'T0."DocEntry" AS "chave", T0."DocNum" AS "numero", T0."DocDate" AS "docdate", ' +
    'T0."CardCode" AS "cliente", T0."CardName" AS "nome_cliente", T0."Serial" AS "serial", ' +
    'T0."U_RSD_VENDEDORREVENDA" AS "revenda", T70."SlpName" AS "vendedor_revenda", ' +
    'T0L."LineNum" AS "linha", T0L."ItemCode" AS "item", T0L."Quantity" AS "qtd", ' +
    'T0L."OpenQty" AS "openqty", T0L."Price" AS "preco", T0L."LineTotal" AS "mercadoria", ' +
    'T0L."VatSum" AS "vat", T0L."DistribSum" AS "distrib", T0L."StckDstSum" AS "stckdst", ' +
    'T0L."StockValue" AS "custo", T0L."Usage" AS "usage", T0L."CFOPCode" AS "cfop", ' +
    'T2B."ItmsGrpNam" AS "grupo_item", T90."Name" AS "municipio", T80."StateS" AS "estado"'

  const JOINS_NF =
    ' FROM "INV1" T0L ' +
    'INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
    'LEFT JOIN "OITM" T2 ON T2."ItemCode" = T0L."ItemCode" ' +
    'LEFT JOIN "OITB" T2B ON T2B."ItmsGrpCod" = T2."ItmsGrpCod" ' +
    'LEFT JOIN "INV12" T80 ON T80."DocEntry" = T0."DocEntry" ' +
    'LEFT JOIN "OSLP" T70 ON T70."SlpCode" = T0."SlpCode" ' +
    'LEFT JOIN "OCNT" T90 ON T90."AbsId" = T80."CountyS" '

  const KEYSET =
    ' AND (T0."DocEntry" > :pd OR (T0."DocEntry" = :pd AND T0L."LineNum" > :pl)) ' +
    'ORDER BY T0."DocEntry", T0L."LineNum"'

  // Variante A: com o filtro de staType na subquery (e o que a formula precisa)
  const IMPOSTO_A =
    '(SELECT SUM(T4."TaxSum") FROM "INV4" T4 WHERE T4."DocEntry" = T0L."DocEntry" ' +
    'AND T4."LineNum" = T0L."LineNum" AND T4."staType" NOT IN (40,41,42)) AS "impostos"'

  // Variante B: subquery crua (Neo nao testou o NOT IN; se A der 701, B e o plano)
  const IMPOSTO_B =
    '(SELECT SUM(T4."TaxSum") FROM "INV4" T4 WHERE T4."DocEntry" = T0L."DocEntry" ' +
    'AND T4."LineNum" = T0L."LineNum") AS "impostos"'

  const WHERE_NF =
    ' WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate ' + 'AND T0."CANCELED" = \'N\'' + KEYSET

  const sqlNFa = 'SELECT TOP 19 ' + COLUNAS_NF + ', ' + IMPOSTO_A + JOINS_NF + WHERE_NF
  const sqlNFb = 'SELECT TOP 19 ' + COLUNAS_NF + ', ' + IMPOSTO_B + JOINS_NF + WHERE_NF

  const CODIGO = 'NSV' + String(Date.now()).slice(-7)
  const variantes = []

  // Seletor: o gateway corta em ~60s e a escada inteira estoura 504.
  // ?so=00 roda so o controle; ?so=01 o primeiro degrau; vazio roda tudo.
  const so = String(q.so || '')
  let idxTeste = -1

  const tentar = (nome, sql) => {
    idxTeste++
    const cod = String(idxTeste).padStart(2, '0')
    if (so && so !== cod) {
      return { nome: nome, chars: sql.length, criar: -2, msg: 'pulado', linhas: 0 }
    }
    const out = { nome: nome, chars: sql.length, criar: 0, msg: '', linhas: 0 }
    chamar('DELETE', "/SQLQueries('" + CODIGO + "')", null, 30)
    const c = chamar(
      'POST',
      '/SQLQueries',
      { SqlCode: CODIGO, SqlName: 'NSV MORPH', SqlText: sql },
      60,
    )
    out.criar = c.status
    out.msg = c.msg
    if (c.status === 201 || c.status === 200 || c.status === 204) {
      const lst = chamar(
        'POST',
        "/SQLQueries('" + CODIGO + "')/List",
        {
          ParamList:
            "de='" +
            esc(de) +
            "'&ate='" +
            esc(ate) +
            "'&pd='" +
            esc(-1) +
            "'&pd='" +
            esc(-1) +
            "'&pl='" +
            esc(-1) +
            "'",
        },
        120,
      )
      out.listar = lst.status
      if (lst.status === 200) {
        out.msg = lst.msg
      } else {
        out.msg = lst.status + ': ' + lst.msg
      }
    }
    variantes.push(out)
    return out
  }

  // Seletor de teste: roda UM por requisicao (o gateway corta em ~60s e a
  // escada inteira estoura). ?so=00|01|...|A|B ; vazio = roda todos.
  const quer = (cod) => !so || so === cod

  if (modo === 'validar') {
    // BISSECCAO: o EST_PAINEL e o controle positivo (o Neo verificou em PRD,
    // roda em producao hoje). Se ELE der 701, o problema e ambiente/credencial.
    // Se ele passar, o problema esta no meu texto e a escada mostra onde.
    if (quer('00'))
      tentar(
        '00_controle_EST_PAINEL',
        'SELECT TOP 20 T1."ItemCode" AS "codigo_item", T1."ItemName" AS "descricao_item", T1."FrgnName" AS "descricao_ingles", T1."MatGrp" AS "codigo_grupo", T1."ItmsGrpCod" AS "codigo_subgrupo", T2."ItmsGrpNam" AS "nome_subgrupo", T1."SWW" AS "item_code", T0."WhsCode" AS "deposito", T0."OnHand" AS "quantidade_estoque", T0."OnOrder" AS "em_transito", T0."IsCommited" AS "pedido_venda", T0."AvgPrice" AS "custo_item", T1."U_ULTIMAVENDA" AS "ultima_venda" FROM "OITM" T1 LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode" LEFT JOIN "OITB" T2 ON T2."ItmsGrpCod" = T1."ItmsGrpCod" WHERE T1."validFor" = \'Y\' AND T0."WhsCode" IN (\'01\',\'20\') AND T1."MatGrp" IN (1,2,4,5,30) AND (T1."ItemCode" > :pc OR (T1."ItemCode" = :pc AND T0."WhsCode" > :pw)) ORDER BY T1."ItemCode", T0."WhsCode"',
      )

    // Escada: isola qual construcao quebra
    tentar('01_uma_coluna', 'SELECT TOP 19 T0."DocEntry" AS "DocEntry" FROM "OINV" T0')

    tentar(
      '02_colunas_renomeadas',
      'SELECT TOP 19 T0."DocEntry" AS "chave", T0."DocNum" AS "numero", ' +
        'T0."DocDate" AS "docdate" FROM "OINV" T0',
    )

    tentar(
      '03_join_inv1',
      'SELECT TOP 19 T0."DocEntry" AS "chave", T0L."LineNum" AS "linha" ' +
        'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry"',
    )

    tentar(
      '04_subquery_inv4',
      'SELECT TOP 19 T0."DocEntry" AS "chave", ' +
        '(SELECT SUM(T4."TaxSum") FROM "INV4" T4 WHERE T4."DocEntry" = T0L."DocEntry" ' +
        'AND T4."LineNum" = T0L."LineNum") AS "impostos" ' +
        'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry"',
    )

    tentar(
      '05_where_data',
      'SELECT TOP 19 T0."DocEntry" AS "chave" FROM "OINV" T0 ' +
        'WHERE T0."DocDate" >= :de AND T0."DocDate" <= :ate',
    )

    tentar(
      '06_keyset',
      'SELECT TOP 19 T0."DocEntry" AS "chave", T0L."LineNum" AS "linha" ' +
        'FROM "INV1" T0L INNER JOIN "OINV" T0 ON T0."DocEntry" = T0L."DocEntry" ' +
        'WHERE (T0."DocEntry" > :pd OR (T0."DocEntry" = :pd AND T0L."LineNum" > :pl)) ' +
        'ORDER BY T0."DocEntry", T0L."LineNum"',
    )

    // C: SQL principal SEM a coluna de impostos (a subquery escalar e 701 aqui)
    tentar('C_sem_imposto', 'SELECT TOP 19 ' + COLUNAS_NF + JOINS_NF + WHERE_NF)

    // D: impostos em consulta separada, agregado por (DocEntry, LineNum)
    tentar(
      'D_impostos_groupby',
      'SELECT TOP 19 T4."DocEntry" AS "chave", T4."LineNum" AS "linha", ' +
        'SUM(T4."TaxSum") AS "impostos" FROM "INV4" T4 ' +
        'WHERE T4."staType" NOT IN (40,41,42) ' +
        'AND (T4."DocEntry" > :pd OR (T4."DocEntry" = :pd AND T4."LineNum" > :pl)) ' +
        'GROUP BY T4."DocEntry", T4."LineNum" ' +
        'ORDER BY T4."DocEntry", T4."LineNum"',
    )

    // E: impostos com JOIN + GROUP BY (sem NOT IN, filtro em JS)
    tentar(
      'E_impostos_groupby_cru',
      'SELECT TOP 19 T4."DocEntry" AS "chave", T4."LineNum" AS "linha", ' +
        'T4."staType" AS "statype", SUM(T4."TaxSum") AS "impostos" FROM "INV4" T4 ' +
        'WHERE (T4."DocEntry" > :pd OR (T4."DocEntry" = :pd AND T4."LineNum" > :pl)) ' +
        'GROUP BY T4."DocEntry", T4."LineNum", T4."staType" ' +
        'ORDER BY T4."DocEntry", T4."LineNum"',
    )

    tentar('A_sem_NOT_IN', sqlNFb)
    tentar('B_com_NOT_IN', sqlNFa)
    chamar('DELETE', "/SQLQueries('" + CODIGO + "')", null, 30)
    chamar('POST', '/Logout', null, 20)

    const aprovadas = []
    for (let i = 0; i < variantes.length; i++) {
      if (variantes[i].criar === 201 || variantes[i].criar === 200 || variantes[i].criar === 204) {
        aprovadas.push(variantes[i].nome)
      }
    }
    return e.json(200, {
      success: true,
      periodo: { de: de, ate: ate },
      aprovadas: aprovadas,
      variantes: variantes,
    })
  }

  // ---------- modo coletar ----------
  const sqlEscolhido = sqlNFb
  const conf = tentar('coleta', sqlEscolhido)
  if (!(conf.criar === 201 || conf.criar === 200 || conf.criar === 204)) {
    chamar('POST', '/Logout', null, 20)
    return e.json(502, { success: false, etapa: 'criar_consulta', variantes: variantes })
  }

  // Paginacao por keyset. Fim = pagina VAZIA.
  const linhas = []
  let pd = -1
  let pl = -1
  let paginas = 0
  const vistos = {}
  let vazias = 0

  for (let p = 1; p <= 260; p++) {
    const lst = chamar(
      'POST',
      "/SQLQueries('" + CODIGO + "')/List",
      {
        ParamList:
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
          "'",
      },
      120,
    )
    paginas = p
    if (lst.status !== 200) {
      chamar('DELETE', "/SQLQueries('" + CODIGO + "')", null, 30)
      chamar('POST', '/Logout', null, 20)
      return e.json(502, {
        success: false,
        etapa: 'listar',
        pagina: p,
        detalhe: lst.status + ': ' + lst.msg,
        linhas_ate_agora: linhas.length,
      })
    }
    // Le a pagina como texto e faz o parse local (evita proxy na resposta)
    let vals = []
    try {
      const res = $http.send({
        url: SAP_URL + "/SQLQueries('" + CODIGO + "')/List",
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        body: JSON.stringify({
          ParamList:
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
            "'",
        }),
        timeout: 120,
      })
      const parsed = JSON.parse(String(res.raw || '{}'))
      vals = parsed.value || []
    } catch (pErr) {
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
        tipo: 'NF',
        chave: doc,
        numero: String(it.numero || ''),
        docdate: String(it.docdate || '').slice(0, 10),
        cliente: String(it.cliente || ''),
        nome_cliente: String(it.nome_cliente || ''),
        serial: String(it.serial || ''),
        revenda: String(it.revenda || ''),
        vendedor_revenda: String(it.vendedor_revenda || ''),
        linha: lin,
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
        impostos: parseFloat(it.impostos) || 0,
      })
      if (doc > pd || (doc === pd && lin > pl)) {
        pd = doc
        pl = lin
      }
    }
    if (novas === 0) break
  }

  chamar('DELETE', "/SQLQueries('" + CODIGO + "')", null, 30)
  chamar('POST', '/Logout', null, 20)

  // Totais (formula validada: liquido = mercadoria + vat + distrib + stckdst - impostos)
  let somaMerc = 0
  let somaLiq = 0
  let somaCusto = 0
  let somaImp = 0
  const clientes = {}
  const notas = {}
  const porEstado = {}
  const porGrupo = {}
  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i]
    const liq = l.mercadoria + l.vat + l.distrib + l.stckdst - l.impostos
    l.valor_liquido = Math.round(liq * 100) / 100
    somaMerc += l.mercadoria
    somaLiq += liq
    somaCusto += l.custo
    somaImp += l.impostos
    notas[l.chave] = 1
    const ck = l.cliente
    if (!clientes[ck]) clientes[ck] = { nome: l.nome_cliente, linhas: 0, liq: 0 }
    clientes[ck].linhas++
    clientes[ck].liq += liq
    const ek = l.estado || '??'
    if (!porEstado[ek]) porEstado[ek] = { linhas: 0, liq: 0 }
    porEstado[ek].linhas++
    porEstado[ek].liq += liq
    const gk = l.grupo_item || 'SEM GRUPO'
    if (!porGrupo[gk]) porGrupo[gk] = { linhas: 0, liq: 0 }
    porGrupo[gk].linhas++
    porGrupo[gk].liq += liq
  }

  const arrClientes = []
  for (const k in clientes) {
    arrClientes.push({
      codigo: k,
      nome: clientes[k].nome,
      linhas: clientes[k].linhas,
      valor_liquido: Math.round(clientes[k].liq * 100) / 100,
    })
  }
  arrClientes.sort((a, b) => b.valor_liquido - a.valor_liquido)

  console.log(
    '[netsales_validar] ' +
      de +
      '..' +
      ate +
      ' -> ' +
      linhas.length +
      ' linhas NF em ' +
      paginas +
      ' paginas',
  )

  return e.json(200, {
    success: true,
    modo: 'coletar',
    somente_leitura: true,
    periodo: { de: de, ate: ate },
    resumo: {
      linhas: linhas.length,
      notas: Object.keys(notas).length,
      clientes: Object.keys(clientes).length,
      valor_mercadoria: Math.round(somaMerc * 100) / 100,
      valor_liquido: Math.round(somaLiq * 100) / 100,
      custo_total: Math.round(somaCusto * 100) / 100,
      impostos: Math.round(somaImp * 100) / 100,
      paginas: paginas,
    },
    por_grupo: (function () {
      const a = []
      for (const k in porGrupo) {
        a.push({
          grupo: k,
          linhas: porGrupo[k].linhas,
          valor_liquido: Math.round(porGrupo[k].liq * 100) / 100,
        })
      }
      a.sort((x, y) => y.valor_liquido - x.valor_liquido)
      return a
    })(),
    top_clientes: arrClientes.slice(0, 10),
    amostra: linhas.slice(0, 3),
  })
})
