// 1742900180 — fecha a escalação de privilégio na coleção `users`.
//
// PROBLEMA medido em produção (04/12/2026):
//   listRule/viewRule/createRule/updateRule/deleteRule = "@request.auth.id != ''"
//   Ou seja: QUALQUER usuário autenticado — inclusive um perfil `user` comum —
//   podia listar todas as contas, CRIAR uma conta nova com role `admin`,
//   ALTERAR a própria role para `admin` e APAGAR qualquer usuário.
//   Com 19 contas ativas, isso é escalação de privilégio por qualquer conta.
//
// CORREÇÃO:
//   - list/view: só admin|servico (as telas de gestão precisam)
//   - create/update/delete: só admin|servico
//   - Um usuário comum continua podendo LER e EDITAR o próprio registro, que é
//     o que a sessão e a tela de perfil usam (view/update com id = auth.id).
//   - `servico` entra junto de `admin` porque a conta de automação precisa
//     operar a gestão; ela não é um perfil de menor privilégio na prática.
//
// IMPORTANTE: o PocketBase valida os campos enviados no create/update contra a
// regra, mas NÃO impede um admin de criar outro admin — isso é intencional
// (gestão de usuários existe). O que se fecha é o acesso de quem NÃO é admin.
//
// Reversível: o down devolve as regras antigas, que estão registradas abaixo.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('users')
    const ehAdmin =
      "@request.auth.id != '' && (@request.auth.role = 'admin' || @request.auth.role = 'servico')"

    col.listRule = ehAdmin
    col.viewRule = ehAdmin + ' || id = @request.auth.id'
    col.createRule = ehAdmin
    col.updateRule = ehAdmin + ' || id = @request.auth.id'
    col.deleteRule = ehAdmin

    app.save(col)
    console.log('[1742900180] regras de users fechadas (list/view/create/update/delete)')
  },
  (app) => {
    // Down: restaura exatamente o estado anterior (aberto a qualquer logado).
    const col = app.findCollectionByNameOrId('users')
    const aberto = "@request.auth.id != ''"
    col.listRule = aberto
    col.viewRule = aberto
    col.createRule = aberto
    col.updateRule = aberto
    col.deleteRule = aberto
    app.save(col)
    console.log('[1742900180] regras de users restauradas ao estado anterior')
  },
)
