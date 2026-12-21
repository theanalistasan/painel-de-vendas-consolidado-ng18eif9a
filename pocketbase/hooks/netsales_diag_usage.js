// STUB VAZIO — rota /backend/v1/netsales/diag_usage REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod. Sem
// routerAdd, a rota deixa de existir (404) no próximo deploy.
//
// Era uma sonda do caso do código "36" no campo Usage: ela CRIAVA e APAGAVA
// consultas salvas no SAP (SQLQueries) a cada chamada, por isso não podia
// continuar publicada. Removida originalmente em 12/12/2026.
