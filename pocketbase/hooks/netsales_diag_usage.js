// REMOVIDO em 12/12/2026 a pedido do Silvio.
//
// Esta rota (POST /backend/v1/netsales/diag_usage) foi uma sonda do caso do
// codigo "36" no campo Usage. Ela CRIAVA e APAGAVA consultas salvas no SAP
// (SQLQueries) a cada chamada, entao nao podia continuar publicada.
//
// O arquivo fica vazio de proposito: apagar o arquivo nao desregistrou a rota
// no backend de producao (a rota continuou respondendo), mas um hook sem
// routerAdd deixa de existir no proximo deploy.
