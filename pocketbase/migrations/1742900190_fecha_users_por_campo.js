// 1742900190 — fecha escalação de privilégio em `users` SEM depender de hooks.
//
// HISTÓRICO (04/12/2026):
//   A migration 1742900180 fechou list/view/create, mas NÃO resolveu os dois
//   furos que importam, porque o PocketBase não tem regra por campo:
//     - role=user PATCH /users/<seu id> {"role":"admin"}  -> 200 (ESCALAÇÃO)
//     - role=user DELETE /users/<qualquer id>             -> 204 (remoção)
//   Tentei um hook onRecordUpdateRequest; neste runtime ele não intercepta (a
//   barreira nunca rodou). A solução correta é na própria regra, usando o
//   predicado `@request.body.<campo>:isset`, que o PocketBase avalia contra o
//   corpo da requisição ANTES de gravar.
//
// REGRAS NOVAS:
//   list   -> admin|servico
//   view   -> admin|servico OU o próprio registro
//   create -> admin|servico
//   update -> admin|servico OU (próprio registro E sem `role`/`active` no corpo)
//   delete -> admin|servico
//
// Isso mantém a tela de Gestão de Usuários funcionando para admin e garante que
// um perfil `user` não consiga se promover nem apagar ninguém, nem por API
// direta. `active` entra no mesmo bloqueio: desativar-se também é privilégio.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('users')
    const gestor = "@request.auth.role = 'admin' || @request.auth.role = 'servico'"

    col.listRule = "@request.auth.id != '' && (" + gestor + ')'
    col.viewRule = "@request.auth.id != '' && ((" + gestor + ') || id = @request.auth.id)'
    col.createRule = "@request.auth.id != '' && (" + gestor + ')'
    col.updateRule =
      "@request.auth.id != '' && ((" +
      gestor +
      ') || (id = @request.auth.id && ' +
      '@request.body.role:isset = false && ' +
      '@request.body.active:isset = false && ' +
      '@request.body.verified:isset = false))'
    col.deleteRule = "@request.auth.id != '' && (" + gestor + ')'

    app.save(col)
    console.log('[1742900190] regras de users com bloqueio de role/active no corpo')
  },
  (app) => {
    const col = app.findCollectionByNameOrId('users')
    const aberto = "@request.auth.id != ''"
    col.listRule = aberto
    col.viewRule = aberto
    col.createRule = aberto
    col.updateRule = aberto
    col.deleteRule = aberto
    app.save(col)
    console.log('[1742900190] regras de users restauradas (estado anterior)')
  },
)
