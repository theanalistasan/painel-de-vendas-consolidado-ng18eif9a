// STUB VAZIO — rota /backend/v1/diag/usuarios-uname REMOVIDA em 14/12/2026.
//
// Apagar o arquivo NÃO desregistra a rota instalada; o deploy só substitui um
// hook quando encontra arquivo no lugar. Sem nenhum routerAdd aqui, a rota
// deixa de existir (404).
//
// CONCLUSÃO (14/12/2026): `U_name` não existe na entidade Users — o SAP
// responde HTTP 400 / code -1000 "Property 'U_name' of 'User' is invalid".
// A lista de campos U_* realmente disponíveis em Users está registrada no
// stub diag_u_name_onde.js e na memória do projeto.
