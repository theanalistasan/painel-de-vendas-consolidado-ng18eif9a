// STUB VAZIO — rota /backend/v1/diag/users-completo REMOVIDA em 14/12/2026.
//
// Apagar o arquivo NÃO desregistra a rota instalada; o deploy só substitui um
// hook quando encontra arquivo no lugar. Sem nenhum routerAdd aqui, a rota
// deixa de existir (404).
//
// O que ela entregou: os 295 usuários da entidade `Users` com 34 colunas cada,
// em artifacts/usuarios-sap-b1-completo.csv.
//
// APRENDIZADOS PARA A PRÓXIMA COLETA DE USERS (economiza horas):
//  1) NÃO pedir /Users sem $select: a entidade carrega UserPermission/Defaults
//     de cada usuário e a resposta estoura o gateway — 502 "context deadline
//     exceeded" já na primeira página.
//  2) Nesta base o $select aceita no máximo estes escalares (testados):
//     UserCode, UserName, eMail, Locked, Superuser, Group, Department, Branch,
//     MobilePhoneNumber, FaxNumber, LanguageCode, InternalKey, LastLoginTime,
//     LastLogoutDate, LastLogoutTime, LastPasswordChangeTime,
//     LastPasswordChangedBy, CashLimit, MaxCashAmtForIncmngPayts,
//     MaxDiscountGeneral, MaxDiscountPurchase, MaxDiscountSales,
//     U_ClientId, U_ClientSecret, U_RSD_ALTER_NSERIE_EMBARCA,
//     U_RSD_ALTER_PN_CARACTERISTICA, U_RSD_ALTER_PV_AUTORIZADO,
//     U_RSD_ALTER_PV_COMISSAO, U_RSD_PN_ALTER_TRANSPO, U_RSD_PN_MUDANCA_GERAL,
//     U_akbauthalert, U_akbdflbranch, U_akbprftblty, U_akbreseller
//  3) CAMPOS INEXISTENTES (o SAP responde -1000 e derruba a consulta inteira):
//     LastLoginDate, LastPasswordChangeDate, U_name.
//  4) /Users('<code>') e $filter=UserCode eq '<code>' devolvem 400 (code 203).
//     Só a varredura com $skip funciona; 20 por página; 295 = 15 páginas.
//  5) Para 15 páginas numa requisição só o gateway corta. Paginar por parâmetro
//     (?pagina=N) levou 56 s no total, sem erro.
