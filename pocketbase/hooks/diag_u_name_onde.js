// STUB VAZIO — rota /backend/v1/diag/u-name-onde REMOVIDA em 21/12/2026.
//
// Apagar o arquivo NÃO desregistra a rota instalada no pod: o QA de integração
// acusa "file not found on pod" e a rota continua respondendo. Só um arquivo
// no lugar, SEM routerAdd, faz a rota deixar de existir (404) no deploy.
//
// Conclusão que a rota entregou (14/12/2026): `U_name` NÃO existe em nenhuma
// entidade; na Service Layer é `UserName`. A lista completa dos campos U_* que
// realmente existem em Users está na memória do projeto (seção "SAP B1 —
// lições dos diagnósticos removidos").
