// STUB VAZIO — rota /backend/v1/diag/usuarios-grupo REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod. Sem
// routerAdd, a rota deixa de existir (404) no deploy.
//
// Conclusão que a rota entregou (14/12/2026): o "grupo" de usuário da entidade
// Users é só ug_Regular / ug_Deleted e NÃO tem relação com ATA/REVENDA/
// SUSPECT/PROSPECT. Essa classificação é o Departamento: 14 = ATA, 13 =
// Revenda. Os três pedidos (hardtech.roland, digitec.roland, lombok.roland)
// estão em Department 14 (ATA), e os três clientes estão como ATA em
// tipos_cliente.
