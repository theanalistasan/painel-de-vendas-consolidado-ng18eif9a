// 1742900110: remove o usuario de SERVICO criado para a validacao (1742900090)
// e as tabelas temporarias de diagnostico/restauracao.
//
// CONTEXTO: em 03/12/2026 o swap da consolidacao deixou vendas com 5.000 de
// 143.061 linhas. A restauracao foi feita pela rota temporaria
// /backend/v1/restore/vendas (removida do repositorio junto com esta limpeza),
// que reinseriu o staging em blocos resumiveis ate 143.061 = 143.061.
//
// Esta migration encerra o acesso temporario:
//   - remove o usuario svc.consolidacao@painel.interno
//   - dropa restore_progress (controle da restauracao, ja concluida)
//
// O segredo CONSOLIDACAO_SVC_PWD e' removido pelo operador pela API de secrets
// (migration nao tem acesso a escrita de segredos). Sem o usuario, o segredo
// remanescente nao autentica nada.
migrate(
  (app) => {
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'svc.consolidacao@painel.interno')
      app.delete(r)
      console.log('[1742900110] usuario de servico svc.consolidacao removido')
    } catch (e) {
      console.log('[1742900110] usuario de servico ausente ou erro: ' + String(e))
    }

    try {
      app.db().newQuery('DROP TABLE IF EXISTS restore_progress').execute()
      console.log('[1742900110] tabela restore_progress removida')
    } catch (e) {
      console.log('[1742900110] drop restore_progress: ' + String(e))
    }
  },
  (app) => {
    console.log('[1742900110] down: usuario e tabela de controle nao sao recriados')
  },
)
