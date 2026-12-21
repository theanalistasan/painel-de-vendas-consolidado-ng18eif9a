// STUB VAZIO — rota /backend/v1/diag/users-completo REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod. Sem
// routerAdd, a rota deixa de existir (404) no deploy.
//
// O que a rota entregou: os 295 usuários da entidade `Users` com 34 colunas,
// em artifacts/usuarios-sap-b1-completo.csv.
//
// APRENDIZADOS PARA A PRÓXIMA COLETA DE USERS (economiza horas — detalhados na
// memória, seção "SAP B1 — lições dos diagnósticos removidos"):
//  1) NÃO pedir /Users sem $select: a entidade carrega UserPermission/Defaults
//     e a resposta estoura o gateway (502 context deadline exceeded).
//  2) $select só aceita escalares (UserCode, UserName, eMail, Locked, Group,
//     Department, InternalKey, LastLoginTime... + os U_* que existem).
//  3) Campos que NÃO existem (-1000 e derruba a consulta): LastLoginDate,
//     LastPasswordChangeDate, U_name.
//  4) /Users('<code>') e $filter=UserCode eq '<code>' devolvem 400 (code 203).
//     Só varredura com $skip: 20 por página, 295 = 15 páginas. Paginar por
//     parâmetro (?pagina=N) levou 56 s no total.
