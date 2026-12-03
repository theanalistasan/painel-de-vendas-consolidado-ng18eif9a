// 1742900150: redefine a senha da conta de VALIDACAO (validacao.temp) a partir
// do segredo VALIDACAO_TEMP_PWD, para o teste de ponta a ponta da consolidacao.
//
// MOTIVO: a 1742900070 criou a conta lendo VALIDACAO_TEMP_PWD, mas rodou quando
// o segredo ainda era outro, entao a senha atual do registro nao corresponde ao
// valor vigente. Como migrations aplicadas nao reexecutam, esta redefine.
//
// ESCOPO: apenas validacao.temp@painel.interno (conta tecnica). A 1742900160
// REMOVE a conta ao fim do teste. Nenhuma conta de pessoa e' tocada.
migrate(
  (app) => {
    const senha = String($secrets.get('VALIDACAO_TEMP_PWD') || '').trim()
    if (!senha) {
      console.log('[1742900150] VALIDACAO_TEMP_PWD ausente — senha NAO alterada')
      return
    }
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'validacao.temp@painel.interno')
      r.setPassword(senha)
      app.save(r)
      console.log('[1742900150] senha de validacao.temp redefinida (role=' + r.get('role') + ')')
    } catch (e) {
      console.log('[1742900150] falha: ' + String(e))
    }
  },
  (app) => {
    console.log('[1742900150] down: senha nao e revertida')
  },
)
