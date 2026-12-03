// Endpoint: GET /backend/v1/stats/counts
// Retorna a contagem REAL de registros de cada coleção individualmente,
// usando $app.countRecords (contagem autoritativa do banco, sem cache
// nem dependência de paginação do cliente).
//
// 0.0.509: exige autenticação (rota de leitura) — ver route_guards.js.
// 0.0.512: handler nomeado e publicado no globalThis para a validação
// in-process ([validar-0512]) chamar o handler de verdade com $app
// (hosts *.internal.goskip.dev inalcançáveis de dentro do container —
// nunca HTTP).
globalThis.__statsCountsHandler = (e) => {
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
  // 0.0.515 (prova de segurança): o THROW acima interrompe de verdade —
  // no JSVM `e.json()` retorna null e o antigo `return guardErr` descartava
  // o erro e prosseguia (vazava dados no corpo do 401).

  const names = [
    'produtos',
    'netsales_v4',
    'vendas',
    'canais_clientes',
    'pedidos_abertos',
    'estoque_sap',
    'tipos_cliente',
  ]
  const counts = {}

  // PERF (2026-11-20): `countRecords` faz COUNT(*) em cada coleção. Na `vendas`
  // (142 mil linhas) isso custa uma varredura; medido em produção este endpoint
  // chegou a 65 s quando o cron de reconciliação segurava o lock de escrita.
  // Cache curto (30 s) em memória: o card de contagem não precisa ser exato ao
  // segundo e a tela deixa de sofrer junto com o banco.
  const CACHE_TTL_MS = 30000
  let cacheCounts = null
  try {
    if (globalThis.__skipStatsCountsCache) {
      const c = globalThis.__skipStatsCountsCache
      if (c.expiresAt > Date.now() && c.data) cacheCounts = c.data
    }
  } catch (_) {}

  if (cacheCounts) {
    for (let k in cacheCounts) counts[k] = cacheCounts[k]
  } else {
    for (let i = 0; i < names.length; i++) {
      const n = names[i]
      try {
        counts[n] = $app.countRecords(n)
      } catch (_) {
        counts[n] = 0
      }
    }
    try {
      globalThis.__skipStatsCountsCache = { data: counts, expiresAt: Date.now() + CACHE_TTL_MS }
    } catch (_) {}
  }

  // Última data de carga das vendas consolidadas (busca rápida indexada ou resumo)
  let ultimaCarga = ''
  try {
    const latest = arrayOf(new DynamicModel({ updated: '' }))
    $app
      .db()
      .newQuery(
        "SELECT updated FROM resumo_vendas_mensal WHERE updated IS NOT NULL AND updated != '' ORDER BY id DESC LIMIT 1",
      )
      .all(latest)
    if (latest.length > 0 && latest[0].updated) {
      ultimaCarga = latest[0].updated
    } else {
      $app
        .db()
        .newQuery(
          "SELECT updated FROM vendas WHERE updated IS NOT NULL AND updated != '' ORDER BY id DESC LIMIT 1",
        )
        .all(latest)
      if (latest.length > 0) ultimaCarga = latest[0].updated || ''
    }
  } catch (_) {}

  // Última data_carga da coleção netsales_v4 (base única de vendas)
  let ultimaCargaNetsalesV4 = ''
  try {
    const nsRows = arrayOf(new DynamicModel({ data_carga: '' }))
    $app
      .db()
      .newQuery(
        "SELECT data_carga FROM netsales_v4 WHERE data_carga IS NOT NULL AND data_carga != '' ORDER BY data_carga DESC LIMIT 1",
      )
      .all(nsRows)
    if (nsRows.length > 0 && nsRows[0].data_carga) {
      ultimaCargaNetsalesV4 = nsRows[0].data_carga
    }
  } catch (_) {}

  // Última data_carga da coleção produtos
  let ultimaCargaProdutos = ''
  try {
    const prodRows = arrayOf(new DynamicModel({ data_carga: '' }))
    $app
      .db()
      .newQuery(
        "SELECT data_carga FROM produtos WHERE data_carga IS NOT NULL AND data_carga != '' ORDER BY data_carga DESC LIMIT 1",
      )
      .all(prodRows)
    if (prodRows.length > 0 && prodRows[0].data_carga) {
      ultimaCargaProdutos = prodRows[0].data_carga
    }
  } catch (_) {}

  // Última data_carga da coleção pedidos_abertos
  let ultimaCargaPedidosAbertos = ''
  try {
    const paRows = arrayOf(new DynamicModel({ data_carga: '' }))
    $app
      .db()
      .newQuery(
        "SELECT data_carga FROM pedidos_abertos WHERE data_carga IS NOT NULL AND data_carga != '' ORDER BY data_carga DESC LIMIT 1",
      )
      .all(paRows)
    if (paRows.length > 0 && paRows[0].data_carga) {
      ultimaCargaPedidosAbertos = paRows[0].data_carga
    }
  } catch (_) {}

  // Última data_carga da coleção estoque_sap
  let ultimaCargaEstoqueSap = ''
  try {
    const esRows = arrayOf(new DynamicModel({ data_carga: '' }))
    $app
      .db()
      .newQuery(
        "SELECT data_carga FROM estoque_sap WHERE data_carga IS NOT NULL AND data_carga != '' ORDER BY data_carga DESC LIMIT 1",
      )
      .all(esRows)
    if (esRows.length > 0 && esRows[0].data_carga) {
      ultimaCargaEstoqueSap = esRows[0].data_carga
    }
  } catch (_) {}

  // Última data_carga da coleção tipos_cliente
  let ultimaCargaTiposCliente = ''
  try {
    const tcRows = arrayOf(new DynamicModel({ data_carga: '' }))
    $app
      .db()
      .newQuery(
        "SELECT data_carga FROM tipos_cliente WHERE data_carga IS NOT NULL AND data_carga != '' ORDER BY data_carga DESC LIMIT 1",
      )
      .all(tcRows)
    if (tcRows.length > 0 && tcRows[0].data_carga) {
      ultimaCargaTiposCliente = tcRows[0].data_carga
    }
  } catch (_) {}

  const result = {
    produtos: counts.produtos || 0,
    netsales_v4: counts.netsales_v4 || 0,
    vendas: counts.vendas || 0,
    canais_clientes: counts.canais_clientes || 0,
    pedidos_abertos: counts.pedidos_abertos || 0,
    estoque_sap: counts.estoque_sap || 0,
    tipos_cliente: counts.tipos_cliente || 0,
    ultimaCarga: ultimaCarga,
    ultimaCargaNetsalesV4: ultimaCargaNetsalesV4,
    ultimaCargaProdutos: ultimaCargaProdutos,
    ultimaCargaPedidosAbertos: ultimaCargaPedidosAbertos,
    ultimaCargaEstoqueSap: ultimaCargaEstoqueSap,
    ultimaCargaTiposCliente: ultimaCargaTiposCliente,
  }

  return e.json(200, result)
}

routerAdd('GET', '/backend/v1/stats/counts', globalThis.__statsCountsHandler)
