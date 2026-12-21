// STUB VAZIO — rota /backend/v1/netsales/diag_nomes REMOVIDA em 21/12/2026
// (limpeza de hooks temporários pedida pelo Silvio).
//
// Sem routerAdd, a rota deixa de existir no próximo deploy.
//
// ARMADILHA que ela registrou: a tabela OSTA (tipos de imposto) NÃO tem coluna
// `StaType` — o SAP devolve SQL 703. As variantes de nome testadas (Code/Name,
// Code/Descr, Code/Description, StaType/Code, StaType/Descr) também falharam.
// O nome do tributo, quando necessário, vem do XML da NF-e ou do de-para já
// documentado — não de OSTA por SQL.
//
// ATENÇÃO: abria sessão no SAP e criava/apagava a consulta salva NSV_DG_S.
// Não tinha guarda de janela por código.
