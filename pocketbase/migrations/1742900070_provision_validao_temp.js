// 1742900070: provisiona um usuário TEMPORÁRIO de validação (role admin).
//
// Motivo: as rotas POST /backend/v1/vendas/consolidar e /backend/v1/admin/estoque/coletar-sap
// exigem role admin|servico. A conta svc-consolidador está com senha aleatória
// (migration 0042 rodou sem SVC_CONSOLIDADOR_PASSWORD), então ela não serve para
// validar por HTTP. Este usuário permite validar os dois defeitos sem tocar em
// conta de pessoa alguma.
//
// Senha: vem do segredo VALIDACAO_TEMP_PWD (nunca no código). Se o segredo não
// existir, a migration NÃO cria o usuário.
//
// REMOVER depois da validação: migration 1742900080 apaga este usuário e o
// segredo é deletado pelo operador. Não é conta de uso contínuo.
migrate(
  (app) => {
    const senha = String($secrets.get('VALIDACAO_TEMP_PWD') || '').trim()
    if (!senha) {
      console.log('[1742900070] VALIDACAO_TEMP_PWD ausente — usuário temporário não criado')
      return
    }

    const email = 'validacao.temp@painel.interno'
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
    record.set('name', 'Validação Temporária')
    record.set('role', 'admin')
    record.set('active', true)
    record.set('emailVisibility', false)
    app.save(record)

    console.log('[1742900070] usuário temporário ' + (criado ? 'criado' : 'atualizado'))
  },
  (app) => {
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'validacao.temp@painel.interno')
      app.delete(r)
    } catch (_) {}
  },
)
