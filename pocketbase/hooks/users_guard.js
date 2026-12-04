// users_guard.js — barreira de privilégio na coleção `users`.
//
// PROBLEMA (medido em produção, 04/12/2026):
//   As regras de coleção do PocketBase não impedem que um usuário comum altere
//   o PRÓPRIO campo `role`: `updateRule` com `id = @request.auth.id` libera a
//   linha inteira e não existe regra por campo. Antes desta barreira:
//     - role=user PATCH /users/<seu id> {"role":"admin"}  -> 200  (ESCALAÇÃO)
//     - role=user DELETE /users/<qualquer id>             -> 204  (remoção)
//   A migration 1742900180 fechou list/view/create; este hook fecha update de
//   `role`/`active` e o delete.
//
// ESCOPO (regra do projeto): o JSVM roda cada callback em VM separado —
// declaração de topo NÃO é visível dentro do callback. Todo helper vive DENTRO
// do corpo de cada callback.
//
// REGRA:
//   admin|servico -> tudo liberado (gestão de usuários segue funcionando)
//   outros perfis -> create 403, delete 403, update só no próprio registro e
//                    sem tocar em `role` ou `active`.

console.log('[users_guard] arquivo carregado (v3)')

// Diagnóstico: confirma que o arquivo foi carregado e que os hooks de record
// existem neste runtime. Remover depois de validado.
routerAdd('GET', '/backend/v1/_diag/users_guard', (e) => {
  return e.json(200, {
    carregado: true,
    versao: 3,
    temOnRecordUpdateRequest: typeof onRecordUpdateRequest !== 'undefined',
    temOnRecordCreateRequest: typeof onRecordCreateRequest !== 'undefined',
    temOnRecordDeleteRequest: typeof onRecordDeleteRequest !== 'undefined',
  })
})

onRecordCreateRequest((e) => {
  let gestor = false
  if (e.auth) {
    const r = String(e.auth.get('role') || '')
    gestor = r === 'admin' || r === 'servico'
  }
  if (!gestor) {
    console.warn('[users_guard] create negado: ' + (e.auth ? e.auth.get('email') : 'anonimo'))
    throw new ApiError(403, 'Somente administradores podem criar usuários.')
  }
  return e.next()
}, 'users')

onRecordUpdateRequest((e) => {
  let gestor = false
  if (e.auth) {
    const r = String(e.auth.get('role') || '')
    gestor = r === 'admin' || r === 'servico'
  }
  if (!gestor) {
    const meuId = e.auth ? String(e.auth.get('id') || '') : ''
    const alvoId = String((e.record && e.record.get('id')) || '')
    if (!meuId || meuId !== alvoId) {
      console.warn(
        '[users_guard] update negado (registro alheio): ' +
          (e.auth ? e.auth.get('email') : 'anonimo'),
      )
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
  return e.next()
}, 'users')

onRecordDeleteRequest((e) => {
  let gestor = false
  if (e.auth) {
    const r = String(e.auth.get('role') || '')
    gestor = r === 'admin' || r === 'servico'
  }
  if (!gestor) {
    console.warn('[users_guard] delete negado: ' + (e.auth ? e.auth.get('email') : 'anonimo'))
    throw new ApiError(403, 'Somente administradores podem remover usuários.')
  }
  return e.next()
}, 'users')
