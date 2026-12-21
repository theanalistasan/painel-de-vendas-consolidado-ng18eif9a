// STUB VAZIO — rota /backend/v1/diag/user-campos REMOVIDA em 21/12/2026.
//
// Precisa existir como arquivo: apagar não desregistra a rota no pod (o QA
// acusa "file not found on pod"). Sem routerAdd, a rota deixa de existir.
//
// Conclusão que a rota entregou (14/12/2026): o SELECT do Silvio usa
// OUSR."USER_CODE" e OUSR."U_NAME" — isso é SQL do SAP B1, não Service Layer.
// Na SL viram `UserCode` e `UserName`. `U_NAME` não é campo customizado U_*.
