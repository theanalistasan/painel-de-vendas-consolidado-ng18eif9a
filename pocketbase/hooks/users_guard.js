// users_guard.js — barreira de privilégio na coleção `users`.
//
// POR QUE ESTE ARQUIVO EXISTE (incidente 04/12/2026):
//   As regras de coleção do PocketBase não conseguem impedir que um usuário
//   comum altere o PRÓPRIO campo `role`. `updateRule` com `id = @request.auth.id`
//   libera a linha inteira, e não há regra por campo. Medido em produção:
//     - role=user PATCH /users/<seu id> {"role":"admin"}  -> 200  (ESCALAÇÃO)
//     - role=user DELETE /users/<qualquer id>             -> 204  (remoção)
//   A migration 1742900180 fechou list/view/create, mas sozinha não fecha estes
//   dois. Esta barreira fecha, no servidor, antes de o registro ser gravado.
//
// REGRA APLICADA:
//   - admin|servico: tudo liberado (gestão de usuários continua funcionando).
//   - qualquer outro perfil:
//       create  -> 403 (não cria conta)
//       delete  -> 403 (não apaga conta)
//       update  -> só no PRÓPRIO registro, e SEM tocar em `role` ou `active`.
//                  Nome, avatar e afins continuam editáveis (tela de perfil).
//
// Não confia no cliente: qualquer requisição HTTP passa por aqui.

const PERFIS_GESTORES = ['admin', 'servico']

const ehGestor = (auth) => {
  if (!auth) return false
  const role = String(auth.get('role') || '')
  return PERFIS_GESTORES.indexOf(role) >= 0
}

const negar = (msg) => {
  throw new ApiError(403, msg)
}

// --- CREATE ---------------------------------------------------------------
onRecordCreateRequest((e) => {
  if (e.collection && e.collection.name === 'users') {
    if (!ehGestor(e.auth)) {
      console.warn('[users_guard] create negado para ' + (e.auth ? e.auth.get('email') : 'anonimo'))
      negar('Somente administradores podem criar usuários.')
    }
  }
  return e.next()
}, 'users')

// --- UPDATE ---------------------------------------------------------------
onRecordUpdateRequest((e) => {
  if (e.collection && e.collection.name === 'users') {
    if (!ehGestor(e.auth)) {
      // 1) só o próprio registro
      const meuId = e.auth ? String(e.auth.get('id') || '') : ''
      const alvoId = String((e.record && e.record.get('id')) || '')
      if (!meuId || meuId !== alvoId) {
        negar('Você só pode alterar o seu próprio perfil.')
      }
      // 2) não pode mexer em role nem em active
      //    Compara o valor que o cliente enviou com o que está gravado.
      const roleAtual = String(e.record.get('role') || '')
      const activeAtual = !!e.record.get('active')
      const pedido = (e.requestInfo() && e.requestInfo().body) || {}
      if (Object.prototype.hasOwnProperty.call(pedido, 'role')) {
        const rolePedido = String(pedido['role'] === null ? '' : pedido['role'])
        if (rolePedido !== roleAtual) {
          console.warn(
            '[users_guard] tentativa de escalacao: ' +
              (e.auth ? e.auth.get('email') : '?') +
              ' ' +
              roleAtual +
              ' -> ' +
              rolePedido,
          )
          negar('Você não pode alterar o seu próprio nível de acesso.')
        }
      }
      if (Object.prototype.hasOwnProperty.call(pedido, 'active')) {
        const activePedido = !!pedido['active']
        if (activePedido !== activeAtual) {
          negar('Você não pode alterar o seu próprio status de acesso.')
        }
      }
    }
  }
  return e.next()
}, 'users')

// --- DELETE ---------------------------------------------------------------
onRecordDeleteRequest((e) => {
  if (e.collection && e.collection.name === 'users') {
    if (!ehGestor(e.auth)) {
      console.warn('[users_guard] delete negado para ' + (e.auth ? e.auth.get('email') : 'anonimo'))
      negar('Somente administradores podem remover usuários.')
    }
  }
  return e.next()
}, 'users')
