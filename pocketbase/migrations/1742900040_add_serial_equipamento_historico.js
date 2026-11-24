// 1742900040: leva o SERIAL DO EQUIPAMENTO para `vendas_historico`.
//
// Contexto (2026-11-24): o importador (`import_netsales_v4.js`) grava o serial
// do equipamento apenas no ramo da base ativa (`netsales`). O ramo do histórico
// (`vendas_historico`) foi escrito antes de o serial existir e nunca recebeu o
// campo — nem na coleção, nem no hook. Importar qualquer ano pelo modo
// "dados anteriores ao Ano Passado" perdia o serial em silêncio: a carga
// reportava sucesso, sem erro e sem aviso, e as máquinas daquele ano deixavam
// de ser encontradas pela consulta de garantia (`serial_lookup`).
//
// Aqui a coluna é criada em `vendas_historico`. O hook passa a preencher (ver
// `import_netsales_v4.js`, ramo `vendas_historico`). Como o histórico não é
// lido por nenhum endpoint do painel hoje, o backfill abaixo serve apenas para
// que o dado exista caso o histórico seja trazido para a base ativa em algum
// momento — casando por NF (o `numero_nfe` do histórico é o `serial` do
// NetSales) + item + ocorrência da linha.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('vendas_historico')
    if (!col.fields.getByName('serial_equipamento')) {
      col.fields.add(new TextField({ name: 'serial_equipamento', required: false }))
    }
    col.addIndex('idx_historico_serial_equipamento', false, 'serial_equipamento', '')
    app.save(col)

    // Backfill a partir de netsales (só onde já houver serial na origem).
    try {
      app
        .db()
        .newQuery(
          'UPDATE vendas_historico SET serial_equipamento = (' +
            '  SELECT n.serial_equipamento FROM netsales n' +
            '  WHERE n.serial = vendas_historico.numero_nfe' +
            '    AND n.codigo_item = vendas_historico.codigo_item' +
            '    AND COALESCE(n.numero_linha, 0) = COALESCE(vendas_historico.numero_linha, 0)' +
            "    AND TRIM(COALESCE(n.serial_equipamento, '')) != ''" +
            '  LIMIT 1' +
            ') ' +
            'WHERE EXISTS (' +
            '  SELECT 1 FROM netsales n' +
            '  WHERE n.serial = vendas_historico.numero_nfe' +
            '    AND n.codigo_item = vendas_historico.codigo_item' +
            '    AND COALESCE(n.numero_linha, 0) = COALESCE(vendas_historico.numero_linha, 0)' +
            "    AND TRIM(COALESCE(n.serial_equipamento, '')) != ''" +
            ')',
        )
        .execute()

      const rows = arrayOf(new DynamicModel({ total: 0 }))
      app
        .db()
        .newQuery(
          "SELECT COUNT(*) AS total FROM vendas_historico WHERE TRIM(COALESCE(serial_equipamento, '')) != ''",
        )
        .all(rows)
      console.log(
        '[1742900040] serial_equipamento em vendas_historico: ' +
          (rows.length > 0 ? rows[0].total : 0) +
          ' linha(s) com serial',
      )
    } catch (backfillErr) {
      console.error('[1742900040] backfill falhou (nova carga preenche):', backfillErr)
    }
  },
  (app) => {
    try {
      const col = app.findCollectionByNameOrId('vendas_historico')
      col.removeIndex('idx_historico_serial_equipamento')
      const f = col.fields.getByName('serial_equipamento')
      if (f) col.fields.remove(f.id)
      app.save(col)
    } catch (_) {}
  },
)
