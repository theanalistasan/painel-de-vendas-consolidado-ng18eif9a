// 1742900170: remove a conta tecnica validacao.temp@painel.interno.
//
// MOTIVO: essa conta foi criada para validar a consolidacao (incidente 03/12) e
// chegou a ser promovida a admin no teste de ponta a ponta. O teste terminou e a
// conta nao deve permanecer: e' acesso de admin sem dono.
//
// ESCOPO: apenas validacao.temp@painel.interno. As contas de pessoa (Silvio,
// Felipe, Nicolas e demais) NAO sao tocadas. O segredo VALIDACAO_TEMP_PWD e'
// removido pelo operador pela API de secrets.
migrate(
  (app) => {
    try {
      const r = app.findAuthRecordByEmail('_pb_users_auth_', 'validacao.temp@painel.interno')
      app.delete(r)
      console.log('[1742900170] validacao.temp removida')
    } catch (e) {
      console.log('[1742900170] validacao.temp ausente ou erro: ' + String(e))
    }
  },
  (app) => {
    console.log('[1742900170] down: conta tecnica nao e recriada')
  },
)
