// 1742900120: tabela de trava da fase de SWAP da consolidacao.
//
// MOTIVO (incidente 03/12/2026): o swap nao era idempotente. O step leva
// 150-200s; um cliente que desiste e reenvia dispara DUAS execucoes do swap.
// Duas execucoes apagaram `vendas` (dois "vendas zerada em blocos" no log com
// 4ms de diferenca) e uma apagou o que a outra tinha inserido, colidindo em
// "UNIQUE constraint failed: vendas.id" e deixando vendas com 5.000 de 143.061.
//
// Esta tabela da uma posse EXCLUSIVA da fase de swap a uma unica execucao:
//   - INSERT OR IGNORE cria a linha id=1 com o token do dono
//   - quem le token diferente NAO executa o swap (devolve ao painel)
//   - token considerado abandonado apos 10 min (execucao morta) e' retomado
//   - liberado ao final por DELETE ... WHERE token = <meu token>
//
// CREATE TABLE IF NOT EXISTS: idempotente, nao toca em dado nenhum.
migrate(
  (app) => {
    try {
      app
        .db()
        .newQuery(
          'CREATE TABLE IF NOT EXISTS consolidacao_swap_lock (' +
            'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
            'token TEXT NOT NULL, ' +
            'taken_at TEXT NOT NULL)',
        )
        .execute()
      console.log('[1742900120] consolidacao_swap_lock pronta')
    } catch (e) {
      console.log('[1742900120] falha ao criar consolidacao_swap_lock: ' + String(e))
    }
  },
  (app) => {
    try {
      app.db().newQuery('DROP TABLE IF EXISTS consolidacao_swap_lock').execute()
    } catch (_) {}
  },
)
