// Endpoint: POST /backend/v1/vendas/list
// Lista paginada server-side da coleção `vendas` com filtros opcionais e ordenação dinâmica.
//
// Body:
//   page          (number, default 1)
//   perPage       (number, default 20, max 200)
//   sort          (string, opcional, ex: "-data_lancamento" ou "total_linha")
//   sortField     (string, opcional, ex: "total_linha", "vendedor_cliente")
//   sortDirection (string, opcional: "asc" | "desc")
//   filters       (object, opcional):
//     base                    ('ambos' | 'racnew' | 'netsales')
//     dataDe, dataAte         (yyyy-mm-dd)
//     ano, mes, dia           (string / string[])
//     vendedorCliente[]       (string[])
//     vendedor[]              (string[])
//     grupoItem[]             (string[])
//     estado[]                (string[])
//     utilizacao[]            (string[])
//     tipoDocumento[]         (string[])
//     tipoDevolucao           (string)
//     search                  (string)
//     canal[]                 (string[])
//     canalClientes[]         (string[])
//     deploy[]                (string[])
//     tipoCliente[]           (string[])//
// Retorna: { items, page, perPage, totalItems, totalPages }
//
var __vendasListHandler = (e) => {
  // GUARDA INLINE (0.0.515): no JSVM o escopo de arquivo NÃO é visível dentro
  // do callback em runtime (ReferenceError: requireAuthRoute is not defined) —
  // a guarda vive DENTRO do corpo do handler. 401 sem token.
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      throw new ApiError(401, 'Autenticação obrigatória.')
    }
    return null
  }
  requireAuthRoute(e)

  const startTime = Date.now()
  const MAX_EXEC_TIME_MS = 35000 // Teto de 35s (abaixo do timeout de 45s do cliente)
  try {
    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    // Aceita também GET: parâmetros vêm da query string (filters=<JSON>)
    if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
      try {
        const q = e.requestInfo().query || {}
        if (q.filters) {
          body = { filters: typeof q.filters === 'string' ? JSON.parse(q.filters) : q.filters }
        }
        ;[
          'page',
          'perPage',
          'sort',
          'sortField',
          'sortDirection',
          'groupByNfe',
          'groupByPedido',
          'collapsed',
        ].forEach((k) => {
          if (q[k] !== undefined && q[k] !== '') body[k] = q[k]
        })
      } catch (qsErr) {
        console.warn('vendas_list: falha ao ler query params:', qsErr)
      }
    }
    // LIMIT rígido e proteção contra offsets astronômicos
    const page = Math.min(5000, Math.max(1, parseInt(body.page, 10) || 1))
    const perPage = Math.min(100, Math.max(1, parseInt(body.perPage, 10) || 20))
    const isGroupByNfe = !!(body.groupByNfe || body.collapsed)
    const isGroupByPedido = !!(body.groupByPedido || body.groupByMode === 'pedido')
    const isGroupByTipoCliente = body.groupByMode === 'tipo_cliente'

    // Mapeamento e validação de ordenação server-side
    const validSortFields = {
      data_lancamento: 'data_lancamento',
      numero_nfe: 'numero_nfe',
      numero_sap: 'numero_sap',
      codigo_cliente: 'codigo_cliente',
      nome_cliente: 'nome_cliente',
      vendedor_cliente: 'vendedor_cliente',
      nome_vendedor: 'nome_vendedor',
      codigo_item: 'codigo_item',
      descricao_item: 'descricao_item',
      grupo_item: 'grupo_item',
      status_cadastro: 'status_cadastro',
      tipo_pn: 'tipo_pn',
      tipo_cliente: 'tipo_cliente',
      quantidade: 'quantidade',
      preco_item: 'preco_item',
      preco_unitario: 'preco_unitario',
      total_linha: 'total_linha',
      total_nf_sem_frete: 'total_nf_sem_frete',
      valor_liquido: 'valor_liquido',
      custo_total: 'custo_total',
      utilizacao: 'utilizacao',
      estado: 'estado',
      cidade: 'cidade',
      classificacao: 'classificacao',
      grupo_cliente: 'grupo_cliente',
      mercado: 'mercado',
      usuario_emissor_pedido: 'usuario_emissor_pedido',
      tem_racnew: 'tem_racnew',
      tem_netsales: 'tem_netsales',
      numero_documento_netsales: 'numero_documento_netsales',
      created: 'created',
      updated: 'updated',
    }

    let sortClause = 'data_lancamento DESC'

    if (body.sortField && validSortFields[body.sortField]) {
      const col = validSortFields[body.sortField]
      const dir = String(body.sortDirection || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC'
      sortClause = col + ' ' + dir
    } else if (body.sort) {
      const s = String(body.sort).trim()
      if (s.startsWith('-')) {
        const field = s.substring(1)
        if (validSortFields[field]) {
          sortClause = validSortFields[field] + ' DESC'
        }
      } else if (s.startsWith('+')) {
        const field = s.substring(1)
        if (validSortFields[field]) {
          sortClause = validSortFields[field] + ' ASC'
        }
      } else if (validSortFields[s]) {
        sortClause = validSortFields[s] + ' ASC'
      }
    }

    const f = body.filters || {}

    // ---- Escape SQL (aspas simples duplicadas) ----
    const sqlEsc = (s) => String(s).replace(/'/g, "''")

    const sqlParts = []

    // Bloco de filtros "Canais":
    // 1. Nome do Canal (f.canal)
    // 2. Clientes do Canal (f.canalClientes)
    // 3. Deploy (f.deploy: 'AGIS' | 'Roland' | 'Nenhum' | '' | array)
    // 4. Inside (f.inside: string[])
    const canaisFilter = Array.isArray(f.canal) ? f.canal : f.canal ? [f.canal] : []
    const canalClientesFilter = Array.isArray(f.canalClientes)
      ? f.canalClientes
      : f.canalClientes
        ? [f.canalClientes]
        : []
    const deployFilter = Array.isArray(f.deploy) ? f.deploy : f.deploy ? [f.deploy] : []
    const insideFilter = Array.isArray(f.inside) ? f.inside : f.inside ? [f.inside] : []

    const hasCanalFilter = canaisFilter.length > 0
    const hasCanalClientesFilter = canalClientesFilter.length > 0
    const hasDeployFilter = deployFilter.length > 0 && !deployFilter.includes('TODOS')
    const hasInsideFilter = insideFilter.length > 0

    if (hasCanalFilter || hasCanalClientesFilter || hasDeployFilter || hasInsideFilter) {
      try {
        const ccWhereClauses = [
          "(eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
        ]

        if (hasCanalFilter) {
          const canaisSqlList = canaisFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhereClauses.push('nome_canal IN (' + canaisSqlList + ')')
        }

        if (hasCanalClientesFilter) {
          const clisSqlList = canalClientesFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhereClauses.push('nome_cliente IN (' + clisSqlList + ')')
        }

        if (hasDeployFilter) {
          const depConditions = []
          for (let d = 0; d < deployFilter.length; d++) {
            const rawDep = String(deployFilter[d]).trim()
            const depUpper = rawDep.toUpperCase()
            if (depUpper === 'AGIS' || depUpper.indexOf('AGIS') >= 0) {
              depConditions.push("UPPER(deploy) LIKE '%AGIS%'")
            } else if (depUpper === 'ROLAND' || depUpper.indexOf('ROLAND') >= 0) {
              depConditions.push("UPPER(deploy) LIKE '%ROLAND%'")
            } else if (depUpper === 'NENHUM' || depUpper === 'SEM DEPLOY' || depUpper === 'VAZIO') {
              depConditions.push(
                "(deploy IS NULL OR deploy = '' OR UPPER(deploy) = 'NENHUM' OR UPPER(deploy) = 'SEM DEPLOY')",
              )
            }
          }
          if (depConditions.length > 0) {
            ccWhereClauses.push('(' + depConditions.join(' OR ') + ')')
          }
        }

        if (hasInsideFilter) {
          const insideSqlList = insideFilter
            .map((ins) => "'" + sqlEsc(String(ins).trim().toUpperCase()) + "'")
            .join(',')
          ccWhereClauses.push(
            "(UPPER(TRIM(COALESCE(inside, ''))) IN (" +
              insideSqlList +
              ") OR UPPER(TRIM(COALESCE(responsavel, ''))) IN (" +
              insideSqlList +
              '))',
          )
        }

        const ccQuerySql =
          'SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE ' +
          ccWhereClauses.join(' AND ')

        const ccRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app.db().newQuery(ccQuerySql).all(ccRows)

        const matchedCodigos = []
        const matchedNomes = []
        for (let k = 0; k < ccRows.length; k++) {
          const cod = (ccRows[k].cc || '').trim()
          const nom = (ccRows[k].nc || '').trim()
          if (cod && cod !== '-') matchedCodigos.push(cod)
          if (nom) matchedNomes.push(nom)
        }

        if (matchedCodigos.length > 0 || matchedNomes.length > 0) {
          const subClauses = []
          if (matchedCodigos.length > 0) {
            const codSqlIn = matchedCodigos.map((c) => "'" + sqlEsc(c) + "'").join(',')
            subClauses.push('codigo_cliente IN (' + codSqlIn + ')')
          }
          if (matchedNomes.length > 0) {
            const nomSqlIn = matchedNomes.map((n) => "'" + sqlEsc(n) + "'").join(',')
            subClauses.push('nome_cliente IN (' + nomSqlIn + ')')
          }
          sqlParts.push('(' + subClauses.join(' OR ') + ')')
        } else {
          sqlParts.push('1=0')
        }
      } catch (canalErr) {
        console.warn('vendas_list: expansao canais/deploy warning:', canalErr)
      }
    }

    // Filtro de BASE (Seleção de Bases: ambos | racnew | netsales)
    if (f.base === 'racnew') {
      sqlParts.push('(tem_netsales = 0 OR tem_netsales IS NULL)')
    } else if (f.base === 'netsales') {
      sqlParts.push('tem_netsales = 1')
    }

    if (f.dataDe) {
      sqlParts.push("data_lancamento >= '" + sqlEsc(f.dataDe) + " 00:00:00'")
    }
    if (f.dataAte) {
      sqlParts.push("data_lancamento <= '" + sqlEsc(f.dataAte) + " 23:59:59'")
    }
    const anosFilter = Array.isArray(f.ano) ? f.ano : f.ano ? [f.ano] : []
    if (anosFilter.length > 0) {
      const anos = anosFilter
        .map((a) => "data_lancamento LIKE '" + sqlEsc(String(a)) + "-%'")
        .join(' OR ')
      sqlParts.push('(' + anos + ')')
    }
    const mesesFilter = Array.isArray(f.mes) ? f.mes : f.mes ? [f.mes] : []
    if (mesesFilter.length > 0) {
      const meses = mesesFilter
        .map((m) => "data_lancamento LIKE '%-" + String(m).padStart(2, '0') + "-%'")
        .join(' OR ')
      sqlParts.push('(' + meses + ')')
    }
    const diasFilter = Array.isArray(f.dia) ? f.dia : f.dia ? [f.dia] : []
    if (diasFilter.length > 0) {
      const dias = diasFilter
        .map((d) => "data_lancamento LIKE '%-" + String(d).padStart(2, '0') + " %'")
        .join(' OR ')
      sqlParts.push('(' + dias + ')')
    }
    if (Array.isArray(f.vendedorCliente) && f.vendedorCliente.length > 0) {
      const sqlArr = f.vendedorCliente.map((v) => "'" + sqlEsc(v) + "'").join(',')
      sqlParts.push('vendedor_cliente IN (' + sqlArr + ')')
    }
    if (Array.isArray(f.vendedor) && f.vendedor.length > 0) {
      const sqlArr = f.vendedor.map((v) => "'" + sqlEsc(v) + "'").join(',')
      sqlParts.push('nome_vendedor IN (' + sqlArr + ')')
    }
    if (Array.isArray(f.grupoItem) && f.grupoItem.length > 0) {
      const sqlArr = f.grupoItem
        .map((v) => "'" + sqlEsc(String(v).toUpperCase().trim()) + "'")
        .join(',')
      sqlParts.push('UPPER(TRIM(grupo_item)) IN (' + sqlArr + ')')
    }
    const jpClassFilter = Array.isArray(f.jpClass) ? f.jpClass : f.jpClass ? [f.jpClass] : []
    if (jpClassFilter.length > 0) {
      const hardPatterns = ["'EQUIPAMENTOS'", "'EQUIPAMENTO'", "'HARD'"]
      const inksPatterns = ["'TINTAS'", "'TINTA'", "'INKS'"]
      const dgsPatterns = [
        "'3D ACCESSORIES'",
        "'DENTAL ACCESSORIES'",
        "'MEC COMPON MECANICOS'",
        "'DENTAL'",
        "'GRAVADORAS'",
        "'DG SHAPE'",
      ]

      const conds = []
      for (let j = 0; j < jpClassFilter.length; j++) {
        const val = String(jpClassFilter[j]).trim()
        const upper = val.toUpperCase()
        if (upper === 'HARD') {
          conds.push("UPPER(TRIM(COALESCE(grupo_item, ''))) IN (" + hardPatterns.join(',') + ')')
        } else if (upper === 'INKS') {
          conds.push("UPPER(TRIM(COALESCE(grupo_item, ''))) IN (" + inksPatterns.join(',') + ')')
        } else if (upper === 'DGS') {
          conds.push("UPPER(TRIM(COALESCE(grupo_item, ''))) IN (" + dgsPatterns.join(',') + ')')
        } else if (upper === 'OTHERS') {
          // OTHERS: qualquer grupo preenchido que não seja HARD, INKS nem DGS
          conds.push(
            "(grupo_item IS NOT NULL AND TRIM(grupo_item) != '' AND UPPER(TRIM(grupo_item)) NOT IN (" +
              hardPatterns.concat(inksPatterns, dgsPatterns).join(',') +
              '))',
          )
        } else if (
          upper === 'SEM CLASSE' ||
          upper === 'SEM_CLASSE' ||
          upper === 'SEM INFORMACAO' ||
          upper === 'VAZIO'
        ) {
          conds.push(
            "(grupo_item IS NULL OR TRIM(grupo_item) = '' OR UPPER(TRIM(grupo_item)) = 'SEM CLASSE')",
          )
        } else if (val) {
          conds.push("UPPER(TRIM(COALESCE(grupo_item, ''))) = '" + sqlEsc(upper) + "'")
        }
      }
      if (conds.length > 0) {
        sqlParts.push('(' + conds.join(' OR ') + ')')
      }
    }
    if (Array.isArray(f.estado) && f.estado.length > 0) {
      const sqlArr = f.estado.map((v) => "'" + sqlEsc(v) + "'").join(',')
      sqlParts.push('estado IN (' + sqlArr + ')')
    }
    if (Array.isArray(f.utilizacao) && f.utilizacao.length > 0) {
      const sqlArr = f.utilizacao.map((v) => "'" + sqlEsc(v) + "'").join(',')
      sqlParts.push('utilizacao IN (' + sqlArr + ')')
    }
    if (Array.isArray(f.tipoDocumento) && f.tipoDocumento.length > 0) {
      const sqlArr = f.tipoDocumento.map((v) => "'" + sqlEsc(v) + "'").join(',')
      sqlParts.push('tipo_documento IN (' + sqlArr + ')')
    }
    // Filtro por Tipo de Cliente — resolvido via tipos_cliente (subconsulta por
    // codigo_pn normalizado); o campo local tipo_cliente de vendas não é populado
    // (fonte da verdade = Característica da planilha SAP em tipos_cliente).
    const tcClauseVL = (function (filtro) {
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
    if (tcClauseVL) {
      sqlParts.push(tcClauseVL)
    }
    if (f.tipoDevolucao) {
      sqlParts.push("tipo_documento = '" + sqlEsc(f.tipoDevolucao) + "'")
    }
    // Filtros locais da Visão Canais: Nota Fiscal e Pedido (busca textual).
    // Aceita lista separada por vírgula: cada termo vira um LIKE, unidos por OR.
    const textTerms = (raw) =>
      String(raw)
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    const nfeTerms = f.numeroNfe ? textTerms(f.numeroNfe) : []
    const pedidoTerms = f.numeroPedido ? textTerms(f.numeroPedido) : []
    if (nfeTerms.length > 0) {
      sqlParts.push(
        '(' + nfeTerms.map((t) => "numero_nfe LIKE '%" + sqlEsc(t) + "%'").join(' OR ') + ')',
      )
    }
    if (pedidoTerms.length > 0) {
      sqlParts.push(
        '(' +
          pedidoTerms
            .map((t) => "numero_documento_netsales LIKE '%" + sqlEsc(t) + "%'")
            .join(' OR ') +
          ')',
      )
    }
    if (f.search) {
      const q = sqlEsc(f.search)
      const like = " LIKE '%" + q + "%'"
      sqlParts.push(
        '(nome_cliente' +
          like +
          ' OR codigo_cliente' +
          like +
          ' OR codigo_item' +
          like +
          ' OR descricao_item' +
          like +
          ' OR numero_nfe' +
          like +
          ' OR numero_sap' +
          like +
          ' OR vendedor_cliente' +
          like +
          ' OR cidade' +
          like +
          ' OR mercado' +
          like +
          ')',
      )
    }

    // SERVICOS: o filtro de exclusao foi REMOVIDO em 18/12/2026 a pedido do
    // Silvio — por causa da Reforma Tributaria o item volta aos relatorios de
    // vendas. Nao reintroduzir sem pedido dele (a regra antiga era 'TAREFA 1:
    // Desabilitar o produto SERVICOS em todas as visoes').

    const sqlWhere = sqlParts.join(' AND ')

    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const toInt = (v) => {
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    if (isGroupByNfe && !isGroupByPedido) {
      // Consulta agrupada por NF (numero_nfe) com paginação de Notas Fiscais
      const groupedRows = arrayOf(
        new DynamicModel({
          numero_nfe: '',
          data_lancamento: '',
          numero_sap: '',
          tipo_documento: '',
          codigo_cliente: '',
          nome_cliente: '',
          vendedor_cliente: '',
          nome_vendedor: '',
          grupo_item: '',
          itens_qtd: '',
          quantidade: '',
          total_linha: '',
          total_nf_sem_frete: '',
          total_nf_novo: '',
          valor_liquido: '',
          custo_total: '',
          utilizacao: '',
          estado: '',
          cidade: '',
          classificacao: '',
          grupo_cliente: '',
          mercado: '',
          usuario_emissor_pedido: '',
          status_cadastro: '',
          tipo_pn: '',
          tipo_cliente: '',
          origem: '',
          tem_netsales: '',
          tem_racnew: '',
        }),
      )

      if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
        throw new Error('TIMEOUT_EXCEEDED')
      }

      $app
        .db()
        .newQuery(
          'SELECT ' +
            "COALESCE(NULLIF(numero_nfe,''), '(Sem NFe)') AS numero_nfe, " +
            'MAX(data_lancamento) AS data_lancamento, ' +
            "COALESCE(MAX(numero_sap),'') AS numero_sap, " +
            "COALESCE(MAX(tipo_documento),'') AS tipo_documento, " +
            "COALESCE(MAX(codigo_cliente),'') AS codigo_cliente, " +
            "COALESCE(MAX(nome_cliente),'') AS nome_cliente, " +
            "COALESCE(MAX(vendedor_cliente),'') AS vendedor_cliente, " +
            "COALESCE(MAX(nome_vendedor),'') AS nome_vendedor, " +
            "COALESCE(MAX(grupo_item),'') AS grupo_item, " +
            'COUNT(*) AS itens_qtd, ' +
            'CAST(COALESCE(SUM(quantidade),0.0) AS REAL) AS quantidade, ' +
            'CAST(COALESCE(SUM(total_linha),0.0) AS REAL) AS total_linha, ' +
            'CAST(COALESCE(MAX(total_nf_sem_frete), SUM(total_linha), 0.0) AS REAL) AS total_nf_sem_frete, ' +
            'CAST(COALESCE(MAX(total_nf_novo), MAX(total_linha), 0.0) AS REAL) AS total_nf_novo, ' +
            'CAST(COALESCE(SUM(valor_liquido),0.0) AS REAL) AS valor_liquido, ' +
            'CAST(COALESCE(SUM(custo_total),0.0) AS REAL) AS custo_total, ' +
            "COALESCE(MAX(utilizacao),'') AS utilizacao, " +
            "COALESCE(MAX(estado),'') AS estado, " +
            "COALESCE(MAX(cidade),'') AS cidade, " +
            "COALESCE(MAX(classificacao),'') AS classificacao, " +
            "COALESCE(MAX(grupo_cliente),'') AS grupo_cliente, " +
            "COALESCE(MAX(mercado),'') AS mercado, " +
            "COALESCE(MAX(usuario_emissor_pedido),'') AS usuario_emissor_pedido, " +
            "COALESCE(MAX(status_cadastro),'') AS status_cadastro, " +
            "COALESCE(MAX(tipo_pn),'') AS tipo_pn, " +
            "COALESCE(MAX(tipo_cliente),'') AS tipo_cliente, " +
            'MAX(CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales, ' +
            'MAX(CASE WHEN tem_racnew = 1 THEN 1 ELSE 0 END) AS tem_racnew ' +
            'FROM vendas WHERE ' +
            sqlWhere +
            " GROUP BY COALESCE(NULLIF(numero_nfe,''), '(Sem NFe)') " +
            ' ORDER BY ' +
            sortClause +
            ' LIMIT ' +
            perPage +
            ' OFFSET ' +
            (page - 1) * perPage,
        )
        .all(groupedRows)

      if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
        throw new Error('TIMEOUT_EXCEEDED')
      }

      // Contagem de NFs distintas e origens
      // OTIMIZAÇÃO: Não roda COUNT(DISTINCT numero_nfe) em toda a base sem filtros (1=1).
      // Se não há filtros (sqlWhere === '1=1'), utiliza contagem rápida a partir de resumo ou countRecords estimado,
      // evitando o COUNT DISTINCT pesado que bloqueia a consulta.
      let totalItems = 0
      let totalNetsales = 0
      let totalRacnew = 0
      const hasMoreGrouped = groupedRows.length === perPage

      // Se a página retornou menos itens do que perPage, já sabemos que é a última página
      if (groupedRows.length < perPage) {
        totalItems = (page - 1) * perPage + groupedRows.length
        for (let i = 0; i < groupedRows.length; i++) {
          if (
            groupedRows[i].tem_netsales === '1' ||
            groupedRows[i].tem_netsales === 1 ||
            groupedRows[i].tem_netsales === true
          ) {
            totalNetsales++
          } else {
            totalRacnew++
          }
        }
      } else if (sqlWhere === '1=1') {
        // Consulta sem filtros: obtém a contagem de documentos das tabelas de resumo instantâneas
        try {
          const docRows = arrayOf(
            new DynamicModel({
              total_docs: '',
              total_netsales: '',
              total_racnew: '',
            }),
          )
          $app
            .db()
            .newQuery(
              'SELECT CAST(COALESCE(SUM(qtd_documentos), 0) AS INTEGER) AS total_docs, ' +
                'CAST(COALESCE(SUM(CASE WHEN tem_netsales = 1 THEN qtd_documentos ELSE 0 END), 0) AS INTEGER) AS total_netsales, ' +
                'CAST(COALESCE(SUM(CASE WHEN tem_netsales = 0 THEN qtd_documentos ELSE 0 END), 0) AS INTEGER) AS total_racnew ' +
                'FROM resumo_vendas_mensal',
            )
            .all(docRows)
          if (docRows.length > 0 && docRows[0].total_docs > 0) {
            totalItems = Number(docRows[0].total_docs) || 0
            totalNetsales = Number(docRows[0].total_netsales) || 0
            totalRacnew = Number(docRows[0].total_racnew) || 0
          } else {
            totalItems = $app.countRecords('vendas')
          }
        } catch (_) {
          totalItems = (page - 1) * perPage + groupedRows.length + 1
        }
      } else {
        // Com filtros ativos: executa o COUNT DISTINCT apenas se houver filtros específicos e tempo suficiente
        try {
          if (Date.now() - startTime < 10000) {
            const countRows = arrayOf(
              new DynamicModel({
                total_nfe: '',
                total_netsales: '',
                total_racnew: '',
              }),
            )
            $app
              .db()
              .newQuery(
                'SELECT ' +
                  "COUNT(DISTINCT COALESCE(NULLIF(numero_nfe,''), '(Sem NFe)')) as total_nfe, " +
                  'COUNT(CASE WHEN tem_netsales = 1 THEN 1 END) as total_netsales, ' +
                  'COUNT(CASE WHEN tem_netsales = 0 OR tem_netsales IS NULL THEN 1 END) as total_racnew ' +
                  'FROM vendas WHERE ' +
                  sqlWhere,
              )
              .all(countRows)
            if (countRows.length > 0) {
              const n = parseInt(countRows[0].total_nfe, 10)
              if (!isNaN(n)) totalItems = n
              const ns = parseInt(countRows[0].total_netsales, 10)
              if (!isNaN(ns)) totalNetsales = ns
              const rn = parseInt(countRows[0].total_racnew, 10)
              if (!isNaN(rn)) totalRacnew = rn
            }
          } else {
            // Tempo apertado: estima totalItems e garante hasMore: true
            totalItems = (page - 1) * perPage + groupedRows.length + 1
          }
        } catch (err) {
          console.error('vendas_list (grouped): COUNT falhou ou pulado:', err)
          totalItems = (page - 1) * perPage + groupedRows.length + (hasMoreGrouped ? 1 : 0)
        }
      }
      const items = []
      for (let i = 0; i < groupedRows.length; i++) {
        const r = groupedRows[i]
        const hasNetsales =
          r.tem_netsales === '1' ||
          r.tem_netsales === 1 ||
          r.tem_netsales === 'true' ||
          r.tem_netsales === true
        const hasRacnew =
          r.tem_racnew === '1' ||
          r.tem_racnew === 1 ||
          r.tem_racnew === 'true' ||
          r.tem_racnew === true
        const qtdItens = toInt(r.itens_qtd)

        items.push({
          id: 'nfe_' + String(r.numero_nfe),
          numero_nfe: r.numero_nfe,
          data_lancamento: r.data_lancamento,
          numero_sap: r.numero_sap,
          tipo_documento: r.tipo_documento,
          codigo_cliente: r.codigo_cliente,
          nome_cliente: r.nome_cliente,
          vendedor_cliente: r.vendedor_cliente,
          nome_vendedor: r.nome_vendedor,
          codigo_item: qtdItens > 1 ? `(${qtdItens} itens)` : '',
          descricao_item: qtdItens > 1 ? `Agrupamento de ${qtdItens} itens na NF` : '',
          grupo_item: r.grupo_item,
          quantidade: toNum(r.quantidade),
          preco_item: 0,
          preco_unitario: 0,
          total_linha: toNum(r.total_linha),
          total_nf_sem_frete: toNum(r.total_nf_sem_frete),
          total_nf_novo: toNum(r.total_nf_novo),
          valor_liquido: toNum(r.valor_liquido),
          custo_total: toNum(r.custo_total),
          utilizacao: r.utilizacao,
          estado: r.estado,
          cidade: r.cidade,
          classificacao: r.classificacao,
          grupo_cliente: r.grupo_cliente,
          mercado: r.mercado,
          usuario_emissor_pedido: r.usuario_emissor_pedido,
          status_cadastro: r.status_cadastro,
          tipo_pn: r.tipo_pn,
          tipo_cliente: r.tipo_cliente,
          itens_qtd: qtdItens,
          tem_netsales: hasNetsales,
          tem_racnew: hasRacnew,
          origem: hasNetsales && hasRacnew ? 'Consolidado' : hasNetsales ? 'NetSales' : 'RacNew',
        })
      }

      return e.json(200, {
        items: items,
        page: page,
        perPage: perPage,
        totalItems: totalItems,
        totalNetsales: totalNetsales,
        totalRacnew: totalRacnew,
        totalPages: Math.max(1, Math.ceil(totalItems / perPage)),
        hasMore: hasMoreGrouped,
        isGrouped: true,
      })
    }

    // Modo agrupado por Tipo de Cliente: 1 linha por tipo_cliente, com contagem de
    // clientes distintos (codigo_cliente) — serve para dimensionar licenças de app.
    // Valores de NF (total_nf_novo / total_nf_sem_frete) sao MAX por NF e somados 1x por NF,
    // igual ao modo Pedido, para nao inflar o total. total_linha e valor_liquido sao SUM.
    if (isGroupByTipoCliente) {
      const tcRows = arrayOf(
        new DynamicModel({
          tipo_cliente: '',
          clientes_distintos: '',

          clientes: '',
          nfs_qtd: '',
          itens_qtd: '',
          quantidade: '',
          total_linha: '',
          nf_sem_frete: '',
          nf_novo: '',
          valor_liquido: '',
          custo_total: '',
          data_lancamento: '',
          tem_netsales: '',
          tem_racnew: '',
        }),
      )

      if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
        throw new Error('TIMEOUT_EXCEEDED')
      }

      $app
        .db()
        .newQuery(
          'SELECT ' +
            "COALESCE(NULLIF(TRIM(tipo_cliente),''), '(Não Classificado)') AS tipo_cliente, " +
            "COUNT(DISTINCT NULLIF(TRIM(codigo_cliente),'')) AS clientes_distintos, " +
            "GROUP_CONCAT(DISTINCT NULLIF(TRIM(codigo_cliente),'')) AS clientes, " +
            "COUNT(DISTINCT COALESCE(NULLIF(numero_nfe,''),'(Sem NFe)')) AS nfs_qtd, " +
            'COUNT(*) AS itens_qtd, ' +
            'CAST(COALESCE(SUM(quantidade),0.0) AS REAL) AS quantidade, ' +
            'CAST(COALESCE(SUM(total_linha),0.0) AS REAL) AS total_linha, ' +
            'CAST(COALESCE(SUM(fat_sem_frete),0.0) AS REAL) AS nf_sem_frete, ' +
            'CAST(COALESCE(SUM(fat_novo),0.0) AS REAL) AS nf_novo, ' +
            'CAST(COALESCE(SUM(valor_liquido),0.0) AS REAL) AS valor_liquido, ' +
            'CAST(COALESCE(SUM(custo_total),0.0) AS REAL) AS custo_total, ' +
            "COALESCE(MAX(data_lancamento),'') AS data_lancamento, " +
            'MAX(CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales, ' +
            'MAX(CASE WHEN tem_racnew = 1 THEN 1 ELSE 0 END) AS tem_racnew ' +
            'FROM (' +
            'SELECT tipo_cliente, codigo_cliente, numero_nfe, data_lancamento, quantidade, ' +
            'total_linha, valor_liquido, custo_total, tem_netsales, tem_racnew, ' +
            'MAX(COALESCE(total_nf_sem_frete, total_linha)) OVER w AS fat_sem_frete, ' +
            'MAX(COALESCE(total_nf_novo, total_linha)) OVER w AS fat_novo ' +
            'FROM vendas WHERE ' +
            sqlWhere +
            " WINDOW w AS (PARTITION BY COALESCE(NULLIF(numero_nfe,''),'(Sem NFe)'))" +
            ') sub ' +
            " GROUP BY COALESCE(NULLIF(TRIM(tipo_cliente),''), '(Não Classificado)') " +
            ' ORDER BY nf_novo DESC',
        )
        .all(tcRows)

      if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
        throw new Error('TIMEOUT_EXCEEDED')
      }

      const tcItems = []
      let clientesUnicosGlobal = {}
      for (let i = 0; i < tcRows.length; i++) {
        const r = tcRows[i]
        const tipo = r.tipo_cliente || '(Não Classificado)'
        const clienteIds = String(r.clientes || '')
          .split(',')
          .map((x) => String(x).trim())
          .filter(Boolean)
        for (let c = 0; c < clienteIds.length; c++) clientesUnicosGlobal[clienteIds[c]] = 1
        tcItems.push({
          id: 'tc_' + tipo,
          tipo_cliente: tipo,
          codigo_cliente: '',
          nome_cliente: tipo,
          numero_nfe: '',
          numero_documento_netsales: '',
          data_lancamento: r.data_lancamento,
          codigo_item: '',
          descricao_item: '',
          quantidade: toNum(r.quantidade),
          preco_item: 0,
          preco_unitario: 0,
          total_linha: toNum(r.total_linha),
          total_nf_sem_frete: toNum(r.nf_sem_frete),
          total_nf_novo: toNum(r.nf_novo),
          valor_liquido: toNum(r.valor_liquido),
          custo_total: toNum(r.custo_total),
          itens_qtd: toInt(r.itens_qtd),
          nfs_qtd: toInt(r.nfs_qtd),
          clientes_distintos: toInt(r.clientes_distintos),

          tem_netsales: r.tem_netsales === '1' || r.tem_netsales === 1,
          tem_racnew: r.tem_racnew === '1' || r.tem_racnew === 1,
          origem: 'Tipo de Cliente',
        })
      }

      // Totais do recorte inteiro: o front usa para o cabecalho e para a exportacao.
      const clientesUnicosTotal = Object.keys(clientesUnicosGlobal).length
      let somaClientesPorTipo = 0
      for (let i = 0; i < tcItems.length; i++) {
        somaClientesPorTipo += tcItems[i].clientes_distintos
      }

      const startTc = (page - 1) * perPage
      const pageTc = tcItems.slice(startTc, startTc + perPage)

      return e.json(200, {
        items: pageTc,
        page: page,
        perPage: perPage,
        totalItems: tcItems.length,
        totalPages: Math.max(1, Math.ceil(tcItems.length / perPage)),
        hasMore: startTc + perPage < tcItems.length,
        isGrouped: true,
        groupedBy: 'tipo_cliente',
        totais: {
          clientesDistintos: clientesUnicosTotal,
          clientesSomadosPorTipo: somaClientesPorTipo,
          tipos: tcItems.length,
          totalNfNovo: Math.round(tcItems.reduce((s, x) => s + x.total_nf_novo, 0) * 100) / 100,
          totalValorLiquido:
            Math.round(tcItems.reduce((s, x) => s + x.valor_liquido, 0) * 100) / 100,
        },
      })
    }

    // Modo agrupado por Pedido (numero_documento_netsales): agrega por NF primeiro
    // (valores de NF: MAX por NF, somados 1x por NF no pedido) para não inflar o total.
    if (isGroupByPedido) {
      const pedidoRows = arrayOf(
        new DynamicModel({
          numero_documento_netsales: '',
          nfe_key: '',
          data_lancamento: '',
          numero_sap: '',
          tipo_documento: '',
          codigo_cliente: '',
          nome_cliente: '',
          vendedor_cliente: '',
          nome_vendedor: '',
          grupo_item: '',
          itens_qtd: '',
          quantidade: '',
          total_linha: '',
          nf_sem_frete: '',
          nf_novo: '',
          valor_liquido: '',
          custo_total: '',
          estado: '',
          cidade: '',
          utilizacao: '',
          classificacao: '',
          grupo_cliente: '',
          mercado: '',
          usuario_emissor_pedido: '',
          status_cadastro: '',
          tipo_pn: '',
          tipo_cliente: '',
          tem_netsales: '',
          tem_racnew: '',
        }),
      )

      if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
        throw new Error('TIMEOUT_EXCEEDED')
      }

      $app
        .db()
        .newQuery(
          'SELECT ' +
            "COALESCE(NULLIF(numero_documento_netsales,''), '(Sem Pedido)') AS numero_documento_netsales, " +
            "COALESCE(NULLIF(numero_nfe,''), '(Sem NFe)') AS nfe_key, " +
            'MAX(data_lancamento) AS data_lancamento, ' +
            "COALESCE(MAX(numero_sap),'') AS numero_sap, " +
            "COALESCE(MAX(tipo_documento),'') AS tipo_documento, " +
            "COALESCE(MAX(codigo_cliente),'') AS codigo_cliente, " +
            "COALESCE(MAX(nome_cliente),'') AS nome_cliente, " +
            "COALESCE(MAX(vendedor_cliente),'') AS vendedor_cliente, " +
            "COALESCE(MAX(nome_vendedor),'') AS nome_vendedor, " +
            "COALESCE(MAX(grupo_item),'') AS grupo_item, " +
            'COUNT(*) AS itens_qtd, ' +
            'CAST(COALESCE(SUM(quantidade),0.0) AS REAL) AS quantidade, ' +
            'CAST(COALESCE(SUM(total_linha),0.0) AS REAL) AS total_linha, ' +
            'CAST(COALESCE(MAX(total_nf_sem_frete), SUM(total_linha), 0.0) AS REAL) AS nf_sem_frete, ' +
            'CAST(COALESCE(MAX(total_nf_novo), MAX(total_linha), 0.0) AS REAL) AS nf_novo, ' +
            'CAST(COALESCE(SUM(valor_liquido),0.0) AS REAL) AS valor_liquido, ' +
            'CAST(COALESCE(SUM(custo_total),0.0) AS REAL) AS custo_total, ' +
            "COALESCE(MAX(estado),'') AS estado, " +
            "COALESCE(MAX(cidade),'') AS cidade, " +
            "COALESCE(MAX(utilizacao),'') AS utilizacao, " +
            "COALESCE(MAX(classificacao),'') AS classificacao, " +
            "COALESCE(MAX(grupo_cliente),'') AS grupo_cliente, " +
            "COALESCE(MAX(mercado),'') AS mercado, " +
            "COALESCE(MAX(usuario_emissor_pedido),'') AS usuario_emissor_pedido, " +
            "COALESCE(MAX(status_cadastro),'') AS status_cadastro, " +
            "COALESCE(MAX(tipo_pn),'') AS tipo_pn, " +
            "COALESCE(MAX(tipo_cliente),'') AS tipo_cliente, " +
            'MAX(CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales, ' +
            'MAX(CASE WHEN tem_racnew = 1 THEN 1 ELSE 0 END) AS tem_racnew ' +
            'FROM vendas WHERE ' +
            sqlWhere +
            " GROUP BY COALESCE(NULLIF(numero_documento_netsales,''), '(Sem Pedido)'), COALESCE(NULLIF(numero_nfe,''), '(Sem NFe)') " +
            ' ORDER BY ' +
            sortClause +
            ' LIMIT 100000',
        )
        .all(pedidoRows)

      if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
        throw new Error('TIMEOUT_EXCEEDED')
      }

      // Redução por Pedido: valores de NF (nf_novo / nf_sem_frete) somados 1x por NF
      const pedidos = {}
      const pedidoOrder = []
      for (let i = 0; i < pedidoRows.length; i++) {
        const r = pedidoRows[i]
        const pedKey = r.numero_documento_netsales || '(Sem Pedido)'
        let acc = pedidos[pedKey]
        if (!acc) {
          acc = {
            key: pedKey,
            data_lancamento: r.data_lancamento,
            numero_sap: r.numero_sap,
            tipo_documento: r.tipo_documento,
            codigo_cliente: r.codigo_cliente,
            nome_cliente: r.nome_cliente,
            vendedor_cliente: r.vendedor_cliente,
            nome_vendedor: r.nome_vendedor,
            grupo_item: r.grupo_item,
            itens_qtd: 0,
            nfs_qtd: 0,
            quantidade: 0,
            total_linha: 0,
            total_nf_sem_frete: 0,
            total_nf_novo: 0,
            valor_liquido: 0,
            custo_total: 0,
            estado: r.estado,
            cidade: r.cidade,
            utilizacao: r.utilizacao,
            classificacao: r.classificacao,
            grupo_cliente: r.grupo_cliente,
            mercado: r.mercado,
            usuario_emissor_pedido: r.usuario_emissor_pedido,
            status_cadastro: r.status_cadastro,
            tipo_pn: r.tipo_pn,
            tipo_cliente: r.tipo_cliente,
            temNetsales: false,
            temRacnew: false,
          }
          pedidos[pedKey] = acc
          pedidoOrder.push(pedKey)
        }
        acc.itens_qtd += toInt(r.itens_qtd)
        acc.nfs_qtd += 1
        acc.quantidade += toNum(r.quantidade)
        acc.total_linha += toNum(r.total_linha)
        acc.total_nf_sem_frete += toNum(r.nf_sem_frete)
        acc.total_nf_novo += toNum(r.nf_novo)
        acc.valor_liquido += toNum(r.valor_liquido)
        acc.custo_total += toNum(r.custo_total)
        if (r.tem_netsales === '1' || r.tem_netsales === 1) acc.temNetsales = true
        if (r.tem_racnew === '1' || r.tem_racnew === 1) acc.temRacnew = true
        if (String(r.data_lancamento) > String(acc.data_lancamento)) {
          acc.data_lancamento = r.data_lancamento
        }
      }

      const pedidoItems = []
      for (let k = 0; k < pedidoOrder.length; k++) {
        const acc = pedidos[pedidoOrder[k]]
        const itemPedido = {
          id: 'ped_' + acc.key,
          numero_documento_netsales: acc.key === '(Sem Pedido)' ? '' : acc.key,
          numero_nfe: '',
          data_lancamento: acc.data_lancamento,
          numero_sap: acc.numero_sap,
          tipo_documento: acc.tipo_documento,
          codigo_cliente: acc.codigo_cliente,
          nome_cliente: acc.nome_cliente,
          vendedor_cliente: acc.vendedor_cliente,
          nome_vendedor: acc.nome_vendedor,
          codigo_item: acc.itens_qtd > 1 ? `(${acc.itens_qtd} itens)` : '',
          descricao_item:
            acc.nfs_qtd > 1
              ? `Agrupamento de ${acc.itens_qtd} itens em ${acc.nfs_qtd} NFs no Pedido`
              : `Agrupamento de ${acc.itens_qtd} itens no Pedido`,
          grupo_item: acc.grupo_item,
          quantidade: acc.quantidade,
          preco_item: 0,
          preco_unitario: 0,
          total_linha: acc.total_linha,
          total_nf_sem_frete: acc.total_nf_sem_frete,
          total_nf_novo: acc.total_nf_novo,
          valor_liquido: acc.valor_liquido,
          custo_total: acc.custo_total,
          utilizacao: acc.utilizacao,
          estado: acc.estado,
          cidade: acc.cidade,
          classificacao: acc.classificacao,
          grupo_cliente: acc.grupo_cliente,
          mercado: acc.mercado,
          usuario_emissor_pedido: acc.usuario_emissor_pedido,
          status_cadastro: acc.status_cadastro,
          tipo_pn: acc.tipo_pn,
          tipo_cliente: acc.tipo_cliente,
          itens_qtd: acc.itens_qtd,
          nfs_qtd: acc.nfs_qtd,
          tem_netsales: acc.temNetsales,
          tem_racnew: acc.temRacnew,
          origem:
            acc.temNetsales && acc.temRacnew
              ? 'Consolidado'
              : acc.temNetsales
                ? 'NetSales'
                : 'RacNew',
        }
        try {
          var __isNc = (globalThis.__COMISSAO__ || {}).isVendedorNaoComissionadoHook
          if (__isNc) {
            itemPedido.nao_comissionado = __isNc(itemPedido)
          }
        } catch (_) {}
        pedidoItems.push(itemPedido)
      }

      // Reordena os pedidos pelo campo de ordenação ativo (a SQL ordena por NF)
      const sfPedido =
        body.sortField && validSortFields[body.sortField] ? body.sortField : 'data_lancamento'
      const sdirPedido = sortClause.indexOf('DESC') >= 0 ? -1 : 1
      pedidoItems.sort((a, b) => {
        const va = a[sfPedido]
        const vb = b[sfPedido]
        if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * sdirPedido
        return String(va == null ? '' : va).localeCompare(String(vb == null ? '' : vb)) * sdirPedido
      })

      // Paginação em JS (a agregação é feita sobre a base completa)
      const totalPedidos = pedidoItems.length
      const startIdx = (page - 1) * perPage
      const pageItems = pedidoItems.slice(startIdx, startIdx + perPage)

      return e.json(200, {
        items: pageItems,
        page: page,
        perPage: perPage,
        totalItems: totalPedidos,
        totalPages: Math.max(1, Math.ceil(totalPedidos / perPage)),
        hasMore: startIdx + perPage < totalPedidos,
        isGrouped: true,
        groupedBy: 'pedido',
      })
    }

    const dataRows = arrayOf(
      new DynamicModel({
        id: '',
        tipo_documento: '',
        nf_entrega_futura: '',
        numero_sap: '',
        numero_nfe: '',
        data_lancamento: '',
        ultima_data_vencimento: '',
        docto_origem_destino: '',
        data_origem_destino: '',
        condicao_pagamento: '',
        codigo_cliente: '',
        nome_cliente: '',
        numero_linha: '',
        codigo_item: '',
        descricao_item: '',
        quantidade: '',
        qty_kg_lt: '',
        preco_item: '',
        desconto_linha: '',
        icms: '',
        pis: '',
        cofins: '',
        ipi: '',
        icms_partilha: '',
        imp_10: '',
        imp_13: '',
        imp_16: '',
        imp_19: '',
        imp_21: '',
        imp_24: '',
        imp_25: '',
        imp_26: '',
        imp_27: '',
        imp_28: '',
        imp_29: '',
        imp_30: '',
        imp_39: '',
        imp_40: '',
        imp_41: '',
        imp_42: '',
        total_linha: '',
        utilizacao: '',
        nome_vendedor: '',
        custo_item: '',
        nome_filial: '',
        conta: '',
        estado: '',
        cidade: '',
        grupo_cliente: '',
        mercado: '',
        usuario_emissor_pedido: '',
        itms_grp_nam: '',
        serial_equipamento: '',
        numero_documento_netsales: '',
        preco_unitario: '',
        total_nf_sem_frete: '',
        total_nf_novo: '',
        valor_liquido: '',
        custo_total: '',
        classificacao: '',
        vendedor_revenda: '',
        grupo_item: '',
        vendedor_cliente: '',
        status_cadastro: '',
        tipo_pn: '',
        tipo_cliente: '',
        origem: '',
        tem_racnew: '',
        tem_netsales: '',
        data_carga: '',
        created: '',
        updated: '',
      }),
    )

    if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
      throw new Error('TIMEOUT_EXCEEDED')
    }

    $app
      .db()
      .newQuery(
        'SELECT id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, data_lancamento, ultima_data_vencimento, docto_origem_destino, data_origem_destino, condicao_pagamento, codigo_cliente, nome_cliente, ' +
          'CAST(COALESCE(numero_linha, 0) AS INTEGER) AS numero_linha, codigo_item, descricao_item, ' +
          'CAST(COALESCE(quantidade, 0.0) AS REAL) AS quantidade, ' +
          'CAST(COALESCE(qty_kg_lt, 0.0) AS REAL) AS qty_kg_lt, ' +
          'CAST(COALESCE(preco_item, 0.0) AS REAL) AS preco_item, ' +
          'CAST(COALESCE(desconto_linha, 0.0) AS REAL) AS desconto_linha, ' +
          'CAST(COALESCE(icms, 0.0) AS REAL) AS icms, ' +
          'CAST(COALESCE(pis, 0.0) AS REAL) AS pis, ' +
          'CAST(COALESCE(cofins, 0.0) AS REAL) AS cofins, ' +
          'CAST(COALESCE(ipi, 0.0) AS REAL) AS ipi, ' +
          'CAST(COALESCE(icms_partilha, 0.0) AS REAL) AS icms_partilha, ' +
          'CAST(COALESCE(imp_10,0) AS REAL) AS imp_10, CAST(COALESCE(imp_13,0) AS REAL) AS imp_13, ' +
          'CAST(COALESCE(imp_16,0) AS REAL) AS imp_16, CAST(COALESCE(imp_19,0) AS REAL) AS imp_19, ' +
          'CAST(COALESCE(imp_21,0) AS REAL) AS imp_21, CAST(COALESCE(imp_24,0) AS REAL) AS imp_24, ' +
          'CAST(COALESCE(imp_25,0) AS REAL) AS imp_25, CAST(COALESCE(imp_26,0) AS REAL) AS imp_26, ' +
          'CAST(COALESCE(imp_27,0) AS REAL) AS imp_27, CAST(COALESCE(imp_28,0) AS REAL) AS imp_28, ' +
          'CAST(COALESCE(imp_29,0) AS REAL) AS imp_29, CAST(COALESCE(imp_30,0) AS REAL) AS imp_30, ' +
          'CAST(COALESCE(imp_39,0) AS REAL) AS imp_39, CAST(COALESCE(imp_40,0) AS REAL) AS imp_40, ' +
          'CAST(COALESCE(imp_41,0) AS REAL) AS imp_41, CAST(COALESCE(imp_42,0) AS REAL) AS imp_42, ' +
          'CAST(COALESCE(total_linha, 0.0) AS REAL) AS total_linha, ' +
          'utilizacao, nome_vendedor, ' +
          'CAST(COALESCE(custo_item, 0.0) AS REAL) AS custo_item, ' +
          'nome_filial, conta, estado, cidade, grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, numero_documento_netsales, serial_equipamento, ' +
          'CAST(COALESCE(preco_unitario, 0.0) AS REAL) AS preco_unitario, ' +
          'CAST(COALESCE(total_nf_sem_frete, 0.0) AS REAL) AS total_nf_sem_frete, ' +
          'CAST(COALESCE(total_nf_novo, 0.0) AS REAL) AS total_nf_novo, ' +
          'CAST(COALESCE(valor_liquido, 0.0) AS REAL) AS valor_liquido, ' +
          'CAST(COALESCE(custo_total, 0.0) AS REAL) AS custo_total, ' +
          'classificacao, vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
          'CAST(COALESCE(tem_racnew, 0) AS INTEGER) AS tem_racnew, ' +
          'CAST(COALESCE(tem_netsales, 0) AS INTEGER) AS tem_netsales, ' +
          'status_cadastro, tipo_pn, tipo_cliente, ' +
          'data_carga, created, updated ' +
          'FROM vendas WHERE ' +
          sqlWhere +
          ' ORDER BY ' +
          sortClause +
          ' LIMIT ' +
          perPage +
          ' OFFSET ' +
          (page - 1) * perPage,
      )
      .all(dataRows)

    if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
      throw new Error('TIMEOUT_EXCEEDED')
    }

    let totalItems = 0
    let totalNetsales = 0
    let totalRacnew = 0
    const hasMoreDetailed = dataRows.length === perPage

    // Se a página retornou menos itens do que perPage, já sabemos que é a última página
    if (dataRows.length < perPage) {
      totalItems = (page - 1) * perPage + dataRows.length
      for (let i = 0; i < dataRows.length; i++) {
        if (
          dataRows[i].tem_netsales === '1' ||
          dataRows[i].tem_netsales === 1 ||
          dataRows[i].tem_netsales === true
        ) {
          totalNetsales++
        } else {
          totalRacnew++
        }
      }
    } else {
      try {
        // Se a query sem filtros for 1=1 ("Ver Tudo"), usa countRecords instantâneo
        if (sqlWhere === '1=1') {
          try {
            totalItems = $app.countRecords('vendas')
            // Busca contagem de netsales/racnew do resumo
            const resRows = arrayOf(
              new DynamicModel({
                tot_ns: '',
                tot_rn: '',
              }),
            )
            $app
              .db()
              .newQuery(
                'SELECT CAST(COALESCE(SUM(CASE WHEN tem_netsales = 1 THEN qtd_itens ELSE 0 END), 0) AS INTEGER) AS tot_ns, ' +
                  'CAST(COALESCE(SUM(CASE WHEN tem_netsales = 0 THEN qtd_itens ELSE 0 END), 0) AS INTEGER) AS tot_rn ' +
                  'FROM resumo_vendas_mensal',
              )
              .all(resRows)
            if (resRows.length > 0) {
              totalNetsales = parseInt(resRows[0].tot_ns, 10) || 0
              totalRacnew = parseInt(resRows[0].tot_rn, 10) || 0
            }
          } catch (_) {
            totalItems = (page - 1) * perPage + dataRows.length + 1
          }
        } else if (Date.now() - startTime < 12000) {
          const countRows = arrayOf(
            new DynamicModel({
              total: '',
              total_netsales: '',
              total_racnew: '',
            }),
          )
          $app
            .db()
            .newQuery(
              'SELECT ' +
                'COUNT(*) as total, ' +
                'COUNT(CASE WHEN tem_netsales = 1 THEN 1 END) as total_netsales, ' +
                'COUNT(CASE WHEN tem_netsales = 0 OR tem_netsales IS NULL THEN 1 END) as total_racnew ' +
                'FROM vendas WHERE ' +
                sqlWhere,
            )
            .all(countRows)
          if (countRows.length > 0) {
            const n = parseInt(countRows[0].total, 10)
            if (!isNaN(n)) totalItems = n
            const ns = parseInt(countRows[0].total_netsales, 10)
            if (!isNaN(ns)) totalNetsales = ns
            const rn = parseInt(countRows[0].total_racnew, 10)
            if (!isNaN(rn)) totalRacnew = rn
          }
        } else {
          // Se o tempo estiver apertado, não arrisca 504: devolve a página com hasMore: true
          totalItems = (page - 1) * perPage + dataRows.length + 1
        }
      } catch (err) {
        console.error('vendas_list: COUNT falhou ou pulado:', err)
        totalItems = (page - 1) * perPage + dataRows.length + (hasMoreDetailed ? 1 : 0)
      }
    }

    if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
      throw new Error('TIMEOUT_EXCEEDED')
    }

    const items = []
    for (let i = 0; i < dataRows.length; i++) {
      const r = dataRows[i]
      const vendaItem = {
        id: r.id,
        tipo_documento: r.tipo_documento,
        nf_entrega_futura: r.nf_entrega_futura,
        numero_sap: r.numero_sap,
        numero_nfe: r.numero_nfe,
        data_lancamento: r.data_lancamento,
        ultima_data_vencimento: r.ultima_data_vencimento,
        docto_origem_destino: r.docto_origem_destino,
        data_origem_destino: r.data_origem_destino,
        condicao_pagamento: r.condicao_pagamento,
        codigo_cliente: r.codigo_cliente,
        nome_cliente: r.nome_cliente,
        numero_linha: toInt(r.numero_linha),
        codigo_item: r.codigo_item,
        descricao_item: r.descricao_item,
        quantidade: toNum(r.quantidade),
        qty_kg_lt: toNum(r.qty_kg_lt),
        preco_item: toNum(r.preco_item),
        desconto_linha: toNum(r.desconto_linha),
        icms: toNum(r.icms),
        pis: toNum(r.pis),
        cofins: toNum(r.cofins),
        ipi: toNum(r.ipi),
        icms_partilha: toNum(r.icms_partilha),
        imp_10: toNum(r.imp_10),
        imp_13: toNum(r.imp_13),
        imp_16: toNum(r.imp_16),
        imp_19: toNum(r.imp_19),
        imp_21: toNum(r.imp_21),
        imp_24: toNum(r.imp_24),
        imp_25: toNum(r.imp_25),
        imp_26: toNum(r.imp_26),
        imp_27: toNum(r.imp_27),
        imp_28: toNum(r.imp_28),
        imp_29: toNum(r.imp_29),
        imp_30: toNum(r.imp_30),
        imp_39: toNum(r.imp_39),
        imp_40: toNum(r.imp_40),
        imp_41: toNum(r.imp_41),
        imp_42: toNum(r.imp_42),
        total_linha: toNum(r.total_linha),
        utilizacao: r.utilizacao,
        nome_vendedor: r.nome_vendedor,
        custo_item: toNum(r.custo_item),
        nome_filial: r.nome_filial,
        conta: r.conta,
        estado: r.estado,
        cidade: r.cidade,
        grupo_cliente: r.grupo_cliente,
        mercado: r.mercado,
        usuario_emissor_pedido: r.usuario_emissor_pedido,
        itms_grp_nam: r.itms_grp_nam,
        serial_equipamento: r.serial_equipamento,
        numero_documento_netsales: r.numero_documento_netsales,
        preco_unitario: toNum(r.preco_unitario),
        total_nf_sem_frete: toNum(r.total_nf_sem_frete),
        total_nf_novo: toNum(r.total_nf_novo),
        valor_liquido: toNum(r.valor_liquido),
        custo_total: toNum(r.custo_total),
        classificacao: r.classificacao,
        vendedor_revenda: r.vendedor_revenda,
        grupo_item: r.grupo_item,
        vendedor_cliente: r.vendedor_cliente,
        status_cadastro: r.status_cadastro,
        tipo_pn: r.tipo_pn,
        tipo_cliente: r.tipo_cliente,
        origem: r.origem,
        tem_racnew:
          r.tem_racnew === '1' ||
          r.tem_racnew === 1 ||
          r.tem_racnew === 'true' ||
          r.tem_racnew === true,
        tem_netsales:
          r.tem_netsales === '1' ||
          r.tem_netsales === 1 ||
          r.tem_netsales === 'true' ||
          r.tem_netsales === true,
        data_carga: r.data_carga,
        created: r.created,
        updated: r.updated,
      }
      // ── Campos derivados que a tela precisa e a base NAO tem como coluna ──
      // `impostos_total` e `frete_calculado` nao existem em `vendas`: eram
      // pedidos pelo relatorio e chegavam `undefined` -> apareciam como "—".
      //
      // impostos_total = total_nf_sem_frete - valor_liquido
      //   A formula do liquido (confirmada pelo Silvio, 04/12) e exatamente
      //   sem_frete - SUM(INV4.TaxSum exceto 40/41/42). Logo a diferenca E o
      //   total de tributos apurados da linha.
      //   Conferido contra o XML da NF 88238 em 05/12: ICMS+IPI+PIS+COFINS
      //   = 1.245,70, que e o proprio <vTotTrib> do XML — o mesmo conjunto
      //   que a formula do liquido subtrai.
      //
      // frete_calculado = total_nf_novo - total_nf_sem_frete
      //   A base nao tem coluna de frete; o "sem frete" e LineTotal + VatSum
      //   + DistribSum + StckDstSum, sem despesas acessiveis.
      var __sf = parseFloat(r.total_nf_sem_frete) || 0
      var __liq = parseFloat(r.valor_liquido) || 0
      var __novo = parseFloat(r.total_nf_novo) || 0
      vendaItem.impostos_total =
        __sf > 0 && __liq > 0 ? Math.round((__sf - __liq) * 100) / 100 : null
      vendaItem.frete_calculado = __novo > 0 ? Math.round((__novo - __sf) * 100) / 100 : null
      // Soma de IBS (41) + CBS (40) — pedido do Silvio em 05/12/2026.
      // Fica separada do `impostos_total` porque o total apurado segue a
      // formula do liquido, que EXCLUI os codigos 40/41/42. Assim a tela mostra
      // o total sem eles e, ao lado, exatamente o que ficou de fora.
      var __ibs = parseFloat(r.imp_41) || 0
      var __cbs = parseFloat(r.imp_40) || 0
      vendaItem.total_ibs_cbs = Math.round((__ibs + __cbs) * 100) / 100
      try {
        var __isNc2 = (globalThis.__COMISSAO__ || {}).isVendedorNaoComissionadoHook
        if (__isNc2) {
          vendaItem.nao_comissionado = __isNc2(vendaItem)
        }
      } catch (_) {}
      items.push(vendaItem)
    }

    return e.json(200, {
      items: items,
      page: page,
      perPage: perPage,
      totalItems: totalItems,
      totalNetsales: totalNetsales,
      totalRacnew: totalRacnew,
      totalPages: Math.max(1, Math.ceil(totalItems / perPage)),
      hasMore: hasMoreDetailed,
    })
  } catch (err) {
    if (err && String(err.message).indexOf('TIMEOUT_EXCEEDED') >= 0) {
      return e.json(504, {
        error:
          'A consulta demorou mais do que o esperado. Por favor, refine os filtros selecionados.',
      })
    }
    console.error('vendas_list fatal error:', err)
    return e.json(500, {
      error: 'Erro interno ao consultar lista de vendas: ' + String(err),
    })
  }
}

// 0.0.512 — publicado no globalThis para a validação in-process
// ([validar-0512]) chamar o handler de verdade com $app (hosts
// *.internal.goskip.dev inalcançáveis de dentro do container — nunca HTTP).
globalThis.__vendasListHandler = __vendasListHandler
routerAdd('POST', '/backend/v1/vendas/list', globalThis.__vendasListHandler)
routerAdd('GET', '/backend/v1/vendas/list', globalThis.__vendasListHandler)
