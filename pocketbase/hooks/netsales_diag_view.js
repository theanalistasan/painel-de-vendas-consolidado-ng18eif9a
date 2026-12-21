// STUB VAZIO — rota /backend/v1/netsales/diag_view REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod (o QA de
// integração acusa "file not found on pod" e a rota continua respondendo).
// Sem routerAdd, a rota deixa de existir (404) no próximo deploy.
//
// Era uma sonda do caso do código "36" no campo Usage: tentava ler a definição
// da view NET_SALES_v4 e a tabela OUSG, criando e apagando consultas salvas no
// SAP a cada chamada. Removida originalmente em 12/12/2026.
