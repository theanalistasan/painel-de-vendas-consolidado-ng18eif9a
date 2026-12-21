// STUB VAZIO — rota /backend/v1/diag/vendedor-usuario REMOVIDA em 21/12/2026
// (limpeza de hooks temporários pedida pelo Silvio).
//
// Apagar o arquivo NÃO desregistra a rota instalada; o deploy só substitui um
// hook quando encontra arquivo no lugar. Sem routerAdd, a rota deixa de existir.
//
// O que ela provou (14/12/2026), e que está registrado na memória do projeto:
//  - `SalesPersonCode` NÃO é o InternalKey do usuário: 435 = HARDTECH em
//    /SalesPersons, mas hardtech.roland tem InternalKey 249. A ligação entre
//    vendedor e departamento (14 = ATA, 13 = REVENDA) não sai direto dessa
//    igualdade.
//  - `/SalesPersons` não aceita $filter (400) — só varredura com $skip.
//
// Fazia Login/GET/Logout no SAP (somente leitura). Tinha guarda de janela,
// mas com o fuso invertido (subtraía 3 h de UTC em vez de converter), então a
// janela efetiva era 05:00–17:00 BRT em vez de 08:00–20:00.
