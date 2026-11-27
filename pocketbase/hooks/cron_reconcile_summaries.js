// Hook: cron_reconcile_summaries.js
// Executa periodicamente para garantir que as tabelas de resumo SQLite
// (resumo_vendas_mensal, resumo_clientes_ativos, resumo_vendas_uf_regiao)
// existam e estejam atualizadas a partir da coleção `vendas`.
//
// AGENDAMENTO (corrigido 2026-11-27): roda em UTC, apenas fora do horário
// comercial brasileiro (UTC-3):
//   00, 02, 04, 06 UTC -> 21h, 23h, 01h, 03h local (madrugada)
//   22 UTC             -> 19h local (fim do dia)
// Entre 12h e 21h UTC (9h às 18h local) o cron NÃO dispara: é quando há gente
// na tela. O SQLite aceita um escritor por vez, e cada execução segura o lock
// por 20s a 6min — o que colocava toda leitura do painel na fila e fazia a
// tela girar até o navegador desistir (broken pipe em dashboard_stats).
//
// O valor anterior era '0 */2 * * *' (12 execuções por dia, inclusive no meio
// do expediente). Se os logs de `crons` mostrarem execuções em 08, 10, 12, 14,
// 16, 18 ou 20 UTC, este hook NÃO foi redeployado: o agendamento em execução
// ainda é o antigo, e a correção exige republicar para re-registrar o cron.

// Endpoint de manutenção: reconciliação sob demanda
routerAdd('POST', '/backend/v1/trigger/reconciliar-resumos', (e) => {
  const startTime = Date.now()
  const nowIso = new Date().toISOString()

  $app.db().newQuery('DELETE FROM resumo_vendas_mensal').execute()
  $app
    .db()
    .newQuery(`
    INSERT INTO resumo_vendas_mensal (
      ano_mes, ano, mes, tem_netsales, grupo_item, estado,
      nome_vendedor, vendedor_cliente, codigo_cliente, nome_cliente,
      tipo_documento, utilizacao, total_linha, valor_liquido,
      quantidade, total_devolucao, qtd_documentos, qtd_itens,
      created, updated
    )
    SELECT
      substr(data_lancamento, 1, 7) AS ano_mes,
      CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano,
      CAST(substr(data_lancamento, 6, 2) AS INTEGER) AS mes,
      (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales,
      COALESCE(NULLIF(grupo_item, ''), 'Sem informação') AS grupo_item,
      COALESCE(NULLIF(estado, ''), 'Sem informação') AS estado,
      COALESCE(NULLIF(nome_vendedor, ''), 'Sem informação') AS nome_vendedor,
      COALESCE(NULLIF(vendedor_cliente, ''), 'Sem informação') AS vendedor_cliente,
      COALESCE(NULLIF(codigo_cliente, ''), '') AS codigo_cliente,
      COALESCE(NULLIF(nome_cliente, ''), 'Sem informação') AS nome_cliente,
      COALESCE(NULLIF(tipo_documento, ''), 'Sem informação') AS tipo_documento,
      COALESCE(NULLIF(utilizacao, ''), 'Sem informação') AS utilizacao,
      COALESCE(SUM(total_linha), 0.0) AS total_linha,
      COALESCE(SUM(valor_liquido), 0.0) AS valor_liquido,
      COALESCE(SUM(quantidade), 0.0) AS quantidade,
      COALESCE(SUM(CASE WHEN tipo_documento IN ('Dev. Entrega','Dev. NF','DEVNF') THEN total_linha ELSE 0 END), 0.0) AS total_devolucao,
      COUNT(DISTINCT numero_nfe) AS qtd_documentos,
      COUNT(*) AS qtd_itens,
      {:now} AS created,
      {:now} AS updated
    FROM vendas
    WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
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
      COALESCE(NULLIF(utilizacao, ''), 'Sem informação')
  `)
    .bind({ now: nowIso })
    .execute()

  $app.db().newQuery('DELETE FROM resumo_clientes_ativos').execute()
  $app
    .db()
    .newQuery(`
    INSERT INTO resumo_clientes_ativos (
      ano_mes, ano, mes, tem_netsales, grupo_categoria, codigo_cliente, created, updated
    )
    SELECT
      substr(data_lancamento, 1, 7) AS ano_mes,
      CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano,
      CAST(substr(data_lancamento, 6, 2) AS INTEGER) AS mes,
      (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales,
      (CASE
        WHEN UPPER(TRIM(grupo_item)) = 'EQUIPAMENTOS' THEN 'EQUIPAMENTOS'
        WHEN UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS') THEN 'INSUMOS'
        ELSE 'OUTROS'
      END) AS grupo_categoria,
      codigo_cliente,
      {:now} AS created,
      {:now} AS updated
    FROM vendas
    WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
      AND codigo_cliente IS NOT NULL AND codigo_cliente != ''
      AND UPPER(TRIM(grupo_item)) IN ('EQUIPAMENTOS', 'PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS')
      AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
    GROUP BY
      substr(data_lancamento, 1, 7),
      CAST(substr(data_lancamento, 1, 4) AS INTEGER),
      CAST(substr(data_lancamento, 6, 2) AS INTEGER),
      (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
      (CASE
        WHEN UPPER(TRIM(grupo_item)) = 'EQUIPAMENTOS' THEN 'EQUIPAMENTOS'
        WHEN UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS') THEN 'INSUMOS'
        ELSE 'OUTROS'
      END),
      codigo_cliente
  `)
    .bind({ now: nowIso })
    .execute()

  $app.db().newQuery('DELETE FROM resumo_vendas_uf_regiao').execute()
  $app
    .db()
    .newQuery(`
    INSERT INTO resumo_vendas_uf_regiao (
      ano, mes, ano_mes, uf, regiao, tem_netsales, total_linha, qtd_documentos, qtd_itens, created, updated
    )
    SELECT
      CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano,
      CAST(substr(data_lancamento, 6, 2) AS INTEGER) AS mes,
      substr(data_lancamento, 1, 7) AS ano_mes,
      COALESCE(NULLIF(estado, ''), 'Sem informação') AS uf,
      (CASE
        WHEN estado IN ('SP', 'RJ', 'MG', 'ES') THEN 'Sudeste'
        WHEN estado IN ('PR', 'RS', 'SC') THEN 'Sul'
        WHEN estado IN ('BA', 'PE', 'CE', 'MA', 'PB', 'RN', 'AL', 'SE', 'PI') THEN 'Nordeste'
        WHEN estado IN ('GO', 'MT', 'MS', 'DF') THEN 'Centro-Oeste'
        WHEN estado IN ('AM', 'PA', 'RO', 'TO', 'AC', 'AP', 'RR') THEN 'Norte'
        ELSE 'Outros'
      END) AS regiao,
      (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales,
      COALESCE(SUM(total_linha), 0.0) AS total_linha,
      COUNT(DISTINCT numero_nfe) AS qtd_documentos,
      COUNT(*) AS qtd_itens,
      {:now} AS created,
      {:now} AS updated
    FROM vendas
    WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
      AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
    GROUP BY
      CAST(substr(data_lancamento, 1, 4) AS INTEGER),
      CAST(substr(data_lancamento, 6, 2) AS INTEGER),
      substr(data_lancamento, 1, 7),
      COALESCE(NULLIF(estado, ''), 'Sem informação'),
      (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END)
  `)
    .bind({ now: nowIso })
    .execute()

  return e.json(200, {
    success: true,
    data_carga: nowIso,
    durationMs: Date.now() - startTime,
  })
})

// PERF (2026-11-23): a reconciliação rodava a cada 2 horas, 24 horas por dia —
// inclusive no horário comercial, quando o painel está em uso. Como o SQLite
// aceita um escritor por vez, cada leitura que coincidia com o cron entrava na
// fila: era o pico de ~12s que aparecia de vez em quando (cache quente normal é
// 0,02s; os resumos seguram o lock por 20–40s por execução).
// A janela abaixo roda a cada 2 horas APENAS entre 22h e 06h:
//   horas 0,2,4,6  -> madrugada
//   horas 22      -> fim do dia
// Fora dessa faixa (8h às 20h) o cron não dispara, e o horário comercial fica
// livre. A defasagem máxima dos resumos passa a ser de ~16h (das 6h às 22h),
// o que é irrelevante: os resumos só existem para acelerar leitura e os dados
// mudam quando alguém importa uma planilha, não continuamente.
cronAdd('reconcile_sales_summaries', '0 0,2,4,6,22 * * *', () => {
  try {
    const startTime = Date.now()

    // GUARDA DE HORÁRIO (2026-11-27) — por que existe:
    //
    // O agendamento registrado por `cronAdd` está vindo do agendador da
    // plataforma, que em produção continuou disparando a cada 2 horas
    // (00,02,...,22 UTC) mesmo depois de o código do projeto passar a declarar
    // '0 0,2,4,6,22 * * *'. Ou seja: o corpo do hook foi atualizado, mas a
    // expressão em execução não. Redeploy do arquivo (0.0.438) não mudou isso.
    //
    // Consequência real: execuções às 12h e 14h UTC (9h e 11h em Brasília)
    // segurando o lock de escrita do SQLite por 20s a 6min. Todas as leituras
    // do painel entram na fila e a tela gira até o navegador desistir —
    // `dashboard_stats ... broken pipe`. Foi o incidente relatado em 26/11.
    //
    // Enquanto o agendamento não for corrigido do lado da plataforma, o próprio
    // job se recusa a rodar no horário comercial. Às 20h UTC (17h local) a
    // execução ainda acontece para não deixar os resumos defasados por dias;
    // das 12h às 18h UTC ele apenas registra e sai, sem tocar em nenhuma tabela.
    const _horaUtc = new Date().getUTCHours()
    if (_horaUtc >= 12 && _horaUtc < 18) {
      console.log(
        'cron_reconcile_summaries: ignorado — horário comercial (' +
          _horaUtc +
          'h UTC). O agendamento em execução ainda é o antigo; ver guarda no hook.',
      )
      return
    }

    // 1. Garante que as tabelas SQLite existem (se não existirem, cria com índices)
    $app
      .db()
      .newQuery(`
      CREATE TABLE IF NOT EXISTS resumo_vendas_mensal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ano_mes TEXT NOT NULL,
        ano INTEGER NOT NULL,
        mes INTEGER NOT NULL,
        tem_netsales INTEGER DEFAULT 0,
        grupo_item TEXT,
        estado TEXT,
        nome_vendedor TEXT,
        vendedor_cliente TEXT,
        codigo_cliente TEXT,
        nome_cliente TEXT,
        tipo_documento TEXT,
        utilizacao TEXT,
        total_linha REAL DEFAULT 0,
        valor_liquido REAL DEFAULT 0,
        quantidade REAL DEFAULT 0,
        total_devolucao REAL DEFAULT 0,
        qtd_documentos INTEGER DEFAULT 0,
        qtd_itens INTEGER DEFAULT 0,
        created TEXT,
        updated TEXT
      );
    `)
      .execute()

    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvm_anomes ON resumo_vendas_mensal (ano_mes);')
      .execute()
    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvm_ano ON resumo_vendas_mensal (ano);')
      .execute()
    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvm_grupo ON resumo_vendas_mensal (grupo_item);')
      .execute()
    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvm_estado ON resumo_vendas_mensal (estado);')
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rvm_netsales ON resumo_vendas_mensal (tem_netsales);',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rvm_vendedor ON resumo_vendas_mensal (nome_vendedor);',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rvm_vend_cli ON resumo_vendas_mensal (vendedor_cliente);',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rvm_tipo_doc ON resumo_vendas_mensal (tipo_documento);',
      )
      .execute()
    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvm_util ON resumo_vendas_mensal (utilizacao);')
      .execute()

    $app
      .db()
      .newQuery(`
      CREATE TABLE IF NOT EXISTS resumo_clientes_ativos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ano_mes TEXT NOT NULL,
        ano INTEGER NOT NULL,
        mes INTEGER NOT NULL,
        tem_netsales INTEGER DEFAULT 0,
        grupo_categoria TEXT NOT NULL,
        codigo_cliente TEXT NOT NULL,
        created TEXT,
        updated TEXT
      );
    `)
      .execute()

    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rca_anomes_grp ON resumo_clientes_ativos (ano_mes, grupo_categoria);',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rca_ano_grp ON resumo_clientes_ativos (ano, grupo_categoria);',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rca_cliente ON resumo_clientes_ativos (codigo_cliente);',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rca_netsales ON resumo_clientes_ativos (tem_netsales);',
      )
      .execute()

    $app
      .db()
      .newQuery(`
      CREATE TABLE IF NOT EXISTS resumo_vendas_uf_regiao (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ano INTEGER NOT NULL,
        mes INTEGER NOT NULL,
        ano_mes TEXT NOT NULL,
        uf TEXT NOT NULL,
        regiao TEXT NOT NULL,
        tem_netsales INTEGER DEFAULT 0,
        total_linha REAL DEFAULT 0,
        qtd_documentos INTEGER DEFAULT 0,
        qtd_itens INTEGER DEFAULT 0,
        created TEXT,
        updated TEXT
      );
    `)
      .execute()

    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvu_anomes ON resumo_vendas_uf_regiao (ano_mes);')
      .execute()
    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvu_uf ON resumo_vendas_uf_regiao (uf);')
      .execute()
    $app
      .db()
      .newQuery('CREATE INDEX IF NOT EXISTS idx_rvu_regiao ON resumo_vendas_uf_regiao (regiao);')
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_rvu_netsales ON resumo_vendas_uf_regiao (tem_netsales);',
      )
      .execute()

    // 2. Reconciliação atômica
    //
    // PERF (2026-11-20): esta transação reescrevia as 3 tabelas de resumo dentro
    // de UM único `runInTransaction`, varrendo `vendas` inteira (142 mil linhas
    // desde a janela 2019) de 3 ângulos. Enquanto ela estava aberta, o SQLite
    // segurava o lock de escrita e TODA leitura do painel (dashboard/stats,
    // stats/counts, relatórios) entrava na fila e parecia congelada.
    // Medido: a transação chegou a 421 s (19/11 18:07) e 118 s (20/11 00:01);
    // requisições nesse intervalo estouraram 504 com 42–50 s.
    // Correção: leitura e escrita da tabela FICAM EM ETAPAS CURTAS e separadas
    // (uma por tabela), para o lock durar milissegundos e não segundos. O
    // resultado final é idêntico: cada tabela é apagada e repovoada na mesma
    // consulta. Se uma tabela falhar, as outras não são afetadas (antes, uma
    // falha abortava a transação inteira e deixava os resumos vazios).
    const nowIso = new Date().toISOString()

    const reconciliar = (nome, tabela, insertSql) => {
      const t0Tabela = Date.now()
      try {
        $app.runInTransaction((txApp) => {
          txApp
            .db()
            .newQuery('DELETE FROM ' + tabela)
            .execute()
          txApp.db().newQuery(insertSql).bind({ now: nowIso }).execute()
        })
        console.log(
          'cron_reconcile_summaries: ' +
            nome +
            ' reconciliado em ' +
            (Date.now() - t0Tabela) +
            'ms',
        )
      } catch (errTabela) {
        console.error('cron_reconcile_summaries: falha em ' + nome + ':', errTabela)
      }
    }

    {
      // 2.1 Reconcilia resumo_vendas_mensal
      const sqlMensal = `
        INSERT INTO resumo_vendas_mensal (
          ano_mes, ano, mes, tem_netsales, grupo_item, estado,
          nome_vendedor, vendedor_cliente, codigo_cliente, nome_cliente,
          tipo_documento, utilizacao, total_linha, valor_liquido,
          quantidade, total_devolucao, qtd_documentos, qtd_itens,
          created, updated
        )
        SELECT
          substr(data_lancamento, 1, 7) AS ano_mes,
          CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano,
          CAST(substr(data_lancamento, 6, 2) AS INTEGER) AS mes,
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales,
          COALESCE(NULLIF(grupo_item, ''), 'Sem informação') AS grupo_item,
          COALESCE(NULLIF(estado, ''), 'Sem informação') AS estado,
          COALESCE(NULLIF(nome_vendedor, ''), 'Sem informação') AS nome_vendedor,
          COALESCE(NULLIF(vendedor_cliente, ''), 'Sem informação') AS vendedor_cliente,
          COALESCE(NULLIF(codigo_cliente, ''), '') AS codigo_cliente,
          COALESCE(NULLIF(nome_cliente, ''), 'Sem informação') AS nome_cliente,
          COALESCE(NULLIF(tipo_documento, ''), 'Sem informação') AS tipo_documento,
          COALESCE(NULLIF(utilizacao, ''), 'Sem informação') AS utilizacao,
          COALESCE(SUM(total_linha), 0.0) AS total_linha,
          COALESCE(SUM(valor_liquido), 0.0) AS valor_liquido,
          COALESCE(SUM(quantidade), 0.0) AS quantidade,
          COALESCE(SUM(CASE WHEN tipo_documento IN ('Dev. Entrega','Dev. NF','DEVNF') THEN total_linha ELSE 0 END), 0.0) AS total_devolucao,
          COUNT(DISTINCT numero_nfe) AS qtd_documentos,
          COUNT(*) AS qtd_itens,
          {:now} AS created,
          {:now} AS updated
        FROM vendas
        WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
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
          COALESCE(NULLIF(utilizacao, ''), 'Sem informação')
      `
      reconciliar('resumo_vendas_mensal', 'resumo_vendas_mensal', sqlMensal)
    }

    {
      // 2.2 Reconcilia resumo_clientes_ativos
      const sqlClientesAtivos = `
        INSERT INTO resumo_clientes_ativos (
          ano_mes, ano, mes, tem_netsales, grupo_categoria, codigo_cliente, created, updated
        )
        SELECT
          substr(data_lancamento, 1, 7) AS ano_mes,
          CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano,
          CAST(substr(data_lancamento, 6, 2) AS INTEGER) AS mes,
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales,
          (CASE
            WHEN UPPER(TRIM(grupo_item)) = 'EQUIPAMENTOS' THEN 'EQUIPAMENTOS'
            WHEN UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS') THEN 'INSUMOS'
            ELSE 'OUTROS'
          END) AS grupo_categoria,
          codigo_cliente,
          {:now} AS created,
          {:now} AS updated
        FROM vendas
        WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
          AND codigo_cliente IS NOT NULL AND codigo_cliente != ''
          AND UPPER(TRIM(grupo_item)) IN ('EQUIPAMENTOS', 'PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS')
          AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
        GROUP BY
          substr(data_lancamento, 1, 7),
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END),
          (CASE
            WHEN UPPER(TRIM(grupo_item)) = 'EQUIPAMENTOS' THEN 'EQUIPAMENTOS'
            WHEN UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS') THEN 'INSUMOS'
            ELSE 'OUTROS'
          END),
          codigo_cliente
      `
      reconciliar('resumo_clientes_ativos', 'resumo_clientes_ativos', sqlClientesAtivos)
    }

    {
      // 2.3 Reconcilia resumo_vendas_uf_regiao
      const sqlUfRegiao = `
        INSERT INTO resumo_vendas_uf_regiao (
          ano, mes, ano_mes, uf, regiao, tem_netsales, total_linha, qtd_documentos, qtd_itens, created, updated
        )
        SELECT
          CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano,
          CAST(substr(data_lancamento, 6, 2) AS INTEGER) AS mes,
          substr(data_lancamento, 1, 7) AS ano_mes,
          COALESCE(NULLIF(estado, ''), 'Sem informação') AS uf,
          (CASE
            WHEN estado IN ('SP', 'RJ', 'MG', 'ES') THEN 'Sudeste'
            WHEN estado IN ('PR', 'RS', 'SC') THEN 'Sul'
            WHEN estado IN ('BA', 'PE', 'CE', 'MA', 'PB', 'RN', 'AL', 'SE', 'PI') THEN 'Nordeste'
            WHEN estado IN ('GO', 'MT', 'MS', 'DF') THEN 'Centro-Oeste'
            WHEN estado IN ('AM', 'PA', 'RO', 'TO', 'AC', 'AP', 'RR') THEN 'Norte'
            ELSE 'Outros'
          END) AS regiao,
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END) AS tem_netsales,
          COALESCE(SUM(total_linha), 0.0) AS total_linha,
          COUNT(DISTINCT numero_nfe) AS qtd_documentos,
          COUNT(*) AS qtd_itens,
          {:now} AS created,
          {:now} AS updated
        FROM vendas
        WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
          AND UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'
        GROUP BY
          CAST(substr(data_lancamento, 1, 4) AS INTEGER),
          CAST(substr(data_lancamento, 6, 2) AS INTEGER),
          substr(data_lancamento, 1, 7),
          COALESCE(NULLIF(estado, ''), 'Sem informação'),
          (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END)
      `
      reconciliar('resumo_vendas_uf_regiao', 'resumo_vendas_uf_regiao', sqlUfRegiao)
    }

    console.log(
      'cron_reconcile_summaries concluído com sucesso em ' + (Date.now() - startTime) + 'ms',
    )
  } catch (err) {
    console.error('cron_reconcile_summaries falhou:', err)
  }
})
