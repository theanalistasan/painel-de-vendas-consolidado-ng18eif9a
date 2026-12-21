// STUB VAZIO — rota /backend/v1/diag/usuarios-sap REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod (o QA de
// integração acusa "file not found on pod"). Sem routerAdd, a rota deixa de
// existir (404) no próximo deploy.
//
// A rota foi um diagnóstico de LEITURA que listou os 295 usuários do SAP B1
// (entidade `Users`) para o Silvio em 14/12/2026. Somente GET — nunca fez
// escrita no SAP. O resultado está em artifacts/usuarios-sap-b1-completo.csv.
