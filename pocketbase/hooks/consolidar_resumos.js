// Endpoint: POST /backend/v1/vendas/reconstruir-resumos
//
// Reconstroi as tres tabelas de resumo pre-calculado a partir de `vendas`.
//
// 0.0.561 — SCHEMA CORRIGIDO. A restauracao anterior recriou este endpoint com
// colunas que nao existem (`data_carga` em resumo_vendas_mensal, `estado` em
// resumo_clientes_ativos) e os INSERTs falhavam DEPOIS do DELETE, deixando o
// dashboard em zero. O schema real (migration 1742600002, fonte unica):
//   resumo_vendas_mensal    -> ano_mes, ano, mes, tem_netsales, grupo_item,
//                              estado, nome_vendedor, vendedor_cliente,
//                              codigo_cliente, nome_cliente, tipo_documento,
//                              utilizacao, total_linha, valor_liquido,
//                              quantidade, total_devolucao, qtd_documentos,
//                              qtd_itens, created, updated
//   resumo_clientes_ativos  -> ano_mes, ano, mes, tem_netsales,
//                              grupo_categoria, codigo_cliente, created, updated
//   resumo_vendas_uf_regiao -> ano, mes, ano_mes, uf, regiao, tem_netsales,
//                              total_linha, qtd_documentos, qtd_itens,
//                              created, updated
//
// steps: 'all' (padrao) | 'setup' | 'vendas_mensal_init' | 'vendas_mensal_ano'
//        (body.ano) | 'clientes_ativos' | 'vendas_uf_regiao' | 'list_anos'
routerAdd('POST', '/backend/v1/vendas/reconstruir-resumos', (e) => {
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      throw new ApiError(401, 'Autenticação obrigatória.')
    }
    return null
  }
  const requireRoleRoute = (e, role) => {
    requireAuthRoute(e)
    const userRole = String(e.auth.get('role') || '')
    if (role === 'admin') {
      if (userRole !== 'admin' && userRole !== 'servico') {
        throw new ApiError(403, 'Somente administradores podem executar esta operação.')
      }
    }
    return null
  }
  requireRoleRoute(e, 'admin')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }
  const step = String(body.step || 'all')
  const startTime = Date.now()
  const nowIso = new Date().toISOString()
  let stage = 'iniciar'

  const GRUPO_CAT =
    "(CASE WHEN UPPER(TRIM(grupo_item)) = 'EQUIPAMENTOS' THEN 'EQUIPAMENTOS' " +
    "WHEN UPPER(TRIM(grupo_item)) IN ('PEÇAS','PECAS','TINTAS','ACESSÓRIOS','ACESSORIOS') THEN 'INSUMOS' " +
    "ELSE 'OUTROS' END)"

  const ensureTables = () => {
    $app
      .db()
      .newQuery(
        `
        CREATE TABLE IF NOT EXISTS resumo_vendas_mensal (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ano_mes TEXT NOT NULL DEFAULT '',
          ano INTEGER NOT NULL DEFAULT 0,
          mes INTEGER NOT NULL DEFAULT 0,
          tem_netsales INTEGER NOT NULL DEFAULT 0,
          grupo_item TEXT NOT NULL DEFAULT '',
          estado TEXT NOT NULL DEFAULT '',
          nome_vendedor TEXT NOT NULL DEFAULT '',
          vendedor_cliente TEXT NOT NULL DEFAULT '',
          codigo_cliente TEXT NOT NULL DEFAULT '',
          nome_cliente TEXT NOT NULL DEFAULT '',
          tipo_documento TEXT NOT NULL DEFAULT '',
          utilizacao TEXT NOT NULL DEFAULT '',
          total_linha REAL NOT NULL DEFAULT 0.0,
          valor_liquido REAL NOT NULL DEFAULT 0.0,
          quantidade REAL NOT NULL DEFAULT 0.0,
          total_devolucao REAL NOT NULL DEFAULT 0.0,
          qtd_documentos INTEGER NOT NULL DEFAULT 0,
          qtd_itens INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL DEFAULT '',
          updated TEXT NOT NULL DEFAULT ''
        )`,
      )
      .execute()
    $app
      .db()
      .newQuery(
        `
        CREATE TABLE IF NOT EXISTS resumo_clientes_ativos (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ano_mes TEXT NOT NULL DEFAULT '',
          ano INTEGER NOT NULL DEFAULT 0,
          mes INTEGER NOT NULL DEFAULT 0,
          tem_netsales INTEGER NOT NULL DEFAULT 0,
          grupo_categoria TEXT NOT NULL DEFAULT '',
          codigo_cliente TEXT NOT NULL DEFAULT '',
          created TEXT NOT NULL DEFAULT '',
          updated TEXT NOT NULL DEFAULT ''
        )`,
      )
      .execute()
    $app
      .db()
      .newQuery(
        `
        CREATE TABLE IF NOT EXISTS resumo_vendas_uf_regiao (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ano INTEGER NOT NULL DEFAULT 0,
          mes INTEGER NOT NULL DEFAULT 0,
          ano_mes TEXT NOT NULL DEFAULT '',
          uf TEXT NOT NULL DEFAULT '',
          regiao TEXT NOT NULL DEFAULT '',
          tem_netsales INTEGER NOT NULL DEFAULT 0,
          total_linha REAL NOT NULL DEFAULT 0.0,
          qtd_documentos INTEGER NOT NULL DEFAULT 0,
          qtd_itens INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL DEFAULT '',
          updated TEXT NOT NULL DEFAULT ''
        )`,
      )
      .execute()
  }

  const runMensalAno = (ano) => {
    $app
      .db()
      .newQuery('DELETE FROM resumo_vendas_mensal WHERE ano = {:ano}')
      .bind({ ano: ano })
      .execute()
    $app
      .db()
      .newQuery(
        `
        INSERT INTO resumo_vendas_mensal (
          ano_mes, ano, mes, tem_netsales, grupo_item, estado,
          nome_vendedor, vendedor_cliente, codigo_cliente, nome_cliente,
          tipo_documento, utilizacao, total_linha, valor_liquido,
          quantidade, total_devolucao, qtd_documentos, qtd_itens,
          created, updated
        )
        SELECT
          substr(data_lancamento, 1, 7),
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          COALESCE(NULLIF(grupo_item, ''), 'Sem informação'),
          COALESCE(NULLIF(estado, ''), 'Sem informação'),
          COALESCE(NULLIF(nome_vendedor, ''), 'Sem informação'),
          COALESCE(NULLIF(vendedor_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(codigo_cliente, ''), ''),
          COALESCE(NULLIF(nome_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(tipo_documento, ''), 'Sem informação'),
          COALESCE(NULLIF(utilizacao, ''), 'Sem informação'),
          COALESCE(SUM(total_linha), 0.0),
          COALESCE(SUM(valor_liquido), 0.0),
          COALESCE(SUM(quantidade), 0.0),
          COALESCE(SUM(CASE WHEN tipo_documento IN ('Dev. Entrega','Dev. NF','DEVNF') THEN total_linha ELSE 0 END), 0.0),
          COUNT(DISTINCT numero_nfe),
          COUNT(*),
          {:now}, {:now}
        FROM vendas
        WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
          AND CAST(substr(data_lancamento, 1, 4) AS INTEGER) = {:ano}
          AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
        GROUP BY
          substr(data_lancamento, 1, 7),
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          COALESCE(NULLIF(grupo_item, ''), 'Sem informação'),
          COALESCE(NULLIF(estado, ''), 'Sem informação'),
          COALESCE(NULLIF(nome_vendedor, ''), 'Sem informação'),
          COALESCE(NULLIF(vendedor_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(codigo_cliente, ''), ''),
          COALESCE(NULLIF(nome_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(tipo_documento, ''), 'Sem informação'),
          COALESCE(NULLIF(utilizacao, ''), 'Sem informação')`,
      )
      .bind({ now: nowIso, ano: ano })
      .execute()
  }

  const runClientes = () => {
    $app.db().newQuery('DELETE FROM resumo_clientes_ativos').execute()
    $app
      .db()
      .newQuery(
        `
        INSERT INTO resumo_clientes_ativos (
          ano_mes, ano, mes, tem_netsales, grupo_categoria, codigo_cliente, created, updated
        )
        SELECT
          substr(data_lancamento, 1, 7),
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          ` +
          GRUPO_CAT +
          `,
          codigo_cliente,
          {:now}, {:now}
        FROM vendas
        WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
          AND codigo_cliente IS NOT NULL AND codigo_cliente != ''
          AND UPPER(TRIM(grupo_item)) IN ('EQUIPAMENTOS','PEÇAS','PECAS','TINTAS','ACESSÓRIOS','ACESSORIOS')
          AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
        GROUP BY
          substr(data_lancamento, 1, 7),
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          ` +
          GRUPO_CAT +
          `,
          codigo_cliente`,
      )
      .bind({ now: nowIso })
      .execute()
  }

  const runUf = () => {
    $app.db().newQuery('DELETE FROM resumo_vendas_uf_regiao').execute()
    $app
      .db()
      .newQuery(
        `
        INSERT INTO resumo_vendas_uf_regiao (
          ano, mes, ano_mes, uf, regiao, tem_netsales, total_linha,
          qtd_documentos, qtd_itens, created, updated
        )
        SELECT
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          substr(data_lancamento, 1, 7),
          COALESCE(NULLIF(estado, ''), 'Sem informação'),
          (CASE
            WHEN estado IN ('SP','RJ','MG','ES') THEN 'Sudeste'
            WHEN estado IN ('PR','RS','SC') THEN 'Sul'
            WHEN estado IN ('BA','PE','CE','MA','PB','RN','AL','SE','PI') THEN 'Nordeste'
            WHEN estado IN ('GO','MT','MS','DF') THEN 'Centro-Oeste'
            WHEN estado IN ('AM','PA','RO','TO','AC','AP','RR') THEN 'Norte'
            ELSE 'Outros'
          END),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          COALESCE(SUM(total_linha), 0.0),
          COUNT(DISTINCT numero_nfe),
          COUNT(*),
          {:now}, {:now}
        FROM vendas
        WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
          AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
        GROUP BY
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          substr(data_lancamento, 1, 7),
          COALESCE(NULLIF(estado, ''), 'Sem informação'),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END)`,
      )
      .bind({ now: nowIso })
      .execute()
  }

  const listAnos = () => {
    const rows = arrayOf(new DynamicModel({ ano: '' }))
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano FROM vendas ' +
          "WHERE data_lancamento IS NOT NULL AND data_lancamento >= '2015-01-01' ORDER BY ano ASC",
      )
      .all(rows)
    return rows.map((r) => parseInt(r.ano, 10)).filter((a) => a && a >= 2015)
  }

  try {
    if (step === 'setup') {
      stage = 'setup'
      ensureTables()
      return e.json(200, { success: true, step: 'setup', durationMs: Date.now() - startTime })
    }

    if (step === 'list_anos') {
      stage = 'list_anos'
      return e.json(200, { success: true, step: 'list_anos', anos: listAnos() })
    }

    if (step === 'vendas_mensal_init') {
      stage = 'vendas_mensal_init'
      ensureTables()
      $app.db().newQuery('DELETE FROM resumo_vendas_mensal').execute()
      return e.json(200, {
        success: true,
        step: 'vendas_mensal_init',
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'vendas_mensal_ano') {
      stage = 'vendas_mensal_ano'
      ensureTables()
      const ano = parseInt(body.ano, 10)
      if (!ano) {
        return e.json(400, { success: false, error: 'ano obrigatorio em vendas_mensal_ano' })
      }
      runMensalAno(ano)
      return e.json(200, {
        success: true,
        step: 'vendas_mensal_ano',
        ano: ano,
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'clientes_ativos') {
      stage = 'clientes_ativos'
      ensureTables()
      runClientes()
      return e.json(200, {
        success: true,
        step: 'clientes_ativos',
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'vendas_uf_regiao') {
      stage = 'vendas_uf_regiao'
      ensureTables()
      runUf()
      return e.json(200, {
        success: true,
        step: 'vendas_uf_regiao',
        durationMs: Date.now() - startTime,
      })
    }

    stage = 'resumo_vendas_mensal'
    ensureTables()
    $app.db().newQuery('DELETE FROM resumo_vendas_mensal').execute()
    const anos = listAnos()
    for (let i = 0; i < anos.length; i++) {
      runMensalAno(anos[i])
    }
    stage = 'clientes_ativos'
    runClientes()
    stage = 'vendas_uf_regiao'
    runUf()

    const durationMs = Date.now() - startTime
    return e.json(200, {
      success: true,
      step: 'all',
      anos: anos,
      message: 'Reconstrução de resumos concluída em ' + durationMs + 'ms.',
      durationMs: durationMs,
    })
  } catch (err) {
    const errorMsg = String(err && err.message ? err.message : err)
    console.error('[reconstruir_resumos] Falha na etapa [' + stage + ']:', errorMsg)
    return e.json(500, {
      success: false,
      error: 'Falha na reconstrução de resumos na etapa [' + stage + ']: ' + errorMsg,
      stage: stage,
    })
  }
})
