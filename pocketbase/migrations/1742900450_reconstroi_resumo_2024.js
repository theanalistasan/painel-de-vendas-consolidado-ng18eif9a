/// <reference path="../pb_data/types.d.ts" />

// RECONSTRÓI O RESUMO MENSAL DE 2024 (pedido do Silvio, 10/12/2026).
//
// POR QUE ESTA MIGRATION EXISTE
// Os Filtros Globais montam a lista de Anos a partir de `resumo_vendas_mensal`
// (dashboard_stats.js, bloco `anosPeriodo`: MIN/MAX de ano_mes). O
// `consolidar_step.js` reconstrói o resumo APENAS do ano corrente ao concluir a
// consolidação — então 2024, embora esteja em `vendas` (trazido pela migration
// 1742500000_promover_2024_base_ativa), pode não ter linha de resumo e por isso
// não aparecer como opção de Ano.
//
// Regra do chefe: analisar 3 anos (2026, 2025, 2024). Sem o resumo de 2024 a
// janela nova do frontend não tem o que mostrar.
//
// ESCOPO: só 2024. O SQL é o MESMO de `runMensalAno` em consolidar_resumos.js,
// com as mesmas exclusões (codigo_item != 'SERVICOS', data >= 2015-01-01), para
// o número bater com o do resto do painel.
//
// IDEMPOTENTE: apaga 2024 antes de inserir, como o runMensalAno faz.

migrate(
  (app) => {
    const nowIso = new Date().toISOString()
    const ANO = 2024

    const tabelaExiste = (() => {
      try {
        const rows = arrayOf(new DynamicModel({ n: 0 }))
        app
          .db()
          .newQuery(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='resumo_vendas_mensal'",
          )
          .all(rows)
        return rows.length > 0 && Number(rows[0].n) > 0
      } catch (_) {
        return false
      }
    })()

    if (!tabelaExiste) {
      console.warn('1742900450: resumo_vendas_mensal inexistente — nada a fazer.')
      return
    }

    // Quantas linhas de 2024 existem na base bruta?
    let linhasVendas = 0
    try {
      const rows = arrayOf(new DynamicModel({ n: 0 }))
      app
        .db()
        .newQuery(
          "SELECT COUNT(*) AS n FROM vendas WHERE data_lancamento IS NOT NULL AND data_lancamento != '' " +
            'AND CAST(substr(data_lancamento,1,4) AS INTEGER) = {:ano}',
        )
        .bind({ ano: ANO })
        .all(rows)
      linhasVendas = rows.length > 0 ? Number(rows[0].n) || 0 : 0
    } catch (err) {
      console.warn('1742900450: contagem de vendas/2024 falhou: ' + String(err))
    }

    if (linhasVendas === 0) {
      console.warn('1742900450: nenhuma linha de 2024 em `vendas` — resumo não reconstruído.')
      return
    }

    app
      .db()
      .newQuery('DELETE FROM resumo_vendas_mensal WHERE ano = {:ano}')
      .bind({ ano: ANO })
      .execute()

    app
      .db()
      .newQuery(
        `INSERT INTO resumo_vendas_mensal (
          ano_mes, ano, mes, tem_netsales, grupo_item, estado,
          nome_vendedor, vendedor_cliente, codigo_cliente, nome_cliente,
          tipo_documento, utilizacao, total_linha, valor_liquido,
          quantidade, total_devolucao, qtd_documentos, qtd_itens,
          created, updated
        )
        SELECT
          substr(data_lancamento, 1, 7),
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          COALESCE(NULLIF(grupo_item, ''), 'Sem informação'),
          COALESCE(NULLIF(estado, ''), 'Sem informação'),
          COALESCE(NULLIF(nome_vendedor, ''), 'Sem informação'),
          COALESCE(NULLIF(vendedor_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(codigo_cliente, ''), ''),
          COALESCE(NULLIF(nome_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(tipo_documento, ''), 'Sem informação'),
          COALESCE(NULLIF(utilizacao, ''), 'Sem informação'),
          COALESCE(SUM(total_linha), 0.0),
          COALESCE(SUM(valor_liquido), 0.0),
          COALESCE(SUM(quantidade), 0.0),
          COALESCE(SUM(CASE WHEN tipo_documento IN ('Dev. Entrega','Dev. NF','DEVNF') THEN total_linha ELSE 0 END), 0.0),
          COUNT(DISTINCT numero_nfe),
          COUNT(*),
          {:now}, {:now}
        FROM vendas
        WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
          AND CAST(substr(data_lancamento, 1, 4) AS INTEGER) = {:ano}
          AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
        GROUP BY
          substr(data_lancamento, 1, 7),
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          COALESCE(NULLIF(grupo_item, ''), 'Sem informação'),
          COALESCE(NULLIF(estado, ''), 'Sem informação'),
          COALESCE(NULLIF(nome_vendedor, ''), 'Sem informação'),
          COALESCE(NULLIF(vendedor_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(codigo_cliente, ''), ''),
          COALESCE(NULLIF(nome_cliente, ''), 'Sem informação'),
          COALESCE(NULLIF(tipo_documento, ''), 'Sem informação'),
          COALESCE(NULLIF(utilizacao, ''), 'Sem informação')`,
      )
      .bind({ now: nowIso, ano: ANO })
      .execute()

    // Confere: se 2024 tem linhas em `vendas` mas o resumo saiu vazio, algo está
    // errado e é melhor o deploy falhar aqui do que a tela mentir em silêncio
    // (a lição do incidente de 28/11).
    let linhasResumo = 0
    try {
      const rows = arrayOf(new DynamicModel({ n: 0 }))
      app
        .db()
        .newQuery('SELECT COUNT(*) AS n FROM resumo_vendas_mensal WHERE ano = {:ano}')
        .bind({ ano: ANO })
        .all(rows)
      linhasResumo = rows.length > 0 ? Number(rows[0].n) || 0 : 0
    } catch (err) {
      console.warn('1742900450: verificação do resumo falhou: ' + String(err))
    }

    if (linhasResumo === 0) {
      throw new Error(
        '1742900450: resumo de 2024 saiu vazio apesar de existirem ' +
          linhasVendas +
          ' linhas em vendas.',
      )
    }

    console.log(
      '1742900450: resumo de 2024 reconstruído — ' +
        linhasResumo +
        ' linhas de resumo a partir de ' +
        linhasVendas +
        ' linhas de vendas.',
    )
  },
  (app) => {
    // Rollback: o resumo é dado DERIVADO (reconstruível a qualquer momento por
    // `vendas/reconstruir-resumos`). Remover as linhas de 2024 devolve o estado
    // anterior sem perder informação de origem.
    try {
      app.db().newQuery('DELETE FROM resumo_vendas_mensal WHERE ano = 2024').execute()
    } catch (err) {
      console.warn('1742900450 (rollback): ' + String(err))
    }
  },
)
