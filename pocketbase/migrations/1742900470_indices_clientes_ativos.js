// 1742900470: índices que faltavam para os gráficos de Clientes Ativos.
//
// MOTIVO (13/12/2026): ao ativar o filtro Tipo de Cliente o painel levava 8-19 s
// e o log de produção registrava, engolido por catch:
//
//   dashboard_stats: clientesAtivos queries falharam: TIMEOUT_EXCEEDED
//   dashboard_stats: vendasPorGrupoItemMensal falhou: TIMEOUT_EXCEEDED
//
// As séries de clientes ativos (Equipamentos, Tintas, Acessórios, Peças) usam
//
//   SELECT substr(data_lancamento,1,7), COUNT(DISTINCT codigo_cliente)
//   FROM vendas WHERE ...tipo_cliente... GROUP BY 1
//
// A coleção `vendas` tinha índices em data_lancamento, grupo_item, utilizacao,
// etc., mas NENHUM em `codigo_cliente` nem em `tipo_cliente` — as duas colunas
// que essas consultas filtram e contam. Resultado: varredura completa com
// DISTINCT em 143 mil linhas a cada série, quatro vezes por requisição.
//
// (codigo_item) composto não ajuda aqui; são colunas independentes.
migrate(
  (app) => {
    const alvos = [
      ['vendas', 'idx_vendas_codigo_cliente', 'codigo_cliente'],
      ['vendas', 'idx_vendas_tipo_cliente', 'tipo_cliente'],
      ['vendas', 'idx_vendas_grupo_cc', 'grupo_item, codigo_cliente'],
    ]

    for (let i = 0; i < alvos.length; i++) {
      const nome = alvos[i][0]
      const idx = alvos[i][1]
      const campos = alvos[i][2]
      try {
        const col = app.findCollectionByNameOrId(nome)
        const existentes = col.indexes || []
        let jaTem = false
        for (let j = 0; j < existentes.length; j++) {
          const txt = String(existentes[j])
          if (txt.indexOf(idx) >= 0) jaTem = true
        }
        if (jaTem) {
          console.log('[1742900470] ' + idx + ': ja existe, pulando')
          continue
        }
        col.addIndex(idx, false, campos, '')
        app.save(col)
        console.log('[1742900470] ' + idx + ' criado em ' + nome + ' (' + campos + ')')
      } catch (err) {
        console.log('[1742900470] ' + idx + ': falhou — ' + String(err))
      }
    }
  },
  (app) => {
    const reversos = [
      ['vendas', 'idx_vendas_codigo_cliente'],
      ['vendas', 'idx_vendas_tipo_cliente'],
      ['idx_vendas_grupo_cc'],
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
