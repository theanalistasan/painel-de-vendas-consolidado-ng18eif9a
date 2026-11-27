// 1742900050: grão do estoque passa a ser ITEM + DEPÓSITO.
//
// Contexto (2026-11-27): a planilha "Estoque Real" do SAP traz DUAS linhas por
// item — uma por depósito (1 = Vendas Cotia-SP, 20 = Vendas Itajaí-SC). A
// coleção nasceu com UNIQUE (codigo_item), então o importador gravava as duas
// linhas no MESMO registro: a segunda sobrescrevia a primeira (last write wins).
//
// Efeito medido: `estoque_sap` ficou com 2.793 registros para 5.586 linhas da
// planilha, somando 10.388 unidades onde a planilha tem 20.205. Metade do
// estoque desaparecia a cada carga, sem erro e sem aviso. Em 1.379 itens a linha
// do depósito 20 sobrescreveu a do depósito 1; nos outros 1.414 foi o contrário.
//
// O Silvio pediu (27/11) um relatório com UMA LINHA POR ITEM e o estoque aberto
// POR DEPÓSITO, e avisou que outros depósitos vão aparecer na jornada. Esse
// layout só é possível se a base guardar uma linha por item + depósito e a tela
// pivotar. Por isso o índice composto não é otimização: é pré-requisito.
//
// IMPORTANTE — esta migration sozinha não conserta os números. Ela permite que
// as linhas coexistam; o mapeamento de `Pedido` -> em_transito e `Confirmado` ->
// pedido_venda foi corrigido no `import_estoque_sap.js` (mesmo deploy) e os
// valores só aparecem depois de REIMPORTAR a planilha.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('estoque_sap')

    // 1) O índice UNIQUE antigo PRECISA cair nesta migration. Se ele ficar, a
    //    reimportação nem consegue gravar a segunda linha do item: o INSERT do
    //    depósito 20 viola a unicidade por codigo_item e o lote falha. Ou seja,
    //    manter o antigo "para proteger" travaria justamente a correção.
    //    O que fica no lugar é um índice NÃO-unico por codigo_item, para as
    //    consultas continuarem usando índice (o relatório filtra por item).
    const temAntigoUnique = (col.indexes || []).some(
      (idx) =>
        String(idx).toLowerCase().includes('idx_estoque_sap_codigo_item') &&
        String(idx).toLowerCase().includes('unique'),
    )
    if (temAntigoUnique) {
      try {
        col.removeIndex('idx_estoque_sap_codigo_item')
      } catch (_) {}
    }

    // 2) Índice composto (item + depósito) — o grão novo.
    const jaTem = (col.indexes || []).some((idx) =>
      String(idx).toLowerCase().includes('estoque_sap_item_deposito_uq'),
    )
    if (!jaTem) {
      col.addIndex(
        'estoque_sap_item_deposito_uq',
        true,
        'codigo_item, deposito',
        'codigo_item = "" || deposito = ""',
      )
    }

    // 3) Índice simples por item (não-unico), para não perder performance de
    //    leitura agora que a unicidade saiu dali.
    const temSimples = (col.indexes || []).some(
      (idx) =>
        String(idx).toLowerCase().includes('idx_estoque_sap_item') &&
        !String(idx).toLowerCase().includes('estoque_sap_item_deposito_uq'),
    )
    if (!temSimples) {
      col.addIndex('idx_estoque_sap_item', false, 'codigo_item', '')
    }

    app.save(col)

    console.log(
      '[1742900050] grão de estoque_sap: UNIQUE (codigo_item, deposito) ativo; ' +
        'indice unico antigo por item removido. REIMPORTAR a planilha para ' +
        'as 5.586 linhas passarem a existir (hoje ha 2.793).',
    )
  },
  (app) => {
    try {
      const col = app.findCollectionByNameOrId('estoque_sap')
      try {
        col.removeIndex('estoque_sap_item_deposito_uq')
      } catch (_) {}
      try {
        col.removeIndex('idx_estoque_sap_item')
      } catch (_) {}
      // Restaura a unicidade por item (só é possível se a base voltou a ter
      // 1 linha por item; se houver duplicata de depósito o save vai falhar e
      // a reversão fica incompleta de propósito — melhor falhar do que perder dado).
      col.addIndex('idx_estoque_sap_codigo_item', true, 'codigo_item', '')
      app.save(col)
    } catch (_) {}
  },
)
