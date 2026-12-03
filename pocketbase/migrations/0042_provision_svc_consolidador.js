// 0042: provisiona o usuário de SERVIÇO svc-consolidador (0.0.510 — Maestro).
//
// Objetivo: automação (Maestro/agendador externo) usa ESTE usuário — com perfil
// 'servico' (pode ler, importar e consolidar) — em vez da conta pessoal do
// Silvio. A senha NÃO fica no código: vem do ambiente ($os.getenv) e é
// comunicada UMA VEZ no relatório do ciclo, nunca versionada.
//
// CORREÇÃO 0.0.510 (erro anterior "role: Invalid value servico"): o campo
// `role` da coleção users era um select com APENAS ['admin','user'] — gravar
// 'servico' nele quebrava a migration. A própria migration estende as opções
// do select (adiciona 'servico') ANTES de criar o usuário, na mesma execução.
//
// Idempotente: se o usuário já existe, apenas reafirma role/active (a senha
// NÃO é sobrescrita em reexecuções — só na criação).
//
// PERFIS: 'servico' tem os mesmos poderes operacionais de 'admin' nas rotas
// /backend/v1/* (ver route_guards.js) mas é um usuário de máquina.
//
// NOTA (0.0.510): renumerada de 0024_ para 0042_ — havia DUAS migrations com
// o prefixo 0024_ (esta e 0024_add_vendas_performance_indexes.js) e a colisão
// travava o deploy. Conteúdo preservado, corrigido no lugar.
migrate(
  (app) => {
    const usersCol = app.findCollectionByNameOrId('_pb_users_auth_')

    // 1) Estende as opções do select `role` para aceitar 'servico'.
    const roleField = usersCol.fields.getByName('role')
    if (roleField && roleField.values) {
      if (roleField.values.indexOf('servico') === -1) {
        roleField.values.push('servico')
        app.save(usersCol)
        console.log('[0042] select role estendido: +servico')
      }
    } else {
      console.warn('[0042] campo role não encontrado ou sem values — não foi possível estender')
    }

    // 2) Provisiona o usuário com senha vinda do AMBIENTE (nunca no código).
    const userEmail = 'svc-consolidador@painel.interno'
    let record
    let criado = false
    try {
      record = app.findAuthRecordByEmail('_pb_users_auth_', userEmail)
    } catch (_) {
      record = new Record(usersCol)
      criado = true
    }

    record.setEmail(userEmail)
    if (criado) {
      const senhaEnv = ($os.getenv('SVC_CONSOLIDADOR_PASSWORD') || '').trim()
      if (senhaEnv) {
        record.setPassword(senhaEnv)
      } else {
        // Fallback (run_qa aplicou a migration num contexto sem env visível):
        // gera senha ALEATÓRIA de 32 chars — nunca versionada nem previsível.
        // O valor NÃO será conhecível no relatório; para definir uma senha
        // conhecida, o admin reseta a senha do usuário no PocketBase.
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*'
        let rand = ''
        for (let i = 0; i < 32; i++) {
          rand += chars.charAt(Math.floor(Math.random() * chars.length))
        }
        record.setPassword(rand)
        console.log(
          '[0042] SVC_CONSOLIDADOR_PASSWORD ausente — senha ALEATÓRIA gerada (não conhecível fora deste boot).',
        )
      }
      record.setVerified(true)
    }
    record.set('name', 'Serviço - Consolidador')
    record.set('role', 'servico')
    record.set('active', true)
    record.set('emailVisibility', false)

    app.save(record)
    console.log(
      '[0042] svc-consolidador ' +
        (criado ? 'CRIADO (senha via ambiente)' : 'já existia — role/active reafirmados'),
    )
  },
  (app) => {
    try {
      const record = app.findAuthRecordByEmail('_pb_users_auth_', 'svc-consolidador@painel.interno')
      app.delete(record)
    } catch (_) {}
  },
)
