// STUB VAZIO — rota /backend/v1/diag/u-name-onde REMOVIDA em 14/12/2026.
//
// Apagar o arquivo NÃO desregistra a rota instalada; o deploy só substitui um
// hook quando encontra arquivo no lugar. Sem nenhum routerAdd aqui, a rota
// deixa de existir (404).
//
// CONCLUSÃO (14/12/2026): o campo `U_name` NÃO EXISTE em nenhuma entidade
// sondada da base SBO_ROLAND_PRD. O SAP responde -1000 "Property 'U_name' of
// '<Entidade>' is invalid" em Users, BusinessPartners, Items, Orders,
// Invoices, PurchaseOrders, PurchaseInvoices, SalesPersons e
// UserDefaultGroups; Employees nem é entidade exposta (400 Unrecognized
// resource path).
//
// Campos U_* que EXISTEM em Users: U_ClientId, U_ClientSecret,
// U_RSD_ALTER_NSERIE_EMBARCA, U_RSD_ALTER_PN_CARACTERISTICA,
// U_RSD_ALTER_PV_AUTORIZADO, U_RSD_ALTER_PV_COMISSAO, U_RSD_PN_ALTER_TRANSPO,
// U_RSD_PN_MUDANCA_GERAL, U_akbauthalert, U_akbdflbranch, U_akbprftblty,
// U_akbreseller.
