// STUB VAZIO — rota /backend/v1/netsales/diag_nfe REMOVIDA em 21/12/2026
// (limpeza de hooks temporários pedida pelo Silvio).
//
// Sem routerAdd, a rota deixa de existir no próximo deploy.
//
// O que ela entregou: desvendava os códigos de imposto de UMA nota, casando o
// valor de cada tributo do XML da NF-e com a soma por StaType da INV4
// (tolerância de 2 centavos). Foi o caminho para decifrar o XML da NF 88238.
// Buscava o DocEntry por DocNum via OData (não dependia de a nota estar na
// base do painel) e criava a consulta salva NSV_DGN_T com ParamsList :pd.
//
// ATENÇÃO: abria sessão no SAP e criava/apagava consulta salva. Não tinha
// guarda de janela por código.
