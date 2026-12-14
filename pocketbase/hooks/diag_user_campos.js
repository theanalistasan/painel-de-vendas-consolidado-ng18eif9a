// STUB VAZIO — rota /backend/v1/diag/user-campos REMOVIDA em 14/12/2026.
//
// Apagar o arquivo NÃO desregistra a rota instalada; o deploy só substitui um
// hook quando encontra arquivo no lugar. Sem nenhum routerAdd aqui, a rota
// deixa de existir (404).
//
// CONCLUSÃO (14/12/2026) — resolve o "U_name não existe":
// O SELECT do Silvio usa OUSR."USER_CODE" e OUSR."U_NAME". Isso é SQL do SAP B1,
// NÃO Service Layer. Na tabela OUSR:
//     U_NAME  = nome do usuário   -> na Service Layer é o campo `UserName`
//     USER_CODE                    -> na Service Layer é o campo `UserCode`
// O `U_NAME` NÃO é um campo customizado U_*. Por isso `$select=U_name` na
// entidade Users devolve -1000 "Property 'U_name' of 'User' is invalid".
//
// Não é preciso nenhuma consulta nova: os dois campos já estavam no CSV
// entregue (artifacts/usuarios-sap-b1.csv) e nos JSONs de diagnóstico.
//
// ARMADILHA registrada: nesta base, /Users('<code>') e
// $filter=UserCode eq '<code>' devolvem HTTP 400 (code 203 "Error in query
// syntax"). Só a varredura com $skip funciona.
