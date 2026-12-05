// POST /backend/v1/netsales/limpar_liquido_falso
// Zera o valor_liquido de linhas gravadas pelo coletor (origem SAP_B1) em que
// o liquido ficou igual ao total_nf_sem_frete — sinal de que o imposto nao foi
// apurado e o valor foi inventado (liquido nunca e maior que a mercadoria).
//
// Preserva as linhas que vieram da planilha (origem != SAP_B1).
// {"acao":"preview"} mostra o que faria; {"acao":"limpar"} executa.
routerAdd('POST', '/backend/v1/netsales/limpar_liquido_falso', (e) => {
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
  const acao = String(body.acao || 'preview')

  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // Candidatos: vieram do SAP e o liquido ficou igual ao sem-frete (tolerancia 1 centavo)
  const cand = arrayOf(
    new DynamicModel({
      id: '',
      chave: '',
      item: '',
      merc: '',
      sf: '',
      liq: '',
    }),
  )
  $app
    .db()
    .newQuery(
      'SELECT id, chave_documento AS chave, codigo_item AS item, ' +
        'valor_mercadoria AS merc, total_nf_sem_frete AS sf, valor_liquido AS liq ' +
        "FROM netsales WHERE origem = 'SAP_B1' AND valor_liquido > 0 " +
        'AND total_nf_sem_frete > 0 ' +
        'AND ABS(valor_liquido - total_nf_sem_frete) < 0.02 ' +
        'ORDER BY chave_documento, codigo_item',
    )
    .all(cand)

  const lista = []
  for (let i = 0; i < cand.length; i++) {
    lista.push({
      id: cand[i].id,
      chave: cand[i].chave,
      item: cand[i].item,
      mercadoria: r2(cand[i].merc),
      sem_frete: r2(cand[i].sf),
      liquido_atual: r2(cand[i].liq),
    })
  }

  if (acao === 'preview') {
    return e.json(200, { success: true, encontrados: lista.length, candidatos: lista.slice(0, 20) })
  }

  if (acao !== 'limpar') {
    return e.json(400, { success: false, error: 'acao invalida: preview | limpar' })
  }

  const col = $app.findCollectionByNameOrId('netsales')
  let okN = 0
  let err = 0
  for (let i = 0; i < lista.length; i++) {
    try {
      const rec = $app.findRecordById(col, lista[i].id)
      rec.set('valor_liquido', 0)
      $app.save(rec)
      okN++
    } catch (_) {
      err++
    }
  }

  console.log('[netsales] liquido falso zerado em ' + okN + ' registros')
  return e.json(200, { success: err === 0, zerados: okN, erros: err, encontrados: lista.length })
})
