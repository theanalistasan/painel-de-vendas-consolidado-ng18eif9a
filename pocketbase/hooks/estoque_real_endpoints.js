// Endpoints da área ESTOQUE REAL — visão de decisão para o time Comercial.
//
// REGRAS DE NEGÓCIO (Silvio, 2026-11-27) — a tela NÃO recalcula nada:
//  - `Em Estoque`          = estoque físico          -> estoque_sap.quantidade_estoque
//  - `Estoque em Trânsito` = coluna "Pedido"          -> estoque_sap.em_transito
//  - `Pedidos em Aberto`   = coluna "Confirmado"      -> estoque_sap.pedido_venda
//  - `Estoque Real`        = coluna "Estoque Real"    -> estoque_sap.estoque_liquido
//  A única agregação é o Total por item (soma dos depósitos visíveis) e as somas
//  de valor de estoque. Se a planilha traz -15, a tela mostra -15.
//
// DEPÓSITOS SÃO DINÂMICOS: a lista sai de `SELECT DISTINCT deposito`, nunca de
// uma lista fixa. Hoje 1 (Cotia) e 20 (Itajaí); outros aparecem na jornada.
//
// ⚠ ARMADILHA DO JSVM (Skip Cloud / PocketBase): `routerAdd` executa a callback
// em OUTRA VM. Constantes e funções declaradas no topo deste arquivo NÃO existem
// em tempo de requisição — usar qualquer uma delas gera ReferenceError e o
// deploy REJEITA o hook ("Hook scoping error"). Por isso TUDO está duplicado
// inline dentro de cada handler, via IIFE. Não "refatore" isso para o topo.

// ---------------------------------------------------------------------------
// GET /backend/v1/estoque-real/opcoes
// Depósitos (dinâmicos, com nome), grupos, subgrupos e marcas de tempo.
// ---------------------------------------------------------------------------
routerAdd('GET', '/backend/v1/estoque-real/opcoes', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    throw new ApiError(401, 'Não autenticado')
  }
  try {
    const R = (function () {
      const NOMES_DEPOSITO = {
        1: 'Vendas Cotia-SP',
        20: 'Vendas Itajaí-SC',
        2: 'Laboratório',
        3: 'Recompra',
        11: 'Fatura DT',
        12: 'Garantia Descarte',
        30: 'Depósito em Terceiros',
        100: 'Uso e Consumo',
        110: 'A-Baixar',
      }

      const depRows = arrayOf(new DynamicModel({ deposito: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT deposito FROM estoque_sap WHERE TRIM(COALESCE(deposito,'')) != '' ORDER BY CAST(deposito AS INTEGER), deposito",
        )
        .all(depRows)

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

      return {
        depositos: depRows
          .map((r) => String(r.deposito || '').trim())
          .filter(Boolean)
          .map((d) => ({
            codigo: d,
            nome: NOMES_DEPOSITO[d] || '',
            rotulo: NOMES_DEPOSITO[d] ? d + ' · ' + NOMES_DEPOSITO[d] : 'Depósito ' + d,
            nomeCadastrado: !!NOMES_DEPOSITO[d],
          })),
        grupos: gRows.map((r) => r.v),
        subgrupos: sRows.map((r) => r.v),
        ultimaCarga: cRows.length > 0 ? cRows[0].v : null,
        totalRegistros: tRows.length > 0 ? Number(tRows[0].v) : 0,
      }
    })()

    return e.json(200, R)
  } catch (err) {
    console.error('estoque-real/opcoes:', err)
    return e.json(500, { error: 'Erro ao carregar opções.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/matriz
// Uma linha por ITEM com os quatro indicadores abertos POR DEPÓSITO + Total.
// Body: { filters, pagina, porPagina, ordenarPor, direcao }
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/matriz', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    throw new ApiError(401, 'Não autenticado')
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}

    const R = (function () {
      const NOMES_DEPOSITO = {
        1: 'Vendas Cotia-SP',
        20: 'Vendas Itajaí-SC',
        2: 'Laboratório',
        3: 'Recompra',
        11: 'Fatura DT',
        12: 'Garantia Descarte',
        30: 'Depósito em Terceiros',
        100: 'Uso e Consumo',
        110: 'A-Baixar',
      }
      const num = (v) => {
        const n = Number(v)
        return isFinite(n) ? n : 0
      }

      // ---- depósitos presentes (dinâmico) ----
      const depRows = arrayOf(new DynamicModel({ deposito: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT deposito FROM estoque_sap WHERE TRIM(COALESCE(deposito,'')) != '' ORDER BY CAST(deposito AS INTEGER), deposito",
        )
        .all(depRows)
      const depositos = depRows.map((r) => String(r.deposito || '').trim()).filter(Boolean)

      // ---- WHERE dos filtros ----
      const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])
      const where = []
      const bind = {}

      const filDep = lista(filters.depositos)
      if (filDep.length > 0 && filDep.length < depositos.length) {
        const nomes = []
        filDep.forEach((d, i) => {
          nomes.push('{:dep' + i + '}')
          bind['dep' + i] = d
        })
        where.push('deposito IN (' + nomes.join(',') + ')')
      }

      const grupos = lista(filters.grupos)
      if (grupos.length > 0) {
        const nomes = []
        grupos.forEach((g, i) => {
          nomes.push('{:grp' + i + '}')
          bind['grp' + i] = g
        })
        where.push('nome_grupo IN (' + nomes.join(',') + ')')
      }

      const subgrupos = lista(filters.subgrupos)
      if (subgrupos.length > 0) {
        const nomes = []
        subgrupos.forEach((s, i) => {
          nomes.push('{:sub' + i + '}')
          bind['sub' + i] = s
        })
        where.push('nome_subgrupo IN (' + nomes.join(',') + ')')
      }

      const busca = String(filters.busca || '').trim()
      if (busca) {
        where.push(
          "(UPPER(codigo_item) LIKE {:busca} OR UPPER(COALESCE(descricao_item,'')) LIKE {:busca} OR UPPER(COALESCE(item_code,'')) LIKE {:busca})",
        )
        bind.busca = '%' + busca.toUpperCase() + '%'
      }

      const whereSql = where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''

      // ---- Filtro de SITUAÇÃO (escolha ÚNICA: Todos | físico | trânsito | pedidos) ----
      // Tem de ser aplicado no nível do ITEM (HAVING sobre o total), nunca na
      // linha do depósito: um item pode ter físico em Cotia e trânsito em
      // Itajaí, e filtrar linha a linha zeraria o outro indicador no Total.
      // Vazio = Todos (sem filtro).
      const situacao = String(filters.situacao || '').trim()
      let havingSql = ''
      if (situacao === 'estoque') {
        havingSql = ' HAVING SUM(COALESCE(quantidade_estoque,0)) > 0'
      } else if (situacao === 'transito') {
        havingSql = ' HAVING SUM(COALESCE(em_transito,0)) > 0'
      } else if (situacao === 'aberto') {
        havingSql = ' HAVING SUM(COALESCE(pedido_venda,0)) > 0'
      }

      // ---- paginação e ordenação ----
      const pagina = Math.max(1, parseInt(body.pagina || 1, 10) || 1)
      const porPagina = Math.min(500, Math.max(10, parseInt(body.porPagina || 50, 10) || 50))
      const ordenaveis = [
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
        ordenaveis.indexOf(String(body.ordenarPor || '')) >= 0
          ? String(body.ordenarPor)
          : 'total_valor'
      const direcao = String(body.direcao || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC'

      // Subquery: 1 linha por item, com Total = soma dos depósitos VISÍVEIS.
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
        // ⚠ custo POR LINHA (depósito), nunca MAX(custo_item): o AvgPrice do
        // depósito 20 (Itajaí) é maior que o do 1 (Cotia) e, com MAX, o
        // equipamento que só tem estoque em Cotia era valorizado pelo custo de
        // Itajaí — 9 itens, R$ 68.442,45 a mais (01/12/2026). É a MESMA conta do
        // KPI `valorEstoque` e do `valor-imobilizado`: SUM(qtd × custo) linha a linha.
        '         SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)) AS total_valor, ' +
        '         COUNT(*) AS linhas_deposito ' +
        '  FROM estoque_sap ' +
        whereSql +
        '  GROUP BY codigo_item ' +
        havingSql +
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

      // Campos que recebem SUM/float precisam começar como STRING (ver armadilha
      // do Goja no bloco de KPIs do dashboard): `0.0` seria int64 e o Scan falha.
      const itemRows = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          nome_grupo: '',
          nome_subgrupo: '',
          custo_item: '',
          ultima_venda: '',
          total_em_estoque: '',
          total_transito: '',
          total_aberto: '',
          total_real: '',
          total_valor: '',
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
            ', codigo_item ASC LIMIT {:lim} OFFSET {:off}',
        )
        .bind(Object.assign({}, bind, { lim: porPagina, off: (paginaSegura - 1) * porPagina }))
        .all(itemRows)

      // Detalhe por depósito SÓ dos itens da página: é o que monta as colunas
      // dinâmicas sem trazer a base inteira.
      const codigos = itemRows.map((r) => String(r.codigo_item || ''))
      const porItem = {}
      codigos.forEach((c) => {
        porItem[c] = {}
      })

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
            em_estoque: '',
            transito: '',
            aberto: '',
            real: '',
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
          // Chave AUSENTE = item sem linha naquele depósito -> tela mostra "—".
          por_deposito: porItem[c] || {},
        }
      })

      const totRows = arrayOf(
        new DynamicModel({
          em_estoque: '',
          transito: '',
          aberto: '',
          real: '',
          valor: '',
        }),
      )
      $app
        .db()
        .newQuery(
          // ⚠ SUM sobre conjunto vazio devolve NULL, e NULL não converte para o
          // campo texto do DynamicModel ("converting NULL to string is
          // unsupported"): a rota inteira caía com 500 quando o recorte não
          // devolvia nenhum item. COALESCE garante 0.
          'SELECT COALESCE(SUM(total_em_estoque),0) AS em_estoque, ' +
            '       COALESCE(SUM(total_transito),0) AS transito, ' +
            '       COALESCE(SUM(total_aberto),0) AS aberto, ' +
            '       COALESCE(SUM(total_real),0) AS real, ' +
            '       COALESCE(SUM(total_valor),0) AS valor ' +
            sqlBase,
        )
        .bind(bind)
        .all(totRows)
      const t = totRows.length > 0 ? totRows[0] : {}

      return {
        depositos: depositos.map((d) => ({
          codigo: d,
          nome: NOMES_DEPOSITO[d] || '',
          rotulo: NOMES_DEPOSITO[d] ? d + ' · ' + NOMES_DEPOSITO[d] : 'Depósito ' + d,
          nomeCadastrado: !!NOMES_DEPOSITO[d],
        })),
        itens: itens,
        pagina: paginaSegura,
        porPagina: porPagina,
        totalItens: totalItens,
        totalPaginas: totalPaginas,
        totais: {
          em_estoque: num(t.em_estoque),
          transito: num(t.transito),
          aberto: num(t.aberto),
          real: num(t.real),
          valor: num(t.valor),
        },
      }
    })()

    return e.json(200, R)
  } catch (err) {
    console.error('estoque-real/matriz:', err)
    return e.json(500, { error: 'Erro ao carregar a matriz de estoque.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/arvore
// DADO PLANO (item × depósito) para o modo RELATÓRIO.
//
// Por que não agregar aqui: a hierarquia da árvore é REORDENÁVEL na tela
// (Depósito › Categoria › Grupo, em qualquer ordem). Um `GROUP BY` de nível
// cravaria a ordem no SQL e obrigaria três consultas — ou SQL dinâmico — a cada
// troca de nível. Então esta rota devolve as folhas cruas e o cliente monta a
// árvore, os subtotais, o filtro de saldo e a busca em memória.
//
// A única agregação do lado do servidor é o RESUMO (totais do recorte), que
// responde ao mesmo recorte das folhas e serve de conferência para o TOTAL da
// tela: se divergirem, é bug de montagem da árvore, não de dado.
//
// Regras herdadas e invioláveis:
//  - `saldo` = coluna "Estoque Real" da planilha (estoque_liquido). Nunca
//    calculado, nunca EE + Pedido − Confirmado.
//  - `sem_saldo` marca a linha cujo estoque_liquido é NULL (coluna ausente no
//    arquivo). O cliente mostra "—" e não soma no filtro de saldo: NULL não é 0.
//  - Depósitos vêm de SELECT DISTINCT: nenhum 1/20 fixo aqui.
// Body: { filters } -> { depositos, linhas, totalLinhas, totalItens, totais, truncado }
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/arvore', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    throw new ApiError(401, 'Não autenticado')
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}

    const R = (function () {
      const NOMES_DEPOSITO = {
        1: 'Vendas Cotia-SP',
        20: 'Vendas Itajaí-SC',
        2: 'Laboratório',
        3: 'Recompra',
        11: 'Fatura DT',
        12: 'Garantia Descarte',
        30: 'Depósito em Terceiros',
        100: 'Uso e Consumo',
        110: 'A-Baixar',
      }
      const num = (v) => {
        const n = Number(v)
        return isFinite(n) ? n : 0
      }
      const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])

      // ---- depósitos presentes (dinâmico) ----
      const depRows = arrayOf(new DynamicModel({ deposito: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT deposito FROM estoque_sap WHERE TRIM(COALESCE(deposito,'')) != '' ORDER BY CAST(deposito AS INTEGER), deposito",
        )
        .all(depRows)
      const depositos = depRows.map((r) => String(r.deposito || '').trim()).filter(Boolean)

      // ---- WHERE dos filtros globais (mesma semântica da matriz) ----
      const where = []
      const bind = {}

      const filDep = lista(filters.depositos)
      if (filDep.length > 0 && filDep.length < depositos.length) {
        const nomes = []
        filDep.forEach((d, i) => {
          nomes.push('{:dep' + i + '}')
          bind['dep' + i] = d
        })
        where.push('deposito IN (' + nomes.join(',') + ')')
      }

      const grupos = lista(filters.grupos)
      if (grupos.length > 0) {
        const nomes = []
        grupos.forEach((g, i) => {
          nomes.push('{:grp' + i + '}')
          bind['grp' + i] = g
        })
        where.push('nome_grupo IN (' + nomes.join(',') + ')')
      }

      const subgrupos = lista(filters.subgrupos)
      if (subgrupos.length > 0) {
        const nomes = []
        subgrupos.forEach((s, i) => {
          nomes.push('{:sub' + i + '}')
          bind['sub' + i] = s
        })
        where.push('nome_subgrupo IN (' + nomes.join(',') + ')')
      }

      const busca = String(filters.busca || '').trim()
      if (busca) {
        where.push(
          "(UPPER(codigo_item) LIKE {:busca} OR UPPER(COALESCE(descricao_item,'')) LIKE {:busca} OR UPPER(COALESCE(item_code,'')) LIKE {:busca})",
        )
        bind.busca = '%' + busca.toUpperCase() + '%'
      }

      const whereBase = where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''

      // ---- Situação do item (escolha única) ----
      // Mesma regra da matriz: o critério é do ITEM, somando os depósitos
      // visíveis — um item com físico em Cotia e trânsito em Itajaí não pode
      // ser cortado por causa da linha de um depósito só.
      const situacao = String(filters.situacao || '').trim()
      let colSituacao = ''
      if (situacao === 'estoque') colSituacao = 'quantidade_estoque'
      else if (situacao === 'transito') colSituacao = 'em_transito'
      else if (situacao === 'aberto') colSituacao = 'pedido_venda'

      let whereFinal = whereBase
      if (colSituacao) {
        whereFinal =
          (where.length > 0 ? whereBase + ' AND ' : 'WHERE ') +
          'codigo_item IN (SELECT codigo_item FROM estoque_sap ' +
          whereBase +
          ' GROUP BY codigo_item HAVING SUM(COALESCE(' +
          colSituacao +
          ',0)) > 0)'
      }

      // ---- folhas: uma linha por item × depósito, SEM group by de nível ----
      const LIMITE = 60000

      // `sem_saldo` existe porque DynamicModel não aceita NULL vindo do SQL
      // ("converting NULL to string is unsupported"): o indicador viaja ao lado
      // do valor já coalescido, e é ele que faz a tela mostrar "—".
      const rows = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          nome_grupo: '',
          nome_subgrupo: '',
          deposito: '',
          em_estoque: '',
          transito: '',
          aberto: '',
          saldo: '',
          sem_saldo: 0,
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT codigo_item, ' +
            "       COALESCE(descricao_item,'') AS descricao_item, " +
            "       COALESCE(nome_grupo,'') AS nome_grupo, " +
            "       COALESCE(nome_subgrupo,'') AS nome_subgrupo, " +
            "       COALESCE(deposito,'') AS deposito, " +
            '       COALESCE(quantidade_estoque,0) AS em_estoque, ' +
            '       COALESCE(em_transito,0) AS transito, ' +
            '       COALESCE(pedido_venda,0) AS aberto, ' +
            '       COALESCE(estoque_liquido,0) AS saldo, ' +
            '       CASE WHEN estoque_liquido IS NULL THEN 1 ELSE 0 END AS sem_saldo ' +
            'FROM estoque_sap ' +
            whereFinal +
            ' ORDER BY codigo_item ASC, CAST(deposito AS INTEGER), deposito ASC LIMIT {:lim}',
        )
        .bind(Object.assign({}, bind, { lim: LIMITE }))
        .all(rows)

      const linhas = []
      const itens = {}
      const totais = { em_estoque: 0, transito: 0, aberto: 0, saldo: 0, sem_saldo: 0 }

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        const semSaldo = num(r.sem_saldo) === 1
        const linha = {
          codigo_item: String(r.codigo_item || ''),
          descricao_item: String(r.descricao_item || ''),
          nome_grupo: String(r.nome_grupo || ''),
          nome_subgrupo: String(r.nome_subgrupo || ''),
          deposito: String(r.deposito || ''),
          em_estoque: num(r.em_estoque),
          transito: num(r.transito),
          aberto: num(r.aberto),
          saldo: num(r.saldo),
          sem_saldo: semSaldo,
        }
        linhas.push(linha)

        itens[linha.codigo_item] = true
        totais.em_estoque += linha.em_estoque
        totais.transito += linha.transito
        totais.aberto += linha.aberto
        // NULL não entra em soma nenhuma: fica contado em `sem_saldo`, para a
        // tela poder avisar "N linhas sem saldo" em vez de fingir que é zero.
        if (semSaldo) totais.sem_saldo += 1
        else totais.saldo += linha.saldo
      }

      const totalLinhas = linhas.length
      const totalItens = Object.keys(itens).length
      const truncado = totalLinhas >= LIMITE

      const cargaRows = arrayOf(new DynamicModel({ v: '' }))
      $app.db().newQuery('SELECT MAX(data_carga) AS v FROM estoque_sap').all(cargaRows)

      return {
        depositos: depositos.map((d) => ({
          codigo: d,
          nome: NOMES_DEPOSITO[d] || '',
          rotulo: NOMES_DEPOSITO[d] ? d + ' · ' + NOMES_DEPOSITO[d] : 'Depósito ' + d,
          nomeCadastrado: !!NOMES_DEPOSITO[d],
        })),
        linhas: linhas,
        totalLinhas: totalLinhas,
        totalItens: totalItens,
        totais: totais,
        truncado: truncado,
        ultimaCarga: cargaRows.length > 0 ? cargaRows[0].v : null,
      }
    })()

    return e.json(200, R)
  } catch (err) {
    console.error('estoque-real/arvore:', err)
    return e.json(500, { error: 'Erro ao carregar o relatório de estoque.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/dashboard
// KPIs, comparativo por depósito, valor por grupo, top valor e alertas.
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/dashboard', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    throw new ApiError(401, 'Não autenticado')
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}

    const R = (function () {
      const NOMES_DEPOSITO = {
        1: 'Vendas Cotia-SP',
        20: 'Vendas Itajaí-SC',
        2: 'Laboratório',
        3: 'Recompra',
        11: 'Fatura DT',
        12: 'Garantia Descarte',
        30: 'Depósito em Terceiros',
        100: 'Uso e Consumo',
        110: 'A-Baixar',
      }
      const num = (v) => {
        const n = Number(v)
        return isFinite(n) ? n : 0
      }
      const nomeDep = (d) => NOMES_DEPOSITO[d] || ''
      const rotuloDep = (d) => (NOMES_DEPOSITO[d] ? d + ' · ' + NOMES_DEPOSITO[d] : 'Depósito ' + d)

      const depRows = arrayOf(new DynamicModel({ deposito: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT deposito FROM estoque_sap WHERE TRIM(COALESCE(deposito,'')) != '' ORDER BY CAST(deposito AS INTEGER), deposito",
        )
        .all(depRows)
      const depositos = depRows.map((r) => String(r.deposito || '').trim()).filter(Boolean)

      const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])
      const where = []
      const bind = {}

      const filDep = lista(filters.depositos)
      if (filDep.length > 0 && filDep.length < depositos.length) {
        const nomes = []
        filDep.forEach((d, i) => {
          nomes.push('{:dep' + i + '}')
          bind['dep' + i] = d
        })
        where.push('deposito IN (' + nomes.join(',') + ')')
      }
      const grupos = lista(filters.grupos)
      if (grupos.length > 0) {
        const nomes = []
        grupos.forEach((g, i) => {
          nomes.push('{:grp' + i + '}')
          bind['grp' + i] = g
        })
        where.push('nome_grupo IN (' + nomes.join(',') + ')')
      }
      const subgrupos = lista(filters.subgrupos)
      if (subgrupos.length > 0) {
        const nomes = []
        subgrupos.forEach((s, i) => {
          nomes.push('{:sub' + i + '}')
          bind['sub' + i] = s
        })
        where.push('nome_subgrupo IN (' + nomes.join(',') + ')')
      }
      const busca = String(filters.busca || '').trim()
      if (busca) {
        where.push(
          "(UPPER(codigo_item) LIKE {:busca} OR UPPER(COALESCE(descricao_item,'')) LIKE {:busca})",
        )
        bind.busca = '%' + busca.toUpperCase() + '%'
      }
      const whereSql = where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''

      // ---- Filtro de SITUAÇÃO (escolha ÚNICA: Todos | físico | trânsito | pedidos) ----
      // Aplicado no nível do ITEM, não da linha do depósito: um item pode ter
      // físico em Cotia e trânsito em Itajaí, e filtrar linha a linha zeraria
      // o outro indicador no total. `fonte` é a subconsulta que usamos em TODAS
      // as agregações deste endpoint (KPIs, por depósito, por grupo, top,
      // negativos), para que todas respeitem exatamente o mesmo recorte.
      const situacao = String(filters.situacao || '').trim()
      let condSituacao = ''
      if (situacao === 'estoque') {
        condSituacao = 'SUM(COALESCE(quantidade_estoque,0)) > 0'
      } else if (situacao === 'transito') {
        condSituacao = 'SUM(COALESCE(em_transito,0)) > 0'
      } else if (situacao === 'aberto') {
        condSituacao = 'SUM(COALESCE(pedido_venda,0)) > 0'
      }

      let fonte = 'estoque_sap '
      if (condSituacao) {
        // Subconsulta: devolve as LINHAS (item × depósito) apenas dos itens
        // que passam no critério, preservando os valores por depósito.
        fonte =
          '(SELECT * FROM estoque_sap WHERE codigo_item IN ( ' +
          '  SELECT codigo_item FROM estoque_sap ' +
          whereSql +
          '  GROUP BY codigo_item HAVING ' +
          condSituacao +
          ' )) '
      }

      // ⚠ ARMADILHA DO GOJA: em DynamicModel, campo numérico inicializado com
      // inteiro (`0`) vira int64 no Go e o Scan falha com "converting
      // driver.Value type float64 to a int64". Todo campo que recebe SUM/float
      // DEVE ser inicializado com STRING vazia e convertido com Number() depois.
      // Campos que recebem COUNT podem ficar como número inteiro.
      // ---- KPIs ----
      const kRows = arrayOf(
        new DynamicModel({
          itens: 0,
          em_estoque: '',
          transito: '',
          aberto: '',
          real: '',
          valor: '',
          negativos: 0,
          sem_venda: 0,
        }),
      )
      $app
        .db()
        .newQuery(
          // Sem GROUP BY, SUM sobre conjunto vazio devolve NULL — e NULL não
          // converte para texto no DynamicModel (500 na rota). COALESCE em todos.
          'SELECT COUNT(DISTINCT codigo_item) AS itens, ' +
            '       COALESCE(SUM(COALESCE(quantidade_estoque,0)),0) AS em_estoque, ' +
            '       COALESCE(SUM(COALESCE(em_transito,0)),0) AS transito, ' +
            '       COALESCE(SUM(COALESCE(pedido_venda,0)),0) AS aberto, ' +
            '       COALESCE(SUM(COALESCE(estoque_liquido,0)),0) AS real, ' +
            '       COALESCE(SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)),0) AS valor, ' +
            '       COALESCE(SUM(CASE WHEN COALESCE(estoque_liquido,0) < 0 THEN 1 ELSE 0 END),0) AS negativos, ' +
            '       COALESCE(SUM(CASE WHEN ultima_venda IS NULL THEN 1 ELSE 0 END),0) AS sem_venda ' +
            'FROM ' +
            fonte +
            whereSql,
        )
        .bind(bind)
        .all(kRows)
      const k = kRows.length > 0 ? kRows[0] : {}

      // ---- por depósito ----
      const dRows = arrayOf(
        new DynamicModel({
          deposito: '',
          em_estoque: '',
          transito: '',
          aberto: '',
          real: '',
          valor: '',
          itens: 0,
        }),
      )
      $app
        .db()
        .newQuery(
          // Já há GROUP BY: as linhas devolvidas nunca são vazias por grupo,
          // mas o COALESCE continua para não depender disso.
          'SELECT deposito, COUNT(*) AS itens, ' +
            '       COALESCE(SUM(COALESCE(quantidade_estoque,0)),0) AS em_estoque, ' +
            '       COALESCE(SUM(COALESCE(em_transito,0)),0) AS transito, ' +
            '       COALESCE(SUM(COALESCE(pedido_venda,0)),0) AS aberto, ' +
            '       COALESCE(SUM(COALESCE(estoque_liquido,0)),0) AS real, ' +
            '       COALESCE(SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)),0) AS valor ' +
            'FROM ' +
            fonte +
            whereSql +
            ' GROUP BY deposito ORDER BY CAST(deposito AS INTEGER), deposito',
        )
        .bind(bind)
        .all(dRows)

      // ---- valor por grupo ----
      const gRows = arrayOf(
        new DynamicModel({
          nome_grupo: '',
          deposito: '',
          valor: '',
          qtd: '',
          itens: 0,
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(NULLIF(nome_grupo,''),'Sem grupo') AS nome_grupo, deposito, " +
            '       SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)) AS valor, ' +
            '       SUM(COALESCE(quantidade_estoque,0)) AS qtd, COUNT(*) AS itens ' +
            'FROM ' +
            fonte +
            whereSql +
            ' GROUP BY nome_grupo, deposito ORDER BY nome_grupo, deposito',
        )
        .bind(bind)
        .all(gRows)

      // ---- top valor ----
      const vRows = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          nome_grupo: '',
          qtd: '',
          real: '',
          valor: '',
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
            'FROM ' +
            fonte +
            whereSql +
            ' GROUP BY codigo_item HAVING valor > 0 ORDER BY valor DESC LIMIT 20',
        )
        .bind(bind)
        .all(vRows)

      // ---- negativos (por depósito) ----
      const nRows = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          deposito: '',
          real: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT codigo_item, COALESCE(descricao_item,'') AS descricao_item, deposito, " +
            '       COALESCE(estoque_liquido,0) AS real ' +
            'FROM ' +
            fonte +
            (whereSql ? whereSql + ' AND ' : 'WHERE ') +
            'COALESCE(estoque_liquido,0) < 0 ORDER BY estoque_liquido ASC LIMIT 50',
        )
        .bind(bind)
        .all(nRows)

      return {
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
        porDeposito: dRows.map((r) => {
          const dc = String(r.deposito || '')
          return {
            deposito: dc,
            nome: nomeDep(dc),
            rotulo: rotuloDep(dc),
            itens: Number(r.itens || 0),
            em_estoque: num(r.em_estoque),
            transito: num(r.transito),
            aberto: num(r.aberto),
            real: num(r.real),
            valor: num(r.valor),
          }
        }),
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
        negativos: nRows.map((r) => {
          const dc = String(r.deposito || '')
          return {
            codigo_item: String(r.codigo_item || ''),
            descricao_item: String(r.descricao_item || ''),
            deposito: dc,
            nome: nomeDep(dc),
            real: num(r.real),
          }
        }),
      }
    })()

    return e.json(200, R)
  } catch (err) {
    console.error('estoque-real/dashboard:', err)
    return e.json(500, { error: 'Erro ao carregar o dashboard de estoque.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/valor-imobilizado
// Relatório "Maior valor imobilizado (custo × quantidade)" — lista COMPLETA
// (não só o top 20 do dashboard), para permitir exportação integral.
// A ordenação é feita no cliente; aqui devolvemos já agregado por item.
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/valor-imobilizado', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    throw new ApiError(401, 'Não autenticado')
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}

    const R = (function () {
      const num = (v) => {
        const n = Number(v)
        return isFinite(n) ? n : 0
      }

      const depRows = arrayOf(new DynamicModel({ deposito: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT deposito FROM estoque_sap WHERE TRIM(COALESCE(deposito,'')) != '' ORDER BY CAST(deposito AS INTEGER), deposito",
        )
        .all(depRows)
      const depositos = depRows.map((r) => String(r.deposito || '').trim()).filter(Boolean)

      const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])
      const where = []
      const bind = {}

      const filDep = lista(filters.depositos)
      if (filDep.length > 0 && filDep.length < depositos.length) {
        const nomes = []
        filDep.forEach((d, i) => {
          nomes.push('{:dep' + i + '}')
          bind['dep' + i] = d
        })
        where.push('deposito IN (' + nomes.join(',') + ')')
      }
      const grupos = lista(filters.grupos)
      if (grupos.length > 0) {
        const nomes = []
        grupos.forEach((g, i) => {
          nomes.push('{:grp' + i + '}')
          bind['grp' + i] = g
        })
        where.push('nome_grupo IN (' + nomes.join(',') + ')')
      }
      const subgrupos = lista(filters.subgrupos)
      if (subgrupos.length > 0) {
        const nomes = []
        subgrupos.forEach((s, i) => {
          nomes.push('{:sub' + i + '}')
          bind['sub' + i] = s
        })
        where.push('nome_subgrupo IN (' + nomes.join(',') + ')')
      }
      const busca = String(filters.busca || '').trim()
      if (busca) {
        where.push(
          "(UPPER(codigo_item) LIKE {:busca} OR UPPER(COALESCE(descricao_item,'')) LIKE {:busca})",
        )
        bind.busca = '%' + busca.toUpperCase() + '%'
      }
      const whereSql = where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''

      // Situação: escolha única, aplicada por ITEM (ver comentário no dashboard).
      const situacao = String(filters.situacao || '').trim()
      let condSituacao = ''
      if (situacao === 'estoque') {
        condSituacao = 'SUM(COALESCE(quantidade_estoque,0)) > 0'
      } else if (situacao === 'transito') {
        condSituacao = 'SUM(COALESCE(em_transito,0)) > 0'
      } else if (situacao === 'aberto') {
        condSituacao = 'SUM(COALESCE(pedido_venda,0)) > 0'
      }

      let fonte = 'estoque_sap '
      if (condSituacao) {
        fonte =
          '(SELECT * FROM estoque_sap WHERE codigo_item IN ( ' +
          '  SELECT codigo_item FROM estoque_sap ' +
          whereSql +
          '  GROUP BY codigo_item HAVING ' +
          condSituacao +
          ' )) '
      }

      const rows = arrayOf(
        new DynamicModel({
          codigo_item: '',
          descricao_item: '',
          nome_grupo: '',
          nome_subgrupo: '',
          custo_item: '',
          deposito: '',
          qtd: '',
          transito: '',
          aberto: '',
          real: '',
          valor: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT codigo_item, deposito, ' +
            "       MAX(COALESCE(descricao_item,'')) AS descricao_item, " +
            "       MAX(COALESCE(nome_grupo,'')) AS nome_grupo, " +
            "       MAX(COALESCE(nome_subgrupo,'')) AS nome_subgrupo, " +
            '       MAX(COALESCE(custo_item,0)) AS custo_item, ' +
            '       SUM(COALESCE(quantidade_estoque,0)) AS qtd, ' +
            '       SUM(COALESCE(em_transito,0)) AS transito, ' +
            '       SUM(COALESCE(pedido_venda,0)) AS aberto, ' +
            '       SUM(COALESCE(estoque_liquido,0)) AS real, ' +
            '       SUM(COALESCE(quantidade_estoque,0) * COALESCE(custo_item,0)) AS valor ' +
            'FROM ' +
            fonte +
            whereSql +
            ' GROUP BY codigo_item, deposito ORDER BY valor DESC, codigo_item ASC',
        )
        .bind(bind)
        .all(rows)

      // Agrupa item × depósito em UM item com os valores totais (soma dos
      // depósitos) e o detalhe por depósito. A agregação por item continua
      // sendo a mesma de antes; o que muda é que agora carregamos junto a
      // quebra por depósito, para a árvore poder abrir Depósito como nível.
      // `deposito` vazio (item sem linha em depósito nenhum) não entra na
      // quebra: fica só no total.
      const porItem = {}
      const ordemItens = []
      rows.forEach((r) => {
        const cod = String(r.codigo_item || '')
        let it = porItem[cod]
        if (!it) {
          it = {
            codigo_item: cod,
            descricao_item: String(r.descricao_item || ''),
            nome_grupo: String(r.nome_grupo || ''),
            nome_subgrupo: String(r.nome_subgrupo || ''),
            custo_item: num(r.custo_item),
            qtd: 0,
            transito: 0,
            aberto: 0,
            real: 0,
            valor: 0,
            por_deposito: [],
          }
          porItem[cod] = it
          ordemItens.push(cod)
        }
        it.qtd += num(r.qtd)
        it.transito += num(r.transito)
        it.aberto += num(r.aberto)
        it.real += num(r.real)
        it.valor += num(r.valor)
        const dep = String(r.deposito || '').trim()
        if (dep) {
          it.por_deposito.push({
            deposito: dep,
            qtd: num(r.qtd),
            transito: num(r.transito),
            aberto: num(r.aberto),
            real: num(r.real),
            valor: num(r.valor),
          })
        }
      })

      const itens = ordemItens.map((cod) => porItem[cod])
      itens.sort((a, b) => b.valor - a.valor || a.codigo_item.localeCompare(b.codigo_item))

      // Totais do recorte inteiro (para o rodapé e o total do CSV).
      let totQtd = 0
      let totValor = 0
      itens.forEach((x) => {
        totQtd += x.qtd
        totValor += x.valor
      })

      // O que sai daqui pesa: 2.793 itens × 10 campos ≈ 550 KB de JSON, o que
      // atrasa o primeiro render e já derrubou a conexão por "broken pipe".
      // Com `limite` o servidor devolve só os N maiores por valor; sem ele,
      // a lista inteira (usada na exportação).
      // ⚠ Este bloco TEM de ficar depois de `const itens` — antes dela o
      // acesso à variável dispara "Cannot access a variable before
      // initialization" (TDZ) e a rota cai com 500.
      const limite = Math.max(0, parseInt(body.limite || 0, 10) || 0)
      let itensSaida = itens
      if (limite > 0 && limite < itens.length) {
        itensSaida = itens.slice(0, limite)
      }

      return {
        itens: itensSaida,
        totalItens: itens.length,
        // Verdadeiro quando a lista veio cortada pelo `limite`: o cliente usa
        // isso para saber que precisa pedir o completo antes de exportar.
        truncado: itensSaida.length < itens.length,
        totais: { qtd: totQtd, valor: totValor },
      }
    })()

    return e.json(200, R)
  } catch (err) {
    console.error('estoque-real/valor-imobilizado:', err)
    return e.json(500, { error: 'Erro ao carregar o valor imobilizado.' })
  }
})

// ---------------------------------------------------------------------------
// POST /backend/v1/estoque-real/vendas-mes
// Série mensal de vendas — sai de `vendas`, NÃO de `ultima_venda` (que é a data
// da última venda DO ITEM, não uma série). Ver plano §8.
// ---------------------------------------------------------------------------
routerAdd('POST', '/backend/v1/estoque-real/vendas-mes', (e) => {
  if (!e.hasSuperuserAuth() && !e.auth) {
    throw new ApiError(401, 'Não autenticado')
  }
  try {
    const body = e.requestInfo().body || {}
    const filters = body.filters || {}

    const R = (function () {
      const num = (v) => {
        const n = Number(v)
        return isFinite(n) ? n : 0
      }
      const meses = Math.min(36, Math.max(6, parseInt(body.meses || 12, 10) || 12))

      const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [])
      const where = []
      const bind = {}

      // ⚠ PERFORMANCE: sem um corte por data, `vendas` (142 mil linhas, 2019+)
      // é varrida INTEIRA só para descartar tudo menos os últimos meses — e com
      // GROUP BY em substr() a consulta levava ~14s, segurando o lock do SQLite
      // e travando o resto do app. O corte abaixo usa o índice
      // `idx_vendas_data_lancamento` e a consulta caiu para ~0,2s.
      // Margem de 2 meses a mais no corte (o gráfico mostra os N mais recentes,
      // então buscar N+2 é folga suficiente, inclusive em virada de ano).
      const corte = new Date()
      corte.setUTCMonth(corte.getUTCMonth() - (meses + 2))
      const corteIso = corte.toISOString().slice(0, 10)
      where.unshift('data_lancamento >= {:corte}')
      bind.corte = corteIso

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

      const rows = arrayOf(new DynamicModel({ mes: '', total: '' }))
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

      // A consulta pega os N meses mais recentes (ORDER DESC + LIMIT); o gráfico
      // precisa da ordem cronológica, então inverte.
      return {
        serie: rows
          .map((r) => ({ mes: String(r.mes || ''), total: num(r.total) }))
          .filter((x) => x.mes && x.mes.indexOf('-') > 0)
          .reverse(),
      }
    })()

    return e.json(200, R)
  } catch (err) {
    console.error('estoque-real/vendas-mes:', err)
    return e.json(500, { error: 'Erro ao carregar as vendas por mês.' })
  }
})
