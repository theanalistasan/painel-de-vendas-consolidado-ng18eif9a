// POST /backend/v1/netsales/reset_apurado
//
// TEMPORARIO (22/12/2026). A consolidacao das 21:06 reconstruiu dezembro sem
// imposto (584 linhas com imp_10=0) mas manteve imposto_apurado=1 — a fila do
// backfill fica vazia. Esta rota zera imposto_apurado no periodo para o
// netsales_backfill_impostos.js voltar a visitar essas notas.
//
// Body: {"de":"2026-12-01","ate":"2026-12-31","aplicar":true}
routerAdd('POST', '/backend/v1/netsales/reset_apurado', (e) => {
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

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}
  const de = String(body.de || '')
  const ate = String(body.ate || '')
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(de) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(ate)) {
    return e.json(400, { success: false, error: 'de/ate invalidos (AAAA-MM-DD)' })
  }
  const aplicar = body.aplicar === true || body.aplicar === 'true'

  const cnt = arrayOf(new DynamicModel({ c: '' }))
  try {
    $app
      .db()
      .newQuery(
        'SELECT COUNT(DISTINCT chave_documento) AS c FROM netsales ' +
          'WHERE docdate >= {:de} AND docdate <= {:ate} ' +
          'AND (imp_10 IS NULL OR imp_10 = 0) AND COALESCE(imposto_apurado,0) = 1',
      )
      .bind({ de: de, ate: ate + ' 23:59:59' })
      .all(cnt)
  } catch (err) {
    return e.json(500, { success: false, error: String(err) })
  }
  const notas = cnt.length ? parseInt(cnt[0].c, 10) || 0 : 0

  if (!aplicar) {
    return e.json(200, { success: true, aplicar: false, notas_a_reabrir: notas })
  }

  try {
    $app
      .db()
      .newQuery(
        'UPDATE netsales SET imposto_apurado = 0 ' +
          'WHERE docdate >= {:de} AND docdate <= {:ate} ' +
          'AND (imp_10 IS NULL OR imp_10 = 0)',
      )
      .bind({ de: de, ate: ate + ' 23:59:59' })
      .execute()
  } catch (err) {
    return e.json(500, { success: false, error: String(err) })
  }

  return e.json(200, { success: true, aplicar: true, notas_reabertas: notas })
})
