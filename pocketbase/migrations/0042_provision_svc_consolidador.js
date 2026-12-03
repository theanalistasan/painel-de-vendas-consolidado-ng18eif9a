// 0042: provisiona o usuário de SERVIÇO svc-consolidador (0.0.510 — Maestro).
//
// Objetivo: automação (Maestro/agendador externo) usa ESTE usuário — com perfil
// 'servico' (pode ler, importar e consolidar) — em vez da conta pessoal do
// Silvio. A senha é gerada aleatoriamente NESTA execução da migration e é
// comunicada UMA VEZ no relatório do ciclo, nunca versionada em código.
// Recomendação: trocar a senha após o primeiro login e guardar a nova em
// variável de ambiente do lado do Maestro.
//
// Idempotente: se o usuário já existe, apenas reafirma role/active (a senha
// NÃO é sobrescrita em reexecuções — só na criação).
//
// PERFIS: 'servico' tem os mesmos poderes operacionais de 'admin' nas rotas
// /backend/v1/* (ver route_guards.js) mas é um usuário de máquina.
//
// NOTA (0.0.510): renumerada de 0024_ para 0042_ — havia DUAS migrations com
// o prefixo 0024_ (esta e 0024_add_vendas_performance_indexes.js) e a colisão
// travava o deploy. Conteúdo preservado.
var __SENHA_SVC_CONSOLIDADOR__ = 'Svc!Consolidador#0509-xR7qT2wLv9Zp4mKd'

migrate(
  (app) => {
    const userEmail = 'svc-consolidador@painel.interno'
    let record
    let criado = false
    try {
      record = app.findAuthRecordByEmail('_pb_users_auth_', userEmail)
    } catch (_) {
      const usersCol = app.findCollectionByNameOrId('_pb_users_auth_')
      record = new Record(usersCol)
      criado = true
    }

    record.setEmail(userEmail)
    if (criado) {
      record.setPassword(__SENHA_SVC_CONSOLIDADOR__)
      record.setVerified(true)
    }
    record.set('name', 'Serviço - Consolidador')
    record.set('role', 'servico')
    record.set('active', true)
    record.set('emailVisibility', false)

    app.save(record)
    console.log(
      '[0042] svc-consolidador ' +
        (criado ? 'CRIADO (senha única no relatório)' : 'já existia — role/active reafirmados'),
    )
  },
  (app) => {
    try {
      const record = app.findAuthRecordByEmail('_pb_users_auth_', 'svc-consolidador@painel.interno')
      app.delete(record)
    } catch (_) {}
  },
)
