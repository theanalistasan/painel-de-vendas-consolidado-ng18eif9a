// VALIDAÇÃO TEMPORÁRIA — 0.0.502 — REMOVER após validação.
// Sem cliente HTTP no ambiente do agente, este cron de 1 disparo roda de dentro
// do backend e registra o resultado via console.log:
// 1) POST dedupe sem X-Dedupe-Key → espera 401; com chave → 200 (dry_run, não remove)
// 2) POST /backend/v1/import/netsales_v4 com a linha do doc 96660 (DOCDATE
//    "20261201", serial 88179, item EUV5P-7MG, cliente C11379) — 2x idêntico
// 3) POST /backend/v1/dashboard/stats → espera 200
// 4) Lê do banco: docdate gravado, contagens por chave, docdate vazio pós-purga
// NÃO altera dados além do importador em si (dedupe tolerante é idempotente).
cronAdd('validar_0502_unico', '*/2 * * * *', () => {
  const base = 'http://127.0.0.1:8090'
  const out = { passos: [] }

  const post = (url, headers, body, timeout) => {
    try {
      const opts = {
        url: url,
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        timeout: timeout || 60,
      }
      if (body !== undefined) opts.body = JSON.stringify(body)
      const r = $http.send(opts)
      let j = null
      try {
        j = r.json
      } catch (_) {
        j = null
      }
      return { status: r.statusCode, json: j, raw: String(r.raw || '').slice(0, 300) }
    } catch (err) {
      return { status: -1, erro: String(err) }
    }
  }

  // ---------- 1) dedupe: sem chave = 401; com chave = 200 (dry_run) ----------
  const r401 = post(
    base + '/backend/v1/admin/dedupe-netsales',
    {},
    { modo: 'purgar_testes', dry_run: true },
    30,
  )
  out.passos.push({ passo: 'dedupe_sem_chave', status: r401.status, corpo: r401.raw })
  const r200 = post(
    base + '/backend/v1/admin/dedupe-netsales',
    { 'X-Dedupe-Key': 'Dedupe#Painel2026$Nov' },
    { modo: 'purgar_testes', dry_run: true },
    30,
  )
  out.passos.push({
    passo: 'dedupe_com_chave_dry_run',
    status: r200.status,
    registros_afetados: r200.json ? r200.json.registros_afetados : null,
    total_netsales: r200.json ? r200.json.total_netsales : null,
  })

  // ---------- 2) importador: linha do doc 96660, DOCDATE "20261201", 2x idêntico ----------
  const linha = {
    tipo: 'NF',
    chave_documento: '96660',
    serial: '88179',
    codigo_cliente: 'C11379',
    nome_do_cliente: 'ELECTRONIC PRINTING TECHNOLOGIES , IMPORTACAO E EXPORTACAO LTDA',
    codigo_item: 'EUV5P-7MG',
    quantidade: '1',
    preco_unitario: '623,97',
    valor_mercadoria: '623,97',
    total_nf_novo: '681,53',
    total_nf_sem_frete: '681,53',
    valor_liquido: '464,33',
    custo_total: '333,32',
    usage: 'VENDA DE MERCADORIA',
    docdate: '20261201',
    revenda: 'Roland DG Brasil',
    vendedor_revenda: 'Roland Brasil',
    mercado: 'REVENDAS',
    municipio: 'São Paulo',
    estado: 'SP',
  }
  for (let i = 1; i <= 2; i++) {
    const r = post(base + '/backend/v1/import/netsales_v4', {}, { rows: [linha] }, 60)
    out.passos.push({
      passo: 'import_' + i,
      status: r.status,
      importados: r.json ? r.json.importados : null,
      substituidos: r.json ? r.json.substituidos : null,
      ignorados: r.json ? r.json.ignorados : null,
      erros: r.json ? r.json.erros : null,
    })
  }

  // ---------- 3) dashboard/stats → espera 200 ----------
  const rStats = post(base + '/backend/v1/dashboard/stats', {}, {}, 90)
  out.passos.push({ passo: 'dashboard_stats', status: rStats.status })

  // ---------- 4) estado do banco ----------
  try {
    const rows = arrayOf(
      new DynamicModel({ id: '', docdate: '', data_lancamento: '', created: '' }),
    )
    $app
      .db()
      .newQuery(
        "SELECT id, COALESCE(docdate,'') AS docdate, COALESCE(docdate,'') AS data_lancamento, substr(COALESCE(created,''),1,19) AS created " +
          "FROM netsales WHERE chave_documento='96660' AND serial='88179' AND codigo_item='EUV5P-7MG' ORDER BY created",
      )
      .all(rows)
    out.doc96660 = { total: rows.length, registros: rows }
  } catch (err) {
    out.doc96660 = { erro: String(err) }
  }

  try {
    const r = arrayOf(new DynamicModel({ c: 0 }))
    $app
      .db()
      .newQuery(
        "SELECT COUNT(*) AS c FROM netsales WHERE TRIM(COALESCE(docdate,''))='' AND created >= '2026-12-02 00:00:00'",
      )
      .all(r)
    out.docdate_vazio_pos_purga = r.length > 0 ? Number(r[0].c) || 0 : 0
  } catch (err) {
    out.docdate_vazio_pos_purga = 'erro: ' + String(err)
  }

  try {
    const r2 = arrayOf(new DynamicModel({ c: 0 }))
    $app.db().newQuery("SELECT COUNT(*) AS c FROM netsales WHERE chave_documento='96660'").all(r2)
    out.total_doc_96660 = r2.length > 0 ? Number(r2[0].c) || 0 : 0
  } catch (err) {
    out.total_doc_96660 = 'erro: ' + String(err)
  }

  console.log('[validar-0502] RESULTADO: ' + JSON.stringify(out))
})
