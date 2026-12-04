// GET /backend/v1/netsales/comparar — compara staging com netsales no MESMO periodo.
// Objetivo: provar que a diferenca e dado novo (04/12), nao filtro errado.
routerAdd('GET', '/backend/v1/netsales/comparar', (e) => {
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
  const corte = String(q.corte || '2026-12-03')

  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // Staging ate o corte
  const st = arrayOf(
    new DynamicModel({ linhas: '', notas: '', merc: '', liq: '', dmin: '', dmax: '' }),
  )
  $app
    .db()
    .newQuery(
      'SELECT COUNT(*) AS linhas, COUNT(DISTINCT chave) AS notas, ' +
        'COALESCE(SUM(mercadoria),0) AS merc, ' +
        'COALESCE(SUM(mercadoria + vat + distrib + stckdst - ' +
        '  CASE WHEN impostos > 0 THEN impostos ELSE 0 END),0) AS liq, ' +
        'MIN(docdate) AS dmin, MAX(docdate) AS dmax ' +
        'FROM netsales_staging_cursor WHERE docdate <= {:c}',
    )
    .bind({ c: corte })
    .all(st)
  const s = st.length ? st[0] : null

  // Netsales ate o corte
  const ns = arrayOf(
    new DynamicModel({ linhas: '', notas: '', merc: '', liq: '', dmin: '', dmax: '' }),
  )
  $app
    .db()
    .newQuery(
      'SELECT COUNT(*) AS linhas, COUNT(DISTINCT chave_documento) AS notas, ' +
        'COALESCE(SUM(valor_mercadoria),0) AS merc, ' +
        'COALESCE(SUM(valor_liquido),0) AS liq, ' +
        'MIN(docdate) AS dmin, MAX(docdate) AS dmax ' +
        'FROM netsales WHERE docdate >= {:i} AND docdate <= {:c}',
    )
    .bind({ i: '2026-12-01', c: corte })
    .all(ns)
  const n = ns.length ? ns[0] : null

  // Por dia, lado a lado
  const dias = arrayOf(new DynamicModel({ d: '', stg: '', ns: '', stg_merc: '', ns_merc: '' }))
  $app
    .db()
    .newQuery(
      'SELECT a.d AS d, SUM(a.stg) AS stg, SUM(a.ns) AS ns, ' +
        'SUM(a.stg_merc) AS stg_merc, SUM(a.ns_merc) AS ns_merc FROM (' +
        '  SELECT substr(docdate,7,2) AS d, 1 AS stg, 0 AS ns, mercadoria AS stg_merc, 0 AS ns_merc ' +
        '  FROM netsales_staging_cursor WHERE docdate >= {:i} AND docdate <= {:c} ' +
        '  UNION ALL ' +
        '  SELECT substr(docdate,7,2) AS d, 0 AS stg, 1 AS ns, 0 AS stg_merc, valor_mercadoria AS ns_merc ' +
        '  FROM netsales WHERE docdate >= {:i} AND docdate <= {:c}' +
        ') a GROUP BY a.d ORDER BY a.d',
    )
    .bind({ i: '2026-12-01', c: corte })
    .all(dias)

  const porDia = []
  for (let i = 0; i < dias.length; i++) {
    porDia.push({
      dia: dias[i].d,
      linhas_staging: parseInt(dias[i].stg, 10) || 0,
      linhas_netsales: parseInt(dias[i].ns, 10) || 0,
      merc_staging: r2(dias[i].stg_merc),
      merc_netsales: r2(dias[i].ns_merc),
    })
  }

  // O que esta no netsales e NAO no staging (por chave+item) — o que meu SQL perdeu
  const falta = arrayOf(new DynamicModel({ ch: '', item: '', dt: '', merc: '' }))
  $app
    .db()
    .newQuery(
      'SELECT n.chave_documento AS ch, n.codigo_item AS item, n.docdate AS dt, ' +
        'n.valor_mercadoria AS merc FROM netsales n ' +
        'WHERE n.docdate >= {:i} AND n.docdate <= {:c} ' +
        'AND NOT EXISTS (SELECT 1 FROM netsales_staging_cursor s ' +
        '  WHERE s.chave = n.chave_documento AND s.item = n.codigo_item) ' +
        'ORDER BY n.chave_documento LIMIT 20',
    )
    .bind({ i: '2026-12-01', c: corte })
    .all(falta)
  const faltando = []
  for (let i = 0; i < falta.length; i++) {
    faltando.push({
      chave: falta[i].ch,
      item: falta[i].item,
      data: falta[i].dt,
      mercadoria: r2(falta[i].merc),
    })
  }

  return e.json(200, {
    success: true,
    corte: corte,
    staging: s
      ? {
          linhas: parseInt(s.linhas, 10) || 0,
          notas: parseInt(s.notas, 10) || 0,
          mercadoria: r2(s.merc),
          liquido: r2(s.liq),
          dmin: s.dmin,
          dmax: s.dmax,
        }
      : null,
    netsales: n
      ? {
          linhas: parseInt(n.linhas, 10) || 0,
          notas: parseInt(n.notas, 10) || 0,
          mercadoria: r2(n.merc),
          liquido: r2(n.liq),
          dmin: n.dmin,
          dmax: n.dmax,
        }
      : null,
    por_dia: porDia,
    no_netsales_sem_staging: faltando,
  })
})
