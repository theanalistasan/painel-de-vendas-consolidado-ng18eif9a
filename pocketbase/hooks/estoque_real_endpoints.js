// Endpoints da área ESTOQUE REAL — visão de decisão para o time Comercial.
//
// Regras de negócio (Silvio, 2026-11-27) — NÃO recalculam nada:
//  - `Em Estoque`        = estoque físico            -> estoque_sap.quantidade_estoque
//  - `Estoque em Trânsito` (planilha "Pedido")        -> estoque_sap.em_transito
//  - `Pedidos em Aberto`  (planilha "Confirmado")     -> estoque_sap.pedido_venda
//  - `Estoque Real`       (coluna da planilha)        -> estoque_sap.estoque_liquido
//  A tela EXIBE esses quatro valores. A única agregação permitida é o TOTAL por
//  item (soma dos depósitos visíveis) e as somas de valor de estoque.
//  NUNCA derivar um indicador dos outros: se a planilha traz -15, mostra -15.
//
// Depósitos são DINÂMICOS: a lista sai de `SELECT DISTINCT deposito`, nunca de
// uma lista fixa. Hoje existem 1 (Vendas Cotia-SP) e 20 (Vendas Itajaí-SC), mas
// outros aparecem na jornada — e a tela precisa acompanhar sem deploy.
//
// Estrutura das respostas: formato LONGO (uma linha por item × depósito) e o
// pivot é feito no frontend. Isso é o que permite colunas de depósito dinâmicas
// sem SQL dinâmico.

const NOMES_DEPOSITO = {
  1: 'Vendas Cotia-SP',
  20: 'Vendas Itajaí-SC',
}

// Lista de depósitos presentes na base, em ordem crescente de código.
function listarDepositos($app) {
  const rows = arrayOf(new DynamicModel({ deposito: '' }))
  $app
    .db()
    .newQuery(
      "SELECT DISTINCT deposito FROM estoque_sap WHERE TRIM(COALESCE(deposito,'')) != '' ORDER BY CAST(deposito AS INTEGER), deposito",
    )
    .all(rows)
  return rows.map((r) => String(r.deposito || '').trim()).filter(Boolean)
}

// Constrói o WHERE a partir dos filtros. `depositos` vira IN (...) gerado.
function montarWhere(filters, depositos) {
  const where = []
  const bind = {}
  const f = filters || {}

  const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])

  const filDep = lista(f.depositos)
  if (filDep.length > 0 && filDep.length < depositos.length) {
    const nomes = []
    filDep.forEach((d, i) => {
      const k = 'dep' + i
      nomes.push('{:dep' + i + '}')
      bind[k] = d
    })
    where.push('deposito IN (' + nomes.join(',') + ')')
  }

  const grupos = lista(f.grupos)
  if (grupos.length > 0) {
    const nomes = []
    grupos.forEach((g, i) => {
      nomes.push('{:grp' + i + '}')
      bind['grp' + i] = g
    })
    where.push('nome_grupo IN (' + nomes.join(',') + ')')
  }

  const subgrupos = lista(f.subgrupos)
  if (subgrupos.length > 0) {
    const nomes = []
    subgrupos.forEach((s, i) => {
      nomes.push('{:sub' + i + '}')
      bind['sub' + i] = s
    })
    where.push('nome_subgrupo IN (' + nomes.join(',') + ')')
  }

  const itens = lista(f.itens)
  if (itens.length > 0) {
    const nomes = []
    itens.forEach((c, i) => {
      nomes.push('{:it' + i + '}')
      bind['it' + i] = c
    })
    where.push('codigo_item IN (' + nomes.join(',') + ')')
  }

  const busca = String(f.busca || '').trim()
  if (busca) {
    where.push(
      "(UPPER(codigo_item) LIKE {:busca} OR UPPER(COALESCE(descricao_item,'')) LIKE {:busca} OR UPPER(COALESCE(item_code,'')) LIKE {:busca})",
    )
    bind.busca = '%' + busca.toUpperCase() + '%'
  }

  return { sql: where.length > 0 ? 'WHERE ' + where.join(' AND ') : '', bind }
}

const num = (v) => {
  const n = Number(v)
  return isFinite(n) ? n : 0
}

// ---------------------------------------------------------------------------
// GET /backend/v1/estoque-real/opcoes
// Depósitos (dinâmicos, com nome), grupos, subgrupos e marcas de tempo.
// ---------------------------------------------------------------------------
routerAdd('GET', '/backend/v1/estoque-real/opcoes', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    return e.json(401, { error: 'Não autenticado' })
  }
  try {
    const depositos = listarDepositos($app)

    const gRows = arrayOf(new DynamicModel({ v: '' }))
    $app
      .db()
      .newQuery(
        "SELECT DISTINCT nome_grupo AS v FROM estoque_sap WHERE TRIM(COALESCE(nome_grupo,'')) != '' ORDER BY nome_grupo",
      )
      .all(gRows)

    const sRows = arrayOf(new DynamicModel({ v: '' }))
    $app
      .db()
      .newQuery(
        "SELECT DISTINCT nome_subgrupo AS v FROM estoque_sap WHERE TRIM(COALESCE(nome_subgrupo,'')) != '' ORDER BY nome_subgrupo",
      )
      .all(sRows)

    const cRows = arrayOf(new DynamicModel({ v: '' }))
    $app.db().newQuery('SELECT MAX(data_carga) AS v FROM estoque_sap').all(cRows)

    const tRows = arrayOf(new DynamicModel({ v: 0 }))
    $app.db().newQuery('SELECT COUNT(*) AS v FROM estoque_sap').all(tRows)

    return e.json(200, {
      depositos: depositos.map((d) => ({
        codigo: d,
        nome: NOMES_DEPOSITO[d] || '',
        rotulo: NOMES_DEPOSITO[d] ? d + ' · ' + NOMES_DEPOSITO[d] : 'Depósito ' + d,
        nomeCadastrado: !!NOMES_DEPOSITO[d],
      })),
      grupos: gRows.map((r) => r.v),
      subgrupos: sRows.map((r) => r.v),
      ultimaCarga: cRows.length > 0 ? cRows[0].v : null,
      totalRegistros: tRows.length > 0 ? Number(tRows[0].v) : 0,
    })
  } catch (err) {
    console.error('estoque-real/opcoes:', err)
    return e.json(500, { error: 'Erro ao carregar opções.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/matriz
// Uma linha por ITEM com os quatro indicadores abertos POR DEPÓSITO + Total.
// Body: { filters, pagina, porPagina, ordenarPor, direcao, buscaItem }
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/matriz', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    return e.json(401, { error: 'Não autenticado' })
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}
    const depositos = listarDepositos($app)

    const pagina = Math.max(1, parseInt(body.pagina || 1, 10) || 1)
    const porPagina = Math.min(500, Math.max(10, parseInt(body.porPagina || 50, 10) || 50))

    const camposOrdenaveis = [
      'codigo_item',
      'descricao_item',
      'nome_grupo',
      'nome_subgrupo',
      'total_em_estoque',
      'total_transito',
      'total_aberto',
      'total_real',
      'total_valor',
      'ultima_venda',
    ]
    const ordenarPor =
      camposOrdenaveis.indexOf(String(body.ordenarPor || '')) >= 0
        ? String(body.ordenarPor)
        : 'total_valor'
    const direcao = String(body.direcao || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC'

    const { sql: whereSql, bind } = montarWhere(filters, depositos)

    // Agregação por item: os quatro indicadores viram Total (soma dos depósitos
    // VISÍVEIS — o WHERE já aplicou o filtro de depósito). É a única soma.
    // `itens_no_filtro` primeiro para paginar com o recorte correto.
    const sqlBase =
      'FROM ( ' +
      '  SELECT codigo_item, ' +
      "         MAX(COALESCE(descricao_item,'')) AS descricao_item, " +
      "         MAX(COALESCE(nome_grupo,'')) AS nome_grupo, " +
      "         MAX(COALESCE(nome_subgrupo,'')) AS nome_subgrupo, " +
      '         MAX(COALESCE(custo_item,0)) AS custo_item, ' +
      '         MAX(ultima_venda) AS ultima_venda, ' +
      '         SUM(COALESCE(quantidade_estoque,0)) AS total_em_estoque, ' +
      '         SUM(COALESCE(em_transito,0)) AS total_transito, ' +
      '         SUM(COALESCE(pedido_venda,0)) AS total_aberto, ' +
      '         SUM(COALESCE(estoque_liquido,0)) AS total_real, ' +
      '         SUM(COALESCE(quantidade_estoque,0)) * MAX(COALESCE(custo_item,0)) AS total_valor, ' +
      '         COUNT(*) AS linhas_deposito ' +
      '  FROM estoque_sap ' +
      whereSql +
      '  GROUP BY codigo_item ' +
      ') t '

    const cntRows = arrayOf(new DynamicModel({ total: 0 }))
    $app
      .db()
      .newQuery('SELECT COUNT(*) AS total ' + sqlBase)
      .bind(bind)
      .all(cntRows)
    const totalItens = cntRows.length > 0 ? Number(cntRows[0].total) : 0
    const totalPaginas = Math.max(1, Math.ceil(totalItens / porPagina))
    const paginaSegura = Math.min(pagina, totalPaginas)

    // Página de itens (ordena e corta primeiro — barato, porque a subquery já
    // reduziu para 1 linha por item).
    const itemRows = arrayOf(
      new DynamicModel({
        codigo_item: '',
        descricao_item: '',
        nome_grupo: '',
        nome_subgrupo: '',
        custo_item: 0.0,
        ultima_venda: '',
        total_em_estoque: 0.0,
        total_transito: 0.0,
        total_aberto: 0.0,
        total_real: 0.0,
        total_valor: 0.0,
        linhas_deposito: 0,
      }),
    )
    $app
      .db()
      .newQuery(
        'SELECT codigo_item, descricao_item, nome_grupo, nome_subgrupo, custo_item, ' +
          '       ultima_venda, total_em_estoque, total_transito, total_aberto, total_real, ' +
          '       total_valor, linhas_deposito ' +
          sqlBase +
          ' ORDER BY ' +
          ordenarPor +
          ' ' +
          direcao +
          ', codigo_item ASC ' +
          ' LIMIT {:lim} OFFSET {:off}',
      )
      .bind(Object.assign({}, bind, { lim: porPagina, off: (paginaSegura - 1) * porPagina }))
      .all(itemRows)

    const codigos = itemRows.map((r) => String(r.codigo_item || ''))
    const porItem = {}
    codigos.forEach((c) => {
      porItem[c] = {}
    })

    // Detalhe por depósito só dos itens da página — é o que monta as colunas
    // dinâmicas na tela sem trazer a base inteira.
    if (codigos.length > 0) {
      const nomes = codigos.map((_, i) => '{:c' + i + '}')
      const bindCods = {}
      codigos.forEach((c, i) => {
        bindCods['c' + i] = c
      })
      const detRows = arrayOf(
        new DynamicModel({
          codigo_item: '',
          deposito: '',
          em_estoque: 0.0,
          transito: 0.0,
          aberto: 0.0,
          real: 0.0,
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT codigo_item, deposito, ' +
            '       COALESCE(quantidade_estoque,0) AS em_estoque, ' +
            '       COALESCE(em_transito,0) AS transito, ' +
            '       COALESCE(pedido_venda,0) AS aberto, ' +
            '       COALESCE(estoque_liquido,0) AS real ' +
            'FROM estoque_sap WHERE codigo_item IN (' +
            nomes.join(',') +
            ') ORDER BY CAST(deposito AS INTEGER), deposito',
        )
        .bind(bindCods)
        .all(detRows)

      detRows.forEach((r) => {
        const c = String(r.codigo_item || '')
        if (!porItem[c]) porItem[c] = {}
        porItem[c][String(r.deposito || '')] = {
          em_estoque: num(r.em_estoque),
          transito: num(r.transito),
          aberto: num(r.aberto),
          real: num(r.real),
        }
      })
    }

    const itens = itemRows.map((r) => {
      const c = String(r.codigo_item || '')
      return {
        codigo_item: c,
        descricao_item: String(r.descricao_item || ''),
        nome_grupo: String(r.nome_grupo || ''),
        nome_subgrupo: String(r.nome_subgrupo || ''),
        custo_item: num(r.custo_item),
        ultima_venda: String(r.ultima_venda || ''),
        total_em_estoque: num(r.total_em_estoque),
        total_transito: num(r.total_transito),
        total_aberto: num(r.total_aberto),
        total_real: num(r.total_real),
        total_valor: num(r.total_valor),
        // `null` quando o item NÃO tem linha naquele depósito -> a tela mostra "—".
        por_deposito: porItem[c] || {},
      }
    })

    // Somatórios do recorte inteiro (não só da página) para o rodapé.
    const totRows = arrayOf(
      new DynamicModel({
        em_estoque: 0.0,
        transito: 0.0,
        aberto: 0.0,
        real: 0.0,
        valor: 0.0,
      }),
    )
    $app
      .db()
      .newQuery(
        'SELECT SUM(total_em_estoque) AS em_estoque, SUM(total_transito) AS transito, ' +
          '       SUM(total_aberto) AS aberto, SUM(total_real) AS real, SUM(total_valor) AS valor ' +
          sqlBase,
      )
      .bind(bind)
      .all(totRows)
    const t = totRows.length > 0 ? totRows[0] : {}

    return e.json(200, {
      depositos: depositos.map((d) => ({
        codigo: d,
        nome: NOMES_DEPOSITO[d] || '',
        rotulo: NOMES_DEPOSITO[d] ? d + ' · ' + NOMES_DEPOSITO[d] : 'Depósito ' + d,
      })),
      itens,
      pagina: paginaSegura,
      porPagina,
      totalItens,
      totalPaginas,
      totais: {
        em_estoque: num(t.em_estoque),
        transito: num(t.transito),
        aberto: num(t.aberto),
        real: num(t.real),
        valor: num(t.valor),
      },
    })
  } catch (err) {
    console.error('estoque-real/matriz:', err)
    return e.json(500, { error: 'Erro ao carregar a matriz de estoque.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/dashboard
// Blocos analíticos: KPIs, comparativo por depósito, valor por grupo,
// alertas e top vendidos.
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/dashboard', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    return e.json(401, { error: 'Não autenticado' })
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}
    const depositos = listarDepositos($app)
    const { sql: whereSql, bind } = montarWhere(filters, depositos)

    // ---- KPIs gerais (soma dos depósitos visíveis) ----
    const kRows = arrayOf(
      new DynamicModel({
        itens: 0,
        em_estoque: 0.0,
        transito: 0.0,
        aberto: 0.0,
        real: 0.0,
        valor: 0.0,
        negativos: 0,
        sem_venda: 0,
      }),
    )
    $app
      .db()
      .newQuery(
        'SELECT COUNT(DISTINCT codigo_item) AS itens, ' +
          '       SUM(COALESCE(quantidade_estoque,0)) AS em_estoque, ' +
          '       SUM(COALESCE(em_transito,0)) AS transito, ' +
          '       SUM(COALESCE(pedido_venda,0)) AS aberto, ' +
          '       SUM(COALESCE(estoque_liquido,0)) AS real, ' +
          '       SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)) AS valor, ' +
          '       SUM(CASE WHEN COALESCE(estoque_liquido,0) < 0 THEN 1 ELSE 0 END) AS negativos, ' +
          '       SUM(CASE WHEN ultima_venda IS NULL OR ultima_venda = "" THEN 1 ELSE 0 END) AS sem_venda ' +
          'FROM estoque_sap ' +
          whereSql,
      )
      .bind(bind)
      .all(kRows)
    const k = kRows.length > 0 ? kRows[0] : {}

    // ---- Comparativo por depósito (uma série por depósito, como o Silvio pediu) ----
    const dRows = arrayOf(
      new DynamicModel({
        deposito: '',
        em_estoque: 0.0,
        transito: 0.0,
        aberto: 0.0,
        real: 0.0,
        valor: 0.0,
        itens: 0,
      }),
    )
    $app
      .db()
      .newQuery(
        'SELECT deposito, COUNT(*) AS itens, ' +
          '       SUM(COALESCE(quantidade_estoque,0)) AS em_estoque, ' +
          '       SUM(COALESCE(em_transito,0)) AS transito, ' +
          '       SUM(COALESCE(pedido_venda,0)) AS aberto, ' +
          '       SUM(COALESCE(estoque_liquido,0)) AS real, ' +
          '       SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)) AS valor ' +
          'FROM estoque_sap ' +
          whereSql +
          ' GROUP BY deposito ORDER BY CAST(deposito AS INTEGER), deposito',
      )
      .bind(bind)
      .all(dRows)

    // ---- Valor de estoque por grupo (custo x quantidade), aberto por depósito ----
    const gRows = arrayOf(
      new DynamicModel({
        nome_grupo: '',
        deposito: '',
        valor: 0.0,
        qtd: 0.0,
        itens: 0,
      }),
    )
    $app
      .db()
      .newQuery(
        "SELECT COALESCE(NULLIF(nome_grupo,''),'Sem grupo') AS nome_grupo, deposito, " +
          '       SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)) AS valor, ' +
          '       SUM(COALESCE(quantidade_estoque,0)) AS qtd, COUNT(*) AS itens ' +
          'FROM estoque_sap ' +
          whereSql +
          ' GROUP BY nome_grupo, deposito ORDER BY nome_grupo, deposito',
      )
      .bind(bind)
      .all(gRows)

    // ---- Top itens por VALOR de estoque ----
    const vRows = arrayOf(
      new DynamicModel({
        codigo_item: '',
        descricao_item: '',
        nome_grupo: '',
        qtd: 0.0,
        valor: 0.0,
        real: 0.0,
      }),
    )
    $app
      .db()
      .newQuery(
        "SELECT codigo_item, MAX(COALESCE(descricao_item,'')) AS descricao_item, " +
          "       MAX(COALESCE(nome_grupo,'')) AS nome_grupo, " +
          '       SUM(COALESCE(quantidade_estoque,0)) AS qtd, ' +
          '       SUM(COALESCE(estoque_liquido,0)) AS real, ' +
          '       SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)) AS valor ' +
          'FROM estoque_sap ' +
          whereSql +
          ' GROUP BY codigo_item HAVING valor > 0 ORDER BY valor DESC LIMIT 20',
      )
      .bind(bind)
      .all(vRows)

    // ---- Alertas: estoque real negativo (por depósito, como o plano pede) ----
    const nRows = arrayOf(
      new DynamicModel({
        codigo_item: '',
        descricao_item: '',
        deposito: '',
        real: 0.0,
      }),
    )
    $app
      .db()
      .newQuery(
        "SELECT codigo_item, COALESCE(descricao_item,'') AS descricao_item, deposito, " +
          '       COALESCE(estoque_liquido,0) AS real ' +
          'FROM estoque_sap ' +
          (whereSql ? whereSql + ' AND ' : 'WHERE ') +
          'COALESCE(estoque_liquido,0) < 0 ORDER BY estoque_liquido ASC LIMIT 50',
      )
      .bind(bind)
      .all(nRows)

    return e.json(200, {
      kpis: {
        itensDistintos: k.itens ? Number(k.itens) : 0,
        emEstoque: num(k.em_estoque),
        transito: num(k.transito),
        aberto: num(k.aberto),
        real: num(k.real),
        valorEstoque: num(k.valor),
        itensNegativos: k.negativos ? Number(k.negativos) : 0,
        semUltimaVenda: k.sem_venda ? Number(k.sem_venda) : 0,
      },
      porDeposito: dRows.map((r) => ({
        deposito: String(r.deposito || ''),
        nome: NOMES_DEPOSITO[String(r.deposito || '')] || '',
        rotulo: NOMES_DEPOSITO[String(r.deposito || '')]
          ? r.deposito + ' · ' + NOMES_DEPOSITO[String(r.deposito || '')]
          : 'Depósito ' + r.deposito,
        itens: Number(r.itens || 0),
        em_estoque: num(r.em_estoque),
        transito: num(r.transito),
        aberto: num(r.aberto),
        real: num(r.real),
        valor: num(r.valor),
      })),
      valorPorGrupo: gRows.map((r) => ({
        nome_grupo: String(r.nome_grupo || ''),
        deposito: String(r.deposito || ''),
        valor: num(r.valor),
        qtd: num(r.qtd),
        itens: Number(r.itens || 0),
      })),
      topValor: vRows.map((r) => ({
        codigo_item: String(r.codigo_item || ''),
        descricao_item: String(r.descricao_item || ''),
        nome_grupo: String(r.nome_grupo || ''),
        qtd: num(r.qtd),
        real: num(r.real),
        valor: num(r.valor),
      })),
      negativos: nRows.map((r) => ({
        codigo_item: String(r.codigo_item || ''),
        descricao_item: String(r.descricao_item || ''),
        deposito: String(r.deposito || ''),
        nome: NOMES_DEPOSITO[String(r.deposito || '')] || '',
        real: num(r.real),
      })),
    })
  } catch (err) {
    console.error('estoque-real/dashboard:', err)
    return e.json(500, { error: 'Erro ao carregar o dashboard de estoque.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/vendas-mes
// Série mensal de vendas (sai de `vendas`, NÃO de ultima_venda — ver plano §8).
// Respeita os filtros de grupo/subgrupo para casar com o recorte da tela.
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/vendas-mes', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    return e.json(401, { error: 'Não autenticado' })
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}
    const meses = Math.min(36, Math.max(6, parseInt(body.meses || 12, 10) || 12))

    const where = []
    const bind = {}

    const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])

    const grupos = lista(filters.grupos)
    if (grupos.length > 0) {
      const nomes = []
      grupos.forEach((g, i) => {
        nomes.push('{:g' + i + '}')
        bind['g' + i] = g
      })
      where.push("UPPER(TRIM(COALESCE(grupo_item,''))) IN (" + nomes.join(',') + ')')
    }

    where.push('data_lancamento IS NOT NULL')
    where.push("data_lancamento != ''")
    where.push("UPPER(TRIM(COALESCE(codigo_item,''))) != 'SERVICOS'")

    const rows = arrayOf(new DynamicModel({ mes: '', total: 0.0 }))
    $app
      .db()
      .newQuery(
        'SELECT substr(data_lancamento, 1, 7) AS mes, ' +
          '       SUM(COALESCE(total_nf_novo,0)) AS total ' +
          'FROM vendas WHERE ' +
          where.join(' AND ') +
          ' GROUP BY substr(data_lancamento, 1, 7) ORDER BY mes DESC LIMIT {:lim}',
      )
      .bind(Object.assign({}, bind, { lim: meses }))
      .all(rows)

    // Vem do mais recente para o mais antigo (para o LIMIT pegar os últimos N
    // meses); devolve em ordem cronológica para o gráfico.
    const serie = rows
      .map((r) => ({ mes: String(r.mes || ''), total: num(r.total) }))
      .filter((x) => x.mes && x.mes.indexOf('-') > 0)
      .reverse()

    return e.json(200, { serie })
  } catch (err) {
    console.error('estoque-real/vendas-mes:', err)
    return e.json(500, { error: 'Erro ao carregar as vendas por mês.' })
  }
})
