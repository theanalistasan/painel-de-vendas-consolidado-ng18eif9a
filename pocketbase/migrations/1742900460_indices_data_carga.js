// 1742900460: índices em data_carga das coleções de carga.
//
// MOTIVO (12/12/2026): o endpoint /backend/v1/stats/counts monta os carimbos de
// "última carga" com uma consulta por coleção:
//
//   SELECT data_carga FROM <colecao>
//   WHERE data_carga IS NOT NULL AND data_carga != ''
//   ORDER BY data_carga DESC LIMIT 1
//
// Só `vendas` e `vendas_historico` tinham índice em data_carga. Nas demais
// (netsales 143 mil linhas, produtos, pedidos_abertos, estoque_sap,
// tipos_cliente) cada consulta virava uma VARREDURA COMPLETA com ordenação.
// Medido em produção em 12/12/2026: /stats/counts levava 10 a 12 s na primeira
// chamada, e é ele que segura a abertura do painel junto com dashboard/stats.
//
// O índice em data_carga faz o "último valor" ser uma leitura direta no fim do
// índice, sem varrer nem ordenar.
migrate(
  (app) => {
    const alvos = [
      ['netsales', 'idx_ns_data_carga'],
      ['produtos', 'idx_prod_data_carga'],
      ['pedidos_abertos', 'idx_pa_data_carga'],
      ['estoque_sap', 'idx_es_data_carga'],
      ['tipos_cliente', 'idx_tc_data_carga'],
    ]

    for (let i = 0; i < alvos.length; i++) {
      const nome = alvos[i][0]
      const idx = alvos[i][1]
      try {
        const col = app.findCollectionByNameOrId(nome)
        const existentes = col.indexes || []
        let jaTem = false
        for (let j = 0; j < existentes.length; j++) {
          if (String(existentes[j]).indexOf('(' + 'data_carga') >= 0) jaTem = true
        }
        if (jaTem) {
          console.log('[1742900460] ' + nome + ': indice em data_carga ja existe, pulando')
          continue
        }
        col.addIndex(idx, false, 'data_carga', '')
        app.save(col)
        console.log('[1742900460] ' + nome + ': indice ' + idx + ' criado')
      } catch (err) {
        console.log('[1742900460] ' + nome + ': falhou — ' + String(err))
      }
    }
  },
  (app) => {
    const reversos = [
      ['netsales', 'idx_ns_data_carga'],
      ['produtos', 'idx_prod_data_carga'],
      ['pedidos_abertos', 'idx_pa_data_carga'],
      ['estoque_sap', 'idx_es_data_carga'],
      ['tipos_cliente', 'idx_tc_data_carga'],
    ]
    for (let i = 0; i < reversos.length; i++) {
      try {
        const col = app.findCollectionByNameOrId(reversos[i][0])
        col.removeIndex(reversos[i][1])
        app.save(col)
      } catch (_) {}
    }
  },
)
