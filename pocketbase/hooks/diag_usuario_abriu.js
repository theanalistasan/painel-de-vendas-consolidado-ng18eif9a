// STUB VAZIO — rota /backend/v1/diag/usuario-abriu REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod. Sem
// routerAdd, a rota deixa de existir (404) no deploy.
//
// O que ela provou (14/12/2026) — está na memória do projeto:
//  1) "Quem abriu" o pedido = `UserSign`. O Silvio confirmou pelo pedido 36263:
//     aberto pela Monica Cardoso Oliveira (monica.oliveira, Dept 5 Comercial).
//  2) `SalesPersonCode` é OUTRA coisa: é o vendedor atribuído comercialmente.
//     Nos pedidos de ATA aponta para a própria revenda (431 DIGITEC, 435
//     HARDTECH) mesmo quando quem digitou foi usuário interno.
//  3) Campos que NÃO existem em /Orders (-1000): UserSign2, OwnerCode,
//     CreationTime, DataOwnershipfield, U_Usuario, U_UserCode, U_Abriu,
//     U_Solicitante.
//  4) /Orders sem $select devolve 400 (não 502).
//
// Conclusão de negócio: os 797 registros de pedidos_abertos foram abertos por 9
// usuários, TODOS internos (Dept 5, 10, 9 e -2). Nenhum UserCode de Dept 14
// (ATA) ou 13 (REVENDA) abriu pedido.
