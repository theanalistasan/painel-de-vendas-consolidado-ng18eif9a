// STUB VAZIO — rota /backend/v1/netsales/restaura_linhas_repetidas REMOVIDA em
// 22/12/2026 (mesma prática de 21/12: sem routerAdd a rota deixa de existir;
// apagar o arquivo NÃO desregistra a rota instalada).
//
// O que ela fez, uma única vez: o UPSERT do netsales_gravar.js casa por
// (chave_documento, codigo_item), então quando a nota repete o mesmo item a
// última linha sobrescreve a anterior em quantidade, total_linha,
// total_nf_sem_frete, total_nf_novo, valor_liquido e custo_total.
// Três grupos tinham o defeito (95516/ESL3-4MG, 96047/1000002598,
// 96098/6000007921) — 6 linhas em `vendas` e 6 em `netsales`. A rota gravou
// os valores de cada linha (tirados da planilha NetSales 2026) e re-repartiu
// os imp_* pelo peso de total_nf_sem_frete.
//
// NÃO REATIVAR COMO ESTAVA: recebe os valores no body (não valida contra
// planilha) e re-reparte imp_* por peso — repetir sem os mesmos números
// destrói o valor.
//
// PENDENTE: o UPSERT do netsales_gravar.js continua com a chave
// (chave_documento, codigo_item) — a próxima consolidação de uma nota com item
// repetido volta a sobrescrever a linha.
