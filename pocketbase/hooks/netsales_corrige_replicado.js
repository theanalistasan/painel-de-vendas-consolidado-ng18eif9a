// STUB VAZIO — rota /backend/v1/netsales/corrige_replicado REMOVIDA em 22/12/2026
// (mesma prática da limpeza de hooks temporários de 21/12: sem routerAdd, a
// rota deixa de existir no próximo deploy; apagar o arquivo NÃO desregistra).
//
// O que ela fez, uma única vez: o imposto replicado do backfill
// (netsales_backfill_impostos.js agrega por ITEM e grava o total em todas as
// linhas do item) foi repartido por peso dentro de cada grupo (nota, item):
// 1/n quando todas as linhas têm o mesmo total_nf_sem_frete, senão
// proporcional ao total_nf_sem_frete. Rodou com {"ano":"2026","aplicar":true}:
// 149 grupos / 323 linhas em `vendas` e 152 / 329 em `netsales`.
//
// ATENÇÃO — NÃO REATIVAR COMO ESTAVA: a rotina lia o imposto da PRIMEIRA linha
// do grupo como se fosse o total do grupo. Depois de repartido, cada linha tem
// só a sua fatia; rodar de novo repartiria a fatia outra vez e destruiria o
// valor. Se precisar repetir, reescrever somando o grupo antes de alocar.
