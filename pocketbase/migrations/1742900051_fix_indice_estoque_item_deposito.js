// 1742900051: corrige a cláusula do índice único de estoque_sap.
//
// A migration 1742900050 criou o índice composto com uma cláusula WHERE que NÃO
// deveria existir:
//
//   CREATE UNIQUE INDEX estoque_sap_item_deposito_uq
//     ON estoque_sap (codigo_item, deposito)
//     WHERE codigo_item = "" || deposito = ""          <-- ERRADO
//
// Em SQLite, `||` concatena texto e tem precedência maior que `=`, então a
// expressão é avaliada como `codigo_item = ('' || (deposito = ''))`, ou seja
// `codigo_item = '0'`. Resultado prático: o índice único só valeria para linhas
// cujo código fosse literalmente "0" — para todo o resto ele NÃO restringe
// nada, e a reimportação poderia duplicar (item, depósito) livremente.
//
// Aqui o índice é recriado sem WHERE. Verificado em produção logo após publicar.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('estoque_sap')

    try {
      col.removeIndex('estoque_sap_item_deposito_uq')
    } catch (_) {}

    col.addIndex('estoque_sap_item_deposito_uq', true, 'codigo_item, deposito', '')
    app.save(col)

    console.log(
      '[1742900051] indice unico recriado SEM clausula WHERE: ' +
        'UNIQUE (codigo_item, deposito) — agora vale para todas as linhas',
    )
  },
  (app) => {
    try {
      const col = app.findCollectionByNameOrId('estoque_sap')
      col.removeIndex('estoque_sap_item_deposito_uq')
      app.save(col)
    } catch (_) {}
  },
)
