// REMOVIDO em 12/12/2026 a pedido do Silvio.
//
// Esta rota (POST /backend/v1/netsales/diag_uso_mapa) foi uma sonda do caso do
// codigo "36" no campo Usage: listava as consultas salvas do SAP para procurar
// a traducao codigo -> nome.
//
// O arquivo fica vazio de proposito: apagar o arquivo nao desregistrou a rota
// no backend de producao (ela continuou respondendo), mas um hook sem routerAdd
// deixa de existir no proximo deploy.
