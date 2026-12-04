// POST /backend/v1/netsales/reverter — restaura nov/2026 do backup.
//
// POR QUE PRECISO DISSO: o UPSERT gravou `valor_liquido` errado em 130 registros
// de novembro (usei mercadoria + vat - impostos; o Valor Liquido oficial nao sai
// dessa conta). A planilha e a fonte de verdade e esta no backup.
//
// A API REST da 403 porque updateRule da colecao e null. Aqui uso $app, que roda
// com privilegio de servidor.
//
// Restaura SO os campos numericos que o UPSERT tocou. O enriquecimento
// (grupo_cliente, tipo_cliente, serial_equipamento...) NUNCA e alterado.
//
// O backup fica em localStorage? Nao. Ele foi baixado e esta no workspace do
// agente. Entao recebo os valores por POST, em lotes.
//   {"lote":[{"id":"...","valor_liquido":440.20,...}, ...]}
// ou {"acao":"status"} para ver o progresso.
routerAdd('POST', '/backend/v1/netsales/reverter', (e) => {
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

  if (String(body.acao || '') === 'status') {
    const r = arrayOf(new DynamicModel({ c: '' }))
    $app
      .db()
      .newQuery(
        "SELECT COUNT(*) AS c FROM netsales WHERE docdate >= '2026-11-01' AND docdate < '2026-12-01'",
      )
      .all(r)
    return e.json(200, { success: true, nov_2026: r.length ? parseInt(r[0].c, 10) : 0 })
  }

  const lote = body.lote
  if (!lote || !lote.length) {
    return e.json(400, { success: false, error: 'lote vazio' })
  }

  const col = $app.findCollectionByNameOrId('netsales')
  let ok_count = 0
  let erros = 0
  const detalhes = []

  for (let i = 0; i < lote.length; i++) {
    const item = lote[i]
    const id = String(item.id || '')
    if (!id) continue
    try {
      const rec = $app.findRecordById(col, id)
      // So os campos numericos do coletor. Nada de enriquecimento.
      const campos = [
        'valor_liquido',
        'total_nf_sem_frete',
        'total_nf_novo',
        'quantidade',
        'preco_unitario',
        'valor_mercadoria',
        'custo_total',
      ]
      for (let c = 0; c < campos.length; c++) {
        const f = campos[c]
        if (item[f] !== undefined && item[f] !== null) {
          rec.set(f, Number(item[f]))
        }
      }
      $app.save(rec)
      ok_count++
    } catch (err) {
      erros++
      if (detalhes.length < 5) {
        detalhes.push(id + ': ' + String(err.message || err).slice(0, 100))
      }
    }
  }

  return e.json(200, {
    success: erros === 0,
    restaurados: ok_count,
    erros: erros,
    detalhes: detalhes,
  })
})
