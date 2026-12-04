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

  const q = (sql) => {
    const r = arrayOf(
      new DynamicModel({
        ano: '',
        liquido: '',
        bruto: '',
        mercadoria: '',
        sem_frete: '',
        custo: '',
        itens: '',
        docs: '',
      }),
    )
    $app.db().newQuery(sql).all(r)
    return r.map((x) => ({
      ano: String(x.ano || ''),
      liquido: parseFloat(x.liquido) || 0,
      bruto: parseFloat(x.bruto) || 0,
      mercadoria: parseFloat(x.mercadoria) || 0,
      sem_frete: parseFloat(x.sem_frete) || 0,
      custo: parseFloat(x.custo) || 0,
      itens: parseFloat(x.itens) || 0,
      docs: parseFloat(x.docs) || 0,
    }))
  }

  // Base bruta: uma linha por item de NF.
  const vendas = q(
    'SELECT substr(docdate,1,4) AS ano, ' +
      'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS liquido, ' +
      'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS bruto, ' +
      'COALESCE(SUM(COALESCE(total_linha,0)),0) AS mercadoria, ' +
      'COALESCE(SUM(COALESCE(total_nf_sem_frete,0)),0) AS sem_frete, ' +
      'COALESCE(SUM(COALESCE(custo_total,0)),0) AS custo, ' +
      'COALESCE(SUM(COALESCE(quantidade,0)),0) AS itens, ' +
      'COUNT(DISTINCT numero_nfe) AS docs ' +
      "FROM vendas WHERE docdate >= '2019-01-01' " +
      "AND (codigo_item IS NULL OR codigo_item <> 'SERVICOS') " +
      'GROUP BY substr(docdate,1,4) ORDER BY 1',
  )

  // Resumo pre-calculado (o que o dashboard_stats usa sem busca/dia).
  const resumo = q(
    'SELECT ano AS ano, ' +
      'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS liquido, ' +
      '0 AS bruto, ' +
      'COALESCE(SUM(COALESCE(total_linha,0)),0) AS mercadoria, ' +
      '0 AS sem_frete, ' +
      '0 AS custo, ' +
      'COALESCE(SUM(COALESCE(quantidade,0)),0) AS itens, ' +
      'COALESCE(SUM(COALESCE(qtd_documentos,0)),0) AS docs ' +
      'FROM resumo_vendas_mensal WHERE ano >= 2019 GROUP BY ano ORDER BY ano',
  )

  // Diferenca por ano: resumo - vendas (liquido).
  const mapa = {}
  for (const v of vendas) mapa[v.ano] = { vendas: v, resumo: null }
  for (const r of resumo) {
    if (!mapa[r.ano]) mapa[r.ano] = { vendas: null, resumo: r }
    else mapa[r.ano].resumo = r
  }
  const comparacao = []
  for (const ano in mapa) {
    const v = mapa[ano].vendas
    const r = mapa[ano].resumo
    comparacao.push({
      ano: ano,
      liquido_vendas: v ? v.liquido : null,
      liquido_resumo: r ? r.liquido : null,
      diferenca: v && r ? r.liquido - v.liquido : null,
      mercadoria_vendas: v ? v.mercadoria : null,
      mercadoria_resumo: r ? r.mercadoria : null,
      itens_vendas: v ? v.itens : null,
      itens_resumo: r ? r.itens : null,
    })
  }

  // Ultima data de carga de cada lado (o resumo e reconstruido quando?).
  let ultimaVenda = ''
  let ultimoResumo = ''
  try {
    const a = arrayOf(new DynamicModel({ d: '' }))
    $app
      .db()
      .newQuery(
        "SELECT COALESCE(MAX(data_carga),'') AS d FROM vendas WHERE data_carga IS NOT NULL AND data_carga != ''",
      )
      .all(a)
    ultimaVenda = a.length ? String(a[0].d || '') : ''
  } catch (_) {}
  try {
    const b = arrayOf(new DynamicModel({ d: '' }))
    $app.db().newQuery("SELECT COALESCE(MAX(updated), '') AS d FROM resumo_vendas_mensal").all(b)
    ultimoResumo = b.length ? String(b[0].d || '') : ''
  } catch (_) {}

  return e.json(200, {
    ok: true,
    ultima_carga_vendas: ultimaVenda,
    ultimo_resumo: ultimoResumo,
    comparacao: comparacao,
    vendas_por_ano: vendas,
    resumo_por_ano: resumo,
  })
})
