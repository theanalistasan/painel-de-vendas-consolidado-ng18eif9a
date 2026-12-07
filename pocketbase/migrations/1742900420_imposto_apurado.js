/// <reference path="../pb_data/types.d.ts" />
//
// Flag `imposto_apurado` em `netsales` (07/12/2026).
//
// PROBLEMA QUE ELA RESOLVE: a fila do backfill de impostos era
//   WHERE (imp_10 IS NULL OR imp_10 = 0) ORDER BY chave_documento ASC LIMIT n
// e `imp_10` NUNCA vira > 0 em tres casos legitimos:
//
//   1. DEVOLUCOES — a chave existe em ORIN, nao em OINV; nao ha tributo para
//      ler. Em 2026 sao 565 devolucoes. E o topo da fila de marco: 10841,
//      11123, 14104, 15785, 15984.
//   2. SERVICOS / nota total zero (ex.: 85423).
//   3. ~101 notas de 2026 com IPI/PIS/COFINS mas imp_10 realmente zero
//      (venda com substituicao tributaria).
//
// Resultado medido em 07/12/2026: cada chamada gastava os 12 lugares nas MESMAS
// notas (log: "ok=12" repetido, `notas_restantes` parado em 2.888). A fila
// precisa de um marcador de "esta nota ja foi olhada", independente do valor.
//
// `imp_10` continua sendo o criterio de COBERTURA (relatorio/dashboard); o novo
// campo e so o criterio de FILA.

migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('netsales')
    if (!col.fields.getByName('imposto_apurado')) {
      col.fields.add(new BoolField({ name: 'imposto_apurado', required: false }))
    }
    app.save(col)
  },
  (app) => {
    const col = app.findCollectionByNameOrId('netsales')
    if (col.fields.getByName('imposto_apurado')) {
      col.fields.removeByName('imposto_apurado')
    }
    app.save(col)
  },
)
