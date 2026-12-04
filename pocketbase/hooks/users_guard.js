// users_guard.js — barreira de privilégio na coleção `users`.
//
// POR QUE ESTE ARQUIVO EXISTE (incidente 04/12/2026):
//   As regras de coleção do PocketBase não impedem que um usuário comum altere
//   o PRÓPRIO campo `role`. `updateRule` com `id = @request.auth.id` libera a
//   linha inteira e não existe regra por campo. Medido em produção antes desta
//   correção:
//     - role=user PATCH /users/<seu id> {"role":"admin"}  -> 200  (ESCALAÇÃO)
//     - role=user DELETE /users/<qualquer id>             -> 204  (remoção)
//   A migration 1742900180 fechou list/view/create; esta barreira fecha update
//   de `role`/`active` e o delete.
//
// ESCOPO (0.0.515, regra do projeto): o JSVM executa cada callback em um VM
// separado — declaração de topo NÃO é visível dentro do callback. Todo helper
// vive DENTRO do corpo de cada callback. Nada de função compartilhada aqui.
//
// REGRA:
//   admin|servico -> tudo liberado (gestão de usuários segue funcionando)
//   outros perfis -> create 403, delete 403, update só no próprio registro e
//                    sem tocar em `role` ou `active`.

// --- CREATE ---------------------------------------------------------------
onRecordCreateRequest((e) => {
  if (e.collection && e.collection.name === 'users') {
    let gestor = false
    if (e.auth) {
      const r = String(e.auth.get('role') || '')
      gestor = r === 'admin' || r === 'servico'
    }
    if (!gestor) {
      console.warn('[users_guard] create negado para ' + (e.auth ? e.auth.get('email') : 'anonimo'))
      throw new ApiError(403, 'Somente administradores podem criar usuários.')
    }
  }
  return e.next()
}, 'users')

// --- UPDATE ---------------------------------------------------------------
onRecordUpdateRequest((e) => {
  if (e.collection && e.collection.name === 'users') {
    let gestor = false
    if (e.auth) {
      const r = String(e.auth.get('role') || '')
      gestor = r === 'admin' || r === 'servico'
    }
    if (!gestor) {
      const meuId = e.auth ? String(e.auth.get('id') || '') : ''
      const alvoId = String((e.record && e.record.get('id')) || '')
      if (!meuId || meuId !== alvoId) {
        throw new ApiError(403, 'Você só pode alterar o seu próprio perfil.')
      }
      const roleAtual = String(e.record.get('role') || '')
      const activeAtual = !!e.record.get('active')
      let pedido = {}
      try {
        const info = e.requestInfo()
        pedido = (info && info.body) || {}
      } catch (_) {
        pedido = {}
      }
      if (Object.prototype.hasOwnProperty.call(pedido, 'role')) {
        const rolePedido = pedido['role'] === null ? '' : String(pedido['role'])
        if (rolePedido !== roleAtual) {
          console.warn(
            '[users_guard] escalacao bloqueada: ' +
              (e.auth ? e.auth.get('email') : '?') +
              ' ' +
              roleAtual +
              ' -> ' +
              rolePedido,
          )
          throw new ApiError(403, 'Você não pode alterar o seu próprio nível de acesso.')
        }
      }
      if (Object.prototype.hasOwnProperty.call(pedido, 'active')) {
        if (!!pedido['active'] !== activeAtual) {
          throw new ApiError(403, 'Você não pode alterar o seu próprio status de acesso.')
        }
      }
    }
  }
  return e.next()
}, 'users')

// --- DELETE ---------------------------------------------------------------
onRecordDeleteRequest((e) => {
  if (e.collection && e.collection.name === 'users') {
    let gestor = false
    if (e.auth) {
      const r = String(e.auth.get('role') || '')
      gestor = r === 'admin' || r === 'servico'
    }
    if (!gestor) {
      console.warn('[users_guard] delete negado para ' + (e.auth ? e.auth.get('email') : 'anonimo'))
      throw new ApiError(403, 'Somente administradores podem remover usuários.')
    }
  }
  return e.next()
}, 'users')
