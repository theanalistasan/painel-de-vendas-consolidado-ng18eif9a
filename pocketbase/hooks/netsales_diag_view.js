// REMOVIDO em 12/12/2026 a pedido do Silvio.
//
// Esta rota (POST /backend/v1/netsales/diag_view) foi uma sonda do caso do
// codigo "36": tentava ler a definicao da view NET_SALES_v4 e a tabela OUSG,
// criando e apagando consultas salvas no SAP a cada chamada.
//
// O arquivo fica vazio de proposito: apagar o arquivo nao desregistrou a rota
// no backend de producao (ela continuou respondendo), mas um hook sem routerAdd
// deixa de existir no proximo deploy.
