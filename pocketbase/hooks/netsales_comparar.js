// GET /backend/v1/netsales/comparar?corte=2026-12-03
// Compara o staging (meu coletor) com o netsales (planilha) no MESMO periodo.
// Prova se a diferenca de linhas e dado novo ou filtro errado.
// SOMENTE LEITURA. Sem UNION, sem subquery: consultas simples, uma por bloco.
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
  const inicio = String(q.inicio || '2026-12-01')
  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // ── STAGING ──
  const st = arrayOf(new DynamicModel({ l: '', n: '', m: '', liq: '' }))
  $app
    .db()
    .newQuery(
      'SELECT COUNT(*) AS l, COUNT(DISTINCT chave) AS n, ' +
        'COALESCE(SUM(mercadoria),0) AS m, ' +
        'COALESCE(SUM(mercadoria + vat + distrib + stckdst - ' +
        '  CASE WHEN impostos > 0 THEN impostos ELSE 0 END),0) AS liq ' +
        'FROM netsales_staging_cursor WHERE docdate >= {:i} AND docdate < {:c}',
    )
    .bind({ i: inicio, c: corte })
    .all(st)

  // ── NETSALES ──
  const ns = arrayOf(new DynamicModel({ l: '', n: '', m: '', liq: '' }))
  $app
    .db()
    .newQuery(
      'SELECT COUNT(*) AS l, COUNT(DISTINCT chave_documento) AS n, ' +
        'COALESCE(SUM(valor_mercadoria),0) AS m, ' +
        'COALESCE(SUM(valor_liquido),0) AS liq ' +
        'FROM netsales WHERE docdate >= {:i} AND docdate < {:c}',
    )
    .bind({ i: inicio, c: corte })
    .all(ns)

  // ── POR DIA (staging) ──
  const ds = arrayOf(new DynamicModel({ d: '', l: '', m: '' }))
  $app
    .db()
    .newQuery(
      'SELECT substr(docdate,9,2) AS d, COUNT(*) AS l, ' +
        'COALESCE(SUM(mercadoria),0) AS m FROM netsales_staging_cursor ' +
        'WHERE docdate >= {:i} AND docdate < {:c} GROUP BY substr(docdate,9,2) ORDER BY d',
    )
    .bind({ i: inicio, c: corte })
    .all(ds)

  // ── POR DIA (netsales) ──
  const dn = arrayOf(new DynamicModel({ d: '', l: '', m: '' }))
  $app
    .db()
    .newQuery(
      'SELECT substr(docdate,9,2) AS d, COUNT(*) AS l, ' +
        'COALESCE(SUM(valor_mercadoria),0) AS m FROM netsales ' +
        'WHERE docdate >= {:i} AND docdate < {:c} GROUP BY substr(docdate,9,2) ORDER BY d',
    )
    .bind({ i: inicio, c: corte })
    .all(dn)

  const mapa = {}
  for (let i = 0; i < ds.length; i++) {
    const d = String(ds[i].d || '')
    mapa[d] = {
      dia: d,
      stg_linhas: parseInt(ds[i].l, 10) || 0,
      stg_merc: r2(ds[i].m),
      ns_linhas: 0,
      ns_merc: 0,
    }
  }
  for (let i = 0; i < dn.length; i++) {
    const d = String(dn[i].d || '')
    if (!mapa[d]) mapa[d] = { dia: d, stg_linhas: 0, stg_merc: 0, ns_linhas: 0, ns_merc: 0 }
    mapa[d].ns_linhas = parseInt(dn[i].l, 10) || 0
    mapa[d].ns_merc = r2(dn[i].m)
  }
  const porDia = []
  for (const k in mapa) porDia.push(mapa[k])
  porDia.sort((a, b) => (a.dia < b.dia ? -1 : 1))

  // ── O que esta no netsales e NAO no staging (por chave+item) ──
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
    .bind({ i: inicio, c: corte })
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

  const S = st.length ? st[0] : null
  const N = ns.length ? ns[0] : null

  return e.json(200, {
    success: true,
    corte: corte,
    staging: S
      ? {
          linhas: parseInt(S.l, 10) || 0,
          notas: parseInt(S.n, 10) || 0,
          mercadoria: r2(S.m),
          liquido: r2(S.liq),
        }
      : null,
    netsales: N
      ? {
          linhas: parseInt(N.l, 10) || 0,
          notas: parseInt(N.n, 10) || 0,
          mercadoria: r2(N.m),
          liquido: r2(N.liq),
        }
      : null,
    por_dia: porDia,
    no_netsales_sem_staging: faltando,
  })
})
