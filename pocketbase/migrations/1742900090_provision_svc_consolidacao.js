// 1742900090: provisiona usuario de SERVICO para executar a consolidacao.
//
// CONTEXTO (03/12/2026): a consolidacao exige role admin|servico. O lock preso foi
// liberado pela migration 1742900080, mas a execucao ficou sem operador: as contas
// humanas sao admin e o usuario de teste e' role user. O Silvio autorizou criar um
// usuario de servico dedicado, a ser REMOVIDO depois da validacao.
//
// Escopo minimo: role 'servico' (nao 'admin') — atende consolidar e o grupo admin/*,
// e e' o perfil previsto em route_guards.js para automacao.
//
// Senha: vem do segredo CONSOLIDACAO_SVC_PWD (nunca no codigo). Sem o segredo, a
// migration NAO cria o usuario.
//
// REMOCAO: migration 1742900091 apaga este usuario; o segredo e' deletado pelo
// operador. Nao e' conta de uso continuo.
migrate(
  (app) => {
    const senha = String($secrets.get('CONSOLIDACAO_SVC_PWD') || '').trim()
    if (!senha) {
      console.log('[1742900090] CONSOLIDACAO_SVC_PWD ausente — usuario de servico NAO criado')
      return
    }

    const email = 'svc.consolidacao@painel.interno'
    let record
    let criado = false
    try {
      record = app.findAuthRecordByEmail('_pb_users_auth_', email)
    } catch (_) {
      const usersCol = app.findCollectionByNameOrId('_pb_users_auth_')
      record = new Record(usersCol)
      criado = true
    }

    record.setEmail(email)
    record.setPassword(senha)
    record.setVerified(true)
    record.set('name', 'Servico Consolidacao')
    record.set('role', 'servico')
    record.set('active', true)
    record.set('emailVisibility', false)
    app.save(record)

    console.log('[1742900090] usuario de servico ' + (criado ? 'criado' : 'atualizado'))
  },
  (app) => {
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'svc.consolidacao@painel.interno')
      app.delete(r)
    } catch (_) {}
  },
)
