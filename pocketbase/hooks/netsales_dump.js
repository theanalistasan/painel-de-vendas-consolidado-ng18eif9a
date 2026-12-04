// GET /backend/v1/netsales/dump — devolve as linhas do staging em pagina,
// para eu comparar com a planilha (backup) e descobrir a formula do Liquido.
// SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/netsales/dump', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  const q = e.requestInfo().query || {}
  const off = Math.max(0, parseInt(q.offset || '0', 10) || 0)
  const lim = Math.min(500, Math.max(1, parseInt(q.limit || '300', 10) || 300))

  const rows = arrayOf(
    new DynamicModel({
      chave: '',
      linha: '',
      item: '',
      mercadoria: '',
      vat: '',
      distrib: '',
      stckdst: '',
      impostos: '',
      custo: '',
      qtd: '',
      preco: '',
      cfop: '',
    }),
  )
  $app
    .db()
    .newQuery(
      'SELECT chave, linha, item, mercadoria, vat, distrib, stckdst, impostos, custo, ' +
        'qtd, preco, cfop FROM netsales_staging_cursor ORDER BY chave, linha ' +
        'LIMIT {:l} OFFSET {:o}',
    )
    .bind({ l: lim, o: off })
    .all(rows)

  const out = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    out.push({
      chave: String(r.chave || ''),
      linha: parseInt(r.linha, 10) || 0,
      item: String(r.item || ''),
      mercadoria: parseFloat(r.mercadoria) || 0,
      vat: parseFloat(r.vat) || 0,
      distrib: parseFloat(r.distrib) || 0,
      stckdst: parseFloat(r.stckdst) || 0,
      impostos: parseFloat(r.impostos) || 0,
      custo: parseFloat(r.custo) || 0,
      qtd: parseFloat(r.qtd) || 0,
      preco: parseFloat(r.preco) || 0,
      cfop: String(r.cfop || ''),
    })
  }

  const tot = arrayOf(new DynamicModel({ c: '' }))
  $app.db().newQuery('SELECT COUNT(*) AS c FROM netsales_staging_cursor').all(tot)

  return e.json(200, {
    success: true,
    total: tot.length ? parseInt(tot[0].c, 10) || 0 : 0,
    offset: off,
    linhas: out,
  })
})
