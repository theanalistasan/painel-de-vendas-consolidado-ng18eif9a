// Endpoints para Estoque Faltante & MRP:
// Endpoints Estoque Faltante & MRP
// 1. POST /backend/v1/estoque-faltante/list
//    - Relatório dos itens com Em Estoque = 0 e Qtd Aberto > 0
//    - Filtros de Canais (Canal, Clientes, Deploy, Inside, É Canal, busca, etc.)
//    - Enriquecido com Média de Venda Mensal dos últimos 6 meses (base Vendas consolidada)
// 2. POST /backend/v1/estoque-faltante/stats
//    - KPIs: itens distintos faltantes, valor demanda pendente, pedidos impactados,
//      divisão entre sem estoque mas com trânsito vs faltante total
//    - Top 20 itens mais solicitados sem estoque (por Qtd e por Valor)
// 3. POST /backend/v1/estoque-faltante/mrp
//    - Top 20 itens mais vendidos nos últimos 6 meses (base Vendas)
//    - Posição atual de estoque e trânsito (estoque_sap, última importação)
//    - Cobertura em meses e status de reposição (Repor < 1m, Atenção 1-2m, Normal > 2m)

routerAdd(
  'POST',
  '/backend/v1/estoque-faltante/list',
  (e) => {
    const body = e.requestInfo().body || {}
    const page = Math.max(1, parseInt(body.page, 10) || 1)
    const perPage = Math.min(2000, Math.max(1, parseInt(body.perPage, 10) || 20))
    const offset = (page - 1) * perPage

    const sortField = body.sortField || 'valor_em_aberto'
    const sortDir = body.sortDirection === 'asc' ? 'ASC' : 'DESC'
    const f = body.filters || {}
    const statusTransito = body.statusTransito || f.statusTransito || '' // 'com_transito' | 'sem_transito' | ''

    const sqlEsc = (s) => String(s).replace(/'/g, "''")
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const toInt = (v) => {
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    // Regra base de itens faltantes:
    // Linhas de pedidos em aberto com Em Estoque = 0 e Qtd Aberto > 0
    const whereClauses = [
      "(em_estoque = 0 OR em_estoque IS NULL OR em_estoque = '')",
      'qtd_aberto > 0',
      "(UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS')",
    ]

    // ── DEPÓSITOS VENDÁVEIS 1 E 30 — regra do Silvio, 18/12/2026 ──
    // "Estoque faltante deve considerar apenas os depositos 1 e 30 para
    // calculo de MRP".
    //
    // O `em_estoque` da linha vem do depósito DA LINHA do pedido, não de um
    // depósito vendável: pedido com linha no 11 (Fatura DT) zerado caía como
    // faltante mesmo com saldo livre no 01 (caso ZS-4D, 18/12). Agora item com
    // saldo > 0 no 01 OU no 30 NÃO é faltante — ele transfere.
    //
    // Saiu o 20 (Vendas Itajaí-SC) da regra a pedido dele: hoje o depósito 20
    // tem 2.833 linhas gravadas e TODAS com saldo 0, então não muda número
    // hoje, mas tira o 20 da conta por decisão dele.
    // Subconsulta na estoque_sap (OITW) porque pedidos_abertos não tem coluna
    // de depósito. O filtro de codigo_item vazio e quantidade != 0 evita o
    // NULL do NOT IN, que descartaria todas as linhas em silêncio.
    whereClauses.push(
      "UPPER(TRIM(COALESCE(codigo_item, ''))) NOT IN (" +
        'SELECT UPPER(TRIM(codigo_item)) FROM estoque_sap WHERE ' +
        "TRIM(COALESCE(codigo_item, '')) != '' AND " +
        'COALESCE(quantidade_estoque, 0) > 0 AND ' +
        "(CASE WHEN substr(TRIM(deposito), 1, 1) = '0' THEN substr(TRIM(deposito), 2) ELSE TRIM(deposito) END) IN ('1','30')" +
        ')',
    )

    // Filtro por trânsito se especificado
    if (statusTransito === 'com_transito') {
      whereClauses.push('em_transito > 0')
    } else if (statusTransito === 'sem_transito') {
      whereClauses.push('(em_transito = 0 OR em_transito IS NULL OR em_transito <= 0)')
    }

    // Tipo de Cliente: builder INLINE (callbacks de rota rodam em VM separado e
    // não enxergam helpers de outros arquivos — bug 0.0.373).
    const tcListClause = (function (filtro) {
      try {
        const esc = (s) => String(s).replace(/'/g, "''")
        const v = (Array.isArray(filtro) ? filtro : filtro ? [filtro] : [])
          .map((x) =>
            String(x == null ? '' : x)
              .trim()
              .toUpperCase(),
          )
          .filter((x) => x && x !== 'TODOS')
        const isSem = (x) =>
          ['SEM INFORMACAO', 'SEM INFORMAÇÃO', 'VAZIO', 'SEM TIPO'].indexOf(x) >= 0
        const semInfo = v.some(isSem)
        const tipos = v.filter((x) => !isSem(x)).filter((x, i, a) => a.indexOf(x) === i)
        if (tipos.length === 0 && !semInfo) return ''
        const sub = (w) =>
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE COALESCE(tipo_cliente,'') != '' AND COALESCE(codigo_pn,'') != ''" +
          w
        const c = []
        if (tipos.length > 0) {
          const inList = tipos.map((t) => "'" + esc(t) + "'").join(',')
          c.push(
            'UPPER(TRIM(codigo_cliente)) IN (' +
              sub(" AND UPPER(TRIM(COALESCE(tipo_cliente,''))) IN (" + inList + ')') +
              ')',
          )
        }
        if (semInfo) {
          c.push(
            "(codigo_cliente IS NULL OR codigo_cliente = '' OR UPPER(TRIM(codigo_cliente)) NOT IN (" +
              sub('') +
              '))',
          )
        }
        return c.length > 0 ? '(' + c.join(' OR ') + ')' : '1 = 0'
      } catch (e) {
        console.warn('tipo_cliente filtro:', e)
        return ''
      }
    })(f.tipoCliente)
    if (tcListClause) {
      whereClauses.push(tcListClause)
    }

    // Item 2 do plano: filtro "Grupo do Item" — mesma categoria DERIVADA de
    // grupo_item usada no Setup e em Pedidos em Aberto (Tintas, Acessórios,
    // Peças, Equipamentos, Outros). Regra espelhada de src/lib/grupo-categoria.ts.
    const eiEsc = (s) => String(s).replace(/'/g, "''")
    const giFilter = (
      Array.isArray(f.grupoItem) ? f.grupoItem : f.grupoItem ? String(f.grupoItem).split(',') : []
    )
      .map((g) => String(g == null ? '' : g).trim())
      .filter((g) => g !== '')
    if (giFilter.length > 0) {
      const giSql = giFilter.map((g) => "'" + eiEsc(g) + "'").join(',')
      whereClauses.push(
        '(CASE ' +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE 'INK%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%TINTA%' THEN 'Tintas' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE '%ACESSOR%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%ACCESS%' THEN 'Acessórios' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE '%PECA%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%PEÇA%' THEN 'Peças' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE 'EQUIP%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%EQUIPAMENTO%' THEN 'Equipamentos' " +
          "ELSE 'Outros' END) IN (" +
          giSql +
          ')',
      )
    }

    // Item 10 do plano: "Status do Cadastro" e "Tipo de PN" filtram pela base SAP
    // (tipos_cliente), via codigo_pn normalizado — mesmo padrão do Tipo de Cliente.
    const scFilter = (
      Array.isArray(f.statusCadastro)
        ? f.statusCadastro
        : f.statusCadastro
          ? [f.statusCadastro]
          : []
    )
      .map((v) => String(v == null ? '' : v).trim())
      .filter((v) => v && v.toUpperCase() !== 'TODOS')
    if (scFilter.length > 0) {
      const scSql = scFilter.map((v) => "'" + eiEsc(v).toUpperCase() + "'").join(',')
      whereClauses.push(
        'UPPER(TRIM(codigo_cliente)) IN (' +
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE " +
          "COALESCE(codigo_pn,'') != '' AND UPPER(TRIM(COALESCE(status_cadastro,''))) IN (" +
          scSql +
          '))',
      )
    }
    const tpnFilter = (Array.isArray(f.tipoPn) ? f.tipoPn : f.tipoPn ? [f.tipoPn] : [])
      .map((v) => String(v == null ? '' : v).trim())
      .filter((v) => v && v.toUpperCase() !== 'TODOS')
    if (tpnFilter.length > 0) {
      const tpnSql = tpnFilter.map((v) => "'" + eiEsc(v).toUpperCase() + "'").join(',')
      whereClauses.push(
        'UPPER(TRIM(codigo_cliente)) IN (' +
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE " +
          "COALESCE(codigo_pn,'') != '' AND UPPER(TRIM(COALESCE(tipo_pn,''))) IN (" +
          tpnSql +
          '))',
      )
    }

    // Filtros de Canais (Canal, Clientes do Canal, Deploy, Inside, É Canal)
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
          sub.push("(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')")
          whereClauses.push('(' + sub.join(' OR ') + ')')
        } else {
          whereClauses.push("(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')")
        }
      } catch (ecErr) {
        console.warn('estoque_faltante list: filtro ehCanal sim warning:', ecErr)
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
        console.warn('estoque_faltante list: filtro ehCanal nao warning:', ecErr)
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
          whereClauses.push('(' + sub.join(' OR ') + ')')
        } else {
          whereClauses.push('1=0')
        }
      } catch (err) {
        console.warn('estoque_faltante list: filtro canal warning:', err)
      }
    }

    // Busca textual
    const search = (body.search || f.search || '').trim()
    if (search) {
      const sEsc = sqlEsc(search)
      whereClauses.push(
        "(codigo_item LIKE '%" +
          sEsc +
          "%' OR descricao_item LIKE '%" +
          sEsc +
          "%' OR grupo_item LIKE '%" +
          sEsc +
          "%' OR nome_canal LIKE '%" +
          sEsc +
          "%' OR nome_cliente LIKE '%" +
          sEsc +
          "%' OR numero_pedido LIKE '%" +
          sEsc +
          "%')",
      )
    }

    const whereSql = ' WHERE ' + whereClauses.join(' AND ')

    // ── SALDO POR DEPÓSITO (pedido do Silvio, 14/12/2026) ────────────
    // O relatório mostra duas colunas novas: Depósito 1 e Depósito 30, com
    // o saldo de cada um. Leio a estoque_sap (OITW) uma vez e monto dois
    // mapas código->quantidade, casados depois linha a linha — O(1) por
    // linha, sem subconsulta correlacionada (que já custou segundos aqui).
    // Normalizo o depósito do mesmo jeito que o resto do arquivo: '01' -> '1'.
    const mapSaldoDep = function (codDep) {
      const m = {}
      try {
        const dRows = arrayOf(new DynamicModel({ ci: '', q: '' }))
        $app
          .db()
          .newQuery(
            'SELECT codigo_item AS ci, CAST(COALESCE(SUM(quantidade_estoque),0.0) AS REAL) AS q ' +
              'FROM estoque_sap WHERE ' +
              "TRIM(COALESCE(codigo_item, '')) != '' AND " +
              'COALESCE(quantidade_estoque, 0) != 0 AND ' +
              "(CASE WHEN substr(TRIM(deposito), 1, 1) = '0' THEN substr(TRIM(deposito), 2) ELSE TRIM(deposito) END) = '" +
              codDep +
              "' GROUP BY codigo_item",
          )
          .all(dRows)
        for (let i = 0; i < dRows.length; i++) {
          const ci = String(dRows[i].ci || '')
            .trim()
            .toUpperCase()
          if (ci) m[ci] = toNum(dRows[i].q)
        }
      } catch (depErr) {
        console.warn('estoque_faltante list: saldo dep ' + codDep + ' err:', depErr)
      }
      return m
    }
    const mapDep01 = mapSaldoDep('1')
    const mapDep30 = mapSaldoDep('30')

    // Item 6 do plano: agrupamentos do Relatório de Itens Faltantes.
    // - grupoPorItem:  1 linha por CÓDIGO DE ITEM (todas as filiais/canais somados),
    //                  com Valor Total (Bruto) em Aberto = SUM(valor_em_aberto).
    // - grupoPorCliente: 1 linha por CLIENTE, com a soma do Valor em Aberto.
    const grupoPor = String(body.grupoPor || body.viewMode || '').trim()

    // No modo agrupado o endpoint também devolve `items` (visão plana canal+item):
    // a tabela principal do relatório renderiza `items` — antes ela vinha vazia
    // no modo agrupado e a tela mostrava "Mostrando 0 de N registro(s)".
    let gruposAgregados = null
    if (grupoPor === 'item' || grupoPor === 'cliente') {
      const porItem = grupoPor === 'item'
      const gRows = arrayOf(
        new DynamicModel({
          chave: '',
          descricao: '',
          grupo_item: '',
          valor_aberto: '',
          qtd_aberto: '',
          pedidos_qtd: '',
          clientes_qtd: '',
          itens_qtd: '',
          em_transito: '',
        }),
      )
      const gSql = porItem
        ? 'SELECT TRIM(codigo_item) AS chave, ' +
          "COALESCE(MAX(descricao_item),'') AS descricao, " +
          "COALESCE(MAX(grupo_item),'') AS grupo_item, " +
          'CAST(COALESCE(SUM(valor_em_aberto),0.0) AS REAL) AS valor_aberto, ' +
          'CAST(COALESCE(SUM(qtd_aberto),0.0) AS REAL) AS qtd_aberto, ' +
          'COUNT(DISTINCT numero_pedido) AS pedidos_qtd, ' +
          'COUNT(DISTINCT UPPER(TRIM(codigo_cliente))) AS clientes_qtd, ' +
          'COUNT(DISTINCT TRIM(codigo_item)) AS itens_qtd, ' +
          'CAST(COALESCE(MAX(em_transito),0.0) AS REAL) AS em_transito ' +
          'FROM pedidos_abertos' +
          whereSql +
          " AND COALESCE(TRIM(codigo_item),'') != '' " +
          'GROUP BY TRIM(codigo_item) ORDER BY valor_aberto DESC'
        : "SELECT COALESCE(NULLIF(TRIM(codigo_cliente),''),'(Sem cliente)') AS chave, " +
          "COALESCE(MAX(nome_cliente),'') AS descricao, " +
          "'' AS grupo_item, " +
          'CAST(COALESCE(SUM(valor_em_aberto),0.0) AS REAL) AS valor_aberto, ' +
          'CAST(COALESCE(SUM(qtd_aberto),0.0) AS REAL) AS qtd_aberto, ' +
          'COUNT(DISTINCT numero_pedido) AS pedidos_qtd, ' +
          'COUNT(DISTINCT UPPER(TRIM(codigo_cliente))) AS clientes_qtd, ' +
          'COUNT(DISTINCT TRIM(codigo_item)) AS itens_qtd, ' +
          'CAST(COALESCE(MAX(em_transito),0.0) AS REAL) AS em_transito ' +
          'FROM pedidos_abertos' +
          whereSql +
          " GROUP BY COALESCE(NULLIF(TRIM(codigo_cliente),''),'(Sem cliente)') " +
          'ORDER BY valor_aberto DESC'

      const gList = []
      try {
        $app.db().newQuery(gSql).all(gRows)
        for (let i = 0; i < gRows.length; i++) {
          const r = gRows[i]
          gList.push({
            id: (porItem ? 'item::' : 'cliente::') + r.chave,
            chave: r.chave || '',
            codigo_item: porItem ? r.chave || '' : '',
            descricao: r.descricao || '',
            grupo_item: r.grupo_item || '',
            valor_em_aberto: toNum(r.valor_aberto),
            qtd_aberto: toNum(r.qtd_aberto),
            pedidos_qtd: toInt(r.pedidos_qtd),
            clientes_qtd: toInt(r.clientes_qtd),
            itens_qtd: toInt(r.itens_qtd),
            em_transito: toNum(r.em_transito),
          })
        }
      } catch (gErr) {
        console.error('estoque_faltante list: agrupamento falhou:', gErr)
        return e.json(500, {
          error: 'Erro ao agrupar estoque faltante: ' + String(gErr),
        })
      }

      gruposAgregados = gList
    }

    // Consulta agregada por canal + item:
    // "relatório das linhas com Em Estoque = 0 (item, descrição, grupo, canal, clientes, qtd aberta, valor em aberto, nº de pedidos)"
    // Agrupamento por COALESCE(nome_canal, 'Sem Canal') e codigo_item
    const countSql =
      'SELECT COUNT(*) AS c, ' +
      'CAST(COALESCE(SUM(sub.valor_em_aberto), 0.0) AS REAL) AS total_val, ' +
      'CAST(COALESCE(SUM(sub.qtd_aberto), 0.0) AS REAL) AS total_qtd ' +
      'FROM (' +
      "SELECT COALESCE(NULLIF(TRIM(nome_canal), ''), 'Sem Canal') AS canal, " +
      'codigo_item, ' +
      'CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS valor_em_aberto, ' +
      'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS qtd_aberto ' +
      'FROM pedidos_abertos' +
      whereSql +
      " GROUP BY COALESCE(NULLIF(TRIM(nome_canal), ''), 'Sem Canal'), codigo_item" +
      ') sub'

    let totalItems = 0
    let totalValor = 0
    let totalQtd = 0
    try {
      const cRows = arrayOf(new DynamicModel({ c: '', total_val: '', total_qtd: '' }))
      $app.db().newQuery(countSql).all(cRows)
      if (cRows.length > 0) {
        totalItems = toInt(cRows[0].c)
        totalValor = toNum(cRows[0].total_val)
        totalQtd = toNum(cRows[0].total_qtd)
      }
    } catch (cErr) {
      console.warn('estoque_faltante list count err:', cErr)
    }

    // Ordenação segura
    const allowedSortCols = {
      canal: 'canal',
      codigo_item: 'codigo_item',
      descricao_item: 'descricao_item',
      grupo_item: 'grupo_item',
      qtd_aberto: 'qtd_aberto',
      valor_em_aberto: 'valor_em_aberto',
      pedidos_qtd: 'pedidos_qtd',
      clientes_qtd: 'clientes_qtd',
      em_transito: 'em_transito',
      media_mensal_vendas: 'media_mensal_vendas',
    }
    const safeSort = allowedSortCols[sortField] || 'valor_em_aberto'
    const orderSql = ' ORDER BY ' + safeSort + ' ' + sortDir

    const querySql =
      'SELECT ' +
      "COALESCE(NULLIF(TRIM(nome_canal), ''), 'Sem Canal') AS canal, " +
      'codigo_item, ' +
      'MAX(descricao_item) AS descricao_item, ' +
      'MAX(grupo_item) AS grupo_item, ' +
      'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS qtd_aberto, ' +
      'CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS valor_em_aberto, ' +
      'COUNT(DISTINCT numero_pedido) AS pedidos_qtd, ' +
      'COUNT(DISTINCT nome_cliente) AS clientes_qtd, ' +
      'GROUP_CONCAT(DISTINCT nome_cliente) AS clientes_nomes, ' +
      'CAST(COALESCE(MAX(em_transito), 0.0) AS REAL) AS em_transito ' +
      'FROM pedidos_abertos' +
      whereSql +
      " GROUP BY COALESCE(NULLIF(TRIM(nome_canal), ''), 'Sem Canal'), codigo_item" +
      orderSql +
      ' LIMIT ' +
      perPage +
      ' OFFSET ' +
      offset

    const items = []
    const distinctCodigos = []

    try {
      const rows = arrayOf(
        new DynamicModel({
          canal: '',
          codigo_item: '',
          descricao_item: '',
          grupo_item: '',
          qtd_aberto: '',
          valor_em_aberto: '',
          pedidos_qtd: '',
          clientes_qtd: '',
          clientes_nomes: '',
          em_transito: '',
        }),
      )
      $app.db().newQuery(querySql).all(rows)

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        const cod = (r.codigo_item || '').trim()
        if (cod && !distinctCodigos.includes(cod)) {
          distinctCodigos.push(cod)
        }
        items.push({
          id: (r.canal || '') + '::' + cod,
          canal: r.canal || 'Sem Canal',
          codigo_item: cod,
          descricao_item: r.descricao_item || '',
          grupo_item: r.grupo_item || '',
          qtd_aberto: toNum(r.qtd_aberto),
          valor_em_aberto: toNum(r.valor_em_aberto),
          pedidos_qtd: toInt(r.pedidos_qtd),
          clientes_qtd: toInt(r.clientes_qtd),
          clientes_nomes: r.clientes_nomes || '',
          em_transito: toNum(r.em_transito),
          media_mensal_vendas: 0,
          qtd_vendida_6m: 0,
          // Saldo físico nos dois depósitos que o Comercial consulta antes de
          // tratar o item como falta (pedido do Silvio, 14/12/2026).
          // 0 = sem saldo; > 0 = quantidade disponível. O item só entra
          // neste relatório quando o 30 está zerado (regra aplicada no
          // whereClauses), então o 30 normalmente vem 0 — a coluna existe
          // para o usuário CONFERIR, não para filtrar de novo.
          deposito_01_qtd: (function () {
            const k = String(r.codigo_item || '')
              .trim()
              .toUpperCase()
            return mapDep01[k] || 0
          })(),
          deposito_30_qtd: (function () {
            const k = String(r.codigo_item || '')
              .trim()
              .toUpperCase()
            return mapDep30[k] || 0
          })(),
        })
      }
    } catch (qErr) {
      console.error('estoque_faltante list error:', qErr)
      return e.json(500, { error: 'Erro ao listar estoque faltante: ' + String(qErr) })
    }

    // Enriquecimento: Média de venda mensal dos últimos 6 meses (base Vendas consolidada) por código de item
    // Determina a data limite (últimos 6 meses baseados na última venda da base ou data atual)
    if (distinctCodigos.length > 0) {
      try {
        let maxData = '2026-09-30'
        const maxRows = arrayOf(new DynamicModel({ max_d: '' }))
        $app
          .db()
          .newQuery(
            'SELECT MAX(data_lancamento) AS max_d FROM vendas WHERE data_lancamento IS NOT NULL',
          )
          .all(maxRows)
        if (maxRows.length > 0 && maxRows[0].max_d) {
          maxData = maxRows[0].max_d.slice(0, 10)
        }

        // Calcula data de 6 meses atrás
        const maxYear = parseInt(maxData.slice(0, 4), 10) || 2026
        const maxMonth = parseInt(maxData.slice(5, 7), 10) || 9
        let minYear = maxYear
        let minMonth = maxMonth - 5
        if (minMonth <= 0) {
          minMonth += 12
          minYear -= 1
        }
        const dataLimite = minYear + '-' + String(minMonth).padStart(2, '0') + '-01'

        const codInSql = distinctCodigos.map((c) => "'" + sqlEsc(c) + "'").join(',')
        const vSql =
          'SELECT codigo_item, ' +
          'CAST(COALESCE(SUM(quantidade), 0.0) AS REAL) AS qtd_vendida ' +
          'FROM vendas ' +
          'WHERE codigo_item IN (' +
          codInSql +
          ") AND data_lancamento >= '" +
          dataLimite +
          "' AND (tipo_documento != 'NF de Entrada' OR tipo_documento IS NULL) " +
          'GROUP BY codigo_item'

        const vRows = arrayOf(new DynamicModel({ codigo_item: '', qtd_vendida: '' }))
        $app.db().newQuery(vSql).all(vRows)

        const salesMap = {}
        for (let v = 0; v < vRows.length; v++) {
          const c = (vRows[v].codigo_item || '').trim()
          const q = toNum(vRows[v].qtd_vendida)
          salesMap[c] = q
        }

        for (let i = 0; i < items.length; i++) {
          const c = items[i].codigo_item
          const totalVendida = toNum(salesMap[c])
          items[i].qtd_vendida_6m = totalVendida
          items[i].media_mensal_vendas = parseFloat((totalVendida / 6).toFixed(2)) || 0
        }
      } catch (vErr) {
        console.warn('estoque_faltante list vendas enrichment err:', vErr)
        for (let i = 0; i < items.length; i++) {
          if (
            items[i].media_mensal_vendas === undefined ||
            items[i].media_mensal_vendas === null ||
            isNaN(items[i].media_mensal_vendas)
          ) {
            items[i].media_mensal_vendas = 0
          }
          if (
            items[i].qtd_vendida_6m === undefined ||
            items[i].qtd_vendida_6m === null ||
            isNaN(items[i].qtd_vendida_6m)
          ) {
            items[i].qtd_vendida_6m = 0
          }
        }
      }
    }

    const totalPages = Math.ceil(totalItems / perPage) || 1

    return e.json(200, {
      items,
      grupos: gruposAgregados || [],
      isGrouped: !!gruposAgregados,
      groupedBy: gruposAgregados ? grupoPor : undefined,
      page,
      perPage,
      totalItems,
      totalPages,
      totalValor,
      totalQtd,
    })
  },
  $apis.requireAuth(),
)

// Endpoint: POST /backend/v1/estoque-faltante/stats
// KPIs de itens faltantes + Top 20 por Qtd e por Valor
routerAdd(
  'POST',
  '/backend/v1/estoque-faltante/stats',
  (e) => {
    const body = e.requestInfo().body || {}
    const f = body.filters || {}
    const sqlEsc = (s) => String(s).replace(/'/g, "''")
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const toInt = (v) => {
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    const whereClauses = [
      "(em_estoque = 0 OR em_estoque IS NULL OR em_estoque = '')",
      'qtd_aberto > 0',
      "(UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS')",
    ]

    // ── DEPÓSITOS VENDÁVEIS 1 E 30 — mesma regra do /list (Silvio, 18/12/2026) ──
    whereClauses.push(
      "UPPER(TRIM(COALESCE(codigo_item, ''))) NOT IN (" +
        'SELECT UPPER(TRIM(codigo_item)) FROM estoque_sap WHERE ' +
        "TRIM(COALESCE(codigo_item, '')) != '' AND " +
        'COALESCE(quantidade_estoque, 0) > 0 AND ' +
        "(CASE WHEN substr(TRIM(deposito), 1, 1) = '0' THEN substr(TRIM(deposito), 2) ELSE TRIM(deposito) END) IN ('1','30')" +
        ')',
    )

    // Tipo de Cliente: builder INLINE (bug 0.0.373 — VM separado por callback).
    const tcListClause = (function (filtro) {
      try {
        const esc = (s) => String(s).replace(/'/g, "''")
        const v = (Array.isArray(filtro) ? filtro : filtro ? [filtro] : [])
          .map((x) =>
            String(x == null ? '' : x)
              .trim()
              .toUpperCase(),
          )
          .filter((x) => x && x !== 'TODOS')
        const isSem = (x) =>
          ['SEM INFORMACAO', 'SEM INFORMAÇÃO', 'VAZIO', 'SEM TIPO'].indexOf(x) >= 0
        const semInfo = v.some(isSem)
        const tipos = v.filter((x) => !isSem(x)).filter((x, i, a) => a.indexOf(x) === i)
        if (tipos.length === 0 && !semInfo) return ''
        const sub = (w) =>
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE COALESCE(tipo_cliente,'') != '' AND COALESCE(codigo_pn,'') != ''" +
          w
        const c = []
        if (tipos.length > 0) {
          const inList = tipos.map((t) => "'" + esc(t) + "'").join(',')
          c.push(
            'UPPER(TRIM(codigo_cliente)) IN (' +
              sub(" AND UPPER(TRIM(COALESCE(tipo_cliente,''))) IN (" + inList + ')') +
              ')',
          )
        }
        if (semInfo) {
          c.push(
            "(codigo_cliente IS NULL OR codigo_cliente = '' OR UPPER(TRIM(codigo_cliente)) NOT IN (" +
              sub('') +
              '))',
          )
        }
        return c.length > 0 ? '(' + c.join(' OR ') + ')' : '1 = 0'
      } catch (e) {
        console.warn('tipo_cliente filtro:', e)
        return ''
      }
    })(f.tipoCliente)
    if (tcListClause) {
      whereClauses.push(tcListClause)
    }

    // Item 2 do plano: filtro "Grupo do Item" — mesma categoria DERIVADA de
    // grupo_item usada no Setup e em Pedidos em Aberto (Tintas, Acessórios,
    // Peças, Equipamentos, Outros). Regra espelhada de src/lib/grupo-categoria.ts.
    const eiEsc = (s3) => String(s3).replace(/'/g, "''")
    const giFilter = (
      Array.isArray(f.grupoItem) ? f.grupoItem : f.grupoItem ? String(f.grupoItem).split(',') : []
    )
      .map((g) => String(g == null ? '' : g).trim())
      .filter((g) => g !== '')
    if (giFilter.length > 0) {
      const giSql = giFilter.map((g) => "'" + eiEsc(g) + "'").join(',')
      whereClauses.push(
        '(CASE ' +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE 'INK%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%TINTA%' THEN 'Tintas' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE '%ACESSOR%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%ACCESS%' THEN 'Acessórios' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE '%PECA%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%PEÇA%' THEN 'Peças' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE 'EQUIP%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%EQUIPAMENTO%' THEN 'Equipamentos' " +
          "ELSE 'Outros' END) IN (" +
          giSql +
          ')',
      )
    }

    // Item 10 do plano: "Status do Cadastro" e "Tipo de PN" filtram pela base SAP
    // (tipos_cliente), via codigo_pn normalizado — mesmo padrão do Tipo de Cliente.
    const scFilter = (
      Array.isArray(f.statusCadastro)
        ? f.statusCadastro
        : f.statusCadastro
          ? [f.statusCadastro]
          : []
    )
      .map((v) => String(v == null ? '' : v).trim())
      .filter((v) => v && v.toUpperCase() !== 'TODOS')
    if (scFilter.length > 0) {
      const scSql = scFilter.map((v) => "'" + eiEsc(v).toUpperCase() + "'").join(',')
      whereClauses.push(
        'UPPER(TRIM(codigo_cliente)) IN (' +
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE " +
          "COALESCE(codigo_pn,'') != '' AND UPPER(TRIM(COALESCE(status_cadastro,''))) IN (" +
          scSql +
          '))',
      )
    }
    const tpnFilter = (Array.isArray(f.tipoPn) ? f.tipoPn : f.tipoPn ? [f.tipoPn] : [])
      .map((v) => String(v == null ? '' : v).trim())
      .filter((v) => v && v.toUpperCase() !== 'TODOS')
    if (tpnFilter.length > 0) {
      const tpnSql = tpnFilter.map((v) => "'" + eiEsc(v).toUpperCase() + "'").join(',')
      whereClauses.push(
        'UPPER(TRIM(codigo_cliente)) IN (' +
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE " +
          "COALESCE(codigo_pn,'') != '' AND UPPER(TRIM(COALESCE(tipo_pn,''))) IN (" +
          tpnSql +
          '))',
      )
    }

    // Filtros de Canais (Canal, Clientes do Canal, Deploy, Inside, É Canal)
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
          sub.push("(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')")
          whereClauses.push('(' + sub.join(' OR ') + ')')
        } else {
          whereClauses.push("(nome_canal IS NOT NULL AND TRIM(nome_canal) != '')")
        }
      } catch (ecErr) {
        console.warn('estoque_faltante list: filtro ehCanal sim warning:', ecErr)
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
        console.warn('estoque_faltante stats: filtro ehCanal nao warning:', ecErr)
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
          whereClauses.push('(' + sub.join(' OR ') + ')')
        } else {
          whereClauses.push('1=0')
        }
      } catch (err) {
        console.warn('estoque_faltante stats: filtro canal warning:', err)
      }
    }

    if (f.search && String(f.search).trim()) {
      const sEsc = sqlEsc(String(f.search).trim())
      whereClauses.push(
        "(codigo_item LIKE '%" +
          sEsc +
          "%' OR descricao_item LIKE '%" +
          sEsc +
          "%' OR grupo_item LIKE '%" +
          sEsc +
          "%' OR nome_canal LIKE '%" +
          sEsc +
          "%' OR nome_cliente LIKE '%" +
          sEsc +
          "%' OR numero_pedido LIKE '%" +
          sEsc +
          "%')",
      )
    }

    const whereSql = ' WHERE ' + whereClauses.join(' AND ')

    // KPIs gerais e distinção:
    // (a) sem estoque mas COM trânsito (em_transito > 0)
    // (b) sem estoque E sem trânsito (em_transito <= 0 ou null)
    let totalItensDistintos = 0
    let valorDemandaPendente = 0
    let pedidosImpactados = 0
    let qtdTotalAberto = 0

    let comTransitoItens = 0
    let comTransitoValor = 0
    let comTransitoPedidos = 0
    let comTransitoQtd = 0

    let semTransitoItens = 0
    let semTransitoValor = 0
    let semTransitoPedidos = 0
    let semTransitoQtd = 0

    try {
      const kpiSql =
        'SELECT ' +
        'COUNT(DISTINCT codigo_item) AS tot_itens, ' +
        'COUNT(DISTINCT numero_pedido) AS tot_pedidos, ' +
        'CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS tot_valor, ' +
        'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS tot_qtd, ' +
        'COUNT(DISTINCT CASE WHEN em_transito > 0 THEN codigo_item END) AS com_tr_itens, ' +
        'COUNT(DISTINCT CASE WHEN em_transito > 0 THEN numero_pedido END) AS com_tr_pedidos, ' +
        'CAST(COALESCE(SUM(CASE WHEN em_transito > 0 THEN valor_em_aberto ELSE 0.0 END), 0.0) AS REAL) AS com_tr_valor, ' +
        'CAST(COALESCE(SUM(CASE WHEN em_transito > 0 THEN qtd_aberto ELSE 0.0 END), 0.0) AS REAL) AS com_tr_qtd, ' +
        'COUNT(DISTINCT CASE WHEN (em_transito IS NULL OR em_transito <= 0) THEN codigo_item END) AS sem_tr_itens, ' +
        'COUNT(DISTINCT CASE WHEN (em_transito IS NULL OR em_transito <= 0) THEN numero_pedido END) AS sem_tr_pedidos, ' +
        'CAST(COALESCE(SUM(CASE WHEN (em_transito IS NULL OR em_transito <= 0) THEN valor_em_aberto ELSE 0.0 END), 0.0) AS REAL) AS sem_tr_valor, ' +
        'CAST(COALESCE(SUM(CASE WHEN (em_transito IS NULL OR em_transito <= 0) THEN qtd_aberto ELSE 0.0 END), 0.0) AS REAL) AS sem_tr_qtd ' +
        'FROM pedidos_abertos' +
        whereSql

      const kpiRows = arrayOf(
        new DynamicModel({
          tot_itens: '',
          tot_pedidos: '',
          tot_valor: '',
          tot_qtd: '',
          com_tr_itens: '',
          com_tr_pedidos: '',
          com_tr_valor: '',
          com_tr_qtd: '',
          sem_tr_itens: '',
          sem_tr_pedidos: '',
          sem_tr_valor: '',
          sem_tr_qtd: '',
        }),
      )
      $app.db().newQuery(kpiSql).all(kpiRows)

      if (kpiRows.length > 0) {
        const k = kpiRows[0]
        totalItensDistintos = toInt(k.tot_itens)
        pedidosImpactados = toInt(k.tot_pedidos)
        valorDemandaPendente = toNum(k.tot_valor)
        qtdTotalAberto = toNum(k.tot_qtd)

        comTransitoItens = toInt(k.com_tr_itens)
        comTransitoPedidos = toInt(k.com_tr_pedidos)
        comTransitoValor = toNum(k.com_tr_valor)
        comTransitoQtd = toNum(k.com_tr_qtd)

        semTransitoItens = toInt(k.sem_tr_itens)
        semTransitoPedidos = toInt(k.sem_tr_pedidos)
        semTransitoValor = toNum(k.sem_tr_valor)
        semTransitoQtd = toNum(k.sem_tr_qtd)
      }
    } catch (kErr) {
      console.warn('estoque_faltante stats: kpi err:', kErr)
    }

    // Top 20 por Quantidade Aberta
    const top20Qtd = []
    try {
      const topQtdSql =
        'SELECT codigo_item, ' +
        'MAX(descricao_item) AS descricao_item, ' +
        'MAX(grupo_item) AS grupo_item, ' +
        'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS qtd_aberto, ' +
        'CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS valor_em_aberto, ' +
        'COUNT(DISTINCT numero_pedido) AS pedidos_qtd, ' +
        'CAST(COALESCE(MAX(em_transito), 0.0) AS REAL) AS em_transito ' +
        'FROM pedidos_abertos' +
        whereSql +
        ' GROUP BY codigo_item ' +
        'ORDER BY COALESCE(SUM(qtd_aberto), 0) DESC LIMIT 20'

      const rowsQ = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          grupo_item: '',
          qtd_aberto: '',
          valor_em_aberto: '',
          pedidos_qtd: '',
          em_transito: '',
        }),
      )
      $app.db().newQuery(topQtdSql).all(rowsQ)

      for (let i = 0; i < rowsQ.length; i++) {
        const r = rowsQ[i]
        top20Qtd.push({
          codigo_item: (r.codigo_item || '').trim(),
          descricao_item: r.descricao_item || '',
          grupo_item: r.grupo_item || '',
          qtd_aberto: toNum(r.qtd_aberto),
          valor_em_aberto: toNum(r.valor_em_aberto),
          pedidos_qtd: toInt(r.pedidos_qtd),
          em_transito: toNum(r.em_transito),
          tem_transito: toNum(r.em_transito) > 0,
        })
      }
    } catch (tqErr) {
      console.warn('estoque_faltante stats: top20 qtd err:', tqErr)
    }

    // Top 20 por Valor em Aberto
    const top20Valor = []
    try {
      const topValSql =
        'SELECT codigo_item, ' +
        'MAX(descricao_item) AS descricao_item, ' +
        'MAX(grupo_item) AS grupo_item, ' +
        'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS qtd_aberto, ' +
        'CAST(COALESCE(SUM(valor_em_aberto), 0.0) AS REAL) AS valor_em_aberto, ' +
        'COUNT(DISTINCT numero_pedido) AS pedidos_qtd, ' +
        'CAST(COALESCE(MAX(em_transito), 0.0) AS REAL) AS em_transito ' +
        'FROM pedidos_abertos' +
        whereSql +
        ' GROUP BY codigo_item ' +
        'ORDER BY COALESCE(SUM(valor_em_aberto), 0) DESC LIMIT 20'

      const rowsV = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          grupo_item: '',
          qtd_aberto: '',
          valor_em_aberto: '',
          pedidos_qtd: '',
          em_transito: '',
        }),
      )
      $app.db().newQuery(topValSql).all(rowsV)

      for (let i = 0; i < rowsV.length; i++) {
        const r = rowsV[i]
        top20Valor.push({
          codigo_item: (r.codigo_item || '').trim(),
          descricao_item: r.descricao_item || '',
          grupo_item: r.grupo_item || '',
          qtd_aberto: toNum(r.qtd_aberto),
          valor_em_aberto: toNum(r.valor_em_aberto),
          pedidos_qtd: toInt(r.pedidos_qtd),
          em_transito: toNum(r.em_transito),
          tem_transito: toNum(r.em_transito) > 0,
        })
      }
    } catch (tvErr) {
      console.warn('estoque_faltante stats: top20 valor err:', tvErr)
    }

    // Opções de tipo_cliente
    let tipoClienteOptions = []
    try {
      const tcOptRows = arrayOf(new DynamicModel({ tc: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT tipo_cliente AS tc FROM tipos_cliente WHERE tipo_cliente IS NOT NULL AND TRIM(tipo_cliente) != '' ORDER BY tipo_cliente ASC",
        )
        .all(tcOptRows)
      for (let i = 0; i < tcOptRows.length; i++) {
        const val = (tcOptRows[i].tc || '').trim()
        if (val && tipoClienteOptions.indexOf(val) === -1) {
          tipoClienteOptions.push(val)
        }
      }
    } catch (tcErr) {
      console.warn('estoque_faltante stats: tipos_cliente options err:', tcErr)
    }

    return e.json(200, {
      kpis: {
        totalItensDistintos,
        valorDemandaPendente,
        pedidosImpactados,
        qtdTotalAberto,
        comTransito: {
          itens: comTransitoItens,
          valor: comTransitoValor,
          pedidos: comTransitoPedidos,
          qtd: comTransitoQtd,
        },
        semTransito: {
          itens: semTransitoItens,
          valor: semTransitoValor,
          pedidos: semTransitoPedidos,
          qtd: semTransitoQtd,
        },
      },
      top20Qtd,
      top20Valor,
      filterOptions: {
        tipoCliente: tipoClienteOptions,
      },
    })
  },
  $apis.requireAuth(),
)

// Endpoint: POST /backend/v1/estoque-faltante/mrp
// Visão MRP: Top 20 itens mais vendidos nos últimos 6 meses (base Vendas consolidada)
// Cruzado com a posição atual de estoque de cada um (estoque_sap) e cálculo de cobertura em meses
routerAdd(
  'POST',
  '/backend/v1/estoque-faltante/mrp',
  (e) => {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const toInt = (v) => {
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }
    const body = e.requestInfo().body || {}
    const f = body.filters || {}
    const sqlEsc = (s) => String(s).replace(/'/g, "''")

    // Cláusulas adicionais de filtro vindas da tela de Estoque Faltante (ex: tipoCliente)
    const extraWhere = []
    // Tipo de Cliente: builder INLINE (bug 0.0.373 — VM separado por callback).
    const tcListClause = (function (filtro) {
      try {
        const esc = (s) => String(s).replace(/'/g, "''")
        const v = (Array.isArray(filtro) ? filtro : filtro ? [filtro] : [])
          .map((x) =>
            String(x == null ? '' : x)
              .trim()
              .toUpperCase(),
          )
          .filter((x) => x && x !== 'TODOS')
        const isSem = (x) =>
          ['SEM INFORMACAO', 'SEM INFORMAÇÃO', 'VAZIO', 'SEM TIPO'].indexOf(x) >= 0
        const semInfo = v.some(isSem)
        const tipos = v.filter((x) => !isSem(x)).filter((x, i, a) => a.indexOf(x) === i)
        if (tipos.length === 0 && !semInfo) return ''
        const sub = (w) =>
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE COALESCE(tipo_cliente,'') != '' AND COALESCE(codigo_pn,'') != ''" +
          w
        const c = []
        if (tipos.length > 0) {
          const inList = tipos.map((t) => "'" + esc(t) + "'").join(',')
          c.push(
            'UPPER(TRIM(codigo_cliente)) IN (' +
              sub(" AND UPPER(TRIM(COALESCE(tipo_cliente,''))) IN (" + inList + ')') +
              ')',
          )
        }
        if (semInfo) {
          c.push(
            "(codigo_cliente IS NULL OR codigo_cliente = '' OR UPPER(TRIM(codigo_cliente)) NOT IN (" +
              sub('') +
              '))',
          )
        }
        return c.length > 0 ? '(' + c.join(' OR ') + ')' : '1 = 0'
      } catch (e) {
        console.warn('tipo_cliente filtro:', e)
        return ''
      }
    })(f.tipoCliente)
    if (tcListClause) {
      extraWhere.push(tcListClause)
    }

    // Item 2 do plano: filtro "Grupo do Item" (mesma categoria derivada do Setup).
    const eiEsc = (s) => String(s).replace(/'/g, "''")
    const giFilter = (
      Array.isArray(f.grupoItem) ? f.grupoItem : f.grupoItem ? String(f.grupoItem).split(',') : []
    )
      .map((g) => String(g == null ? '' : g).trim())
      .filter((g) => g !== '')
    if (giFilter.length > 0) {
      const giSql = giFilter.map((g) => "'" + eiEsc(g) + "'").join(',')
      extraWhere.push(
        '(CASE ' +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE 'INK%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%TINTA%' THEN 'Tintas' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE '%ACESSOR%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%ACCESS%' THEN 'Acessórios' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE '%PECA%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%PEÇA%' THEN 'Peças' " +
          "WHEN UPPER(COALESCE(grupo_item,'')) LIKE 'EQUIP%' OR UPPER(COALESCE(grupo_item,'')) LIKE '%EQUIPAMENTO%' THEN 'Equipamentos' " +
          "ELSE 'Outros' END) IN (" +
          giSql +
          ')',
      )
    }

    // Item 10 do plano: Status do Cadastro e Tipo de PN via base SAP
    // (tipos_cliente), por codigo_pn normalizado.
    const scFilter = (
      Array.isArray(f.statusCadastro)
        ? f.statusCadastro
        : f.statusCadastro
          ? [f.statusCadastro]
          : []
    )
      .map((v) => String(v == null ? '' : v).trim())
      .filter((v) => v && v.toUpperCase() !== 'TODOS')
    if (scFilter.length > 0) {
      const scSql = scFilter.map((v) => "'" + eiEsc(v).toUpperCase() + "'").join(',')
      extraWhere.push(
        'UPPER(TRIM(codigo_cliente)) IN (' +
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE " +
          "COALESCE(codigo_pn,'') != '' AND UPPER(TRIM(COALESCE(status_cadastro,''))) IN (" +
          scSql +
          '))',
      )
    }
    const tpnFilter = (Array.isArray(f.tipoPn) ? f.tipoPn : f.tipoPn ? [f.tipoPn] : [])
      .map((v) => String(v == null ? '' : v).trim())
      .filter((v) => v && v.toUpperCase() !== 'TODOS')
    if (tpnFilter.length > 0) {
      const tpnSql = tpnFilter.map((v) => "'" + eiEsc(v).toUpperCase() + "'").join(',')
      extraWhere.push(
        'UPPER(TRIM(codigo_cliente)) IN (' +
          "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente WHERE " +
          "COALESCE(codigo_pn,'') != '' AND UPPER(TRIM(COALESCE(tipo_pn,''))) IN (" +
          tpnSql +
          '))',
      )
    }

    const extraWhereSql = extraWhere.length > 0 ? ' AND ' + extraWhere.join(' AND ') : ''

    // Determina a data máxima na base Vendas para definir os 6 meses mais recentes
    let maxData = '2026-09-30'
    try {
      const maxRows = arrayOf(new DynamicModel({ max_d: '' }))
      $app
        .db()
        .newQuery(
          'SELECT MAX(data_lancamento) AS max_d FROM vendas WHERE data_lancamento IS NOT NULL',
        )
        .all(maxRows)
      if (maxRows.length > 0 && maxRows[0].max_d) {
        maxData = maxRows[0].max_d.slice(0, 10)
      }
    } catch (_) {}

    const maxYear = parseInt(maxData.slice(0, 4), 10) || 2026
    const maxMonth = parseInt(maxData.slice(5, 7), 10) || 9
    let minYear = maxYear
    let minMonth = maxMonth - 5
    if (minMonth <= 0) {
      minMonth += 12
      minYear -= 1
    }
    const dataLimite = minYear + '-' + String(minMonth).padStart(2, '0') + '-01'

    // 1. Busca os Top 20 itens mais vendidos nos últimos 6 meses (excluindo código '1' / saldo inicial se houver)
    const top20Vendidos = []
    try {
      const vSql =
        'SELECT codigo_item, ' +
        'MAX(descricao_item) AS descricao_item, ' +
        'MAX(grupo_item) AS grupo_item, ' +
        'CAST(COALESCE(SUM(quantidade), 0.0) AS REAL) AS qtd_total, ' +
        'CAST(COALESCE(SUM(total_linha), 0.0) AS REAL) AS valor_total ' +
        'FROM vendas ' +
        "WHERE data_lancamento >= '" +
        dataLimite +
        "' " +
        extraWhereSql +
        " AND (tipo_documento != 'NF de Entrada' OR tipo_documento IS NULL) " +
        "AND codigo_item IS NOT NULL AND TRIM(codigo_item) != '' AND codigo_item != '1' " +
        "AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS' " +
        'GROUP BY codigo_item ' +
        'ORDER BY COALESCE(SUM(quantidade), 0) DESC LIMIT 20'

      const vRows = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          grupo_item: '',
          qtd_total: '',
          valor_total: '',
        }),
      )
      $app.db().newQuery(vSql).all(vRows)

      for (let i = 0; i < vRows.length; i++) {
        const r = vRows[i]
        const cod = (r.codigo_item || '').trim()
        const qtd = toNum(r.qtd_total)
        const val = toNum(r.valor_total)
        const media = parseFloat((qtd / 6).toFixed(2))

        top20Vendidos.push({
          codigo_item: cod,
          descricao_item: (r.descricao_item || '').trim(),
          grupo_item: (r.grupo_item || '').trim(),
          qtd_total_6m: qtd,
          media_mensal: media,
          valor_total_6m: val,
          estoque_atual: null, // null = sem posição importada
          em_transito: null,
          tem_posicao_estoque: false,
          cobertura_meses: null,
          status_reposicao: 'sem_posicao', // 'repor' | 'atencao' | 'normal' | 'sem_posicao'
          data_carga_estoque: null,
          pedidos_abertos_qtd: 0,
        })
      }
    } catch (vErr) {
      console.error('estoque_faltante mrp vendas err:', vErr)
      return e.json(500, { error: 'Erro ao calcular Top 20 vendas para MRP: ' + String(vErr) })
    }

    // 1.1 Consulta a coleção pedidos_abertos para cruzar a quantidade em aberto por item aguardando reposição
    if (top20Vendidos.length > 0) {
      try {
        const codsPa = top20Vendidos.map(
          (t) => "'" + String(t.codigo_item).replace(/'/g, "''") + "'",
        )
        // CONTAGEM DE PEDIDOS, não soma de quantidade (16/12/2026).
        //
        // ANTES: `SUM(qtd_aberto) AS tot_pa` gravado em `pedidos_abertos_qtd`.
        // A coluna da tabela MRP se chama "Pedidos em Aberto", mas o número
        // exibido era a quantidade de unidades: TE2-5YE mostrava 3 (unidades)
        // com 1 pedido só, e 1000004546 mostrava 20 com 1 pedido de 20 un.
        // Confirmado na base: cada um desses códigos tem 1 pedido e 1 linha.
        //
        // AGORA: `COUNT(DISTINCT numero_pedido)` em `pedidos_qtd` (o nome diz o
        // que é) e a soma de unidades segue disponível em `qtd_aberta_pa`.
        const paSql =
          'SELECT codigo_item, ' +
          'COUNT(DISTINCT numero_pedido) AS pedidos_qtd, ' +
          'CAST(COALESCE(SUM(qtd_aberto), 0.0) AS REAL) AS qtd_aberta_pa ' +
          'FROM pedidos_abertos ' +
          'WHERE codigo_item IN (' +
          codsPa.join(',') +
          ') AND qtd_aberto > 0 ' +
          'GROUP BY codigo_item'

        const paRows = arrayOf(
          new DynamicModel({
            codigo_item: '',
            pedidos_qtd: '',
            qtd_aberta_pa: '',
          }),
        )
        $app.db().newQuery(paSql).all(paRows)

        const paPedidosMap = {}
        const paQtdMap = {}
        for (let p = 0; p < paRows.length; p++) {
          const c = (paRows[p].codigo_item || '').trim()
          paPedidosMap[c] = toInt(paRows[p].pedidos_qtd)
          paQtdMap[c] = toNum(paRows[p].qtd_aberta_pa)
        }

        for (let i = 0; i < top20Vendidos.length; i++) {
          const item = top20Vendidos[i]
          item.pedidos_abertos_qtd = paPedidosMap[item.codigo_item] || 0
          item.qtd_aberta_pedidos = paQtdMap[item.codigo_item] || 0
        }
      } catch (paErr) {
        console.warn('estoque_faltante mrp pedidos_abertos err:', paErr)
      }
    }

    // 2. Consulta a coleção estoque_sap para cruzar a posição atual
    let totalEstoqueSapCount = 0
    let ultimaCargaEstoque = ''
    try {
      totalEstoqueSapCount = $app.countRecords('estoque_sap')
    } catch (_) {}

    if (top20Vendidos.length > 0 && totalEstoqueSapCount > 0) {
      try {
        // AGREGADO POR ITEM (corrigido 08/12/2026, ao ligar os 9 depósitos).
        //
        // Antes: `SELECT codigo_item, quantidade_estoque, em_transito FROM
        // estoque_sap WHERE codigo_item IN (...)` SEM GROUP BY, e o resultado
        // ia para `estMap[c] = {...}` dentro de um laço — ou seja, LAST WRITE
        // WINS: quando o item tinha linha em vários depósitos, a posição que
        // ficava era a ÚLTIMA que o SQLite devolvesse, sem critério. Com 2
        // depósitos já era ambíguo; com 9 o número passou a mudar sozinho.
        //
        // Agora: soma por item, e só dos depósitos 1 e 30 (regra do Silvio,
        // 18/12/2026: "estoque faltante deve considerar apenas os depositos 1 e
        // 30 para calculo de MRP"). O restante (110 A-Baixar, 100 Uso e
        // Consumo, 12 Garantia Descarte, 20 Itajaí) não entra no Estoque Atual
        // nem na cobertura em meses.
        // DEPÓSITO 1 E DEPÓSITO 30 SEPARADOS (pedido do Silvio, 17/12/2026).
        //
        // A tela mostra quanto de cada item está no 01 e quanto está no 30,
        // tanto em colunas da tabela MRP quanto como barras separadas do
        // gráfico.
        //
        // O depósito vem normalizado na coleta ('01' -> '1'), então comparar
        // com '1','30' é o certo aqui.
        const cods = top20Vendidos.map((t) => "'" + String(t.codigo_item).replace(/'/g, "''") + "'")
        const eSql =
          'SELECT codigo_item, ' +
          'CAST(SUM(COALESCE(quantidade_estoque, 0.0)) AS REAL) AS qtd_est, ' +
          'CAST(SUM(COALESCE(em_transito, 0.0)) AS REAL) AS em_tr, ' +
          "CAST(SUM(CASE WHEN TRIM(COALESCE(deposito,'')) = '1' THEN COALESCE(quantidade_estoque, 0.0) ELSE 0 END) AS REAL) AS qtd_dep1, " +
          "CAST(SUM(CASE WHEN TRIM(COALESCE(deposito,'')) = '30' THEN COALESCE(quantidade_estoque, 0.0) ELSE 0 END) AS REAL) AS qtd_dep30, " +
          'MAX(data_carga) AS data_carga ' +
          'FROM estoque_sap WHERE codigo_item IN (' +
          cods.join(',') +
          ") AND TRIM(COALESCE(deposito,'')) IN ('1','30') " +
          'GROUP BY codigo_item'

        const eRows = arrayOf(
          new DynamicModel({
            codigo_item: '',
            qtd_est: '',
            em_tr: '',
            qtd_dep1: '',
            qtd_dep30: '',
            data_carga: '',
          }),
        )
        $app.db().newQuery(eSql).all(eRows)

        const estMap = {}
        for (let j = 0; j < eRows.length; j++) {
          const c = (eRows[j].codigo_item || '').trim()
          estMap[c] = {
            estoque: toNum(eRows[j].qtd_est),
            transito: toNum(eRows[j].em_tr),
            dep1: toNum(eRows[j].qtd_dep1),
            dep30: toNum(eRows[j].qtd_dep30),
            data_carga: eRows[j].data_carga || '',
          }
          if (!ultimaCargaEstoque && eRows[j].data_carga) {
            ultimaCargaEstoque = eRows[j].data_carga
          }
        }

        for (let i = 0; i < top20Vendidos.length; i++) {
          const item = top20Vendidos[i]
          const c = item.codigo_item
          if (estMap[c]) {
            const pos = estMap[c]
            item.estoque_atual = pos.estoque
            item.em_transito = pos.transito
            item.deposito_01_qtd = pos.dep1
            item.deposito_30_qtd = pos.dep30
            item.tem_posicao_estoque = true
            item.data_carga_estoque = pos.data_carga
            if (item.media_mensal > 0) {
              const cob = pos.estoque / item.media_mensal
              item.cobertura_meses = parseFloat(cob.toFixed(2))
              if (cob < 1) {
                item.status_reposicao = 'repor' // < 1 mês
              } else if (cob <= 2) {
                item.status_reposicao = 'atencao' // 1 a 2 meses
              } else {
                item.status_reposicao = 'normal' // > 2 meses
              }
            } else {
              item.cobertura_meses = 999
              item.status_reposicao = 'normal'
            }
          }
        }
      } catch (estErr) {
        console.warn('estoque_faltante mrp estoque_sap err:', estErr)
      }
    }

    return e.json(200, {
      top20Vendidos,
      periodo: {
        de: dataLimite,
        ate: maxData,
        meses: 6,
      },
      estoqueSapInfo: {
        totalRegistros: totalEstoqueSapCount,
        ultimaCarga: ultimaCargaEstoque,
        temRegistros: totalEstoqueSapCount > 0,
      },
    })
  },
  $apis.requireAuth(),
)
