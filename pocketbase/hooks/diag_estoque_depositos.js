// STUB VAZIO — rota /backend/v1/diag/estoque-depositos REMOVIDA em 21/12/2026
// (limpeza de hooks temporários pedida pelo Silvio).
//
// Por que fica como stub e não é apagado: apagar o arquivo NÃO desregistra a
// rota instalada no backend — o deploy só substitui um hook quando encontra
// arquivo no lugar. Sem nenhum routerAdd aqui, a rota deixa de existir (404)
// no próximo deploy.
//
// O que ela entregou (08/12/2026 — decisão da coleta de estoque com 9 depósitos):
//  - Testava, por variação de SQL, qual cláusula o Service Layer aceita:
//    aprovou IFNULL e RECUSOU COALESCE (a armadilha que já custou 3 versões);
//    aceitou vários depósitos em IN(), inclusive os de código com ponto
//    (3000.01 etc).
//  - Provou que os depósitos 3000.xx são ESPELHO dos de mesmo sufixo e não
//    podem ser somados com eles.
//  - Mediu o volume por depósito que decidiu a cláusula final da coleta.
//
// ATENÇÃO: esta rota abria sessão no SAP e criava/apagava consultas salvas
// (SQLQueries DIAG_EST / DIAG_EST_VOL). Não tinha guarda de janela por código.
// Se precisar investigar de novo, recriar como hook temporário com a janela
// seg–sáb 08:00–20:00 BRT (ver JANELA_SAP_LEIA-ME.js).
