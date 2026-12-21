// STUB VAZIO — rota /backend/v1/diag/usuarios-uname REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod. Sem
// routerAdd, a rota deixa de existir (404) no deploy.
//
// Conclusão (14/12/2026): `U_name` não existe na entidade Users — o SAP
// responde HTTP 400 / code -1000 "Property 'U_name' of 'User' is invalid".
// A lista dos campos U_* que realmente existem está na memória do projeto
// (seção "SAP B1 — lições dos diagnósticos removidos").
