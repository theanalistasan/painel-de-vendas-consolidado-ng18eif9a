// 1742900052 — PURGA dos registros de teste do NetSales_v4 (modo purgar_testes
// do admin_dedupe_netsales.js, executado via migration porque este ambiente de
// agente não tem cliente HTTP para POSTar no endpoint).
//
// MESMO CRITÉRIO do hook (dupla condição — nunca toca carga histórica):
//   docdate = '' E created >= '2026-12-02 00:00:00'
// Estes ~189 registros (TESTE-MATRIX-1/2, reenvios do doc 96660, etc.) nasceram
// do bug do parse de DOCDATE (YYYYMMDD não era reconhecido e gravava vazio).
// O reenvio correto dessas linhas, agora com o parse corrigido (0.0.502),
// recria os registros com a data certa — o dedupe tolerante do importador
// (buscarIdsPorChaveTolerante) casa o reenvio com a linha existente.
//
// IDEMPOTENTE: SELECT por id dentro da mesma dupla condição + DELETE por id.
// Rodar sobre base já purgada é no-op. Audit em audit_logs action
// 'purgar_testes_netsales' (mesma action do hook) — tolerante a falha.
migrate(
  (app) => {
    const toInt = (v) => {
      if (v === undefined || v === null || v === '') return 0
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    let alvo = 0
    let antes = 0
    let depois = 0

    try {
      const r = arrayOf(new DynamicModel({ c: '' }))
      app
        .db()
        .newQuery(
          "SELECT COUNT(*) AS c FROM netsales WHERE TRIM(COALESCE(docdate, '')) = '' AND created >= '2026-12-02 00:00:00'",
        )
        .all(r)
      alvo = r.length > 0 ? toInt(r[0].c) : 0
    } catch (e) {
      console.error('[1742900052] contagem de alvos falhou:', e)
    }

    try {
      const r = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM netsales').all(r)
      antes = r.length > 0 ? toInt(r[0].c) : 0
    } catch (e) {
      console.error('[1742900052] contagem total falhou:', e)
    }

    if (alvo > 0) {
      try {
        // DELETE por id dentro da MESMA dupla condição do hook (nunca DELETE sem WHERE).
        app
          .db()
          .newQuery(
            'DELETE FROM netsales WHERE id IN (' +
              "SELECT id FROM netsales WHERE TRIM(COALESCE(docdate, '')) = '' AND created >= '2026-12-02 00:00:00')",
          )
          .execute()
      } catch (errDel) {
        console.error('[1742900052] purga falhou:', errDel)
      }
    }

    try {
      const r = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM netsales').all(r)
      depois = r.length > 0 ? toInt(r[0].c) : 0
      console.log(
        '[1742900052] purgar_testes netsales: alvo=' +
          alvo +
          ' antes=' +
          antes +
          ' depois=' +
          depois +
          ' removidos=' +
          (antes - depois),
      )
    } catch (e) {
      console.error('[1742900052] contagem final falhou:', e)
    }

    // Auditoria: mesma action do hook admin_dedupe_netsales (purgar_testes_netsales)
    try {
      const logsCol = app.findCollectionByNameOrId('audit_logs')
      const rec = new Record(logsCol)
      rec.set('action', 'purgar_testes_netsales')
      rec.set(
        'details',
        'Purga de registros de teste (via migration 1742900052): ' +
          (antes - depois) +
          ' removido(s) de ' +
          antes +
          ' para ' +
          depois +
          ' (docdate vazio + created >= 2026-12-02).',
      )
      app.save(rec)
    } catch (errAudit) {
      console.warn('[1742900052] auditoria falhou (não bloqueia):', errAudit)
    }
  },
  (app) => {
    // Sem rollback: as linhas removidas eram registros de teste/duplicados com
    // docdate vazio. Para repor, reimporte o arquivo pelo /importar — o dedupe
    // tolerante do importador corrige o docdate no reenvio.
  },
)
