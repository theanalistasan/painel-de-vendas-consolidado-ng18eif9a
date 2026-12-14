// Endpoints para Pedidos em Aberto:
// 1. POST /backend/v1/pedidos-abertos/list - Listagem paginada com filtros, busca e ordenação
// 2. POST /backend/v1/pedidos-abertos/stats - KPIs e Ranking de clientes com ritmo de compra vs vendas realizadas
// 3. GET  /backend/v1/pedidos-abertos/por-cliente - Agregado por cliente (GROUP BY) para a Visão Canais
//
// O filtro "Tipo de Cliente" é resolvido por um builder INLINE em cada handler,
// via subconsulta em tipos_cliente. Não referenciar helper de outro arquivo: os
// callbacks de rota rodam em VM separado e não enxergam declarações externas
// (bug 0.0.373 — "Cannot read property 'buildClause' of undefined or null").

routerAdd(
  'POST',
  '/backend/v1/pedidos-abertos/list',
  (e) => {
    const body = e.requestInfo().body || {}
    const page = Math.max(1, parseInt(body.page, 10) || 1)
    const perPage = Math.min(2000, Math.max(1, parseInt(body.perPage, 10) || 20))
    const offset = (page - 1) * perPage

    // Cache server-side curto (padrão __skipDashboardCache): o front repete a MESMA
    // requisição (mesma página/filtros/ordenação) em cargas escalonadas e remounts;
    // repetições idênticas dentro de 60s são servidas do cache sem varrer a base.
    const PA_LIST_TTL_MS = 60000
    const paListCacheKey = 'pa-list:' + JSON.stringify(body)
    try {
      if (typeof globalThis !== 'undefined' && globalThis) {
        if (
          !globalThis.__skipPedidosAbertosCache ||
          typeof globalThis.__skipPedidosAbertosCache.get !== 'function'
        ) {
          globalThis.__skipPedidosAbertosCache = new Map()
        }
        const hit = globalThis.__skipPedidosAbertosCache.get(paListCacheKey)
        // Só serve do cache se o payload é válido (tem array de items) — nunca
        // serve um resultado vazio/zerado gravado por uma execução que falhou.
        if (hit && hit.expiresAt > Date.now() && hit.data && Array.isArray(hit.data.items)) {
          return e.json(200, hit.data)
        }
      }
    } catch (cacheChkErr) {
      console.warn('pedidos_abertos list: cache read warning:', cacheChkErr)
    }

    const sortField = body.sortField || 'data_pedido'
    const sortDir = body.sortDirection === 'asc' ? 'ASC' : 'DESC'
    const f = body.filters || {}

    const sqlEsc = (s) => String(s).replace(/'/g, "''")

    // Cláusulas WHERE
    const whereClauses = []

    // 1. Filtros de Canal (Canal, Clientes do Canal, Deploy, Inside, É Canal)
    const canaisFilter = Array.isArray(f.canal) ? f.canal : f.canal ? [f.canal] : []
    const canalClientesFilter = Array.isArray(f.canalClientes)
      ? f.canalClientes
      : f.canalClientes
        ? [f.canalClientes]
        : []
    const deployFilter = Array.isArray(f.deploy) ? f.deploy : f.deploy ? [f.deploy] : []
    const insideFilter = Array.isArray(f.inside) ? f.inside : f.inside ? [f.inside] : []
    const ehCanalFilter =
      f.ehCanal !== undefined && f.ehCanal !== null ? String(f.ehCanal).trim() : ''

    const hasCanalFilter = canaisFilter.length > 0
    const hasCanalClientesFilter = canalClientesFilter.length > 0
    const hasDeployFilter = deployFilter.length > 0 && !deployFilter.includes('TODOS')
    const hasInsideFilter = insideFilter.length > 0

    // Filtro "É Canal": 'sim' | 'nao' | '' (ou 'todos')
    if (ehCanalFilter === 'sim' || ehCanalFilter === 'true' || ehCanalFilter === 'SIM') {
      try {
        const canaisCodRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app
          .db()
          .newQuery(
            "SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
          )
          .all(canaisCodRows)
        const simCods = []
        const simNomes = []
        for (let sc = 0; sc < canaisCodRows.length; sc++) {
          const cod = (canaisCodRows[sc].cc || '').trim().toUpperCase()
          const nom = (canaisCodRows[sc].nc || '').trim()
          if (cod && cod !== '-') simCods.push(cod)
          if (nom) simNomes.push(nom)
        }
        if (simCods.length > 0 || simNomes.length > 0) {
          const sub = []
          if (simCods.length > 0) {
            sub.push(
              'UPPER(TRIM(codigo_cliente)) IN (' +
                simCods.map((c) => "'" + sqlEsc(c) + "'").join(',') +
                ')',
            )
          }
          if (simNomes.length > 0) {
            sub.push(
              'nome_cliente IN (' + simNomes.map((n) => "'" + sqlEsc(n) + "'").join(',') + ')',
            )
          }
          // Também aceita se nome_canal já estiver preenchido no pedido
          sub.push("(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')")
          whereClauses.push('(' + sub.join(' OR ') + ')')
        } else {
          whereClauses.push("(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')")
        }
      } catch (ecErr) {
        console.warn('pedidos_abertos list: filtro ehCanal sim warning:', ecErr)
      }
    } else if (
      ehCanalFilter === 'nao' ||
      ehCanalFilter === 'false' ||
      ehCanalFilter === 'NAO' ||
      ehCanalFilter === 'Não'
    ) {
      try {
        const canaisCodRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app
          .db()
          .newQuery(
            "SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
          )
          .all(canaisCodRows)
        const simCods = []
        const simNomes = []
        for (let sc = 0; sc < canaisCodRows.length; sc++) {
          const cod = (canaisCodRows[sc].cc || '').trim().toUpperCase()
          const nom = (canaisCodRows[sc].nc || '').trim()
          if (cod && cod !== '-') simCods.push(cod)
          if (nom) simNomes.push(nom)
        }
        const notSub = []
        if (simCods.length > 0) {
          notSub.push(
            'UPPER(TRIM(codigo_cliente)) NOT IN (' +
              simCods.map((c) => "'" + sqlEsc(c) + "'").join(',') +
              ')',
          )
        }
        if (simNomes.length > 0) {
          notSub.push(
            'nome_cliente NOT IN (' + simNomes.map((n) => "'" + sqlEsc(n) + "'").join(',') + ')',
          )
        }
        notSub.push("(nome_canal IS NULL OR TRIM(nome_canal) = '')")
        whereClauses.push('(' + notSub.join(' AND ') + ')')
      } catch (ecErr) {
        console.warn('pedidos_abertos list: filtro ehCanal nao warning:', ecErr)
      }
    }

    if (hasCanalFilter || hasCanalClientesFilter || hasDeployFilter || hasInsideFilter) {
      try {
        const ccWhere = [
          "(eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
        ]

        if (hasCanalFilter) {
          const list = canaisFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhere.push('nome_canal IN (' + list + ')')
        }
        if (hasCanalClientesFilter) {
          const list = canalClientesFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhere.push('nome_cliente IN (' + list + ')')
        }
        if (hasDeployFilter) {
          const depConds = []
          for (let d = 0; d < deployFilter.length; d++) {
            const rawDep = String(deployFilter[d]).trim().toUpperCase()
            if (rawDep.indexOf('AGIS') >= 0) depConds.push("UPPER(deploy) LIKE '%AGIS%'")
            else if (rawDep.indexOf('ROLAND') >= 0) depConds.push("UPPER(deploy) LIKE '%ROLAND%'")
            else if (rawDep === 'NENHUM' || rawDep === 'SEM DEPLOY')
              depConds.push("(deploy IS NULL OR deploy = '' OR UPPER(deploy) = 'NENHUM')")
          }
          if (depConds.length > 0) ccWhere.push('(' + depConds.join(' OR ') + ')')
        }
        if (hasInsideFilter) {
          const insideSqlList = insideFilter
            .map((ins) => "'" + sqlEsc(String(ins).trim().toUpperCase()) + "'")
            .join(',')
          ccWhere.push(
            "(UPPER(TRIM(COALESCE(inside, ''))) IN (" +
              insideSqlList +
              ") OR UPPER(TRIM(COALESCE(responsavel, ''))) IN (" +
              insideSqlList +
              '))',
          )
        }
        const ccQuery =
          'SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE ' +
          ccWhere.join(' AND ')
        const ccRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app.db().newQuery(ccQuery).all(ccRows)

        const matchedCodigos = []
        const matchedNomes = []
        for (let k = 0; k < ccRows.length; k++) {
          const cod = (ccRows[k].cc || '').trim().toUpperCase()
          const nom = (ccRows[k].nc || '').trim()
          if (cod && cod !== '-') matchedCodigos.push(cod)
          if (nom) matchedNomes.push(nom)
        }

        if (matchedCodigos.length > 0 || matchedNomes.length > 0) {
          const sub = []
          if (matchedCodigos.length > 0) {
            // Tolerante a maiúsculas e espaços no código do cliente
            sub.push(
              'UPPER(TRIM(codigo_cliente)) IN (' +
                matchedCodigos.map((c) => "'" + sqlEsc(c) + "'").join(',') +
                ')',
            )
          }
          if (matchedNomes.length > 0) {
            sub.push(
              'nome_cliente IN (' + matchedNomes.map((n) => "'" + sqlEsc(n) + "'").join(',') + ')',
            )
          }
          whereClauses.push('(' + sub.join(' OR ') + ')')
        } else {
          whereClauses.push('1=0')
        }
      } catch (err) {
        console.warn('pedidos_abertos list: filtro canal warning:', err)
      }
    }

    // 2. Filtro temporal por data_pedido quando aplicável
    if (f.dataDe) {
      whereClauses.push("data_pedido >= '" + sqlEsc(f.dataDe) + "'")
    }
    if (f.dataAte) {
      whereClauses.push("data_pedido <= '" + sqlEsc(f.dataAte) + "'")
    }
    if (Array.isArray(f.ano) && f.ano.length > 0) {
      const anosSql = f.ano.map((a) => "'" + sqlEsc(a) + "'").join(',')
      whereClauses.push('substr(data_pedido, 1, 4) IN (' + anosSql + ')')
    }
    if (Array.isArray(f.mes) && f.mes.length > 0) {
      const mesesSql = f.mes.map((m) => "'" + String(m).padStart(2, '0') + "'").join(',')
      whereClauses.push('substr(data_pedido, 6, 2) IN (' + mesesSql + ')')
    }

    // 3. Filtro por Tipo de Item (grupo_item bruto) — aceita array ou string "A,B,C"
    const tipoItemNorm = Array.isArray(f.tipoItem)
      ? f.tipoItem
      : f.tipoItem
        ? String(f.tipoItem).split(',')
        : []
    if (tipoItemNorm.length > 0) {
      const gruposSql = tipoItemNorm
        .map((g) => String(g).trim())
        .filter((g) => g !== '')
        .map((g) => "'" + sqlEsc(g) + "'")
        .join(',')
      if (gruposSql) {
        whereClauses.push('grupo_item IN (' + gruposSql + ')')
      }
    }

    // 3b. Filtro por Grupo do Item (categoria DERIVADA de grupo_item; vazio = todos)
    const giFilter = Array.isArray(f.grupoItem)
      ? f.grupoItem
      : f.grupoItem
        ? String(f.grupoItem).split(',')
        : []
    const giNorm = giFilter.map((g) => String(g).trim()).filter((g) => g !== '')
    if (giNorm.length > 0) {
      const giSql = giNorm.map((g) => "'" + sqlEsc(g) + "'").join(',')
      // Fallback p/ registros antigos: quando grupo_item_derivado está vazio,
      // deriva na hora a partir do grupo_item (mesma regra do import).
      whereClauses.push(
        "((COALESCE(grupo_item_derivado, '') != '' AND grupo_item_derivado IN (" +
          giSql +
          ")) OR (COALESCE(grupo_item_derivado, '') = '' AND CASE " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE 'INK%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%TINTA%' THEN 'Tintas' " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE '%ACESSOR%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%ACCESS%' THEN 'Acessórios' " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE '%PECA%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%PEÇA%' THEN 'Peças' " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE 'EQUIP%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%EQUIPAMENTO%' THEN 'Equipamentos' " +
          "ELSE 'Outros' END IN (" +
          giSql +
          ')))',
      )
    }

    // Filtro por Tipo de Cliente — resolvido via tipos_cliente (subconsulta por
    // codigo_pn normalizado); o campo local tipo_cliente não é populado.
    const tcListClause = (function (filtro) {
      try {
        const escTc = (s) => String(s).replace(/'/g, "''")
        const lista = Array.isArray(filtro) ? filtro : filtro ? [filtro] : []
        const vals = lista
          .map((v) =>
            String(v == null ? '' : v)
              .trim()
              .toUpperCase(),
          )
          .filter((v) => v && v !== 'TODOS')
        const isSem = (v) =>
          v === 'SEM INFORMACAO' || v === 'SEM INFORMAÇÃO' || v === 'VAZIO' || v === 'SEM TIPO'
        const semInfo = vals.some(isSem)
        const tipos = vals.filter((v) => !isSem(v)).filter((v, i, a) => a.indexOf(v) === i)
        if (tipos.length === 0 && !semInfo) return ''
        const sub = (extra) =>
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente " +
          "WHERE COALESCE(tipo_cliente,'') != '' AND COALESCE(codigo_pn,'') != ''" +
          extra
        const conds = []
        if (tipos.length > 0) {
          const inList = tipos.map((t) => "'" + escTc(t) + "'").join(',')
          conds.push(
            'UPPER(TRIM(codigo_cliente)) IN (' +
              sub(" AND UPPER(TRIM(COALESCE(tipo_cliente,''))) IN (" + inList + ')') +
              ')',
          )
        }
        if (semInfo) {
          conds.push(
            "(codigo_cliente IS NULL OR codigo_cliente = '' OR UPPER(TRIM(codigo_cliente)) NOT IN (" +
              sub('') +
              '))',
          )
        }
        return conds.length > 0 ? '(' + conds.join(' OR ') + ')' : '1 = 0'
      } catch (tcfErr) {
        console.warn('tipo_cliente filtro: falha ao montar cláusula:', tcfErr)
        return ''
      }
    })(f.tipoCliente)
    if (tcListClause) {
      whereClauses.push(tcListClause)
    }

    // Filtro por Status do Cadastro (ex: Ativo)
    const statusCadastroFilter = Array.isArray(f.statusCadastro)
      ? f.statusCadastro
      : f.statusCadastro
        ? [f.statusCadastro]
        : []
    if (statusCadastroFilter.length > 0 && !statusCadastroFilter.includes('TODOS')) {
      const scConds = []
      const scValues = []
      for (let scIdx = 0; scIdx < statusCadastroFilter.length; scIdx++) {
        const val = String(statusCadastroFilter[scIdx]).trim()
        if (
          val.toUpperCase() === 'SEM INFORMACAO' ||
          val.toUpperCase() === 'VAZIO' ||
          val.toUpperCase() === 'SEM STATUS'
        ) {
          scConds.push("(status_cadastro IS NULL OR status_cadastro = '')")
        } else if (val) {
          scValues.push("'" + sqlEsc(val) + "'")
        }
      }
      if (scValues.length > 0) {
        scConds.push('status_cadastro IN (' + scValues.join(',') + ')')
      }
      if (scConds.length > 0) {
        whereClauses.push('(' + scConds.join(' OR ') + ')')
      }
    }

    // Filtro por Tipo de PN (ex: Cliente)
    const tipoPnFilter = Array.isArray(f.tipoPn) ? f.tipoPn : f.tipoPn ? [f.tipoPn] : []
    if (tipoPnFilter.length > 0 && !tipoPnFilter.includes('TODOS')) {
      const tpnConds = []
      const tpnValues = []
      for (let tpnIdx = 0; tpnIdx < tipoPnFilter.length; tpnIdx++) {
        const val = String(tipoPnFilter[tpnIdx]).trim()
        if (
          val.toUpperCase() === 'SEM INFORMACAO' ||
          val.toUpperCase() === 'VAZIO' ||
          val.toUpperCase() === 'SEM TIPO'
        ) {
          tpnConds.push("(tipo_pn IS NULL OR tipo_pn = '')")
        } else if (val) {
          tpnValues.push("'" + sqlEsc(val) + "'")
        }
      }
      if (tpnValues.length > 0) {
        tpnConds.push('tipo_pn IN (' + tpnValues.join(',') + ')')
      }
      if (tpnConds.length > 0) {
        whereClauses.push('(' + tpnConds.join(' OR ') + ')')
      }
    }

    // ── FILTRO POR DEPÓSITO (pedido do Silvio, 09/12/2026) ─────────────
    //
    // POR QUE: ele quer escolher um depósito e ver os pedidos em aberto com
    // itens DAQUELE depósito. O campo `deposito` da própria linha NÃO serve:
    // em 919 linhas da carteira, 913 estão em '01' e 6 em '90' — é o depósito
    // de faturamento do pedido, não onde o item está. Filtrar por ele daria
    // sempre a mesma lista.
    //
    // O que responde a pergunta é "onde este item TEM saldo", e essa leitura
    // vem da estoque_sap (alimentada pelo OITW do SAP, com os 9 depósitos
    // coletados desde 08/12).
    //
    // ARMADILHA DE FORMATO: estoque_sap guarda o depósito sem zero à esquerda
    // ('1', '20'), enquanto pedidos_abertos usa '01' e '90'. Por isso comparo
    // sempre normalizado.
    const depositoNormSql = (col) =>
      'CASE WHEN substr(TRIM(' +
      col +
      "), 1, 1) = '0' THEN substr(TRIM(" +
      col +
      '), 2) ELSE TRIM(' +
      col +
      ') END'
    const depFilter = Array.isArray(f.deposito)
      ? f.deposito
      : f.deposito
        ? String(f.deposito).split(',')
        : []
    const depNorm = depFilter
      .map((d) => String(d == null ? '' : d).trim())
      .filter((d) => d !== '' && d !== 'TODOS')
      .map((d) => (d.charAt(0) === '0' ? d.substring(1) : d))
      .filter((d, i, a) => a.indexOf(d) === i)
    if (depNorm.length > 0) {
      // PERFORMANCE (medido 09/12): um EXISTS correlacionado com UPPER/TRIM dos
      // DOIS lados anula o índice de estoque_sap e a listagem levou 7,2 s;
      // o stats levou 28,8 s e o gateway cortou (broken pipe) — a tela então
      // exibia "0 pedidos" com o filtro aplicado. Trocado por uma consulta
      // única que materializa os códigos do depósito e um IN simples.
      const depCods = []
      try {
        const codRows = arrayOf(new DynamicModel({ ci: '' }))
        $app
          .db()
          .newQuery(
            'SELECT DISTINCT codigo_item AS ci FROM estoque_sap WHERE ' +
              depositoNormSql('deposito') +
              ' IN (' +
              depNorm.map((d) => "'" + sqlEsc(d) + "'").join(',') +
              ') AND COALESCE(quantidade_estoque, 0) > 0',
          )
          .all(codRows)
        for (let cIdx = 0; cIdx < codRows.length; cIdx++) {
          const ci = (codRows[cIdx].ci || '').trim()
          if (ci) depCods.push(ci)
        }
      } catch (depCodsErr) {
        console.warn('pedidos_abertos list: deposito codigos err:', depCodsErr)
      }
      if (depCods.length === 0) {
        whereClauses.push('1=0')
      } else {
        whereClauses.push(
          "UPPER(TRIM(COALESCE(codigo_item, ''))) IN (" +
            depCods.map((c) => "'" + sqlEsc(c.toUpperCase()) + "'").join(',') +
            ')',
        )
      }
    }

    // TAREFA 1: Desabilitar o produto "SERVICOS" em todas as visões
    whereClauses.push("(UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS')")

    // 4. Busca textual (busca rápida em pedido, cliente, item)
    const search = (body.search || f.search || '').trim()
    if (search) {
      const sEsc = sqlEsc(search)
      whereClauses.push(
        "(numero_pedido LIKE '%" +
          sEsc +
          "%' OR nome_cliente LIKE '%" +
          sEsc +
          "%' OR codigo_cliente LIKE '%" +
          sEsc +
          "%' OR codigo_item LIKE '%" +
          sEsc +
          "%' OR descricao_item LIKE '%" +
          sEsc +
          "%')",
      )
    }

    const whereSql = whereClauses.length > 0 ? ' WHERE ' + whereClauses.join(' AND ') : ''

    // Mapeamento seguro de campos para ordenação
    const allowedSortCols = {
      numero_pedido: 'numero_pedido',
      data_pedido: 'data_pedido',
      codigo_vendedor: 'codigo_vendedor',
      nome_vendedor: 'nome_vendedor',
      nome_cliente: 'nome_cliente',
      codigo_cliente: 'codigo_cliente',
      nome_canal: 'nome_canal',
      codigo_item: 'codigo_item',
      descricao_item: 'descricao_item',
      grupo_item: 'grupo_item',
      qtd_aberto: 'qtd_aberto',
      preco_apos_desconto: 'preco_apos_desconto',
      valor_em_aberto: 'valor_em_aberto',
      status_linha: 'status_linha',
      linha: 'linha',
    }
    const safeSortCol = allowedSortCols[sortField] || 'data_pedido'
    const orderSql = ' ORDER BY ' + safeSortCol + ' ' + sortDir + ', id ASC'

    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const toInt = (v) => {
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    // Totalizadores
    let totalItems = 0
    let totalValor = 0
    let totalQtd = 0
    let countOk = true
    try {
      // Usamos string vazia para todos os campos numéricos no DynamicModel
      // porque o Go PocketBase converte qualquer float64 para string de forma 100% segura sem tentar int64 scan!
      const countRows = arrayOf(
        new DynamicModel({
          c: '',
          v: '',
          q: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS c, CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS v, CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS q FROM pedidos_abertos' +
            whereSql,
        )
        .all(countRows)
      if (countRows.length > 0) {
        totalItems = toInt(countRows[0].c)
        totalValor = toNum(countRows[0].v)
        totalQtd = toNum(countRows[0].q)
      }
    } catch (cErr) {
      console.warn('pedidos_abertos list: count err:', cErr)
      countOk = false
    }

    // Itens paginados
    const items = []
    try {
      const querySql =
        'SELECT id, numero_pedido, data_pedido, codigo_cliente, nome_cliente, usuario_emitente, ' +
        "COALESCE(grupo_emissor, '') AS grupo_emissor, COALESCE(grupo_vendedor, '') AS grupo_vendedor, " +
        'CAST(COALESCE(linha, 1) AS INTEGER) AS linha, codigo_item, descricao_item, grupo_item, ' +
        'CAST(COALESCE(qtd_solicitada, 0.0) AS REAL) AS qtd_solicitada, status_linha, ' +
        'CAST(COALESCE(qtd_aberto, 0.0) AS REAL) AS qtd_aberto, ' +
        'CAST(COALESCE(em_estoque, 0.0) AS REAL) AS em_estoque, ' +
        'CAST(COALESCE(em_transito, 0.0) AS REAL) AS em_transito, ' +
        // Outros depósitos vendáveis (08/12/2026): alimentam o sub-grupo
        // "Aberta (zero e outros depósitos)" — ver migration 1742900430.
        'CAST(COALESCE(em_estoque_outros, 0.0) AS REAL) AS em_estoque_outros, ' +
        'CAST(COALESCE(em_transito_outros, 0.0) AS REAL) AS em_transito_outros, ' +
        "COALESCE(deposito_outros, '') AS deposito_outros, " +
        'CAST(COALESCE(deposito_outros_qtd, 0.0) AS REAL) AS deposito_outros_qtd, ' +
        'deposito, ' +
        'CAST(COALESCE(preco_unitario, 0.0) AS REAL) AS preco_unitario, ' +
        'CAST(COALESCE(desconto_percentual, 0.0) AS REAL) AS desconto_percentual, ' +
        'CAST(COALESCE(preco_apos_desconto, 0.0) AS REAL) AS preco_apos_desconto, ' +
        'status, ' +
        'CAST(COALESCE(valor_em_aberto, 0.0) AS REAL) AS valor_em_aberto, ' +
        'nome_canal, deploy, inside, status_cadastro, tipo_pn, tipo_cliente, origem, data_carga, ' +
        "COALESCE(codigo_vendedor, '') AS codigo_vendedor, " +
        "COALESCE(nome_vendedor, '') AS nome_vendedor " +
        'FROM pedidos_abertos' +
        whereSql +
        orderSql +
        ' LIMIT ' +
        perPage +
        ' OFFSET ' +
        offset

      const rows = arrayOf(
        new DynamicModel({
          id: '',
          numero_pedido: '',
          data_pedido: '',
          codigo_vendedor: '',
          nome_vendedor: '',
          codigo_cliente: '',
          nome_cliente: '',
          usuario_emitente: '',
          linha: '',
          codigo_item: '',
          descricao_item: '',
          grupo_item: '',
          qtd_solicitada: '',
          status_linha: '',
          qtd_aberto: '',
          em_estoque: '',
          em_transito: '',
          deposito: '',
          preco_unitario: '',
          desconto_percentual: '',
          preco_apos_desconto: '',
          status: '',
          valor_em_aberto: '',
          nome_canal: '',
          deploy: '',
          inside: '',
          status_cadastro: '',
          tipo_pn: '',
          tipo_cliente: '',
          grupo_emissor: '',
          grupo_vendedor: '',
          origem: '',
          data_carga: '',
        }),
      )
      $app.db().newQuery(querySql).all(rows)

      // ── SALDO DO DEPÓSITO 30 (pedido do Silvio, 09/12/2026) ──────────
      //
      // O Silvio pediu para mostrar, na coluna Estoque/Trânsito, a
      // quantidade quando o item também existe no depósito 30 (Terceiros).
      //
      // POR QUE AQUI E NÃO NA COLETA: o campo `em_estoque_outros` da coleta
      // vem do `ItemWarehouseInfoCollection` da API /Items, que devolve só os
      // depósitos que o CADASTRO do item conhece — o depósito 30 do OITW não
      // aparece, e por isso aquele campo está zero na prática (VG4-540 é a
      // prova: 1 un no 30 no Estoque Real, 0 na carteira).
      //
      // A fonte confiável é a estoque_sap, alimentada pelo OITW. Leio só os
      // itens com saldo diferente de zero (41 hoje) num Map e casar item por
      // item é O(1) — sem subconsulta correlacionada, que já custou 7 s numa
      // versão anterior deste arquivo.
      const mapDep30 = {}
      try {
        const d30Rows = arrayOf(new DynamicModel({ ci: '', q: '' }))
        $app
          .db()
          .newQuery(
            'SELECT codigo_item AS ci, CAST(COALESCE(quantidade_estoque, 0.0) AS REAL) AS q ' +
              'FROM estoque_sap WHERE ' +
              "(CASE WHEN substr(TRIM(deposito), 1, 1) = '0' THEN substr(TRIM(deposito), 2) ELSE TRIM(deposito) END) = '30' " +
              'AND COALESCE(quantidade_estoque, 0) != 0',
          )
          .all(d30Rows)
        for (let d30i = 0; d30i < d30Rows.length; d30i++) {
          const ci = String(d30Rows[d30i].ci || '')
            .trim()
            .toUpperCase()
          if (ci) mapDep30[ci] = toNum(d30Rows[d30i].q)
        }
      } catch (d30Err) {
        console.warn('pedidos_abertos list: saldo dep30 err:', d30Err)
      }

      // ── SALDO DO DEPÓSITO 01 (botão "Com Estoque", 11/12/2026) ──────────
      //
      // POR QUE PRECISA DE UM CAMPO NOVO: `em_estoque` NÃO é o saldo do depósito
      // 01 — é o saldo do depósito DA LINHA do pedido (a coleta casa o
      // WarehouseCode da linha com o ItemWarehouseInfoCollection). Hoje isso dá
      // no mesmo porque 531 das 537 linhas abertas são do '01', mas os pedidos de
      // envio direto (depósito 90) cairiam com saldo 0 no 01 mesmo o item
      // existindo lá.
      //
      // Só as linhas do 01 e do 30 interessam ao filtro: derivo `tem_estoque_1_30`
      // aqui, uma vez por linha, para o front não refazer a conta em cada filtro
      // e cada contador da cascata.
      const mapDep01 = {}
      try {
        const d01Rows = arrayOf(new DynamicModel({ ci: '', q: '' }))
        $app
          .db()
          .newQuery(
            'SELECT codigo_item AS ci, CAST(COALESCE(quantidade_estoque, 0.0) AS REAL) AS q ' +
              'FROM estoque_sap WHERE ' +
              "(CASE WHEN substr(TRIM(deposito), 1, 1) = '0' THEN substr(TRIM(deposito), 2) ELSE TRIM(deposito) END) = '1' " +
              'AND COALESCE(quantidade_estoque, 0) != 0',
          )
          .all(d01Rows)
        for (let d01i = 0; d01i < d01Rows.length; d01i++) {
          const ci = String(d01Rows[d01i].ci || '')
            .trim()
            .toUpperCase()
          if (ci) mapDep01[ci] = toNum(d01Rows[d01i].q)
        }
      } catch (d01Err) {
        console.warn('pedidos_abertos list: saldo dep01 err:', d01Err)
      }

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        items.push({
          id: r.id || '',
          numero_pedido: r.numero_pedido || '',
          data_pedido: r.data_pedido || '',
          codigo_vendedor: r.codigo_vendedor || '',
          nome_vendedor: r.nome_vendedor || '',
          codigo_cliente: r.codigo_cliente || '',
          nome_cliente: r.nome_cliente || '',
          usuario_emitente: r.usuario_emitente || '',
          grupo_emissor: r.grupo_emissor || '',
          grupo_vendedor: r.grupo_vendedor || '',
          linha: toInt(r.linha) || 1,
          codigo_item: r.codigo_item || '',
          descricao_item: r.descricao_item || '',
          grupo_item: r.grupo_item || '',
          qtd_solicitada: toNum(r.qtd_solicitada),
          status_linha: r.status_linha || 'Aberta',
          qtd_aberto: toNum(r.qtd_aberto),
          em_estoque: toNum(r.em_estoque),
          em_transito: toNum(r.em_transito),
          // Outros depósitos vendáveis (08/12/2026). O SELECT já trazia estes
          // campos, mas o objeto é montado CAMPO A CAMPO neste push — o que
          // não é listado aqui simplesmente não chega ao front. Foi por isso
          // que a cascata ficou com o nó "zero e outros depósitos" sempre
          // vazio: o dado existia no banco e morria nesta função.
          em_estoque_outros: toNum(r.em_estoque_outros),
          em_transito_outros: toNum(r.em_transito_outros),
          deposito_outros: r.deposito_outros || '',
          deposito_outros_qtd: toNum(r.deposito_outros_qtd),
          // Saldo real no depósito 30 (Terceiros), lido da estoque_sap.
          // 0 = item não tem saldo lá; > 0 = quantidade disponível.
          deposito_30_qtd: (function () {
            const k = String(r.codigo_item || '')
              .trim()
              .toUpperCase()
            return mapDep30[k] || 0
          })(),
          // ── DEPÓSITO 01 e o filtro "Com Estoque" (11/12/2026) ──────────
          //
          // `em_estoque` acima é o saldo do depósito DA LINHA do pedido, não do
          // 01: a coleta casa o WarehouseCode da linha com o
          // ItemWarehouseInfoCollection. Com 531 das 537 linhas abertas no '01'
          // o resultado coincide hoje, mas as linhas de envio direto (90)
          // ficariam com saldo 0 no 01 mesmo o item existindo lá.
          deposito_01_qtd: (function () {
            const k = String(r.codigo_item || '')
              .trim()
              .toUpperCase()
            return mapDep01[k] || 0
          })(),
          // REGRA DO SILVIO (11/12/2026): a linha conta como "com estoque" quando
          // o item tem saldo no depósito 01 OU no 30. Derivado aqui, uma vez por
          // linha, para o front não repetir a conta em cada filtro e contador.
          tem_estoque_1_30: (function () {
            const k = String(r.codigo_item || '')
              .trim()
              .toUpperCase()
            return (mapDep01[k] || 0) > 0 || (mapDep30[k] || 0) > 0
          })(),
          deposito: r.deposito || '',
          preco_unitario: toNum(r.preco_unitario),
          desconto_percentual: toNum(r.desconto_percentual),
          preco_apos_desconto: toNum(r.preco_apos_desconto),
          status: r.status || '',
          valor_em_aberto: toNum(r.valor_em_aberto),
          nome_canal: r.nome_canal || '',
          deploy: r.deploy || '',
          inside: r.inside || '',
          status_cadastro: r.status_cadastro || '',
          tipo_pn: r.tipo_pn || '',
          tipo_cliente: r.tipo_cliente || '',
          origem: r.origem || '',
          data_carga: r.data_carga || '',
        })
      }
    } catch (qErr) {
      console.error('pedidos_abertos list error:', qErr)
      return e.json(500, { error: 'Erro ao listar pedidos em aberto' })
    }

    const totalPages = Math.ceil(totalItems / perPage) || 1

    const listPayload = {
      items,
      page,
      perPage,
      totalItems,
      totalPages,
      totalValor,
      totalQtd,
    }

    // Grava no cache de listagem (TTL curto, 60s) — NUNCA grava resultado de
    // execução com erro de totalizadores (evita servir zeros por 60s).
    try {
      if (countOk && typeof globalThis !== 'undefined' && globalThis.__skipPedidosAbertosCache) {
        // Poda entradas expiradas antes de inserir
        if (globalThis.__skipPedidosAbertosCache.size > 30) {
          const pruneNow = Date.now()
          const expiredKeys = []
          globalThis.__skipPedidosAbertosCache.forEach((entry, key) => {
            if (!entry || !(entry.expiresAt > pruneNow)) expiredKeys.push(key)
          })
          for (let pIdx = 0; pIdx < expiredKeys.length; pIdx++) {
            globalThis.__skipPedidosAbertosCache.delete(expiredKeys[pIdx])
          }
        }
        globalThis.__skipPedidosAbertosCache.set(paListCacheKey, {
          data: listPayload,
          expiresAt: Date.now() + PA_LIST_TTL_MS,
        })
      }
    } catch (cacheWriteErr) {
      console.warn('pedidos_abertos list: cache write warning:', cacheWriteErr)
    }

    return e.json(200, listPayload)
  },
  $apis.requireAuth(),
)

// Endpoint: POST /backend/v1/pedidos-abertos/stats
// KPIs de Pedidos em Aberto e ranking de clientes cruzado com a venda realizada no mesmo recorte
routerAdd(
  'POST',
  '/backend/v1/pedidos-abertos/stats',
  (e) => {
    const body = e.requestInfo().body || {}
    const f = body.filters || {}
    const sqlEsc = (s) => String(s).replace(/'/g, "''")

    // Cache server-side (padrão __skipDashboardCache, TTL 5 min): KPIs, ranking e
    // opções de filtro repetem as mesmas varreduras por recorte; recortes idênticos
    // dentro de 5 min são servidos do cache sem refazer as queries.
    const PA_STATS_TTL_MS = 300000
    const paStatsCacheKey = 'pa-stats:' + JSON.stringify(body)
    try {
      if (typeof globalThis !== 'undefined' && globalThis) {
        if (
          !globalThis.__skipPedidosAbertosCache ||
          typeof globalThis.__skipPedidosAbertosCache.get !== 'function'
        ) {
          globalThis.__skipPedidosAbertosCache = new Map()
        }
        const hit = globalThis.__skipPedidosAbertosCache.get(paStatsCacheKey)
        // Só serve do cache se o payload é válido (tem kpis) — nunca serve um
        // resultado vazio/zerado gravado por uma execução que falhou.
        if (hit && hit.expiresAt > Date.now() && hit.data && hit.data.kpis) {
          return e.json(200, hit.data)
        }
      }
    } catch (cacheChkErr) {
      console.warn('pedidos_abertos stats: cache read warning:', cacheChkErr)
    }

    // Cláusulas para pedidos_abertos
    const paWhereClauses = []
    // Cláusulas para resumo_vendas_mensal (ou vendas) para o mesmo recorte
    const vendasWhereClauses = []

    // 1. Filtros de Canal (incluindo É Canal)
    const canaisFilter = Array.isArray(f.canal) ? f.canal : f.canal ? [f.canal] : []
    const canalClientesFilter = Array.isArray(f.canalClientes)
      ? f.canalClientes
      : f.canalClientes
        ? [f.canalClientes]
        : []
    const deployFilter = Array.isArray(f.deploy) ? f.deploy : f.deploy ? [f.deploy] : []
    const insideFilter = Array.isArray(f.inside) ? f.inside : f.inside ? [f.inside] : []
    const ehCanalFilter =
      f.ehCanal !== undefined && f.ehCanal !== null ? String(f.ehCanal).trim() : ''

    const hasCanalFilter = canaisFilter.length > 0
    const hasCanalClientesFilter = canalClientesFilter.length > 0
    const hasDeployFilter = deployFilter.length > 0 && !deployFilter.includes('TODOS')
    const hasInsideFilter = insideFilter.length > 0

    // Filtro "É Canal": 'sim' | 'nao' | ''
    if (ehCanalFilter === 'sim' || ehCanalFilter === 'true' || ehCanalFilter === 'SIM') {
      try {
        const canaisCodRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app
          .db()
          .newQuery(
            "SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
          )
          .all(canaisCodRows)
        const simCods = []
        const simNomes = []
        for (let sc = 0; sc < canaisCodRows.length; sc++) {
          const cod = (canaisCodRows[sc].cc || '').trim().toUpperCase()
          const nom = (canaisCodRows[sc].nc || '').trim()
          if (cod && cod !== '-') simCods.push(cod)
          if (nom) simNomes.push(nom)
        }
        if (simCods.length > 0 || simNomes.length > 0) {
          const sub = []
          if (simCods.length > 0) {
            sub.push(
              'UPPER(TRIM(codigo_cliente)) IN (' +
                simCods.map((c) => "'" + sqlEsc(c) + "'").join(',') +
                ')',
            )
          }
          if (simNomes.length > 0) {
            sub.push(
              'nome_cliente IN (' + simNomes.map((n) => "'" + sqlEsc(n) + "'").join(',') + ')',
            )
          }
          const paSub = [...sub, "(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')"]
          paWhereClauses.push('(' + paSub.join(' OR ') + ')')
          vendasWhereClauses.push('(' + sub.join(' OR ') + ')')
        } else {
          paWhereClauses.push("(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')")
        }
      } catch (ecErr) {
        console.warn('pedidos_abertos stats: filtro ehCanal sim warning:', ecErr)
      }
    } else if (
      ehCanalFilter === 'nao' ||
      ehCanalFilter === 'false' ||
      ehCanalFilter === 'NAO' ||
      ehCanalFilter === 'Não'
    ) {
      try {
        const canaisCodRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app
          .db()
          .newQuery(
            "SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
          )
          .all(canaisCodRows)
        const simCods = []
        const simNomes = []
        for (let sc = 0; sc < canaisCodRows.length; sc++) {
          const cod = (canaisCodRows[sc].cc || '').trim().toUpperCase()
          const nom = (canaisCodRows[sc].nc || '').trim()
          if (cod && cod !== '-') simCods.push(cod)
          if (nom) simNomes.push(nom)
        }
        const notSub = []
        if (simCods.length > 0) {
          notSub.push(
            'UPPER(TRIM(codigo_cliente)) NOT IN (' +
              simCods.map((c) => "'" + sqlEsc(c) + "'").join(',') +
              ')',
          )
        }
        if (simNomes.length > 0) {
          notSub.push(
            'nome_cliente NOT IN (' + simNomes.map((n) => "'" + sqlEsc(n) + "'").join(',') + ')',
          )
        }
        const paNotSub = [...notSub, "(nome_canal IS NULL OR TRIM(nome_canal) = '')"]
        paWhereClauses.push('(' + paNotSub.join(' AND ') + ')')
        if (notSub.length > 0) {
          vendasWhereClauses.push('(' + notSub.join(' AND ') + ')')
        }
      } catch (ecErr) {
        console.warn('pedidos_abertos stats: filtro ehCanal nao warning:', ecErr)
      }
    }

    if (hasCanalFilter || hasCanalClientesFilter || hasDeployFilter || hasInsideFilter) {
      try {
        const ccWhere = [
          "(eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
        ]

        if (hasCanalFilter) {
          const list = canaisFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhere.push('nome_canal IN (' + list + ')')
        }
        if (hasCanalClientesFilter) {
          const list = canalClientesFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhere.push('nome_cliente IN (' + list + ')')
        }
        if (hasDeployFilter) {
          const depConds = []
          for (let d = 0; d < deployFilter.length; d++) {
            const rawDep = String(deployFilter[d]).trim().toUpperCase()
            if (rawDep.indexOf('AGIS') >= 0) depConds.push("UPPER(deploy) LIKE '%AGIS%'")
            else if (rawDep.indexOf('ROLAND') >= 0) depConds.push("UPPER(deploy) LIKE '%ROLAND%'")
            else if (rawDep === 'NENHUM' || rawDep === 'SEM DEPLOY')
              depConds.push("(deploy IS NULL OR deploy = '' OR UPPER(deploy) = 'NENHUM')")
          }
          if (depConds.length > 0) ccWhere.push('(' + depConds.join(' OR ') + ')')
        }
        if (hasInsideFilter) {
          const list = insideFilter
            .map((i) => "'" + sqlEsc(String(i).trim().toUpperCase()) + "'")
            .join(',')
          ccWhere.push(
            "(UPPER(TRIM(COALESCE(inside, ''))) IN (" +
              list +
              ") OR UPPER(TRIM(COALESCE(responsavel, ''))) IN (" +
              list +
              '))',
          )
        }
        const ccQuery =
          'SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE ' +
          ccWhere.join(' AND ')
        const ccRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app.db().newQuery(ccQuery).all(ccRows)

        const matchedCodigos = []
        const matchedNomes = []
        for (let k = 0; k < ccRows.length; k++) {
          const cod = (ccRows[k].cc || '').trim().toUpperCase()
          const nom = (ccRows[k].nc || '').trim()
          if (cod && cod !== '-') matchedCodigos.push(cod)
          if (nom) matchedNomes.push(nom)
        }

        if (matchedCodigos.length > 0 || matchedNomes.length > 0) {
          const sub = []
          if (matchedCodigos.length > 0) {
            sub.push(
              'UPPER(TRIM(codigo_cliente)) IN (' +
                matchedCodigos.map((c) => "'" + sqlEsc(c) + "'").join(',') +
                ')',
            )
          }
          if (matchedNomes.length > 0) {
            sub.push(
              'nome_cliente IN (' + matchedNomes.map((n) => "'" + sqlEsc(n) + "'").join(',') + ')',
            )
          }
          const finalClause = '(' + sub.join(' OR ') + ')'
          paWhereClauses.push(finalClause)
          vendasWhereClauses.push(finalClause)
        } else {
          paWhereClauses.push('1=0')
          vendasWhereClauses.push('1=0')
        }
      } catch (err) {
        console.warn('pedidos_abertos stats: filtro canal warning:', err)
      }
    }

    // 2. Filtros temporais
    if (f.dataDe) {
      paWhereClauses.push("data_pedido >= '" + sqlEsc(f.dataDe) + "'")
      vendasWhereClauses.push("ano_mes >= '" + sqlEsc(f.dataDe.slice(0, 7)) + "'")
    }
    if (f.dataAte) {
      paWhereClauses.push("data_pedido <= '" + sqlEsc(f.dataAte) + "'")
      vendasWhereClauses.push("ano_mes <= '" + sqlEsc(f.dataAte.slice(0, 7)) + "'")
    }
    if (Array.isArray(f.ano) && f.ano.length > 0) {
      const anosSql = f.ano.map((a) => "'" + sqlEsc(a) + "'").join(',')
      paWhereClauses.push('substr(data_pedido, 1, 4) IN (' + anosSql + ')')
      vendasWhereClauses.push('CAST(ano AS TEXT) IN (' + anosSql + ')')
    }
    if (Array.isArray(f.mes) && f.mes.length > 0) {
      const mesesSql = f.mes.map((m) => "'" + String(m).padStart(2, '0') + "'").join(',')
      paWhereClauses.push('substr(data_pedido, 6, 2) IN (' + mesesSql + ')')
      vendasWhereClauses.push('CAST(mes AS TEXT) IN (' + f.mes.join(',') + ')')
    }

    // 3. Tipo de Item (grupo_item bruto) — aceita array ou string "A,B,C"
    const tipoItemNormStats = Array.isArray(f.tipoItem)
      ? f.tipoItem
      : f.tipoItem
        ? String(f.tipoItem).split(',')
        : []
    if (tipoItemNormStats.length > 0) {
      const gruposSql = tipoItemNormStats
        .map((g) => String(g).trim())
        .filter((g) => g !== '')
        .map((g) => "'" + sqlEsc(g) + "'")
        .join(',')
      if (gruposSql) {
        paWhereClauses.push('grupo_item IN (' + gruposSql + ')')
        vendasWhereClauses.push('grupo_item IN (' + gruposSql + ')')
      }
    }

    // 3b. Grupo do Item (categoria DERIVADA de grupo_item; vazio = todos).
    // Só afeta pedidos_abertos (resumo_vendas_mensal não tem a coluna derivada).
    const giFilterStats = Array.isArray(f.grupoItem)
      ? f.grupoItem
      : f.grupoItem
        ? String(f.grupoItem).split(',')
        : []
    const giNormStats = giFilterStats.map((g) => String(g).trim()).filter((g) => g !== '')
    if (giNormStats.length > 0) {
      const giSql = giNormStats.map((g) => "'" + sqlEsc(g) + "'").join(',')
      // Fallback p/ registros antigos: quando grupo_item_derivado está vazio,
      // deriva na hora a partir do grupo_item (mesma regra do import).
      paWhereClauses.push(
        "((COALESCE(grupo_item_derivado, '') != '' AND grupo_item_derivado IN (" +
          giSql +
          ")) OR (COALESCE(grupo_item_derivado, '') = '' AND CASE " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE 'INK%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%TINTA%' THEN 'Tintas' " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE '%ACESSOR%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%ACCESS%' THEN 'Acessórios' " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE '%PECA%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%PEÇA%' THEN 'Peças' " +
          "WHEN UPPER(COALESCE(grupo_item, '')) LIKE 'EQUIP%' OR UPPER(COALESCE(grupo_item, '')) LIKE '%EQUIPAMENTO%' THEN 'Equipamentos' " +
          "ELSE 'Outros' END IN (" +
          giSql +
          ')))',
      )
    }

    // Filtro por Tipo de Cliente — resolvido via tipos_cliente (subconsulta por
    // codigo_pn normalizado); o campo local tipo_cliente não é populado.
    const tcStatsClause = (function (filtro) {
      try {
        const escTc = (s) => String(s).replace(/'/g, "''")
        const lista = Array.isArray(filtro) ? filtro : filtro ? [filtro] : []
        const vals = lista
          .map((v) =>
            String(v == null ? '' : v)
              .trim()
              .toUpperCase(),
          )
          .filter((v) => v && v !== 'TODOS')
        const isSem = (v) =>
          v === 'SEM INFORMACAO' || v === 'SEM INFORMAÇÃO' || v === 'VAZIO' || v === 'SEM TIPO'
        const semInfo = vals.some(isSem)
        const tipos = vals.filter((v) => !isSem(v)).filter((v, i, a) => a.indexOf(v) === i)
        if (tipos.length === 0 && !semInfo) return ''
        const sub = (extra) =>
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente " +
          "WHERE COALESCE(tipo_cliente,'') != '' AND COALESCE(codigo_pn,'') != ''" +
          extra
        const conds = []
        if (tipos.length > 0) {
          const inList = tipos.map((t) => "'" + escTc(t) + "'").join(',')
          conds.push(
            'UPPER(TRIM(codigo_cliente)) IN (' +
              sub(" AND UPPER(TRIM(COALESCE(tipo_cliente,''))) IN (" + inList + ')') +
              ')',
          )
        }
        if (semInfo) {
          conds.push(
            "(codigo_cliente IS NULL OR codigo_cliente = '' OR UPPER(TRIM(codigo_cliente)) NOT IN (" +
              sub('') +
              '))',
          )
        }
        return conds.length > 0 ? '(' + conds.join(' OR ') + ')' : '1 = 0'
      } catch (tcfErr) {
        console.warn('tipo_cliente filtro: falha ao montar cláusula:', tcfErr)
        return ''
      }
    })(f.tipoCliente)
    if (tcStatsClause) {
      paWhereClauses.push(tcStatsClause)
    }

    // Filtro por Status do Cadastro (ex: Ativo)
    const statusCadastroFilter = Array.isArray(f.statusCadastro)
      ? f.statusCadastro
      : f.statusCadastro
        ? [f.statusCadastro]
        : []
    if (statusCadastroFilter.length > 0 && !statusCadastroFilter.includes('TODOS')) {
      const scConds = []
      const scValues = []
      for (let scIdx = 0; scIdx < statusCadastroFilter.length; scIdx++) {
        const val = String(statusCadastroFilter[scIdx]).trim()
        if (
          val.toUpperCase() === 'SEM INFORMACAO' ||
          val.toUpperCase() === 'VAZIO' ||
          val.toUpperCase() === 'SEM STATUS'
        ) {
          scConds.push("(status_cadastro IS NULL OR status_cadastro = '')")
        } else if (val) {
          scValues.push("'" + sqlEsc(val) + "'")
        }
      }
      if (scValues.length > 0) {
        scConds.push('status_cadastro IN (' + scValues.join(',') + ')')
      }
      if (scConds.length > 0) {
        paWhereClauses.push('(' + scConds.join(' OR ') + ')')
      }
    }

    // Filtro por Tipo de PN (ex: Cliente)
    const tipoPnFilter = Array.isArray(f.tipoPn) ? f.tipoPn : f.tipoPn ? [f.tipoPn] : []
    if (tipoPnFilter.length > 0 && !tipoPnFilter.includes('TODOS')) {
      const tpnConds = []
      const tpnValues = []
      for (let tpnIdx = 0; tpnIdx < tipoPnFilter.length; tpnIdx++) {
        const val = String(tipoPnFilter[tpnIdx]).trim()
        if (
          val.toUpperCase() === 'SEM INFORMACAO' ||
          val.toUpperCase() === 'VAZIO' ||
          val.toUpperCase() === 'SEM TIPO'
        ) {
          tpnConds.push("(tipo_pn IS NULL OR tipo_pn = '')")
        } else if (val) {
          tpnValues.push("'" + sqlEsc(val) + "'")
        }
      }
      if (tpnValues.length > 0) {
        tpnConds.push('tipo_pn IN (' + tpnValues.join(',') + ')')
      }
      if (tpnConds.length > 0) {
        paWhereClauses.push('(' + tpnConds.join(' OR ') + ')')
      }
    }

    // ── FILTRO POR DEPÓSITO (espelho do que a listagem faz) ─────────────
    // Os KPIs e o ranking TÊM de responder ao mesmo recorte da lista: se a
    // tela mostra 40 linhas do depósito 30 e o card continua com o total
    // geral, o gestor lê dois números diferentes para o mesmo filtro.
    const depositoNormSqlStats = (col) =>
      'CASE WHEN substr(TRIM(' +
      col +
      "), 1, 1) = '0' THEN substr(TRIM(" +
      col +
      '), 2) ELSE TRIM(' +
      col +
      ') END'
    const depFilterStats = Array.isArray(f.deposito)
      ? f.deposito
      : f.deposito
        ? String(f.deposito).split(',')
        : []
    const depNormStats = depFilterStats
      .map((d) => String(d == null ? '' : d).trim())
      .filter((d) => d !== '' && d !== 'TODOS')
      .map((d) => (d.charAt(0) === '0' ? d.substring(1) : d))
      .filter((d, i, a) => a.indexOf(d) === i)
    if (depNormStats.length > 0) {
      // Mesma troca da listagem: EXISTS correlacionado anulava o índice e o
      // stats levava 28,8 s (cortado pelo gateway). Materializa os códigos
      // do depósito e usa IN.
      const depCodsStats = []
      try {
        const codRowsStats = arrayOf(new DynamicModel({ ci: '' }))
        $app
          .db()
          .newQuery(
            'SELECT DISTINCT codigo_item AS ci FROM estoque_sap WHERE ' +
              depositoNormSqlStats('deposito') +
              ' IN (' +
              depNormStats.map((d) => "'" + sqlEsc(d) + "'").join(',') +
              ') AND COALESCE(quantidade_estoque, 0) > 0',
          )
          .all(codRowsStats)
        for (let cIdx = 0; cIdx < codRowsStats.length; cIdx++) {
          const ci = (codRowsStats[cIdx].ci || '').trim()
          if (ci) depCodsStats.push(ci)
        }
      } catch (depCodsStatsErr) {
        console.warn('pedidos_abertos stats: deposito codigos err:', depCodsStatsErr)
      }
      if (depCodsStats.length === 0) {
        paWhereClauses.push('1=0')
      } else {
        paWhereClauses.push(
          "UPPER(TRIM(COALESCE(codigo_item, ''))) IN (" +
            depCodsStats.map((c) => "'" + sqlEsc(c.toUpperCase()) + "'").join(',') +
            ')',
        )
      }
    }

    // TAREFA 1: Desabilitar o produto "SERVICOS" em todas as visões
    paWhereClauses.push("(UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS')")

    // Busca
    if (f.search && String(f.search).trim()) {
      const sEsc = sqlEsc(String(f.search).trim())
      paWhereClauses.push(
        "(numero_pedido LIKE '%" +
          sEsc +
          "%' OR nome_cliente LIKE '%" +
          sEsc +
          "%' OR codigo_cliente LIKE '%" +
          sEsc +
          "%' OR codigo_item LIKE '%" +
          sEsc +
          "%')",
      )
      vendasWhereClauses.push(
        "(nome_cliente LIKE '%" + sEsc + "%' OR codigo_cliente LIKE '%" + sEsc + "%')",
      )
    }

    const paWhereSql = paWhereClauses.length > 0 ? ' WHERE ' + paWhereClauses.join(' AND ') : ''
    const vendasWhereSql =
      vendasWhereClauses.length > 0 ? ' WHERE ' + vendasWhereClauses.join(' AND ') : ''

    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const toInt = (v) => {
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    // 1. KPIs de pedidos abertos
    let valorTotalAberto = 0
    let pedidosDistintos = 0
    let itensPendentes = 0
    let clientesDistintos = 0
    let kpiOk = true

    try {
      // Usamos string vazia em todos os campos numéricos do DynamicModel para scan 100% seguro em Go
      const kpiRows = arrayOf(
        new DynamicModel({
          v: '',
          p: '',
          i: '',
          c: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS v, ' +
            'COUNT(DISTINCT numero_pedido) AS p, ' +
            'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS i, ' +
            "COUNT(DISTINCT COALESCE(NULLIF(codigo_cliente, ''), nome_cliente)) AS c " +
            'FROM pedidos_abertos' +
            paWhereSql,
        )
        .all(kpiRows)
      if (kpiRows.length > 0) {
        valorTotalAberto = toNum(kpiRows[0].v)
        pedidosDistintos = toInt(kpiRows[0].p)
        itensPendentes = toNum(kpiRows[0].i)
        clientesDistintos = toInt(kpiRows[0].c)
      }
    } catch (kErr) {
      console.warn('pedidos_abertos stats: kpi err:', kErr)
      kpiOk = false
    }

    // 2. Ranking de clientes com pedidos em aberto
    const clientMap = {}
    try {
      const rankingSql =
        "SELECT COALESCE(codigo_cliente, '') AS cod, " +
        "COALESCE(nome_cliente, 'Sem identificação') AS nom, " +
        "COALESCE(nome_canal, '') AS canal, " +
        "COALESCE(deploy, '') AS deploy, " +
        "COALESCE(inside, '') AS inside, " +
        'CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS val_aberto, ' +
        'COUNT(DISTINCT numero_pedido) AS qtd_pedidos, ' +
        'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS qtd_itens ' +
        'FROM pedidos_abertos' +
        paWhereSql +
        " GROUP BY COALESCE(codigo_cliente, ''), COALESCE(nome_cliente, 'Sem identificação') " +
        'ORDER BY COALESCE(SUM(valor_em_aberto), 0) DESC LIMIT 50'

      const rRows = arrayOf(
        new DynamicModel({
          cod: '',
          nom: '',
          canal: '',
          deploy: '',
          inside: '',
          val_aberto: '',
          qtd_pedidos: '',
          qtd_itens: '',
        }),
      )
      $app.db().newQuery(rankingSql).all(rRows)

      for (let i = 0; i < rRows.length; i++) {
        const item = rRows[i]
        const key = item.cod || item.nom
        clientMap[key] = {
          codigo_cliente: item.cod,
          nome_cliente: item.nom,
          nome_canal: item.canal,
          deploy: item.deploy,
          inside: item.inside,
          valor_em_aberto: toNum(item.val_aberto),
          qtd_pedidos: toInt(item.qtd_pedidos),
          qtd_itens: toNum(item.qtd_itens),
          venda_realizada: 0,
          total_potencial: 0,
          taxa_em_aberto: 0,
        }
      }
    } catch (rErr) {
      console.warn('pedidos_abertos stats: ranking err:', rErr)
    }

    // 3. Cruzar com a venda realizada do cliente no mesmo recorte a partir de resumo_vendas_mensal
    try {
      const vSql =
        "SELECT COALESCE(codigo_cliente, '') AS cod, " +
        "COALESCE(nome_cliente, '') AS nom, " +
        'CAST(COALESCE(SUM(total_linha), 0.0) AS REAL) AS venda_realizada ' +
        'FROM resumo_vendas_mensal' +
        vendasWhereSql +
        " GROUP BY COALESCE(codigo_cliente, ''), COALESCE(nome_cliente, '')"

      const vRows = arrayOf(
        new DynamicModel({
          cod: '',
          nom: '',
          venda_realizada: '',
        }),
      )
      $app.db().newQuery(vSql).all(vRows)

      for (let i = 0; i < vRows.length; i++) {
        const row = vRows[i]
        const cod = (row.cod || '').trim()
        const nom = (row.nom || '').trim()
        const venda = toNum(row.venda_realizada)

        // Procura no clientMap por código ou nome
        if (cod && clientMap[cod]) {
          clientMap[cod].venda_realizada += venda
        } else if (nom && clientMap[nom]) {
          clientMap[nom].venda_realizada += venda
        }
      }
    } catch (vErr) {
      console.warn('pedidos_abertos stats: vendas cruzadas err:', vErr)
    }

    // Monta ranking final ordenado por valor_em_aberto DESC (SEM object spread {...c})
    const rankingClientes = Object.values(clientMap).map((c) => {
      const totalPotencial = c.valor_em_aberto + c.venda_realizada
      const taxa = totalPotencial > 0 ? Math.round((c.valor_em_aberto / totalPotencial) * 100) : 0
      return {
        codigo_cliente: c.codigo_cliente,
        nome_cliente: c.nome_cliente,
        nome_canal: c.nome_canal,
        deploy: c.deploy,
        inside: c.inside,
        valor_em_aberto: c.valor_em_aberto,
        qtd_pedidos: c.qtd_pedidos,
        qtd_itens: c.qtd_itens,
        venda_realizada: c.venda_realizada,
        total_potencial: totalPotencial,
        taxa_em_aberto: taxa,
      }
    })
    rankingClientes.sort((a, b) => b.valor_em_aberto - a.valor_em_aberto)

    // 4. Opções de filtro de canais para carregar instantaneamente sem depender do dashboard de vendas
    let canaisOptions = []
    let canaisClientesOptions = []
    let insideOptions = []
    try {
      const canalRows = arrayOf(
        new DynamicModel({
          nome_canal: '',
          deploy: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT nome_canal, MAX(deploy) AS deploy FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') AND nome_canal IS NOT NULL AND nome_canal != '' GROUP BY nome_canal ORDER BY nome_canal ASC",
        )
        .all(canalRows)

      for (let i = 0; i < canalRows.length; i++) {
        const nc = (canalRows[i].nome_canal || '').trim()
        if (nc) {
          canaisOptions.push({
            nome: nc,
            deploy: (canalRows[i].deploy || '').trim().toUpperCase(),
          })
        }
      }

      const cliCanalRows = arrayOf(
        new DynamicModel({
          nome_canal: '',
          nome_cliente: '',
          codigo_cliente: '',
          deploy: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT nome_canal, nome_cliente, codigo_cliente, deploy FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') AND nome_cliente IS NOT NULL AND nome_cliente != '' ORDER BY nome_cliente ASC",
        )
        .all(cliCanalRows)

      for (let i = 0; i < cliCanalRows.length; i++) {
        const ncli = (cliCanalRows[i].nome_cliente || '').trim()
        if (ncli) {
          canaisClientesOptions.push({
            nome_canal: (cliCanalRows[i].nome_canal || '').trim(),
            nome_cliente: ncli,
            codigo_cliente: (cliCanalRows[i].codigo_cliente || '').trim(),
            deploy: (cliCanalRows[i].deploy || '').trim().toUpperCase(),
          })
        }
      }

      const insideRows = arrayOf(
        new DynamicModel({
          inside_val: '',
          resp_val: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT UPPER(TRIM(COALESCE(inside, ''))) AS inside_val, UPPER(TRIM(COALESCE(responsavel, ''))) AS resp_val FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') AND ((inside IS NOT NULL AND TRIM(inside) != '' AND TRIM(inside) != '-') OR (responsavel IS NOT NULL AND TRIM(responsavel) != '' AND TRIM(responsavel) != '-' AND LOWER(TRIM(responsavel)) != 'null'))",
        )
        .all(insideRows)

      const insideSet = new Set()
      for (let i = 0; i < insideRows.length; i++) {
        const ins = (insideRows[i].inside_val || '').trim()
        const resp = (insideRows[i].resp_val || '').trim()
        if (ins && ins !== '-' && !insideSet.has(ins)) {
          insideSet.add(ins)
          insideOptions.push(ins)
        }
        if (resp && resp !== '-' && resp !== 'NULL' && !insideSet.has(resp)) {
          insideSet.add(resp)
          insideOptions.push(resp)
        }
      }
      insideOptions.sort((a, b) => a.localeCompare(b))
    } catch (canalErr) {
      console.warn('pedidos_abertos stats: canais filter options err:', canalErr)
    }

    // Buscar opções distintas de tipo_cliente, status_cadastro e tipo_pn
    let tipoClienteOptions = []
    let statusCadastroOptions = []
    let tipoPnOptions = []
    try {
      const tcOptRows = arrayOf(new DynamicModel({ tc: '', sc: '', tpn: '' }))
      $app
        .db()
        .newQuery(
          'SELECT DISTINCT tipo_cliente AS tc, status_cadastro AS sc, tipo_pn AS tpn FROM tipos_cliente',
        )
        .all(tcOptRows)
      for (let i = 0; i < tcOptRows.length; i++) {
        const valTc = (tcOptRows[i].tc || '').trim()
        if (valTc && tipoClienteOptions.indexOf(valTc) === -1) {
          tipoClienteOptions.push(valTc)
        }
        const valSc = (tcOptRows[i].sc || '').trim()
        if (valSc && statusCadastroOptions.indexOf(valSc) === -1) {
          statusCadastroOptions.push(valSc)
        }
        const valTpn = (tcOptRows[i].tpn || '').trim()
        if (valTpn && tipoPnOptions.indexOf(valTpn) === -1) {
          tipoPnOptions.push(valTpn)
        }
      }
      tipoClienteOptions.sort()
      statusCadastroOptions.sort()
      tipoPnOptions.sort()
    } catch (tcErr) {
      console.warn('pedidos_abertos stats: tipos_cliente options err:', tcErr)
    }

    // Opções de Categoria (Grupo do Item) distintas da própria base de pedidos
    let categoriaOptions = []
    try {
      const catRows = arrayOf(new DynamicModel({ cat: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT grupo_item AS cat FROM pedidos_abertos WHERE grupo_item IS NOT NULL AND TRIM(grupo_item) != ''",
        )
        .all(catRows)
      for (let i = 0; i < catRows.length; i++) {
        const val = (catRows[i].cat || '').trim()
        if (val) categoriaOptions.push(val)
      }
      categoriaOptions.sort((a, b) => a.localeCompare(b))
    } catch (catErr) {
      console.warn('pedidos_abertos stats: categoria options err:', catErr)
    }

    // Opções de Depósito para o filtro (09/12/2026): vêm da estoque_sap e não
    // do campo `deposito` de pedidos_abertos. O motivo é o mesmo do filtro: o
    // campo da linha diz onde o pedido fatura (913 de 919 em '01'), enquanto a
    // pergunta do gestor é onde o ITEM tem saldo. Oferecer '01' e '90' aqui
    // daria duas opções e nenhuma delas filtra nada de verdade.
    let depositoOptions = []
    try {
      const depRows = arrayOf(new DynamicModel({ dep: '' }))
      const depExpr =
        "CASE WHEN substr(TRIM(deposito), 1, 1) = '0' THEN substr(TRIM(deposito), 2) ELSE TRIM(deposito) END"
      // Lista TODOS os depósitos coletados, inclusive os que hoje estão com
      // saldo zero (é o caso do 20 · Vendas Itajaí-SC: 2.799 itens cadastrados
      // e nenhum com estoque). Esconder o depósito da lista faria o gestor
      // achar que ele não existe; mostrando-o com zero pedidos, ele vê que a
      // carteira não tem item ali — que é a resposta que ele procura.
      $app
        .db()
        .newQuery('SELECT DISTINCT ' + depExpr + ' AS dep FROM estoque_sap')
        .all(depRows)
      for (let i = 0; i < depRows.length; i++) {
        const val = (depRows[i].dep || '').trim()
        if (val) depositoOptions.push(val)
      }
      depositoOptions.sort((a, b) => {
        const na = parseInt(a, 10)
        const nb = parseInt(b, 10)
        if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb
        return a.localeCompare(b)
      })
    } catch (depOptErr) {
      console.warn('pedidos_abertos stats: deposito options err:', depOptErr)
    }

    const statsPayload = {
      kpis: {
        valorTotalAberto,
        pedidosDistintos,
        itensPendentes,
        clientesDistintos,
      },
      rankingClientes: rankingClientes.slice(0, 30),
      filterOptions: {
        canais: canaisOptions,
        canaisClientes: canaisClientesOptions,
        inside: insideOptions,
        tipoCliente: tipoClienteOptions,
        statusCadastro: statusCadastroOptions,
        tipoPn: tipoPnOptions,
        categoria: categoriaOptions,
        deposito: depositoOptions,
      },
    }

    // Grava no cache de stats (TTL 5 min, com poda de entradas expiradas) —
    // NUNCA grava resultado de execução com erro de KPIs (evita servir zeros).
    try {
      if (kpiOk && typeof globalThis !== 'undefined' && globalThis.__skipPedidosAbertosCache) {
        if (globalThis.__skipPedidosAbertosCache.size > 30) {
          const pruneNow = Date.now()
          const expiredKeys = []
          globalThis.__skipPedidosAbertosCache.forEach((entry, key) => {
            if (!entry || !(entry.expiresAt > pruneNow)) expiredKeys.push(key)
          })
          for (let pIdx = 0; pIdx < expiredKeys.length; pIdx++) {
            globalThis.__skipPedidosAbertosCache.delete(expiredKeys[pIdx])
          }
        }
        globalThis.__skipPedidosAbertosCache.set(paStatsCacheKey, {
          data: statsPayload,
          expiresAt: Date.now() + PA_STATS_TTL_MS,
        })
      }
    } catch (cacheWriteErr) {
      console.warn('pedidos_abertos stats: cache write warning:', cacheWriteErr)
    }

    return e.json(200, statsPayload)
  },
  $apis.requireAuth(),
)

// Endpoint: GET /backend/v1/pedidos-abertos/por-cliente
// Agregado por cliente: GROUP BY UPPER(TRIM(codigo_cliente)) com COUNT(DISTINCT numero_pedido)
// e SUM(valor_em_aberto). Evita baixar ~310 mil registros para o navegador (visão Canais).
// Cache TTL ~5 min no MESMO Map __skipPedidosAbertosCache usado por list/stats,
// para que a invalidação na importação limpe tudo de uma vez.
routerAdd(
  'GET',
  '/backend/v1/pedidos-abertos/por-cliente',
  (e) => {
    const PA_CLIENTE_TTL_MS = 300000
    const paClienteCacheKey = 'pa-por-cliente'

    try {
      if (typeof globalThis !== 'undefined' && globalThis) {
        if (
          !globalThis.__skipPedidosAbertosCache ||
          typeof globalThis.__skipPedidosAbertosCache.get !== 'function'
        ) {
          globalThis.__skipPedidosAbertosCache = new Map()
        }
        const hit = globalThis.__skipPedidosAbertosCache.get(paClienteCacheKey)
        if (hit && hit.expiresAt > Date.now() && hit.data) {
          return e.json(200, hit.data)
        }
      }
    } catch (cacheChkErr) {
      console.warn('pedidos_abertos por-cliente: cache read warning:', cacheChkErr)
    }

    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const toInt = (v) => {
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    // Padrão obrigatório DynamicModel: campos numéricos inicializados como ''
    // (o motor Go converte campo iniciado com 0/0.0 para int64 e quebra o scan
    // de decimais com "Scan error float64 to int64").
    const map = {}
    try {
      const aggRows = arrayOf(
        new DynamicModel({
          cod: '',
          qtd: '',
          valor: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT UPPER(TRIM(COALESCE(codigo_cliente, ''))) AS cod, " +
            'COUNT(DISTINCT numero_pedido) AS qtd, ' +
            'CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS valor ' +
            'FROM pedidos_abertos ' +
            "WHERE COALESCE(codigo_cliente, '') != '' " +
            "GROUP BY UPPER(TRIM(COALESCE(codigo_cliente, '')))",
        )
        .all(aggRows)

      for (let i = 0; i < aggRows.length; i++) {
        const cod = (aggRows[i].cod || '').trim()
        if (!cod || cod === '-') continue
        map[cod] = {
          qtd: toInt(aggRows[i].qtd),
          valor: toNum(aggRows[i].valor),
        }
      }
    } catch (aggErr) {
      console.error('pedidos_abertos por-cliente error:', aggErr)
      return e.json(500, { error: 'Erro ao agregar pedidos em aberto por cliente' })
    }

    const payload = { map }

    // Grava no cache compartilhado (TTL 5 min, com poda de entradas expiradas) —
    // NUNCA grava mapa vazio (a base tem pedidos; vazio = execução problemática).
    try {
      if (
        Object.keys(map).length > 0 &&
        typeof globalThis !== 'undefined' &&
        globalThis.__skipPedidosAbertosCache
      ) {
        if (globalThis.__skipPedidosAbertosCache.size > 30) {
          const pruneNow = Date.now()
          const expiredKeys = []
          globalThis.__skipPedidosAbertosCache.forEach((entry, key) => {
            if (!entry || !(entry.expiresAt > pruneNow)) expiredKeys.push(key)
          })
          for (let pIdx = 0; pIdx < expiredKeys.length; pIdx++) {
            globalThis.__skipPedidosAbertosCache.delete(expiredKeys[pIdx])
          }
        }
        globalThis.__skipPedidosAbertosCache.set(paClienteCacheKey, {
          data: payload,
          expiresAt: Date.now() + PA_CLIENTE_TTL_MS,
        })
      }
    } catch (cacheWriteErr) {
      console.warn('pedidos_abertos por-cliente: cache write warning:', cacheWriteErr)
    }

    return e.json(200, payload)
  },
  $apis.requireAuth(),
)
