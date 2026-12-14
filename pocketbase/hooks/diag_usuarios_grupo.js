// STUB VAZIO — rota /backend/v1/diag/usuarios-grupo REMOVIDA em 14/12/2026.
//
// Apagar o arquivo NÃO desregistra a rota instalada no backend; o deploy só
// substitui um hook quando encontra arquivo no lugar. Este arquivo, SEM
// nenhum routerAdd, é o que faz a rota deixar de existir (responde 404).
//
// Era um diagnóstico temporário de leitura que trouxe Group e Department dos
// 295 usuários do SAP B1 (entidades Users, UserGroups e Departments).
// Somente GET — nunca fez escrita no SAP.
//
// CONCLUSÃO ENTREGUE (14/12/2026): o "grupo" de usuário da entidade Users é só
// ug_Regular / ug_Deleted — NÃO tem relação com ATA/REVENDA/SUSPECT/PROSPECT.
// Essa classificação é o Departamento (Department): 14 = ATA, 13 = Revenda.
// Os três pedidos (hardtech.roland, digitec.roland, lombok.roland) estão em
// Department 14 (ATA), e os três clientes estão como ATA em tipos_cliente.
