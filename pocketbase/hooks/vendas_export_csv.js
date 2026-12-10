// Endpoint: POST /backend/v1/vendas/export-csv
// Devolve o Relatorio Consolidado de Vendas como ARQUIVO CSV montado no servidor.
//
// PEDIDO DO SILVIO (10/12/2026). O /vendas/export devolvia JSON com ~75 campos
// por linha (~1,6 KB/linha) e o frontend desistia aos 40 s; o gateway corta em
// 120 s. Uma exportacao real chegou a levar 200 s no servidor. Aqui o CSV e
// montado no servidor e sai como texto, sem montar objeto de 75 campos por
// linha nem converter byte a byte.
//
// REGRA DE OURO: as colunas, os rotulos e a ORDEM sao exatamente os de
// RELATORIO_COLUMNS (src/components/VendasRelatorioTable.tsx) e o formato segue
// o de exportToCSV (src/lib/formatters.ts): BOM UTF-8, separador ';', decimal
// ',', data dd/mm/aaaa, tudo entre aspas. Se mudar um, mudar o outro.
//
// O bloco de filtros abaixo e copia fiel do /vendas/export: divergencia aqui
// faria o CSV mostrar numero diferente da tela — o pior defeito possivel neste
// relatorio, porque o gerente comercial confere esses numeros.
//
// Body: igual ao /vendas/export (filters, sort/sortField/sortDirection).
// Resposta: text/csv como anexo; cabecalho X-Linhas-Exportadas diz quantas
// linhas foram escritas.
var __vendasExportCsvHandler = (e) => {
  // GUARDA INLINE (padrao 0.0.515): no JSVM o escopo de arquivo NAO e visivel
  // dentro do callback em runtime — a guarda vive DENTRO do corpo do handler.
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      return e.json(401, { error: 'Autenticação obrigatória.' })
    }
    return null
  }
  requireAuthRoute(e)

  const startTime = Date.now()
  const MAX_EXEC_TIME_MS = 35000

  try {
    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
      try {
        const q = e.requestInfo().query || {}
        if (q.filters) {
          body = { filters: typeof q.filters === 'string' ? JSON.parse(q.filters) : q.filters }
        }
        ;['sort', 'sortField', 'sortDirection'].forEach((k) => {
          if (q[k] !== undefined && q[k] !== '') body[k] = q[k]
        })
      } catch (qsErr) {
        console.warn('vendas_export_csv: falha ao ler query params:', qsErr)
      }
    }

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
      total_linha: 'total_linha',
      total_nf_novo: 'total_nf_novo',
      valor_liquido: 'valor_liquido',
      total_nf_sem_frete: 'total_nf_sem_frete',
      custo_total: 'custo_total',
      estado: 'estado',
      cidade: 'cidade',
      utilizacao: 'utilizacao',
      numero_documento_netsales: 'numero_documento_netsales',
      numero_linha: 'numero_linha',
      vendedor_revenda: 'vendedor_revenda',
      data_carga: 'data_carga',
      id: 'id',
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
        if (validSortFields[field]) sortClause = validSortFields[field] + ' DESC'
      } else if (s.startsWith('+')) {
        const field = s.substring(1)
        if (validSortFields[field]) sortClause = validSortFields[field] + ' ASC'
      } else if (validSortFields[s]) {
        sortClause = validSortFields[s] + ' ASC'
      }
    }

    // Ordenacao que NAO pode empatar: a leitura continua de onde parou usando
    // a chave do ultimo registro lido, e um empate faria pular ou repetir
    // linha. `id` e unico e fecha a ordenacao.
    const dirPri = /\s(ASC|DESC)\s*$/.exec(sortClause)
    const direcao = dirPri ? dirPri[1] : 'DESC'
    const colPri = sortClause
      .replace(/\s*,\s*id(\s+(ASC|DESC))?\s*$/i, '')
      .replace(/\s(ASC|DESC)\s*$/i, '')
      .trim()
    sortClause = colPri + ' ' + direcao + ', id ' + direcao
    const OPERADOR = direcao === 'ASC' ? '>' : '<'

    // ── BLOCO DE FILTROS (copia fiel de vendas_export.js) ─────────────────
    const __filtros = (function () {
      const f = body.filters || {}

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
              } else if (
                depUpper === 'NENHUM' ||
                depUpper === 'SEM DEPLOY' ||
                depUpper === 'VAZIO'
              ) {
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
          console.warn('vendas_export_csv: expansao canais/deploy warning:', canalErr)
        }
      }

      // Filtro de BASE (Seleção de Bases: ambos | racnew | netsales)
      if (f.base === 'racnew') {
        sqlParts.push('(tem_netsales = 0 OR tem_netsales IS NULL)')
      } else if (f.base === 'netsales') {
        sqlParts.push('tem_netsales = 1')
      }

      if (f.dataDe) {
        const deStr = String(f.dataDe).trim()
        const deFormatted = deStr.indexOf(' ') >= 0 ? deStr : deStr + ' 00:00:00'
        sqlParts.push("data_lancamento >= '" + sqlEsc(deFormatted) + "'")
      }
      if (f.dataAte) {
        const ateStr = String(f.dataAte).trim()
        const ateFormatted = ateStr.indexOf(' ') >= 0 ? ateStr : ateStr + ' 23:59:59'
        sqlParts.push("data_lancamento <= '" + sqlEsc(ateFormatted) + "'")
      }
      const anosFilter = Array.isArray(f.ano) ? f.ano : f.ano ? [f.ano] : []
      if (anosFilter.length > 0) {
        // Faixa de datas em vez de LIKE: LIKE com curinga a direita nao usa
        // idx_vnd_data_lancamento e varria a base inteira.
        const faixas = []
        for (let ai = 0; ai < anosFilter.length; ai++) {
          const a = parseInt(String(anosFilter[ai]).trim(), 10)
          if (!isNaN(a) && a >= 1900 && a <= 2200) {
            faixas.push(
              "(data_lancamento >= '" +
                a +
                "-01-01' AND data_lancamento < '" +
                (a + 1) +
                "-01-01')",
            )
          }
        }
        if (faixas.length > 0) sqlParts.push('(' + faixas.join(' OR ') + ')')
      }
      const mesesFilter = Array.isArray(f.mes) ? f.mes : f.mes ? [f.mes] : []
      if (mesesFilter.length > 0) {
        // PERFORMANCE (10/12/2026): `substr(data_lancamento,6,2) IN (...)` NAO
        // usa idx_vnd_data_lancamento e varria a base inteira — era o motivo do
        // 502 em "2026 mes 12" (81 s). Faixa de datas usa o indice. O ano vem
        // do filtro de ano quando ha (comum); sem ele, assume o ano corrente.
        const anosBase = []
        for (let ai = 0; ai < anosFilter.length; ai++) {
          const a = parseInt(String(anosFilter[ai]).trim(), 10)
          if (!isNaN(a) && a >= 1900 && a <= 2200) anosBase.push(a)
        }
        if (anosBase.length === 0) anosBase.push(new Date().getUTCFullYear())
        const faixasMes = []
        for (let ai = 0; ai < anosBase.length; ai++) {
          const anoBase = anosBase[ai]
          for (let mi = 0; mi < mesesFilter.length; mi++) {
            const mv = parseInt(String(mesesFilter[mi]).trim(), 10)
            if (!isNaN(mv) && mv >= 1 && mv <= 12) {
              const ini = anoBase + '-' + String(mv).padStart(2, '0') + '-01'
              const fimAno = mv === 12 ? anoBase + 1 : anoBase
              const fimMes = mv === 12 ? 1 : mv + 1
              faixasMes.push(
                "(data_lancamento >= '" +
                  ini +
                  "' AND data_lancamento < '" +
                  fimAno +
                  '-' +
                  String(fimMes).padStart(2, '0') +
                  "-01')",
              )
            }
          }
        }
        if (faixasMes.length > 0) sqlParts.push('(' + faixasMes.join(' OR ') + ')')
      }
      const diasFilter = Array.isArray(f.dia) ? f.dia : f.dia ? [f.dia] : []
      if (diasFilter.length > 0) {
        const dias = []
        for (let di = 0; di < diasFilter.length; di++) {
          const dv = parseInt(String(diasFilter[di]).trim(), 10)
          if (!isNaN(dv) && dv >= 1 && dv <= 31) {
            dias.push("'" + String(dv).padStart(2, '0') + "'")
          }
        }
        if (dias.length > 0) {
          sqlParts.push('substr(data_lancamento,9,2) IN (' + dias.join(',') + ')')
        }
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
      // codigo_pn normalizado); o campo local tipo_cliente de vendas não é populado.
      const tcClauseVE = (function (filtro) {
        try {
          const escTc = (s) => String(s).replace(/'/g, "''")
          const lista = Array.isArray(filtro) ? filtro : filtro ? [filtro] : []
          const vals = lista
            .map((v) =>
              String(v == null ? '' : v)
                .trim()
                .toUpperCase(),
            )
            .filter((v) => !!v)
          if (vals.length === 0) return ''
          const norm = (col) =>
            'UPPER(TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(' +
            col +
            ",''),'á','A'),'à','A'),'â','A'),'ã','A'),'é','E'),'ê','E'),'í','I'),'ó','O'),'ú','U'),'ç','C')))"
          const inList = vals.map((v) => "'" + escTc(v) + "'").join(',')
          return (
            'codigo_cliente IN (SELECT codigo_pn FROM tipos_cliente WHERE ' +
            norm('tipo_cliente_pn') +
            ' IN (' +
            inList +
            '))'
          )
        } catch (_) {
          return ''
        }
      })(f.tipoCliente)
      if (tcClauseVE) sqlParts.push(tcClauseVE)

      // Filtro de DEPLOY (nome_canal mapeado) e demais campos de canal
      if (f.tipoDevolucao) {
        sqlParts.push("tipo_documento = '" + sqlEsc(String(f.tipoDevolucao)) + "'")
      }
      if (f.search) {
        const like = "'%" + sqlEsc(String(f.search).trim().toUpperCase()) + "%'"
        sqlParts.push(
          "(UPPER(COALESCE(nome_cliente, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(codigo_cliente, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(numero_nfe, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(descricao_item, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(codigo_item, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(nome_vendedor, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(vendedor_cliente, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(estado, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(cidade, '')) LIKE " +
            like +
            " OR UPPER(COALESCE(mercado, '')) LIKE " +
            like +
            ')',
        )
      }

      // TAREFA 1: Desabilitar o produto "SERVICOS" em todas as visões
      sqlParts.push("(UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS')")

      return sqlParts.join(' AND ')
    })()
    const sqlWhere = __filtros || '1=1'

    // ── COLUNAS: espelho exato de RELATORIO_COLUMNS ────────────────────────
    const COLS = [
      { key: 'data_lancamento', label: 'Data' },
      { key: 'numero_nfe', label: 'Nr. NF' },
      { key: 'numero_documento_netsales', label: 'Nr. Pedido' },
      { key: 'tipo_documento', label: 'Tipo de Documento' },
      { key: 'nome_cliente', label: 'Cliente' },
      { key: 'tipo_cliente', label: 'Tipo de Cliente' },
      { key: 'vendedor_cliente', label: 'Vendedor' },
      { key: 'descricao_item', label: 'Descrição' },
      { key: 'jp_class', label: 'JP-Class' },
      { key: 'grupo_item', label: 'Grupo' },
      { key: 'utilizacao', label: 'Utilização' },
      { key: 'status_cadastro', label: 'Status do Cadastro' },
      { key: 'tipo_pn', label: 'Tipo de PN' },
      { key: 'numero_sap', label: 'Número SAP' },
      { key: 'codigo_cliente', label: 'Cód. Cliente' },
      { key: 'nome_vendedor', label: 'Nome Vendedor' },
      { key: 'codigo_item', label: 'Cód. Item' },
      { key: 'serial_equipamento', label: 'Nº de Série' },
      { key: 'itms_grp_nam', label: 'Grupo do Item (SAP)' },
      { key: 'preco_unitario', label: 'Preço Unit.' },
      { key: 'quantidade', label: 'Qtde' },
      { key: 'total_linha', label: 'Valor Mercadoria' },
      { key: 'total_nf_novo', label: 'Valor Total (Bruto)' },
      { key: 'valor_liquido', label: 'Valor Líquido (NET)' },
      { key: 'total_nf_sem_frete', label: 'Valor Total (Sem Frete)' },
      { key: 'custo_total', label: 'Custo Total' },
      { key: 'estado', label: 'UF' },
      { key: 'cidade', label: 'Cidade' },
      { key: 'classificacao', label: 'Classificação' },
      { key: 'grupo_cliente', label: 'Grupo Cliente' },
      { key: 'mercado', label: 'Mercado' },
      { key: 'usuario_emissor_pedido', label: 'Usuário Emitente' },
      { key: 'origem', label: 'Origem' },
      { key: 'imp_10', label: 'ICMS' },
      { key: 'imp_16', label: 'IPI' },
      { key: 'imp_19', label: 'PIS' },
      { key: 'imp_21', label: 'COFINS' },
      { key: 'impostos_total', label: 'Impostos Apurados (Total)' },
      { key: 'imp_41', label: 'IBS' },
      { key: 'imp_40', label: 'CBS' },
      { key: 'total_ibs_cbs', label: 'Total IBS + CBS' },
      { key: 'frete_calculado', label: 'Frete / Desp. Acessórias' },
      { key: 'numero_linha', label: 'Nº da Linha' },
      { key: 'vendedor_revenda', label: 'Vendedor Revenda' },
      { key: 'data_carga', label: 'Data de Carga' },
      { key: 'id', label: 'ID do Registro' },
    ]

    // ── DERIVACOES que o CSV tem e a base nao tem como coluna ──────────────
    // Mesmas contas de DashboardCanais.handleRelatorioExport e de
    // VendasRelatorioTable (impostos_total / frete_calculado / total_ibs_cbs)
    // e de src/lib/jp-class.ts (jp_class).
    const toNumC = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const normJp = (t) =>
      String(t == null ? '' : t)
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
    const jpClassDe = (grupo) => {
      const raw = String(grupo == null ? '' : grupo).trim()
      if (!raw) return 'Sem classe'
      const n = normJp(raw)
      if (
        n === '3D ACCESSORIES' ||
        n === 'DENTAL ACCESSORIES' ||
        n === 'MEC COMPON MECANICOS' ||
        n === 'DENTAL' ||
        n === 'GRAVADORAS' ||
        n === 'DG SHAPE'
      ) {
        return 'DGS'
      }
      if (n === 'HARD' || n === 'EQUIPAMENTOS' || n === 'EQUIPAMENTO') return 'HARD'
      if (n === 'INKS' || n === 'TINTAS' || n === 'TINTA') return 'INKS'
      if (n === 'SEM CLASSE' || n === 'SEM_CLASSE' || n === 'SEM INFORMACAO' || n === 'VAZIO') {
        return 'Sem classe'
      }
      return 'OTHERS'
    }

    // Formata uma celula como o exportToCSV do frontend: TUDO entre aspas,
    // numero com virgula decimal, data ISO -> dd/mm/aaaa, aspas duplicadas.
    const cell = (v) => {
      if (v === undefined || v === null) return '""'
      if (typeof v === 'number') {
        if (isNaN(v)) return '""'
        return '"' + String(v).replace('.', ',') + '"'
      }
      const s = String(v)
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
        return '"' + s.substring(8, 10) + '/' + s.substring(5, 7) + '/' + s.substring(0, 4) + '"'
      }
      return '"' + s.replace(/"/g, '""') + '"'
    }

    const dataRows = arrayOf(
      new DynamicModel({
        __i: '',
        __c: '',
        id: '',
        data_lancamento: '',
        numero_nfe: '',
        numero_documento_netsales: '',
        tipo_documento: '',
        nome_cliente: '',
        tipo_cliente: '',
        vendedor_cliente: '',
        descricao_item: '',
        grupo_item: '',
        utilizacao: '',
        status_cadastro: '',
        tipo_pn: '',
        numero_sap: '',
        codigo_cliente: '',
        nome_vendedor: '',
        codigo_item: '',
        serial_equipamento: '',
        itms_grp_nam: '',
        preco_unitario: '',
        quantidade: '',
        total_linha: '',
        total_nf_novo: '',
        valor_liquido: '',
        total_nf_sem_frete: '',
        custo_total: '',
        estado: '',
        cidade: '',
        classificacao: '',
        grupo_cliente: '',
        mercado: '',
        usuario_emissor_pedido: '',
        origem: '',
        imp_10: '',
        imp_16: '',
        imp_19: '',
        imp_21: '',
        imp_41: '',
        imp_40: '',
        numero_linha: '',
        vendedor_revenda: '',
        data_carga: '',
      }),
    )

    // `__c` e a coluna de ordenacao, repetida no SELECT para servir de chave de
    // continuacao entre lotes (Keyset). `__i` repete o id pelo mesmo motivo.
    const SQL_SELECT =
      'SELECT id AS __i, ' +
      colPri +
      ' AS __c, ' +
      'id, data_lancamento, numero_nfe, numero_documento_netsales, tipo_documento, ' +
      'nome_cliente, tipo_cliente, vendedor_cliente, descricao_item, grupo_item, utilizacao, ' +
      'status_cadastro, tipo_pn, numero_sap, codigo_cliente, nome_vendedor, codigo_item, ' +
      'serial_equipamento, itms_grp_nam, ' +
      'CAST(COALESCE(preco_unitario,0.0) AS REAL) AS preco_unitario, ' +
      'CAST(COALESCE(quantidade,0.0) AS REAL) AS quantidade, ' +
      'CAST(COALESCE(total_linha,0.0) AS REAL) AS total_linha, ' +
      'CAST(COALESCE(total_nf_novo,0.0) AS REAL) AS total_nf_novo, ' +
      'CAST(COALESCE(valor_liquido,0.0) AS REAL) AS valor_liquido, ' +
      'CAST(COALESCE(total_nf_sem_frete,0.0) AS REAL) AS total_nf_sem_frete, ' +
      'CAST(COALESCE(custo_total,0.0) AS REAL) AS custo_total, ' +
      'estado, cidade, classificacao, grupo_cliente, mercado, usuario_emissor_pedido, origem, ' +
      'CAST(COALESCE(imp_10,0) AS REAL) AS imp_10, CAST(COALESCE(imp_16,0) AS REAL) AS imp_16, ' +
      'CAST(COALESCE(imp_19,0) AS REAL) AS imp_19, CAST(COALESCE(imp_21,0) AS REAL) AS imp_21, ' +
      'CAST(COALESCE(imp_41,0) AS REAL) AS imp_41, CAST(COALESCE(imp_40,0) AS REAL) AS imp_40, ' +
      'CAST(COALESCE(numero_linha,0) AS INTEGER) AS numero_linha, ' +
      'vendedor_revenda, data_carga ' +
      'FROM vendas WHERE ' +
      sqlWhere +
      ' ORDER BY ' +
      sortClause

    // ── LEITURA EM LOTES (Keyset, nao OFFSET) ─────────────────────────────
    // OFFSET obriga o SQLite a percorrer e descartar tudo o que ja passou: no
    // lote 11 de 63 mil linhas ele ja custava segundos por lote e o recorte
    // inteiro estourava o gateway. Aqui cada lote comeca DEPOIS do ultimo
    // registro lido, pela coluna de ordenacao + id (unico), entao todo lote
    // custa o mesmo.
    const TAM_LOTE = 5000
    const MAX_LINHAS = 200000
    const linhasCsv = []
    linhasCsv.push(COLS.map((c) => '"' + String(c.label).replace(/"/g, '""') + '"').join(';'))

    let lidas = 0
    let ultimoC = null
    let ultimoI = ''
    for (let lote = 0; lote < 200; lote++) {
      let sql = SQL_SELECT
      const params = []
      if (ultimoC !== null) {
        // (col, id) > (ultimoC, ultimoI) na mesma direcao da ordenacao
        sql +=
          ' AND (' +
          colPri +
          ' ' +
          OPERADOR +
          ' ? OR (' +
          colPri +
          ' = ? AND id ' +
          OPERADOR +
          ' ?))'
        params.push(ultimoC, ultimoC, ultimoI)
      }
      sql += ' LIMIT ' + TAM_LOTE

      dataRows.length = 0
      let q = $app.db().newQuery(sql)
      for (let pi = 0; pi < params.length; pi++) q = q.bind(params[pi])
      q.all(dataRows)
      if (dataRows.length === 0) break

      for (let i = 0; i < dataRows.length; i++) {
        const r = dataRows[i]
        const sf = toNumC(r.total_nf_sem_frete)
        const liq = toNumC(r.valor_liquido)
        const novo = toNumC(r.total_nf_novo)
        const vals = {
          data_lancamento: r.data_lancamento,
          numero_nfe: r.numero_nfe,
          numero_documento_netsales: r.numero_documento_netsales,
          tipo_documento: r.tipo_documento,
          nome_cliente: r.nome_cliente,
          tipo_cliente: r.tipo_cliente,
          vendedor_cliente: r.vendedor_cliente,
          descricao_item: r.descricao_item,
          jp_class: jpClassDe(r.grupo_item),
          grupo_item: r.grupo_item,
          utilizacao: r.utilizacao,
          status_cadastro: r.status_cadastro,
          tipo_pn: r.tipo_pn,
          numero_sap: r.numero_sap,
          codigo_cliente: r.codigo_cliente,
          nome_vendedor: r.nome_vendedor,
          codigo_item: r.codigo_item,
          serial_equipamento: r.serial_equipamento,
          itms_grp_nam: r.itms_grp_nam,
          preco_unitario: toNumC(r.preco_unitario),
          quantidade: toNumC(r.quantidade),
          total_linha: toNumC(r.total_linha),
          total_nf_novo: novo,
          valor_liquido: liq,
          total_nf_sem_frete: sf,
          custo_total: toNumC(r.custo_total),
          estado: r.estado,
          cidade: r.cidade,
          classificacao: r.classificacao,
          grupo_cliente: r.grupo_cliente,
          mercado: r.mercado,
          usuario_emissor_pedido: r.usuario_emissor_pedido,
          origem: r.origem,
          imp_10: toNumC(r.imp_10),
          imp_16: toNumC(r.imp_16),
          imp_19: toNumC(r.imp_19),
          imp_21: toNumC(r.imp_21),
          impostos_total: sf > 0 && liq > 0 ? Math.round((sf - liq) * 100) / 100 : '',
          imp_41: toNumC(r.imp_41),
          imp_40: toNumC(r.imp_40),
          total_ibs_cbs: Math.round((toNumC(r.imp_41) + toNumC(r.imp_40)) * 100) / 100,
          frete_calculado: novo > 0 ? Math.round((novo - sf) * 100) / 100 : '',
          numero_linha: parseInt(r.numero_linha, 10) || 0,
          vendedor_revenda: r.vendedor_revenda,
          data_carga: r.data_carga,
          id: r.id,
        }
        const linha = []
        for (let c = 0; c < COLS.length; c++) linha.push(cell(vals[COLS[c].key]))
        linhasCsv.push(linha.join(';'))
        ultimoC = r.__c
        ultimoI = String(r.__i)
      }
      lidas += dataRows.length
      if (dataRows.length < TAM_LOTE) break
      if (lidas >= MAX_LINHAS) break
      if (Date.now() - startTime > MAX_EXEC_TIME_MS) break
    }

    const nome =
      'relatorio_consolidado_vendas_' +
      new Date().toISOString().substring(0, 10) +
      (lidas >= MAX_LINHAS ? '_parcial' : '') +
      '.csv'
    const conteudo = '\ufeff' + linhasCsv.join('\r\n')

    // O Go escreve a string em UTF-8 no corpo: nao ha passo de conversao byte
    // a byte (que custava segundos e derrubava o recorte grande em 502).
    // e.string forca text/plain; sobrescrevemos o cabecalho antes.
    e.response.header().set('Content-Type', 'text/csv; charset=utf-8')
    e.response.header().set('Content-Disposition', 'attachment; filename="' + nome + '"')
    e.response.header().set('X-Linhas-Exportadas', String(lidas))
    e.response
      .header()
      .set('Access-Control-Expose-Headers', 'X-Linhas-Exportadas, Content-Disposition')
    return e.string(200, conteudo)
  } catch (err) {
    console.error('vendas_export_csv fatal error:', err)
    return e.json(500, { error: 'Erro interno ao exportar vendas: ' + String(err) })
  }
}

globalThis.__vendasExportCsvHandler = __vendasExportCsvHandler
routerAdd('POST', '/backend/v1/vendas/export-csv', globalThis.__vendasExportCsvHandler)
routerAdd('GET', '/backend/v1/vendas/export-csv', globalThis.__vendasExportCsvHandler)
