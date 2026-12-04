// GET /backend/v1/netsales/cfop — mostra a distribuicao de CFOP do staging
// e compara com o que o netsales (importado da planilha) tem.
// SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/netsales/cfop', (e) => {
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

  const st = arrayOf(new DynamicModel({ cfop: '', n: '', merc: '' }))
  $app
    .db()
    .newQuery(
      "SELECT COALESCE(cfop,'') AS cfop, COUNT(*) AS n, COALESCE(SUM(mercadoria),0) AS merc " +
        'FROM netsales_staging_cursor GROUP BY cfop ORDER BY n DESC',
    )
    .all(st)

  const cfops = []
  for (let i = 0; i < st.length; i++) {
    cfops.push({
      cfop: st[i].cfop,
      linhas: parseInt(st[i].n, 10) || 0,
      mercadoria: Math.round((parseFloat(st[i].merc) || 0) * 100) / 100,
    })
  }

  // O que o netsales (planilha) tem no mes — mesma janela
  const ns = arrayOf(new DynamicModel({ c: '' }))
  $app
    .db()
    .newQuery(
      "SELECT COUNT(*) AS c FROM netsales WHERE docdate >= '2026-12-01' AND docdate <= '2026-12-31'",
    )
    .all(ns)
  const totalNs = ns.length ? parseInt(ns[0].c, 10) || 0 : 0

  // Detalhe: as notas do staging que NAO existem no netsales (o que sobra)
  const sobra = arrayOf(
    new DynamicModel({ chave: '', linha: '', item: '', cfop: '', merc: '', uso: '' }),
  )
  $app
    .db()
    .newQuery(
      'SELECT s.chave, s.linha, s.item, s.cfop, s.mercadoria AS merc, s.usage AS uso ' +
        'FROM netsales_staging_cursor s ' +
        'LEFT JOIN netsales n ON n.chave_documento = s.chave AND n.numero_linha IS NOT NULL ' +
        '  AND n.codigo_item = s.item ' +
        'WHERE n.id IS NULL ORDER BY s.chave, s.linha LIMIT 15',
    )
    .all(sobra)
  const amostraSobra = []
  for (let i = 0; i < sobra.length; i++) {
    amostraSobra.push({
      chave: sobra[i].chave,
      linha: sobra[i].linha,
      item: sobra[i].item,
      cfop: sobra[i].cfop,
      mercadoria: Math.round((parseFloat(sobra[i].merc) || 0) * 100) / 100,
      usage: sobra[i].uso,
    })
  }

  const notasStg = arrayOf(new DynamicModel({ ch: '', n: '', merc: '' }))
  $app
    .db()
    .newQuery(
      'SELECT chave AS ch, COUNT(*) AS n, COALESCE(SUM(mercadoria),0) AS merc ' +
        'FROM netsales_staging_cursor GROUP BY chave ORDER BY chave',
    )
    .all(notasStg)
  const notasStaging = []
  for (let i = 0; i < notasStg.length; i++) {
    notasStaging.push({
      chave: parseInt(notasStg[i].ch, 10) || 0,
      linhas: parseInt(notasStg[i].n, 10) || 0,
      mercadoria: Math.round((parseFloat(notasStg[i].merc) || 0) * 100) / 100,
    })
  }

  return e.json(200, {
    success: true,
    staging_linhas: cfops.reduce((a, b) => a + b.linhas, 0),
    netsales_linhas: totalNs,
    cfops: cfops,
    amostra_nao_no_netsales: amostraSobra,
    notas_staging: notasStaging,
  })
})
