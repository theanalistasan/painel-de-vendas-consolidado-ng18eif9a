// GET /backend/v1/netsales/diag_notas — por que o UPSERT quer inserir 1.488?
// Compara nota por nota: quantas linhas no staging x no netsales.
routerAdd('GET', '/backend/v1/netsales/diag_notas', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // Notas do staging com contagem
  const st = arrayOf(new DynamicModel({ ch: '', n: '', merc: '' }))
  $app
    .db()
    .newQuery(
      'SELECT chave AS ch, COUNT(*) AS n, COALESCE(SUM(mercadoria),0) AS merc ' +
        'FROM netsales_staging_cursor GROUP BY chave ORDER BY chave LIMIT 40',
    )
    .all(st)

  const notas = []
  for (let i = 0; i < st.length; i++) {
    const ch = String(st[i].ch || '')
    const qtdStg = parseInt(st[i].n, 10) || 0

    const ns = arrayOf(new DynamicModel({ n: '', merc: '' }))
    $app
      .db()
      .newQuery(
        'SELECT COUNT(*) AS n, COALESCE(SUM(valor_mercadoria),0) AS merc ' +
          'FROM netsales WHERE chave_documento = {:c}',
      )
      .bind({ c: ch })
      .all(ns)
    const qtdNs = ns.length ? parseInt(ns[0].n, 10) || 0 : 0

    // Itens do staging ausentes no netsales (mesma chave)
    const dif = arrayOf(new DynamicModel({ item: '', merc: '' }))
    $app
      .db()
      .newQuery(
        'SELECT s.item AS item, s.mercadoria AS merc FROM netsales_staging_cursor s ' +
          'WHERE s.chave = {:c} AND NOT EXISTS (' +
          'SELECT 1 FROM netsales n WHERE n.chave_documento = {:c} ' +
          'AND n.codigo_item = s.item) ORDER BY s.item',
      )
      .bind({ c: ch })
      .all(dif)
    const faltam = []
    for (let k = 0; k < dif.length; k++) {
      faltam.push({ item: dif[k].item, mercadoria: r2(dif[k].merc) })
    }

    notas.push({
      chave: ch,
      linhas_staging: qtdStg,
      linhas_netsales: qtdNs,
      merc_staging: r2(st[i].merc),
      itens_ausentes_no_netsales: faltam.length,
      amostra_ausentes: faltam.slice(0, 5),
    })
  }

  // Totais
  const tot = arrayOf(new DynamicModel({ stg: '', ns: '' }))
  $app.db().newQuery('SELECT COUNT(*) AS stg FROM netsales_staging_cursor').all(tot)
  const totStg = tot.length ? parseInt(tot[0].stg, 10) || 0 : 0

  return e.json(200, {
    success: true,
    total_staging: totStg,
    notas: notas,
  })
})
