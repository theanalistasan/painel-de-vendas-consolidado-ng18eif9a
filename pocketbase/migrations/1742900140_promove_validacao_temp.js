// 1742900140: promove TEMPORARIAMENTE a conta de validacao a admin para o
// teste de ponta a ponta da consolidacao apos as correcoes de 03/12/2026.
//
// POR QUE: as rotas /consolidar e /consolidar/step exigem role admin|servico.
// O usuario de servico dedicado foi removido na limpeza (1742900110) e nao sera
// recriado. O tecnico precisa executar a consolidacao UMA vez para provar que a
// trava de swap e a retomada segura funcionam.
//
// ESCOPO: apenas `validacao.temp@painel.interno`, criada na 1742900070.
// A migration 1742900150 REVERTE para 'user'. Nao toca em conta de pessoa.
migrate(
  (app) => {
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'validacao.temp@painel.interno')
      const atual = String(r.get('role') || '')
      r.set('role', 'admin')
      app.save(r)
      console.log('[1742900140] validacao.temp promovida a admin (era ' + atual + ')')
    } catch (e) {
      console.log('[1742900140] falha: ' + String(e))
    }
  },
  (app) => {
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'validacao.temp@painel.interno')
      r.set('role', 'user')
      app.save(r)
    } catch (_) {}
  },
)
