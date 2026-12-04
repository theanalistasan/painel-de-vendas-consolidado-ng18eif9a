// DIAGNOSTICO TEMPORARIO — GET /backend/v1/diag/net
//
// Criado em 04/12/2026 para responder UMA pergunta: por que o "Valor Líquido
// (NET)" medido na Visão Geral/Canais não bate com o do JP-Class?
//
// Hipótese: o KPI de NET do dashboard_stats sai da tabela de resumo
// (`resumo_vendas_mensal`) quando não há busca/dia, e da base bruta (`vendas`)
// quando há. O JP-Class soma direto em `vendas`. Se o resumo estiver defasado
// em relação a `vendas`, as telas divergem.
//
// Esta rota só LÊ e compara as duas fontes, ano a ano. REMOVER depois do uso.
//
// NOTA DE JSVM (erro pego na 0.0.650): `arrayOf(...)` devolve um array do Go e
// NAO tem `.map()` — chamar isso derruba a rota com 400 opaco. Aqui os laços
// são explícitos.
routerAdd('GET', '/backend/v1/diag/net', (e) => {
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      if (String(e.auth.getString('role') || '').toLowerCase() === 'admin') autorizado = true
    } catch (_) {}
  }
  const k = $secrets.get('SAP_SYNC_KEY') || ''
  if (!autorizado && k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) autorizado = true
  if (!autorizado) return e.forbiddenError('Acesso restrito.')

  const tryQuery = (sql) => {
    const r = arrayOf(new DynamicModel({ a: '', b: '', c: '', d: '', e: '' }))
    try {
      $app.db().newQuery(sql).all(r)
    } catch (err) {
      return { erro: String(err && err.message ? err.message : err).slice(0, 300), rows: [] }
    }
    const out = []
    for (let i = 0; i < r.length; i++) {
      out.push({
        rotulo: String(r[i].a || ''),
        net: parseFloat(r[i].b) || 0,
        mercadoria: parseFloat(r[i].c) || 0,
        itens: parseFloat(r[i].d) || 0,
        docs: parseFloat(r[i].e) || 0,
      })
    }
    return { erro: null, rows: out }
  }

  // A) Base bruta `vendas` — mesma regra do JP-Class/resumo: exclui SERVICOS.
  const vendas = tryQuery(
    'SELECT substr(data_lancamento,1,4) AS a, ' +
      'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS b, ' +
      'COALESCE(SUM(COALESCE(total_linha,0)),0) AS c, ' +
      'COALESCE(SUM(COALESCE(quantidade,0)),0) AS d, ' +
      'COUNT(DISTINCT numero_nfe) AS e ' +
      'FROM vendas ' +
      "WHERE data_lancamento >= '2019-01-01' " +
      "AND UPPER(TRIM(COALESCE(codigo_item,''))) <> 'SERVICOS' " +
      'GROUP BY substr(data_lancamento,1,4) ORDER BY 1',
  )

  // B) Resumo pre-calculado (fonte dos KPIs sem busca/dia).
  const resumo = tryQuery(
    'SELECT CAST(ano AS TEXT) AS a, ' +
      'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS b, ' +
      'COALESCE(SUM(COALESCE(total_linha,0)),0) AS c, ' +
      'COALESCE(SUM(COALESCE(quantidade,0)),0) AS d, ' +
      'COALESCE(SUM(COALESCE(qtd_documentos,0)),0) AS e ' +
      'FROM resumo_vendas_mensal WHERE ano >= 2019 GROUP BY ano ORDER BY ano',
  )

  // C) Bruto/NET por NF na base bruta (a Visao Geral usa SUM linha a linha).
  const totalVendas = tryQuery(
    "SELECT 'TOTAL' AS a, " +
      'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS b, ' +
      'COALESCE(SUM(COALESCE(total_linha,0)),0) AS c, ' +
      'COALESCE(SUM(COALESCE(quantidade,0)),0) AS d, ' +
      'COUNT(DISTINCT numero_nfe) AS e ' +
      "FROM vendas WHERE data_lancamento >= '2019-01-01' " +
      "AND UPPER(TRIM(COALESCE(codigo_item,''))) <> 'SERVICOS'",
  )

  // Comparacao por ano, montada em laco (sem .map).
  const mapaAnos = {}
  for (let i = 0; i < vendas.rows.length; i++) {
    const v = vendas.rows[i]
    mapaAnos[v.rotulo] = { ano: v.rotulo, vendas: v, resumo: null }
  }
  for (let i = 0; i < resumo.rows.length; i++) {
    const r = resumo.rows[i]
    if (!mapaAnos[r.rotulo]) mapaAnos[r.rotulo] = { ano: r.rotulo, vendas: null, resumo: r }
    else mapaAnos[r.rotulo].resumo = r
  }
  const comparacao = []
  for (const ano in mapaAnos) {
    const m = mapaAnos[ano]
    const vn = m.vendas ? m.vendas.net : null
    const rn = m.resumo ? m.resumo.net : null
    comparacao.push({
      ano: m.ano,
      net_resumo: rn,
      net_vendas: vn,
      diferenca: vn !== null && rn !== null ? rn - vn : null,
      mercadoria_resumo: m.resumo ? m.resumo.mercadoria : null,
      mercadoria_vendas: m.vendas ? m.vendas.mercadoria : null,
      itens_resumo: m.resumo ? m.resumo.itens : null,
      itens_vendas: m.vendas ? m.vendas.itens : null,
    })
  }
  comparacao.sort((x, y) => String(x.ano).localeCompare(String(y.ano)))

  // Ultimas cargas de cada lado.
  const lerUm = (sql) => {
    const r = arrayOf(new DynamicModel({ a: '' }))
    try {
      $app.db().newQuery(sql).all(r)
      return r.length ? String(r[0].a || '') : ''
    } catch (_) {
      return ''
    }
  }
  const ultimaVenda = lerUm(
    "SELECT COALESCE(MAX(data_carga),'') AS a FROM vendas WHERE data_carga IS NOT NULL AND data_carga != ''",
  )
  const ultimoResumo = lerUm("SELECT COALESCE(MAX(updated),'') AS a FROM resumo_vendas_mensal")

  return e.json(200, {
    ok: true,
    ultima_carga_vendas: ultimaVenda,
    ultimo_resumo: ultimoResumo,
    erro_vendas: vendas.erro,
    erro_resumo: resumo.erro,
    total_vendas: totalVendas.rows.length ? totalVendas.rows[0] : null,
    comparacao: comparacao,
  })
})
