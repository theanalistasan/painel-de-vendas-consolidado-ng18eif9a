// STUB VAZIO — rota /backend/v1/netsales/diag_codigos REMOVIDA em 21/12/2026
// (limpeza de hooks temporários pedida pelo Silvio).
//
// Sem routerAdd, a rota deixa de existir no próximo deploy. Apagar o arquivo
// não bastaria: o deploy só substitui um hook quando encontra arquivo no lugar.
//
// O que ela entregou: agregava a INV4 por StaType num intervalo de datas para
// descobrir o CONJUNTO COMPLETO de códigos de imposto das nossas notas — base
// do de-para código -> tributo usado no relatório de canais.
//
// ATENÇÃO: abria sessão no SAP e criava/apagava a consulta salva NSV_DG_C a
// cada chamada, com ParamsList :de/:ate. Não tinha guarda de janela por código.
