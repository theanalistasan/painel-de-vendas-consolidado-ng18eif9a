// GET /backend/v1/netsales/resultado — confere o que o cursor coletou.
// SOMENTE LEITURA do staging (sem tocar no SAP, sem gravar nada).
routerAdd('GET', '/backend/v1/netsales/resultado', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    if (k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // Nao existe CASE WHEN? Existe aqui: e SQLite nosso, nao o validador do SAP.
  const agg = arrayOf(
    new DynamicModel({
      linhas: '',
      notas: '',
      clientes: '',
      mercadoria: '',
      vat: '',
      impostos: '',
      liquido: '',
      custo: '',
      com_imp: '',
      sem_imp: '',
      dmin: '',
      dmax: '',
    }),
  )
  $app
    .db()
    .newQuery(
      'SELECT COUNT(*) AS linhas, COUNT(DISTINCT chave) AS notas, ' +
        'COUNT(DISTINCT cliente) AS clientes, ' +
        'COALESCE(SUM(mercadoria),0) AS mercadoria, COALESCE(SUM(vat),0) AS vat, ' +
        'COALESCE(SUM(CASE WHEN impostos > 0 THEN impostos ELSE 0 END),0) AS impostos, ' +
        'COALESCE(SUM(mercadoria + vat + distrib + stckdst - ' +
        '  CASE WHEN impostos > 0 THEN impostos ELSE 0 END),0) AS liquido, ' +
        'COALESCE(SUM(custo),0) AS custo, ' +
        'SUM(CASE WHEN impostos > 0 THEN 1 ELSE 0 END) AS com_imp, ' +
        'SUM(CASE WHEN impostos <= 0 THEN 1 ELSE 0 END) AS sem_imp, ' +
        "MIN(COALESCE(docdate,'')) AS dmin, MAX(COALESCE(docdate,'')) AS dmax " +
        'FROM netsales_staging_cursor',
    )
    .all(agg)
  const a = agg.length ? agg[0] : null

  const gr = arrayOf(new DynamicModel({ g: '', n: '', liq: '' }))
  $app
    .db()
    .newQuery(
      "SELECT COALESCE(grupo_item,'') AS g, COUNT(*) AS n, " +
        'SUM(mercadoria + vat + distrib + stckdst - CASE WHEN impostos > 0 THEN impostos ELSE 0 END) AS liq ' +
        'FROM netsales_staging_cursor GROUP BY grupo_item ORDER BY liq DESC LIMIT 12',
    )
    .all(gr)

  const am = arrayOf(
    new DynamicModel({
      chave: '',
      linha: '',
      docdate: '',
      cliente: '',
      item: '',
      mercadoria: '',
      impostos: '',
      liquido: '',
      cfop: '',
    }),
  )
  $app
    .db()
    .newQuery(
      'SELECT chave, linha, docdate, cliente, item, mercadoria, impostos, cfop, ' +
        '(mercadoria + vat + distrib + stckdst - CASE WHEN impostos > 0 THEN impostos ELSE 0 END) AS liquido ' +
        'FROM netsales_staging_cursor ORDER BY chave, linha LIMIT 5',
    )
    .all(am)

  const grupos = []
  for (let i = 0; i < gr.length; i++) {
    grupos.push({
      grupo: gr[i].g || 'SEM GRUPO',
      linhas: parseInt(gr[i].n, 10) || 0,
      valor_liquido: r2(gr[i].liq),
    })
  }
  const amostra = []
  for (let i = 0; i < am.length; i++) {
    const x = am[i]
    amostra.push({
      chave: x.chave,
      linha: x.linha,
      data: x.docdate,
      cliente: x.cliente,
      item: x.item,
      mercadoria: r2(x.mercadoria),
      impostos: r2(x.impostos),
      liquido: r2(x.liquido),
      cfop: x.cfop,
    })
  }

  return e.json(200, {
    success: true,
    resumo: a
      ? {
          linhas: parseInt(a.linhas, 10) || 0,
          notas: parseInt(a.notas, 10) || 0,
          clientes: parseInt(a.clientes, 10) || 0,
          valor_mercadoria: r2(a.mercadoria),
          vat: r2(a.vat),
          impostos: r2(a.impostos),
          valor_liquido: r2(a.liquido),
          custo_total: r2(a.custo),
          linhas_com_imposto: parseInt(a.com_imp, 10) || 0,
          linhas_sem_imposto: parseInt(a.sem_imp, 10) || 0,
          data_min: a.dmin,
          data_max: a.dmax,
        }
      : null,
    por_grupo: grupos,
    amostra: amostra,
  })
})
