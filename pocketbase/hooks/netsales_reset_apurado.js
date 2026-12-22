// STUB VAZIO — rota /backend/v1/netsales/reset_apurado REMOVIDA em 22/12/2026.
// Sem routerAdd, a rota deixa de existir no próximo deploy.
//
// O que ela fez, uma única vez: zerou imposto_apurado nas notas de dezembro/2026
// com imp_10 = 0 (103 notas) para o netsales_backfill_impostos.js voltar a
// visitá-las. Precisou porque a consolidação das 21:06 reconstruiu o mês sem
// imposto mas manteve imposto_apurado = 1, deixando a fila vazia.
//
// NÃO REATIVAR: zera a trava que impede o backfill de reprocessar nota já
// visitada; usar só com um motivo concreto e período fechado.
