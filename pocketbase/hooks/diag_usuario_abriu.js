// STUB VAZIO — rota /backend/v1/diag/usuario-abriu REMOVIDA em 14/12/2026.
// Sem nenhum routerAdd aqui, a rota deixa de existir (404).
//
// O que ela provou (vale guardar):
//
// 1) O campo de "quem abriu" o pedido em /Orders do SAP B1 é **UserSign**.
//    O Silvio confirmou pelo pedido 36263: aberto pela Monica Cardoso Oliveira
//    (UserCode monica.oliveira, Department 5 Comercial) e o UserSign daquele
//    pedido resolve exatamente para ela.
//
// 2) `SalesPersonCode` é OUTRA coisa: é o vendedor a quem o pedido está
//    atribuído comercialmente. Nos pedidos de ATA ele aponta para a própria
//    revenda (431 DIGITEC, 435 HARDTECH) mesmo quando quem digitou foi um
//    usuário interno da Roland. NÃO confundir os dois.
//
// 3) Campos que NÃO existem em /Orders (derrubam a consulta com -1000):
//    UserSign2, OwnerCode, CreationTime, DataOwnershipfield, U_Usuario,
//    U_UserCode, U_Abriu, U_Solicitante.
//    Existem: UserSign, SalesPersonCode, CreationDate, UpdateDate, UpdateTime,
//    DocumentsOwner, Confirmed, DocumentStatus, Printed, DocTime, AttachmentEntry.
//
// 4) `/Orders` SEM `$select` devolve 400 (não 502): a entidade exige lista
//    explícita de campos. Varredura de 60 páginas numa requisição estoura o
//    gateway — paginar por parâmetro.
//
// CONCLUSÃO de negócio: os 797 registros de pedidos_abertos foram abertos por
// 9 usuários, TODOS internos da Roland (departamentos 5 Comercial, 10 Técnico,
// 9 Produtos e -2 Geral). NENHUM UserCode de Department 14 (ATA) ou 13
// (REVENDA) abriu pedido. Se o relatório agrupar por quem abriu, o grupo
// ATA/REVENDA fica vazio — o que existe nesses pedidos é vendedor ATA/REVENDA.
