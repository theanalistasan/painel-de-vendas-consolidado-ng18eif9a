// Endpoint: POST /backend/v1/dashboard/stats
// Agrega no servidor os KPIs, gráficos e opções de filtro.
// Execução de altíssima performance lendo prioritariamente das tabelas de resumo pré-calculadas
// (resumo_vendas_mensal, resumo_clientes_ativos, resumo_vendas_uf_regiao) via SQL puro ($app.db().newQuery).
//
// Regras de negócio preservadas:
// (i) Tendência de Vendas — Equipamentos e Acumulado — Insumos trazem SEMPRE toda a base histórica (2015+),
//     ignorando filtros de período, respeitando apenas a seleção de base (netsales).
// (ii) Evolução de Vendas por Ano traz todos os anos independente dos filtros, respeitando apenas a seleção de base.
// (iii) Clientes Ativos — Equipamentos e Insumos com comparativo do ano anterior.
// (iv) Filtros de período/tipo/grupo/utilização funcionam sobre os resumos.
// (v) Mapa do Brasil com ranking por região e pinos de revendas com faturamento continuam funcionando.
// (vi) Filtros iniciais preservados.
// (vii) REGRA Silvio (0.0.357): em TODAS as séries/gráficos da Visão Canais o
//     valor é o Valor Total (Bruto) = SUM(total_nf_novo) LINHA A LINHA — nunca
//     MAX/MIN por NF nem total_linha.
var __dashboardStatsHandler = (e) => {
  // GUARDA INLINE (0.0.515): no JSVM do PocketBase o escopo de arquivo NÃO é
  // visível dentro do callback em runtime (ReferenceError: requireAuthRoute is
  // not defined) — a guarda vive DENTRO do corpo do handler. 401 sem token.
  //
  // CHAVE DE SERVIÇO (2026-12-05): além de usuário autenticado, aceita
  // `X-Sap-Sync-Key` igual a `SAP_SYNC_KEY`. Motivo: o AQUECIMENTO DE CACHE
  // rodava de dentro do pipeline e mandava só essa chave — a rota respondia
  // 401 a todas as chamadas e o cache nunca era aquecido (o audit registrava
  // "cache: nao aquecido" sem dizer que o motivo era 401). É a MESMA chave que
  // já autoriza `/backend/v1/admin/pipeline/rodar`, rota mais poderosa que
  // esta, portanto não amplia a superfície de acesso. O token do usuário
  // continua sendo o caminho normal do painel.
  const requireAuthRoute = (e) => {
    if (e.auth) return null
    let chaveServico = ''
    try {
      chaveServico = $secrets.get('SAP_SYNC_KEY') || ''
    } catch (_) {
      chaveServico = ''
    }
    const chaveRecebida = e.request.header.get('X-Sap-Sync-Key') || ''
    if (chaveServico && chaveRecebida === chaveServico) return null
    throw new ApiError(401, 'Autenticação obrigatória.')
  }
  requireAuthRoute(e)
  const startTime = Date.now()
  // Teto do trabalho do dashboard (pedido do Silvio, 10/12/2026).
  //
  // Era 25 s. Com o recorte de 3 anos (2024+2025+2026) e todos os meses, a
  // montagem passava disso e a rota devolvia 504 — medido em produção:
  // 24.462 ms e 33.563 ms de execução antes do abort.
  //
  // 40 s fica abaixo do corte do cliente (45000 ms em fetchDashboardStats, em
  // services/sales.ts), então a tela recebe uma resposta do servidor em vez de
  // abortar sozinha e mostrar o modal "A consulta demorou demais".
  //
  // IMPORTANTE: este valor NÃO deixa o dashboard rápido — ele evita que o 504
  // apareça quando a carga quente passa de 25 s. O tempo real ainda precisa
  // cair: o cache_aquecer reaquece a cada 20 min e, quando esfria, a primeira
  // pessoa paga a montagem inteira.
  const MAX_EXEC_TIME_MS = 40000

  try {
    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    // Aceita também GET: parâmetros vêm da query string (filters=<JSON>)
    if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
      try {
        const q = e.requestInfo().query || {}
        if (q.filters) {
          body = { filters: typeof q.filters === 'string' ? JSON.parse(q.filters) : q.filters }
        }
        if (q.ano) body.ano = q.ano
        if (q.mes) body.mes = q.mes
      } catch (qsErr) {
        console.warn('dashboard_stats: falha ao ler query params:', qsErr)
      }
    }
    const f = body.filters || {}

    // PERF (2026-11-18): divisão da resposta em partes.
    // O handler roda ~20 agregações numa única tacada (~2s em cache frio) e o
    // front só pintava a tela quando TODAS terminavam. Com `parts` a Visão
    // Canais busca primeiro 'core' (KPIs + filterOptions + charts.estado) e só
    // depois 'charts' (o resto dos gráficos), então os números principais
    // aparecem ~3x mais rápido e os gráficos chegam em seguida.
    // Sem `parts` (ou parts='all') o comportamento é EXATAMENTE o de antes —
    // nenhuma outra tela que consome este endpoint muda.
    //   parts='core'   -> { kpis, porAno, estado, filterOptions, recentSales }
    //   parts='charts' -> { charts } (sem estado, que já veio no core)
    let parts = 'all'
    if (body && typeof body.parts === 'string') {
      const p = body.parts.trim().toLowerCase()
      if (p === 'core' || p === 'charts') parts = p
    }
    const onlyCore = parts === 'core'
    const onlyCharts = parts === 'charts'

    // 08/12/2026 — os três KPI de série histórica (Evolução por Ano, Tendência
    // de Equipamentos, Tendência de Insumos) foram para a página Dados
    // Históricos, que tem endpoint próprio. Elas custam caro e IGNORAM o
    // período dos filtros: medido com cache frio em 08/12, filtro de UM DIA =
    // 1,93 s e um ANO inteiro 2,0–3,5 s (custo FIXO, não volume), porque as
    // duas consultas varrem de 2015 até hoje.
    // Quem NÃO usa essas séries manda skipHistoricos=true e deixa de pagar.
    // 'all' sem a flag continua calculando tudo (compatibilidade).
    const skipHist = !!(body && body.skipHistoricos === true)

    // PERF (2026-11-18): `filterOptions.vendedorCliente` é a MAIOR parte do
    // payload — 1.334 itens, 81,8 KB de 107 KB (76% de cada resposta), vinda de
    // DISTINCT vendedor_cliente com até 3000 valores.
    // Ela só é consumida pelo dropdown "Vendedor > Cliente" do Setup
    // (FiltrosGlobais.tsx -> FilterBar). A Visão Geral e a Visão Canais não a
    // usam: `buildDynamicInitialFilters` só toca anos/meses/tipoDocumento/
    // grupoItem/utilizacao. Antes, toda visita a essas telas baixava os 81,8 KB
    // sem motivo.
    // Regra: só inclui a lista quando o cliente pedir explicitamente
    // (`includeVendedorCliente: true`) OU quando `parts` não vier — assim
    // qualquer consumidor que dependa do payload completo (scripts, chamadas
    // antigas, GET ?lite) não muda. Só FiltrosGlobais passa a pedir a lista.
    // Padrão: NÃO envia a lista (economiza 81,8 KB por requisição). Só o Setup
    // pede explicitamente `includeVendedorCliente: true`.
    // Consumidores verificados: Visão Geral e Visão Canais usam filterOptions
    // apenas em `buildDynamicInitialFilters` (anos/meses/tipoDocumento/
    // grupoItem/utilizacao) e nunca leem vendedorCliente; a exportação e o
    // JP-Class não consomem filterOptions. `getFilterOptionsCache` guarda a
    // lista em cache de 30 min, então quando o Setup a pede ela já está pronta
    // e custa ~0ms.
    const includeVendedorCliente = !!(body && body.includeVendedorCliente === true)

    // 0. Auto-inicialização defensiva das tabelas de resumo SQLite (executa em < 1ms se já existem)
    //
    // PERF (2026-11-20): isto é DEFENSIVO — as tabelas já existem e o cron as
    // mantém. Antes, toda requisição ao endpoint entrava no bloco e, quando a
    // tabela estava sendo repovoada pelo cron (DELETE + INSERT de 142 mil
    // linhas), vários cliques de filtro disparavam a reconstrução AO MESMO TEMPO,
    // cada um com uma transação de escrita longa. Como o SQLite aceita um escritor
    // por vez, as requisições se bloqueavam em fila: medido em produção, 5
    // requisições simultâneas levaram 9,96 s contra 0,23 s de uma sozinha, e os
    // logs mostram 504 de 42–50 s e `stats/counts` de 65 s.
    // Correção: só faz sentido reconstruir quando a tabela está VAZIA (base
    // zerada/recem-criada). Uma trava em memória garante que apenas UMA
    // requisição tente isso por vez; as demais seguem em frente e o cron
    // reconcilia logo depois. Nada muda no caso normal (tabela preenchida).
    let precisaAutoInicializar = true
    try {
      // ATENÇÃO: NÃO usar COUNT(*) aqui. Em SQLite o COUNT(*) agregado varre a
      // tabela inteira mesmo com LIMIT 1, e resumo_vendas_mensal tem centenas de
      // milhares de linhas. Fazer isso em TODA requisição levou o endpoint de
      // 0,17 s para 23 s e derrubou o modo 'all' em 504 (medido na 0.0.417).
      // `SELECT 1 ... LIMIT 1` para na primeira linha e custa microssegundos.
      const chkRapido = arrayOf(new DynamicModel({ c: 0 }))
      $app.db().newQuery('SELECT 1 AS c FROM resumo_vendas_mensal LIMIT 1').all(chkRapido)
      precisaAutoInicializar = chkRapido.length === 0
    } catch (_) {
      // Tabela ainda não existe: precisa criar.
      precisaAutoInicializar = true
    }

    let podeInicializar = false
    if (precisaAutoInicializar) {
      try {
        const agoraMs = Date.now()
        const TRAVA_TTL_MS = 60000
        const evitaConcorrencia =
          globalThis.__skipResumoTravando && globalThis.__skipResumoTravando > agoraMs
        if (!evitaConcorrencia) {
          globalThis.__skipResumoTravando = agoraMs + TRAVA_TTL_MS
          podeInicializar = true
        }
      } catch (_) {
        podeInicializar = true
      }
    }

    if (podeInicializar)
      try {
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
          .newQuery(
            'CREATE INDEX IF NOT EXISTS idx_rvm_grupo ON resumo_vendas_mensal (grupo_item);',
          )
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
          .newQuery(
            'CREATE INDEX IF NOT EXISTS idx_rvu_anomes ON resumo_vendas_uf_regiao (ano_mes);',
          )
          .execute()

        // Verifica se a tabela resumo_vendas_mensal está preenchida
        const chkRows = arrayOf(new DynamicModel({ c: '' }))
        $app.db().newQuery('SELECT COUNT(*) as c FROM resumo_vendas_mensal LIMIT 1').all(chkRows)
        const rvmCount = chkRows.length > 0 ? parseInt(chkRows[0].c, 10) || 0 : 0
        if (rvmCount === 0) {
          // Preenchimento inicial rápido
          const nowIso = new Date().toISOString()
          $app.runInTransaction((txApp) => {
            txApp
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
              COALESCE(SUM(total_linha), 0) AS total_linha,
              COALESCE(SUM(valor_liquido), 0) AS valor_liquido,
              COALESCE(SUM(quantidade), 0) AS quantidade,
              COALESCE(SUM(CASE WHEN tipo_documento IN ('Dev. Entrega','Dev. NF','DEVNF') THEN total_linha ELSE 0 END), 0) AS total_devolucao,
              COUNT(DISTINCT numero_nfe) AS qtd_documentos,
              COUNT(*) AS qtd_itens,
              {:now} AS created,
              {:now} AS updated
            FROM vendas
            WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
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

            txApp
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

            txApp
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
              COALESCE(SUM(total_linha), 0) AS total_linha,
              COUNT(DISTINCT numero_nfe) AS qtd_documentos,
              COUNT(*) AS qtd_itens,
              {:now} AS created,
              {:now} AS updated
            FROM vendas
            WHERE data_lancamento IS NOT NULL AND data_lancamento != '' AND data_lancamento >= '2015-01-01'
            GROUP BY
              CAST(substr(data_lancamento, 1, 4) AS INTEGER),
              CAST(substr(data_lancamento, 6, 2) AS INTEGER),
              substr(data_lancamento, 1, 7),
              COALESCE(NULLIF(estado, ''), 'Sem informação'),
              (CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END)
          `)
              .bind({ now: nowIso })
              .execute()
          })
        }
      } catch (tblErr) {
        console.warn('dashboard_stats: auto-inicializacao resumo warning:', tblErr)
      } finally {
        // Libera a trava assim que a reconstrução termina (sucesso ou erro), para
        // o próximo visitante conseguir repovoar caso a tabela siga vazia.
        try {
          if (globalThis.__skipResumoTravando) globalThis.__skipResumoTravando = 0
        } catch (_) {}
      }

    // Chave de cache em memória — CANÔNICA por combinação de filtros.
    // Antes: JSON.stringify(f) cru — a MESMA combinação de filtros refeita com
    // ordem de chaves (ou de seleção em arrays) diferente gerava uma chave
    // diferente e recomputava todas as agregações (~310k registros). Agora a
    // chave serializa chaves de objeto em ordem fixa e arrays ordenados: a
    // ordem dos termos não altera o resultado das consultas (listas IN são
    // invariantes à ordem), portanto nenhum valor muda — só a taxa de acerto
    // do cache. Entradas expiram em 5 minutos por combinação de filtros.
    const stableCacheKey = (value) => {
      if (value === null) return 'null'
      if (Array.isArray(value)) {
        const items = []
        for (let i = 0; i < value.length; i++) items.push(stableCacheKey(value[i]))
        return '[' + items.sort().join('|') + ']'
      }
      const t = typeof value
      if (t === 'object') {
        const keys = Object.keys(value).sort()
        const parts = []
        for (let i = 0; i < keys.length; i++) {
          parts.push(keys[i] + '=' + stableCacheKey(value[keys[i]]))
        }
        return '{' + parts.join('&') + '}'
      }
      if (t === 'string') return 's:' + value
      if (t === 'number') return 'n:' + String(value)
      if (t === 'boolean') return 'b:' + String(value)
      return 'x:' + String(value)
    }
    // Sufixo -v4: invalida números velhos calculados com MAX por NF (decisão
    // Silvio 0.0.357) e entradas vazias gravadas antes do BUG 0.0.360 (ORDER BY
    // antes de UNION ALL / ano_mes na base bruta — grupo/vendedor/cliente/mensal
    // por grupo voltavam [] e a resposta vazia ficou 5 min no cache).
    // A parte entra na chave: 'core' e 'charts' têm payloads diferentes e não
    // podem dividir a mesma entrada de cache. 'all' mantém a chave original
    // ('v4:...') para não invalidar o cache já existente desse formato.
    // O flag da lista também entra na chave: uma entrada sem `vendedorCliente`
    // não pode ser servida a uma requisição que a pede (o Setup veria o
    // dropdown vazio). `includeVendedorCliente` está declarado acima.
    //
    // 08/12/2026 — DUAS CORREÇÕES NA CHAVE (achadas ao otimizar a Visão Canais):
    //
    // 1) `skipHistoricos` NÃO entrava na chave. A Visão Geral passou a mandar
    //    skipHistoricos=true (0.0.741) e a Visão Canais não; como as duas usam
    //    os MESMOS filters, as duas caíam na MESMA entrada de cache. Efeito:
    //    quem abrisse a Canais depois da Geral recebia os 3 gráficos históricos
    //    VAZIOS (foram pulados no cálculo).
    //    Agora o flag entra na chave: payloads diferentes, entradas diferentes.
    //
    // 2) Sufixo -v5: a mudança acima muda o formato da chave, então o cache
    //    antigo (v4) precisa ser descartado de uma vez. Sem isso, entradas
    //    velhas de 'core' — gravadas ANTES do skipHistoricos existir — seriam
    //    lidas pela tela.
    const cacheKey =
      'v5:' +
      (parts === 'all' ? '' : parts + ':') +
      (includeVendedorCliente ? 'vc:' : '') +
      (skipHist ? 'sh:' : '') +
      stableCacheKey(f || {})
    const now = Date.now()
    let cachedEntry = null
    try {
      if (
        typeof globalThis !== 'undefined' &&
        globalThis &&
        globalThis.__skipDashboardCache &&
        typeof globalThis.__skipDashboardCache.get === 'function'
      ) {
        cachedEntry = globalThis.__skipDashboardCache.get(cacheKey)
      }
    } catch (cacheReadErr) {
      console.warn('dashboard_stats: cache read warning:', cacheReadErr)
    }

    if (cachedEntry && cachedEntry.expiresAt > now) {
      return e.json(200, cachedEntry.data)
    }

    // SERVE-SEMPRE (13/12/2026, pedido do Silvio: "a qualquer momento entrar e
    // ver dados"). O cache é de 30 min e, quando ele vence, a primeira visita
    // paga a recomputação inteira (~8-19 s) e frequentemente estoura o tempo do
    // navegador — a tela abre vazia com "Não foi possível carregar".
    //
    // Regra: se existe uma resposta ANTERIOR para esta mesma combinação de
    // filtros, ela é servida IMEDIATAMENTE (mesmo vencida), com a marca
    // `cacheStale: true` (e a idade em minutos) para a tela saber que pode
    // atualizar em segundo plano. O recálculo continua acontecendo nos
    // bastidores via /cache/aquecer, então a próxima visita pega o valor novo.
    // Preferir dado de até algumas horas a tela vazia: foi a decisão do dono.
    const STALE_MAX_MS = 12 * 60 * 60 * 1000
    if (cachedEntry && cachedEntry.data && now - cachedEntry.expiresAt < STALE_MAX_MS) {
      try {
        const d = cachedEntry.data
        if (d && typeof d === 'object' && !Array.isArray(d)) {
          d.cacheStale = true
          d.cacheAgeMinutes = Math.max(0, Math.round((now - (cachedEntry.storedAt || now)) / 60000))
        }
        return e.json(200, d)
      } catch (_) {}
    }

    const sqlEsc = (s) => String(s).replace(/'/g, "''")
    // Último mês disponível na base (a partir do resumo pré-calculado) — usado
    // para a janela padrão das consultas na base bruta `vendas` e para a série
    // dos últimos 6 meses. Consulta única e barata (MAX sobre índice).
    let ultimoYmGeral = '2026-08'
    try {
      const maxYmRows = arrayOf(new DynamicModel({ a: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(MAX(ano_mes),'2026-08') AS a FROM resumo_vendas_mensal WHERE ano_mes >= '2015-01'",
        )
        .all(maxYmRows)
      if (maxYmRows.length > 0 && maxYmRows[0].a && maxYmRows[0].a.indexOf('-') >= 0) {
        ultimoYmGeral = maxYmRows[0].a
      }
    } catch (_) {
      ultimoYmGeral = '2026-08'
    }

    // Cláusulas de filtro
    const sqlParts = []
    const sqlDimParts = []
    const sqlHistParts = []
    const sqlGlobalRestrictedParts = [] // EXCLUSIVAMENTE os 5 filtros globais (Ciclo C)
    const sqlGlobalRestrictedVendasParts = [] // EXCLUSIVAMENTE os 5 filtros globais para tabela vendas / clientesAtivos
    const sqlVendasParts = [] // Cláusulas compatíveis diretamente com as colunas da tabela vendas

    // Bloco de filtros "Canais":
    // 1. Nome do Canal (f.canal)
    // 2. Clientes do Canal (f.canalClientes)
    // 3. Deploy (f.deploy: 'AGIS' | 'Roland' | 'Nenhum' | '' | array)
    // 4. Inside (f.inside: string[])
    const canaisFilter = Array.isArray(f.canal) ? f.canal : f.canal ? [f.canal] : []
    const canalClientesFilter = Array.isArray(f.canalClientes)
      ? f.canalClientes
      : f.canalClientes
        ? [f.canalClientes]
        : []
    const deployFilter = Array.isArray(f.deploy) ? f.deploy : f.deploy ? [f.deploy] : []
    const insideFilter = Array.isArray(f.inside) ? f.inside : f.inside ? [f.inside] : []

    const hasCanalFilter = canaisFilter.length > 0
    const hasCanalClientesFilter = canalClientesFilter.length > 0
    const hasDeployFilter = deployFilter.length > 0 && !deployFilter.includes('TODOS')
    const hasInsideFilter = insideFilter.length > 0

    if (hasCanalFilter || hasCanalClientesFilter || hasDeployFilter || hasInsideFilter) {
      try {
        const ccWhereClauses = [
          "(eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's')",
        ]

        if (hasCanalFilter) {
          const canaisSqlList = canaisFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhereClauses.push('nome_canal IN (' + canaisSqlList + ')')
        }

        if (hasCanalClientesFilter) {
          const clisSqlList = canalClientesFilter.map((c) => "'" + sqlEsc(c) + "'").join(',')
          ccWhereClauses.push('nome_cliente IN (' + clisSqlList + ')')
        }

        if (hasDeployFilter) {
          const depConditions = []
          for (let d = 0; d < deployFilter.length; d++) {
            const rawDep = String(deployFilter[d]).trim()
            const depUpper = rawDep.toUpperCase()
            if (depUpper === 'AGIS' || depUpper.indexOf('AGIS') >= 0) {
              depConditions.push("UPPER(deploy) LIKE '%AGIS%'")
            } else if (depUpper === 'ROLAND' || depUpper.indexOf('ROLAND') >= 0) {
              depConditions.push("UPPER(deploy) LIKE '%ROLAND%'")
            } else if (depUpper === 'NENHUM' || depUpper === 'SEM DEPLOY' || depUpper === 'VAZIO') {
              depConditions.push(
                "(deploy IS NULL OR deploy = '' OR UPPER(deploy) = 'NENHUM' OR UPPER(deploy) = 'SEM DEPLOY')",
              )
            }
          }
          if (depConditions.length > 0) {
            ccWhereClauses.push('(' + depConditions.join(' OR ') + ')')
          }
        }

        if (hasInsideFilter) {
          const insideSqlList = insideFilter
            .map((ins) => "'" + sqlEsc(String(ins).trim().toUpperCase()) + "'")
            .join(',')
          // `inside` é a fonte da verdade do Inside Sales. O `responsavel` só é
          // considerado quando NÃO há nenhum registro com inside preenchido
          // (fallback de bases antigas) — antes os dois eram somados sempre, o
          // que misturava responsável comercial com Inside Sales e fazia
          // "FERNANDA" retornar o conjunto errado de clientes.
          let temInsidePreenchido = false
          try {
            const chk = arrayOf(new DynamicModel({ c: 0 }))
            $app
              .db()
              .newQuery(
                "SELECT COUNT(*) AS c FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') AND inside IS NOT NULL AND TRIM(inside) != '' AND TRIM(inside) != '-'",
              )
              .all(chk)
            temInsidePreenchido = chk.length > 0 && parseInt(chk[0].c, 10) > 0
          } catch (_) {}

          if (temInsidePreenchido) {
            ccWhereClauses.push("UPPER(TRIM(COALESCE(inside, ''))) IN (" + insideSqlList + ')')
          } else {
            ccWhereClauses.push(
              "(UPPER(TRIM(COALESCE(inside, ''))) IN (" +
                insideSqlList +
                ") OR UPPER(TRIM(COALESCE(responsavel, ''))) IN (" +
                insideSqlList +
                '))',
            )
          }
        }

        const ccQuerySql =
          'SELECT DISTINCT codigo_cliente AS cc, nome_cliente AS nc FROM canais_clientes WHERE ' +
          ccWhereClauses.join(' AND ')

        const ccRows = arrayOf(new DynamicModel({ cc: '', nc: '' }))
        $app.db().newQuery(ccQuerySql).all(ccRows)

        const matchedCodigos = []
        const matchedNomes = []
        for (let k = 0; k < ccRows.length; k++) {
          const cod = (ccRows[k].cc || '').trim()
          const nom = (ccRows[k].nc || '').trim()
          if (cod && cod !== '-') matchedCodigos.push(cod)
          if (nom) matchedNomes.push(nom)
        }

        if (matchedCodigos.length > 0 || matchedNomes.length > 0) {
          const subClauses = []
          if (matchedCodigos.length > 0) {
            const codSqlIn = matchedCodigos.map((c) => "'" + sqlEsc(c) + "'").join(',')
            subClauses.push('codigo_cliente IN (' + codSqlIn + ')')
          }
          if (matchedNomes.length > 0) {
            const nomSqlIn = matchedNomes.map((n) => "'" + sqlEsc(n) + "'").join(',')
            subClauses.push('nome_cliente IN (' + nomSqlIn + ')')
          }
          const finalClause = '(' + subClauses.join(' OR ') + ')'
          sqlParts.push(finalClause)
          sqlDimParts.push(finalClause)
          sqlVendasParts.push(finalClause)
        } else {
          // Nenhum cliente encontrado para os critérios de canais
          const emptyClause = '1=0'
          sqlParts.push(emptyClause)
          sqlDimParts.push(emptyClause)
          sqlVendasParts.push(emptyClause)
        }
      } catch (canalErr) {
        console.warn('dashboard_stats: expansao canais/deploy warning:', canalErr)
      }
    }

    // Filtro de base (base única NetSales_v4 — 'racnew' não existe mais)
    if (f.base === 'netsales') {
      const clause = 'tem_netsales = 1'
      sqlParts.push(clause)
      sqlDimParts.push(clause)
      sqlHistParts.push(clause)
      sqlVendasParts.push(clause)
    }

    // Filtros de data
    //
    // Na base bruta `vendas` o filtro de período é convertido em FAIXA DE DATAS
    // (data_lancamento >= início AND < fim) para usar o índice
    // idx_vendas_data_lancamento (migration 1741900000) — nada de substr() sobre
    // a coluna, que anularia o índice e forçaria varredura de ~310k registros.
    //
    // data_lancamento é uma coluna DATE do PocketBase, armazenada/serializada
    // como 'yyyy-mm-dd hh:mm:ss.SSSZ'. As faixas abaixo cobrem dias inteiros.
    const pad2 = (n) => String(n).padStart(2, '0')
    const anoMesBounds = [] // pares [inclusivo 'yyyy-mm-01', exclusivo 'yyyy-mm+1-01']
    let vendasPeriodoViaOr = false // true quando o período da base bruta entrou como grupo OR de faixas

    // Marcador: tudo que entrar em sqlParts entre aqui e o fim do bloco de período
    // abaixo é CLÁUSULA DE PERÍODO — usada para montar sqlWhereSemPeriodo, que alimenta
    // o gráfico "Venda Mensal por Grupo do Item" (sempre últimos 6 meses, ignora o
    // filtro de datas do usuário APENAS nesse gráfico; dimensões continuam valendo).
    const sqlPartsPeriodoStart = sqlParts.length

    if (f.dataDe) {
      const ymDe = f.dataDe.slice(0, 7)
      sqlParts.push("ano_mes >= '" + sqlEsc(ymDe) + "'")
      // Faixa aberta a partir do dia informado (inclusive)
      anoMesBounds.push(['>=', sqlEsc(f.dataDe) + ' 00:00:00.000Z'])
    }
    if (f.dataAte) {
      const ymAte = f.dataAte.slice(0, 7)
      sqlParts.push("ano_mes <= '" + sqlEsc(ymAte) + "'")
      // Exclusivo: primeiro instante do dia seguinte
      const dAte = new Date(f.dataAte + 'T00:00:00Z')
      const dNext = new Date(dAte.getTime() + 86400000)
      const nextIso =
        dNext.getUTCFullYear() +
        '-' +
        pad2(dNext.getUTCMonth() + 1) +
        '-' +
        pad2(dNext.getUTCDate()) +
        ' 00:00:00.000Z'
      anoMesBounds.push(['<', nextIso])
    }

    // anos/meses: combinação (ano, mês) em faixas contíguas por mês civil
    // (ex.: anos [2025, 2026] x meses [1, 2] => faixas jan/fev de cada ano).
    // Sem ano selecionado, o ano do último mês da base delimita a faixa.
    const anosFilter = Array.isArray(f.ano) ? f.ano : f.ano ? [f.ano] : []
    const mesesFilter = Array.isArray(f.mes) ? f.mes : f.mes ? [f.mes] : []
    const diasFilter = Array.isArray(f.dia) ? f.dia : f.dia ? [f.dia] : []

    const anosInt = anosFilter
      .map((a) => parseInt(a, 10))
      .filter((a) => !isNaN(a) && a > 1990 && a < 2100)
    const mesesInt = mesesFilter
      .map((m) => parseInt(m, 10))
      .filter((m) => !isNaN(m) && m >= 1 && m <= 12)

    if (anosInt.length > 0) {
      const anos = anosFilter.map((a) => 'ano = ' + parseInt(a, 10)).join(' OR ')
      sqlParts.push('(' + anos + ')')
    }
    if (mesesInt.length > 0) {
      const meses = mesesFilter.map((m) => 'mes = ' + parseInt(m, 10)).join(' OR ')
      sqlParts.push('(' + meses + ')')
    }

    if (anosInt.length > 0 || mesesInt.length > 0) {
      const anosParaFaixa = anosInt.length > 0 ? anosInt : [parseInt(ultimoYmGeral.slice(0, 4), 10)]
      const mesUpper = mesesInt.length > 0 ? Math.max.apply(null, mesesInt) : 12
      const mesLower = mesesInt.length > 0 ? Math.min.apply(null, mesesInt) : 1

      // BUG multi-ano (KPIs "Valor Total NF sem frete", "Valor Total da NF" e
      // "Custo Total" zerados com 2+ anos): antes, UMA faixa de data por ano era
      // empilhada com AND em sqlVendasParts — com 2 anos a interseção das faixas
      // era vazia ("data >= '2025-01-01' AND data < '2026-01-01' AND
      // data >= '2026-01-01' ...") e as 3 consultas na base bruta `vendas`
      // voltavam 0. Agora as faixas dos anos selecionados são MERGEADAS quando
      // contíguas (anos consecutivos viram UMA única faixa, que segue usando o
      // índice de data_lancamento) e, quando restam faixas disjuntas (ex. 2024
      // e 2026), entram como UM ÚNICO grupo OR de ranges — nunca AND de faixas
      // que se excluem.
      const faixasAno = []
      for (let ai = 0; ai < anosParaFaixa.length; ai++) {
        const y = anosParaFaixa[ai]
        const startYm = y + '-' + pad2(mesLower)
        // fim exclusivo: primeiro dia do mês seguinte ao mês superior
        const endY = mesUpper === 12 ? y + 1 : y
        const endM = mesUpper === 12 ? 1 : mesUpper + 1
        faixasAno.push([
          startYm + '-01 00:00:00.000Z',
          endY + '-' + pad2(endM) + '-01 00:00:00.000Z',
        ])
      }
      faixasAno.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      const faixasMescladas = []
      for (let fi = 0; fi < faixasAno.length; fi++) {
        const fx = faixasAno[fi]
        const last = faixasMescladas[faixasMescladas.length - 1]
        if (last && fx[0] <= last[1]) {
          if (fx[1] > last[1]) last[1] = fx[1]
        } else {
          faixasMescladas.push([fx[0], fx[1]])
        }
      }
      if (faixasMescladas.length === 1) {
        anoMesBounds.push(['>=', faixasMescladas[0][0]])
        anoMesBounds.push(['<', faixasMescladas[0][1]])
      } else {
        vendasPeriodoViaOr = true
        const orRanges = faixasMescladas
          .map((m) => "(data_lancamento >= '" + m[0] + "' AND data_lancamento < '" + m[1] + "')")
          .join(' OR ')
        sqlVendasParts.push('(' + orRanges + ')')
      }
    }

    // dias: quando combinado com ano/mês forma um recorte pequeno; sozinho,
    // limita ao mês corrente da base (mesma janela do caso anterior)
    if (diasFilter.length > 0) {
      const diasVendas = diasFilter
        .map(
          (d) =>
            "substr(data_lancamento, 9, 2) = '" + String(parseInt(d, 10)).padStart(2, '0') + "'",
        )
        .join(' OR ')
      sqlVendasParts.push('(' + diasVendas + ')')

      // Com dia filtrado mas sem ano/mês: recorte no mês corrente da base
      if (anosInt.length === 0 && mesesInt.length === 0 && anoMesBounds.length === 0) {
        const p = ultimoYmGeral.split('-')
        const y = parseInt(p[0], 10)
        const m = parseInt(p[1], 10)
        const startYm = y + '-' + pad2(m)
        const endY = m === 12 ? y + 1 : y
        const endM = m === 12 ? 1 : m + 1
        anoMesBounds.push(['>=', startYm + '-01 00:00:00.000Z'])
        anoMesBounds.push(['<', endY + '-' + pad2(endM) + '-01 00:00:00.000Z'])
      }
    }

    // Aplica as faixas de data montadas acima na cláusula da base bruta
    for (let bi = 0; bi < anoMesBounds.length; bi++) {
      const op = anoMesBounds[bi][0]
      const val = anoMesBounds[bi][1]
      sqlVendasParts.push('data_lancamento ' + op + " '" + val + "'")
    }

    // Filtros de dimensão
    if (Array.isArray(f.vendedorCliente) && f.vendedorCliente.length > 0) {
      const sqlArr = f.vendedorCliente.map((v) => "'" + sqlEsc(v) + "'").join(',')
      const clause = 'vendedor_cliente IN (' + sqlArr + ')'
      sqlParts.push(clause)
      sqlDimParts.push(clause)
      sqlVendasParts.push(clause)
    }
    if (Array.isArray(f.vendedor) && f.vendedor.length > 0) {
      const sqlArr = f.vendedor.map((v) => "'" + sqlEsc(v) + "'").join(',')
      const clause = 'nome_vendedor IN (' + sqlArr + ')'
      sqlParts.push(clause)
      sqlDimParts.push(clause)
      sqlVendasParts.push(clause)
    }
    // Filtro Global 1: Grupo do Item (f.grupoItem / f.grupo_item)
    const rawGrupoItem = f.grupoItem || f.grupo_item
    const grupoItemFilter = Array.isArray(rawGrupoItem)
      ? rawGrupoItem
      : rawGrupoItem
        ? [rawGrupoItem]
        : []
    if (grupoItemFilter.length > 0 && !grupoItemFilter.includes('TODOS')) {
      const sqlArr = grupoItemFilter
        .map((v) => "'" + sqlEsc(String(v).toUpperCase().trim()) + "'")
        .join(',')
      const clause = 'UPPER(TRIM(grupo_item)) IN (' + sqlArr + ')'
      sqlParts.push(clause)
      sqlDimParts.push(clause)
      sqlVendasParts.push(clause)
      sqlGlobalRestrictedParts.push(clause)
      sqlGlobalRestrictedVendasParts.push(clause)
    }

    if (Array.isArray(f.estado) && f.estado.length > 0) {
      const sqlArr = f.estado.map((v) => "'" + sqlEsc(v) + "'").join(',')
      const clause = 'estado IN (' + sqlArr + ')'
      sqlParts.push(clause)
      sqlDimParts.push(clause)
      sqlVendasParts.push(clause)
    }

    // Filtro Global 2: Utilização (f.utilizacao)
    const rawUtilizacao = f.utilizacao
    const utilizacaoFilter = Array.isArray(rawUtilizacao)
      ? rawUtilizacao
      : rawUtilizacao
        ? [rawUtilizacao]
        : []
    if (utilizacaoFilter.length > 0 && !utilizacaoFilter.includes('TODOS')) {
      const sqlArr = utilizacaoFilter.map((v) => "'" + sqlEsc(v) + "'").join(',')
      const clause = 'utilizacao IN (' + sqlArr + ')'
      sqlParts.push(clause)
      sqlDimParts.push(clause)
      sqlVendasParts.push(clause)
      sqlGlobalRestrictedParts.push(clause)
      sqlGlobalRestrictedVendasParts.push(clause)
    }

    // Filtro Global 3: Tipo de Documento (f.tipoDocumento / f.tipo_documento)
    const rawTipoDoc = f.tipoDocumento || f.tipo_documento
    const tipoDocFilter = Array.isArray(rawTipoDoc) ? rawTipoDoc : rawTipoDoc ? [rawTipoDoc] : []
    if (tipoDocFilter.length > 0 && !tipoDocFilter.includes('TODOS')) {
      const sqlArr = tipoDocFilter.map((v) => "'" + sqlEsc(v) + "'").join(',')
      const clause = 'tipo_documento IN (' + sqlArr + ')'
      sqlParts.push(clause)
      sqlDimParts.push(clause)
      sqlVendasParts.push(clause)
      sqlGlobalRestrictedParts.push(clause)
      sqlGlobalRestrictedVendasParts.push(clause)
    }

    // Filtro Global 5: Tipo de Cliente (f.tipoCliente / f.tipo_cliente)
    // (Filtro "Tipo de Devolução" removido dos Filtros Globais — aceita o campo como
    // no-op para sessões antigas, sem cláusula SQL.)
    const rawTipoCliente = f.tipoCliente || f.tipo_cliente
    const tipoClienteFilter = Array.isArray(rawTipoCliente)
      ? rawTipoCliente
      : rawTipoCliente
        ? [rawTipoCliente]
        : []
    let hasTipoCliente = false
    if (tipoClienteFilter.length > 0 && !tipoClienteFilter.includes('TODOS')) {
      hasTipoCliente = true
      // Resolvido via tipos_cliente (subconsulta por codigo_pn normalizado);
      // o campo local tipo_cliente de vendas/resumo não é populado.
      const tcClause = (function (filtro) {
        try {
          const escTc = (s) => String(s).replace(/'/g, "''")
          const lista = Array.isArray(filtro) ? filtro : filtro ? [filtro] : []
          const vals = lista
            .map((v) =>
              String(v == null ? '' : v)
                .trim()
                .toUpperCase(),
            )
            .filter((v) => v && v !== 'TODOS')
          const isSem = (v) =>
            v === 'SEM INFORMACAO' || v === 'SEM INFORMAÇÃO' || v === 'VAZIO' || v === 'SEM TIPO'
          const semInfo = vals.some(isSem)
          const tipos = vals.filter((v) => !isSem(v)).filter((v, i, a) => a.indexOf(v) === i)
          if (tipos.length === 0 && !semInfo) return ''
          const sub = (extra) =>
            "SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente " +
            "WHERE COALESCE(tipo_cliente,'') != '' AND COALESCE(codigo_pn,'') != ''" +
            extra
          const conds = []
          if (tipos.length > 0) {
            const inList = tipos.map((t) => "'" + escTc(t) + "'").join(',')
            conds.push(
              'UPPER(TRIM(codigo_cliente)) IN (' +
                sub(" AND UPPER(TRIM(COALESCE(tipo_cliente,''))) IN (" + inList + ')') +
                ')',
            )
          }
          if (semInfo) {
            conds.push(
              "(codigo_cliente IS NULL OR codigo_cliente = '' OR UPPER(TRIM(codigo_cliente)) NOT IN (" +
                sub('') +
                '))',
            )
          }
          return conds.length > 0 ? '(' + conds.join(' OR ') + ')' : '1 = 0'
        } catch (tcfErr) {
          console.warn('tipo_cliente filtro: falha ao montar cláusula:', tcfErr)
          return ''
        }
      })(f.tipoCliente)
      if (tcClause) {
        sqlVendasParts.push(tcClause)
        sqlGlobalRestrictedParts.push(tcClause)
        sqlGlobalRestrictedVendasParts.push(tcClause)
      }
    }

    // Filtros locais da Visão Canais: Nota Fiscal e Pedido (busca textual) —
    // só existem na base bruta `vendas` (a resumo_vendas_mensal não tem
    // numero_nfe/numero_documento_netsales), portanto entram APENAS em
    // sqlVendasParts e forçam o fallback hasSearchOrDay.
    // Aceita lista separada por vírgula: cada termo vira um LIKE, unidos por OR
    // (mesmo padrão dos demais filtros de texto).
    const textTerms = (raw) =>
      String(raw)
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    const nfeTerms = f.numeroNfe ? textTerms(f.numeroNfe) : []
    const pedidoTerms = f.numeroPedido ? textTerms(f.numeroPedido) : []
    if (nfeTerms.length > 0) {
      sqlVendasParts.push(
        '(' + nfeTerms.map((t) => "numero_nfe LIKE '%" + sqlEsc(t) + "%'").join(' OR ') + ')',
      )
    }
    if (pedidoTerms.length > 0) {
      sqlVendasParts.push(
        '(' +
          pedidoTerms
            .map((t) => "numero_documento_netsales LIKE '%" + sqlEsc(t) + "%'")
            .join(' OR ') +
          ')',
      )
    }

    if (f.search) {
      const q = sqlEsc(f.search)
      const like = " LIKE '%" + q + "%'"
      sqlVendasParts.push(
        '(nome_cliente' +
          like +
          ' OR codigo_cliente' +
          like +
          ' OR codigo_item' +
          like +
          ' OR descricao_item' +
          like +
          ' OR numero_nfe' +
          like +
          ' OR vendedor_cliente' +
          like +
          ')',
      )
    }

    // Fim do bloco de cláusulas de PERÍODO (dataDe/dataAte/ano/mes/dia) em sqlParts;
    // o bloco seguinte (dimensões) volta a entrar em sqlWhereSemPeriodo
    const sqlPartsPeriodoEnd = sqlParts.length

    // Se o filtro incluir busca textual ('search'), 'dia' específico ou tipoCliente, precisamos consultar a tabela `vendas` bruta para a busca pontual
    const hasSearchOrDay =
      !!f.search ||
      diasFilter.length > 0 ||
      hasTipoCliente ||
      nfeTerms.length > 0 ||
      pedidoTerms.length > 0

    // Onde aplicar na tabela de resumo
    const sqlWhere = sqlParts.length > 0 ? sqlParts.join(' AND ') : '1=1'
    // sqlWhereSemPeriodo: MESMAS cláusulas de dimensão, SEM o recorte de período
    // (alimenta o gráfico mensal por Grupo do Item, sempre últimos 6 meses)
    const sqlWhereSemPeriodo =
      sqlParts
        .slice(0, sqlPartsPeriodoStart)
        .concat(sqlParts.slice(sqlPartsPeriodoEnd))
        .join(' AND ') || '1=1'
    const sqlWhereBase = sqlDimParts.length > 0 ? sqlDimParts.join(' AND ') : '1=1'
    // Mesma construção para a base bruta `vendas`: cláusulas SEM o recorte de
    // período (alimenta o gráfico mensal por Grupo do Item, sempre últimos 6
    // meses). As cláusulas de janela de data (faixas/OR de faixas e dias) são
    // as mesmas reconhecidas por isDataWindowPart (seção 1.1).
    const isDataWindowPartVendas = (p) =>
      p.indexOf('data_lancamento >=') === 0 ||
      p.indexOf('data_lancamento <') === 0 ||
      (p.indexOf('(data_lancamento >=') === 0 && p.indexOf(' OR ') >= 0) ||
      p.indexOf('substr(data_lancamento, 9, 2)') === 0
    const vendasDimSemPeriodo = sqlVendasParts.filter((p) => !isDataWindowPartVendas(p))
    const sqlWhereVendasSemPeriodo =
      vendasDimSemPeriodo.length > 0 ? vendasDimSemPeriodo.join(' AND ') : '1=1'
    const sqlWhereHistorical = sqlHistParts.length > 0 ? sqlHistParts.join(' AND ') : '1=1'
    const sqlWhereGlobalRestricted =
      sqlGlobalRestrictedParts.length > 0 ? sqlGlobalRestrictedParts.join(' AND ') : '1=1'
    const sqlWhereGlobalRestrictedVendas =
      sqlGlobalRestrictedVendasParts.length > 0
        ? sqlGlobalRestrictedVendasParts.join(' AND ')
        : '1=1'
    const sqlWhereGlobalRestrictedVendasSemPeriodo = sqlWhereGlobalRestrictedVendas
    // Guard: sem partes de filtro, usa 1=1 para não gerar "WHERE " inválido
    const sqlWhereVendas = sqlVendasParts.length > 0 ? sqlVendasParts.join(' AND ') : '1=1'

    // Helper de execução rápida
    const runAgg = (sql) => {
      if (Date.now() - startTime > MAX_EXEC_TIME_MS) {
        throw new Error('TIMEOUT_EXCEEDED')
      }
      const rows = arrayOf(new DynamicModel({ a: '', b: '', c: '', d: '', e: '', f: '' }))
      try {
        $app.db().newQuery(sql).all(rows)
      } catch (err) {
        console.error('dashboard_stats: query falhou:', sql, err)
      }
      return rows
    }
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }

    // ============================================================
    // 1) KPIs
    // ============================================================
    // BUG 0.0.307 (card "Valores Consolidados" zerado): a query de KPIs somava
    // total_nf_sem_frete/total_nf_novo na resumo_vendas_mensal — colunas que NÃO
    // existem na tabela de resumo. A query falhava ("no such column"), o runAgg
    // engolia o erro e TODOS os 4 valores voltavam 0 ("Nenhum dado encontrado").
    // Correção: KPIs de linha saem do resumo; os 2 valores de NF saem da base
    // bruta `vendas` agregados POR NF (MAX por numero_nfe — o valor é constante
    // por NF e repete em cada item; SUM por linha multiplicaria pelo nº de itens;
    // mesma convenção de vendas_export.js), respeitando TODOS os filtros ativos
    // [REGRA 0.0.357 abaixo trocou esse MAX por SUM linha a linha]
    // (sqlWhereVendas: período + dimensões; serviços ENTRAM — decisão Silvio).
    let kpis = {
      faturamento: 0,
      valorLiquido: 0,
      totalNfSemFrete: 0,
      totalNfNovo: 0,
      custoTotal: 0,
      impostosTotal: 0,
      freteTotal: 0,
      ipiTotal: 0,
      icmsStTotal: 0,
      itensVendidos: 0,
      documentos: 0,
      devolucoes: 0,
    }
    if (!hasSearchOrDay) {
      const kpiSql =
        'SELECT ' +
        'COALESCE(SUM(total_linha),0) AS a, ' +
        'COALESCE(SUM(valor_liquido),0) AS b, ' +
        'COALESCE(SUM(quantidade),0) AS c, ' +
        'COALESCE(SUM(qtd_documentos),0) AS d, ' +
        'COALESCE(SUM(total_devolucao),0) AS e ' +
        'FROM resumo_vendas_mensal WHERE ' +
        sqlWhere
      const kpiRows = runAgg(kpiSql)
      if (kpiRows.length > 0) {
        kpis.faturamento = toNum(kpiRows[0].a)
        kpis.valorLiquido = toNum(kpiRows[0].b)
        kpis.itensVendidos = toNum(kpiRows[0].c)
        kpis.documentos = toNum(kpiRows[0].d)
        kpis.devolucoes = toNum(kpiRows[0].e)
      }
    } else {
      // Fallback para filtros textuais finos ou dia
      const kpiSql =
        'SELECT ' +
        'COALESCE(SUM(total_linha),0) AS a, ' +
        'COALESCE(SUM(valor_liquido),0) AS b, ' +
        'COALESCE(SUM(quantidade),0) AS c, ' +
        'COUNT(DISTINCT numero_nfe) AS d, ' +
        "COALESCE(SUM(CASE WHEN tipo_documento IN ('Dev. Entrega','Dev. NF','DEVNF') THEN total_linha ELSE 0 END),0) AS e " +
        'FROM vendas WHERE ' +
        sqlWhereVendas
      const kpiRows = runAgg(kpiSql)
      if (kpiRows.length > 0) {
        kpis.faturamento = toNum(kpiRows[0].a)
        kpis.valorLiquido = toNum(kpiRows[0].b)
        kpis.itensVendidos = toNum(kpiRows[0].c)
        kpis.documentos = toNum(kpiRows[0].d)
        kpis.devolucoes = toNum(kpiRows[0].e)
      }
    }

    // Valor Total NF sem frete e Valor Total da NF: SUM LINHA A LINHA na base
    // bruta (regra Silvio: SEMPRE SUM, nunca MAX/MIN — total_nf_novo VARIA entre
    // linhas da MESMA NF, ex. NF 87821: 1363,06/706,13/1582,83; MAX subestimava
    // e invertia Bruto < NET no quadro Valores por Semana).
    try {
      const nfSql =
        'SELECT COALESCE(SUM(t.f),0) AS f, COALESCE(SUM(t.g),0) AS g FROM (' +
        'SELECT SUM(COALESCE(total_nf_sem_frete,0)) AS f, SUM(COALESCE(total_nf_novo,0)) AS g ' +
        'FROM vendas WHERE ' +
        sqlWhereVendas +
        ') AS t'
      // DynamicModel próprio: o runAgg só tem campos a–f e a coluna "g"
      // (totalNfNovo) não scanneia nele.
      const nfRows = arrayOf(new DynamicModel({ f: '', g: '' }))
      try {
        $app.db().newQuery(nfSql).all(nfRows)
      } catch (nfQueryErr) {
        console.error('dashboard_stats: kpis por NF falhou:', nfQueryErr)
      }
      if (nfRows.length > 0) {
        kpis.totalNfSemFrete = toNum(nfRows[0].f)
        kpis.totalNfNovo = toNum(nfRows[0].g)
        // Frete = Bruto - Sem Frete. O total_nf_novo (vNF) soma o vFrete e o
        // total_nf_sem_frete nao, entao a diferenca e o frete rateado por linha.
        kpis.freteTotal = Math.round((kpis.totalNfNovo - kpis.totalNfSemFrete) * 100) / 100
        // Total de impostos apurados = Sem Frete - Liquido (pedido do Silvio,
        // 05/12/2026: barra de TOTAIS DE IMPOSTOS nos Filtros Globais, e NAO
        // de IBS/CBS). E' a mesma derivacao do relatorio: a formula do liquido
        // subtrai exatamente os codigos imp_10..imp_39, entao a diferenca e o
        // total apurado. LIMITACAO CONHECIDA: linha com imp_* zerado e
        // valor_liquido = 0 entra aqui com o sem-frete inteiro como imposto.
        kpis.impostosTotal = Math.round((kpis.totalNfSemFrete - kpis.valorLiquido) * 100) / 100
      }
    } catch (nfErr) {
      console.warn('dashboard_stats: kpis por NF warning:', nfErr)
    }

    // Custo Total: coluna custo_total existe na base bruta `vendas`, mas NÃO na
    // resumo_vendas_mensal (mesma situação dos 2 valores de NF acima). Soma por
    // LINHA na base bruta com TODOS os filtros ativos (sqlWhereVendas), dentro do
    // mesmo try/catch defensivo — se a coluna faltar, o KPI fica 0 sem derrubar
    // o restante da resposta (o runAgg engole erros de SQL silenciosamente).
    try {
      const custoSql =
        'SELECT COALESCE(SUM(COALESCE(custo_total,0)),0) AS h FROM vendas WHERE ' + sqlWhereVendas
      const custoRows = arrayOf(new DynamicModel({ h: '' }))
      try {
        $app.db().newQuery(custoSql).all(custoRows)
      } catch (custoQueryErr) {
        console.error('dashboard_stats: kpi custo_total falhou:', custoQueryErr)
      }
      if (custoRows.length > 0) {
        kpis.custoTotal = toNum(custoRows[0].h)
      }
    } catch (custoErr) {
      console.warn('dashboard_stats: kpi custo_total warning:', custoErr)
    }

    // Impostos apurados, IPI e ICMS-ST saem dos CODIGOS do SAP (imp_*), nao
    // da diferenca Sem Frete - Liquido. Silvio confirmou em 22/12/2026 que o
    // codigo 13 e ICMS-ST; a formula do liquido subtrai imp_10..imp_39 e deixa
    // 40/41/42 (IBS/CBS) de fora — mesma regra do netsales_backfill_impostos.
    // Por que trocar a conta: `sem_frete - liquido` somava como imposto o
    // sem-frete INTEIRO das linhas que tem imp_* zerado e valor_liquido = 0
    // (478 linhas, R$ 630.998,31 em 2026). Somando os codigos, linha sem
    // tributo apurado contribui 0 em vez de inflar a barra.
    // Cobertura atual mede 86% das linhas de NF de 2026 — o resto entra como 0.
    // try/catch defensivo: se a coluna faltar, o KPI fica 0 sem derrubar nada.
    try {
      const codigosImposto = [
        '10',
        '13',
        '16',
        '19',
        '21',
        '24',
        '25',
        '26',
        '27',
        '28',
        '29',
        '30',
        '39',
      ]
      const somaCodigos = codigosImposto
        .map((c) => 'COALESCE(SUM(COALESCE(imp_' + c + ',0)),0)')
        .join(' + ')
      const porCodigoSql = codigosImposto
        .map((c, qi) => 'COALESCE(SUM(COALESCE(imp_' + c + ',0)),0) AS q' + qi)
        .join(', ')
      const impSql =
        'SELECT ' +
        somaCodigos +
        ' AS k, ' +
        'COALESCE(SUM(COALESCE(imp_16,0)),0) AS i, ' +
        'COALESCE(SUM(COALESCE(imp_13,0)),0) AS j, ' +
        porCodigoSql +
        ' FROM vendas WHERE ' +
        sqlWhereVendas
      const impFields = { k: '', i: '', j: '' }
      for (let qi = 0; qi < codigosImposto.length; qi++) impFields['q' + qi] = ''
      const impRows = arrayOf(new DynamicModel(impFields))
      try {
        $app.db().newQuery(impSql).all(impRows)
      } catch (impQueryErr) {
        console.error('dashboard_stats: kpi impostos por codigo falhou:', impQueryErr)
      }
      if (impRows.length > 0) {
        kpis.impostosTotal = Math.round(toNum(impRows[0].k) * 100) / 100
        kpis.ipiTotal = toNum(impRows[0].i)
        kpis.icmsStTotal = toNum(impRows[0].j)
        const porCodigo = {}
        for (let qi = 0; qi < codigosImposto.length; qi++) {
          const val = toNum(impRows[0]['q' + qi])
          if (val) porCodigo['imp_' + codigosImposto[qi]] = Math.round(val * 100) / 100
        }
        kpis.impostosPorCodigo = porCodigo
      }
    } catch (impErr) {
      console.warn('dashboard_stats: kpi impostos warning:', impErr)
    }

    // ============================================================
    // 1.1) porAno — breakdown por ano dos 5 KPIs de valor
    // (Valor Total de Mercadorias, Valor Líquido Total, Valor Total NF sem
    // frete, Valor Total da NF e Custo Total), calculado na MESMA base bruta
    // `vendas` e com o MESMO critério dos KPIs acima (SUM LINHA A LINHA para os
    // 2 valores de NF — regra Silvio 0.0.357; SUM por linha para mercadorias/
    // líquido/custo).
    // Alimenta o gráfico de barras por ano quando o período tem 2+ anos.
    // ============================================================
    const porAno = []
    try {
      // Janela por ano: replica EXATAMENTE as faixas efetivas do período
      // (anos/meses selecionados, com clamp por dataDe/dataAte quando houver).
      const buildAnoWindow = (y) => {
        let startIso = y + '-01-01 00:00:00.000Z'
        let endIso = y + 1 + '-01-01 00:00:00.000Z'
        if (anosInt.length > 0) {
          const mLower = mesesInt.length > 0 ? Math.min.apply(null, mesesInt) : 1
          const mUpper = mesesInt.length > 0 ? Math.max.apply(null, mesesInt) : 12
          startIso = y + '-' + pad2(mLower) + '-01 00:00:00.000Z'
          endIso =
            (mUpper === 12 ? y + 1 : y) +
            '-' +
            pad2(mUpper === 12 ? 1 : mUpper + 1) +
            '-01 00:00:00.000Z'
        }
        if (f.dataDe) {
          const dStart = f.dataDe + ' 00:00:00.000Z'
          if (dStart > startIso) startIso = dStart
        }
        if (f.dataAte) {
          const dAte = new Date(f.dataAte + 'T00:00:00Z')
          const dNext = new Date(dAte.getTime() + 86400000)
          const dEndIso =
            dNext.getUTCFullYear() +
            '-' +
            pad2(dNext.getUTCMonth() + 1) +
            '-' +
            pad2(dNext.getUTCDate()) +
            ' 00:00:00.000Z'
          if (dEndIso < endIso) endIso = dEndIso
        }
        return [startIso, endIso]
      }

      // Anos do breakdown: os selecionados; sem seleção, os anos da janela
      // efetiva (dataDe→dataAte, ou o ano do último mês da base).
      let anosBreakdown = []
      if (anosInt.length > 0) {
        anosBreakdown = anosInt.slice().sort((a, b) => a - b)
      } else {
        let minYm = f.dataDe ? f.dataDe.slice(0, 7) : ''
        let maxYm = f.dataAte ? f.dataAte.slice(0, 7) : ''
        if (!minYm) minYm = maxYm || ultimoYmGeral
        if (!maxYm) maxYm = minYm
        const yMin = parseInt(minYm.slice(0, 4), 10)
        const yMax = parseInt(maxYm.slice(0, 4), 10)
        if (!isNaN(yMin) && !isNaN(yMax) && yMax >= yMin) {
          for (let y = yMin; y <= yMax; y++) anosBreakdown.push(y)
        }
      }

      // Dimensões da base bruta SEM as cláusulas de janela de data (as faixas
      // multi-ano/mês são substituídas pela janela de CADA ano abaixo; os
      // demais filtros — canal, vendedor, grupo, utilização, tipo doc/cliente,
      // dia, busca — continuam valendo; serviços ENTRAM (decisão Silvio).
      const isDataWindowPart = (p) =>
        p.indexOf('data_lancamento >=') === 0 ||
        p.indexOf('data_lancamento <') === 0 ||
        (p.indexOf('(data_lancamento >=') === 0 && p.indexOf(' OR ') >= 0) ||
        p.indexOf('substr(data_lancamento, 9, 2)') === 0
      const dimPartsPorAno = sqlVendasParts.filter((p) => !isDataWindowPart(p))
      const dimWherePorAno = dimPartsPorAno.length > 0 ? dimPartsPorAno.join(' AND ') : '1=1'

      for (let yi = 0; yi < anosBreakdown.length; yi++) {
        if (Date.now() - startTime > MAX_EXEC_TIME_MS) throw new Error('TIMEOUT_EXCEEDED')
        const y = anosBreakdown[yi]
        const w = buildAnoWindow(y)
        if (!w[0] || !w[1] || w[0] >= w[1]) continue
        const whereAno =
          '(' +
          dimWherePorAno +
          ") AND data_lancamento >= '" +
          w[0] +
          "' AND data_lancamento < '" +
          w[1] +
          "'"

        // Valores por LINHA (mercadorias, líquido, custo)
        const linhaRowsAno = arrayOf(new DynamicModel({ a: '', b: '', c: '' }))
        $app
          .db()
          .newQuery(
            'SELECT COALESCE(SUM(total_linha),0) AS a, COALESCE(SUM(valor_liquido),0) AS b, ' +
              'COALESCE(SUM(COALESCE(custo_total,0)),0) AS c FROM vendas WHERE ' +
              whereAno,
          )
          .all(linhaRowsAno)

        // Valores por NF (SUM LINHA A LINHA — regra Silvio: nunca MAX/MIN)
        const nfRowsAno = arrayOf(new DynamicModel({ f: '', g: '' }))
        $app
          .db()
          .newQuery(
            'SELECT COALESCE(SUM(t.f),0) AS f, COALESCE(SUM(t.g),0) AS g FROM (' +
              'SELECT SUM(COALESCE(total_nf_sem_frete,0)) AS f, SUM(COALESCE(total_nf_novo,0)) AS g ' +
              'FROM vendas WHERE ' +
              whereAno +
              ') AS t',
          )
          .all(nfRowsAno)

        // IPI (imp_16) e ICMS-ST (imp_13) por ano: tributos "por fora",
        // barra propria em cada ano. De-para confirmado em 22/12/2026.
        // Impostos por CODIGO do SAP no ano: inclui ICMS/IPI/PIS/COFINS/ST etc,
        // sem os codigos 40/41/42 (IBS/CBS) — mesma regra do backfill.
        // IPI (imp_16) e ICMS-ST (imp_13) saem tambem soltos para as barras.
        const impRowsAno = arrayOf(new DynamicModel({ k: '', i: '', j: '' }))
        $app
          .db()
          .newQuery(
            'SELECT COALESCE(SUM(COALESCE(imp_10,0)+COALESCE(imp_13,0)+COALESCE(imp_16,0)+COALESCE(imp_19,0)+COALESCE(imp_21,0)+COALESCE(imp_24,0)+COALESCE(imp_25,0)+COALESCE(imp_26,0)+COALESCE(imp_27,0)+COALESCE(imp_28,0)+COALESCE(imp_29,0)+COALESCE(imp_30,0)+COALESCE(imp_39,0)),0) AS k, ' +
              'COALESCE(SUM(COALESCE(imp_16,0)),0) AS i, ' +
              'COALESCE(SUM(COALESCE(imp_13,0)),0) AS j FROM vendas WHERE ' +
              whereAno,
          )
          .all(impRowsAno)

        porAno.push({
          ano: String(y),
          valor_total_mercadorias: linhaRowsAno.length > 0 ? toNum(linhaRowsAno[0].a) : 0,
          valor_liquido_total: linhaRowsAno.length > 0 ? toNum(linhaRowsAno[0].b) : 0,
          total_nf_sem_frete: nfRowsAno.length > 0 ? toNum(nfRowsAno[0].f) : 0,
          total_nf_novo: nfRowsAno.length > 0 ? toNum(nfRowsAno[0].g) : 0,
          custo_total: linhaRowsAno.length > 0 ? toNum(linhaRowsAno[0].c) : 0,
          frete_total:
            nfRowsAno.length > 0
              ? Math.round((toNum(nfRowsAno[0].g) - toNum(nfRowsAno[0].f)) * 100) / 100
              : 0,
          ipi_total: impRowsAno.length > 0 ? toNum(impRowsAno[0].i) : 0,
          icms_st_total: impRowsAno.length > 0 ? toNum(impRowsAno[0].j) : 0,
          impostos_total:
            impRowsAno.length > 0 ? Math.round(toNum(impRowsAno[0].k) * 100) / 100 : 0,
        })
      }
    } catch (porAnoErr) {
      if (porAnoErr && String(porAnoErr.message).indexOf('TIMEOUT_EXCEEDED') >= 0) throw porAnoErr
      console.error('dashboard_stats: breakdown porAno falhou:', porAnoErr)
    }

    // ============================================================
    // 2) Charts
    // ============================================================
    // PERF (2026-11-18): divisão da resposta em partes.
    // Numa requisição parts='core' (a que pinta os KPIs da Visão Canais) TODA a
    // seção 2 é desnecessária: são ~14 agregações sobre a base bruta `vendas`,
    // medidas em ~0,5s das 0,65s totais em cache frio. O bloco abaixo roda
    // dentro de `if (!onlyCore)`. Em parts='all'/'charts' ele executa como
    // sempre. As variáveis consumidas pela seção 5 (só `ultimos6MesesAlvo`,
    // que precisa do mesmo comprimento) recebem valor equivalente fora do if.
    const ultimos6MesesAlvo = []
    // (ultimoYmGeral já foi calculado antes das cláusulas de filtro)
    const ymPartsCore = ultimoYmGeral.split('-')
    const maxYCore = parseInt(ymPartsCore[0], 10) || 2026
    const maxMCore = parseInt(ymPartsCore[1], 10) || 8
    for (let i = 5; i >= 0; i--) {
      const totalMeses = maxYCore * 12 + (maxMCore - 1) - i
      const y = Math.floor(totalMeses / 12)
      const m = (totalMeses % 12) + 1
      ultimos6MesesAlvo.push(String(y) + '-' + String(m).padStart(2, '0'))
    }

    // Valores padrão: usados quando parts='core' (gráficos não calculados).
    // Declarados aqui para que a montagem da resposta na seção final nunca
    // referencie variável inexistente.
    let vendasPorMes = []
    let vendasPorAno = []
    let grupoItem = []
    let topVendedores = []
    let topClientes = []
    let estado = []
    let tipoDocumento = []
    let utilizacao = []
    let revendasFaturamento = {}
    let vendasPorGrupoItemMensal = []

    if (!onlyCore) {
      // 2.1) vendasPorMes (últimos 6 meses)
      // REGRA DE NEGÓCIO: O dashboard da Visão Geral deve SEMPRE mostrar as movimentações
      // dos últimos 6 meses da base (terminando no último mês disponível na base, ex: Ago-2026),
      // independente do filtro de período (ano/mês/dia) selecionado, mantendo a regra dos gráficos históricos.
      // Respeita os filtros de dimensão e base (sqlWhereBase).
      // (ultimos6MesesAlvo já foi montado acima, fora do if — a seção 5 usa.)

      // OTIMIZAÇÃO: varredura única cobrindo os 3 anos (atual, ano anterior e ano retrasado).
      // Como os 18 períodos (6 atuais + 6 ano-1 + 6 ano-2) são disjuntos,
      // uma única varredura com IN cobre as três séries trienais (ex: 2024, 2025, 2026).
      const mesesAnoAnterior6 = ultimos6MesesAlvo.map((m) => {
        const p = m.split('-')
        const y = parseInt(p[0], 10) - 1
        return String(y) + '-' + p[1]
      })
      const mesesAnoRetrasado6 = ultimos6MesesAlvo.map((m) => {
        const p = m.split('-')
        const y = parseInt(p[0], 10) - 2
        return String(y) + '-' + p[1]
      })
      const todosMesesJanela = ultimos6MesesAlvo
        .concat(mesesAnoAnterior6)
        .concat(mesesAnoRetrasado6)
      const janelaInClause = todosMesesJanela.map((m) => "'" + m + "'").join(',')

      // Ciclo C: vendasPorMes respeita EXCLUSIVAMENTE os 5 filtros globais (sqlWhereGlobalRestricted),
      // ignorando vendedor/cliente, canal, base, período selecionado etc.
      // REGRA Silvio (0.0.357): a Visão Canais usa esta série no gráfico NET x Bruto —
      // `bruto` = SUM(total_nf_novo) LINHA A LINHA na base bruta `vendas` (nunca MAX/MIN).
      const mesSql =
        "SELECT COALESCE(ano_mes,'Sem informação') AS a, COALESCE(SUM(total_linha),0) AS b, COALESCE(SUM(valor_liquido),0) AS c, " +
        'COALESCE(SUM(total_devolucao),0) AS d ' +
        'FROM resumo_vendas_mensal WHERE ' +
        sqlWhereGlobalRestricted +
        ' AND ano_mes IN (' +
        janelaInClause +
        ') ' +
        "GROUP BY COALESCE(ano_mes,'Sem informação') ORDER BY 1 ASC"
      const mesRows = runAgg(mesSql)

      // Janela contígua dos 6 meses-alvo como FAIXA DE DATAS (sargável, usa índice).
      const janelaInicioIso = ultimos6MesesAlvo[0] + '-01 00:00:00.000Z'
      const janelaFimIso = (() => {
        const p = ultimos6MesesAlvo[ultimos6MesesAlvo.length - 1].split('-')
        let y = parseInt(p[0], 10)
        let m = parseInt(p[1], 10) + 1
        if (m > 12) {
          m = 1
          y += 1
        }
        return String(y) + '-' + pad2(m) + '-01 00:00:00.000Z'
      })()

      const brutoRowsMes = arrayOf(new DynamicModel({ a: '', b: '' }))
      try {
        // O `bruto` do mês é a série usada pelos gráficos da Visão Canais
        // (inclusive as barras empilhadas por semana). Ele tem de usar a MESMA
        // base de filtros da quebra semanal (sqlWhereVendasSemPeriodo) — com
        // sqlWhereGlobalRestrictedVendasSemPeriodo o total do mês ignorava
        // vendedor/cliente/canal/UF e a soma das semanas não fechava com o mês.
        // PERFORMANCE: a janela dos 6 meses é CONTÍGUA e o filtro era
        // `substr(data_lancamento,1,7) IN (...)` — função na coluna impede o uso do
        // índice e obriga varredura completa de `vendas` (61 mil linhas; com a carga
        // de 2024 o custo subiu ~57% e a chamada de cache frio passou a estourar o
        // teto de 25s, devolvendo 504). Faixa de datas usa idx_vnd_data_lancamento.
        // `janelaInicioIso`/`janelaFimIso` são declarados ANTES do try (escopo do
        // handler) porque a quebra semanal logo abaixo também os usa.
        const brutoSqlMes =
          'SELECT substr(data_lancamento, 1, 7) AS a, COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS b ' +
          'FROM vendas WHERE ' +
          sqlWhereVendasSemPeriodo +
          " AND data_lancamento >= '" +
          janelaInicioIso +
          "' AND data_lancamento < '" +
          janelaFimIso +
          "' " +
          'GROUP BY substr(data_lancamento, 1, 7) ORDER BY 1 ASC'
        $app.db().newQuery(brutoSqlMes).all(brutoRowsMes)
      } catch (brutoErrMes) {
        console.error('dashboard_stats: bruto mensal (vendas) falhou:', brutoErrMes)
      }

      const monthNames = [
        'Jan',
        'Fev',
        'Mar',
        'Abr',
        'Mai',
        'Jun',
        'Jul',
        'Ago',
        'Set',
        'Out',
        'Nov',
        'Dez',
      ]

      const brutoMapMes = {}
      for (let bi = 0; bi < brutoRowsMes.length; bi++) {
        brutoMapMes[brutoRowsMes[bi].a] = toNum(brutoRowsMes[bi].b)
      }

      // DEFEITO CORRIGIDO 06/12/2026 (reportado pelo Silvio): os graficos
      // "Evolucao de Vendas por Mes" e "Evolucao de Vendas por Ano" da Visao
      // Geral Roland rotulam a serie como "Valor Total (Bruto)", mas plotavam
      // vendasPorMes[].faturamento / vendasPorAno[].faturamento, que saem de
      // SUM(total_linha) = VALOR MERCADORIA. O card usa total_nf_novo = Valor
      // Total (Bruto): colunas diferentes, numeros diferentes na tela.
      // Medido em jul/2026: grafico 5.975.903,91 x card 6.165.494,90.
      //
      // Correcao: uma varredura unica na base bruta cobrindo os 18 meses
      // (6 atuais + 6 do ano anterior + 6 do ano retrasado) devolve o Bruto de
      // cada um. E a MESMA consulta que ja alimenta `brutoMapMes` (janela de 6
      // meses), so que com a janela dos 3 anos — nenhuma consulta nova por mes.
      const brutoRows18 = arrayOf(new DynamicModel({ a: '', b: '' }))
      const brutoMap18 = {}
      try {
        const brutoSql18 =
          'SELECT substr(data_lancamento, 1, 7) AS a, COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS b ' +
          'FROM vendas WHERE ' +
          sqlWhereVendasSemPeriodo +
          " AND data_lancamento >= '" +
          mesesAnoRetrasado6[0] +
          "-01 00:00:00.000Z' AND data_lancamento < '" +
          janelaFimIso +
          "' " +
          'GROUP BY substr(data_lancamento, 1, 7) ORDER BY 1 ASC'
        $app.db().newQuery(brutoSql18).all(brutoRows18)
        for (let bi = 0; bi < brutoRows18.length; bi++) {
          brutoMap18[brutoRows18[bi].a] = toNum(brutoRows18[bi].b)
        }
      } catch (brutoErr18) {
        console.error('dashboard_stats: bruto 18 meses (vendas) falhou:', brutoErr18)
      }
      // Item 7 do plano: quebra SEMANAL dos 6 meses do gráfico
      // "Valor Total (Bruto) por Mês — Semanas 1 a 5" (Visão Canais).
      //
      // REGRA DE SEMANA (corrigida em 05/12/2026, a pedido do Silvio):
      // A semana é SEGUNDA a DOMINGO e pertence ao mês em que tem a MAIORIA dos
      // dias (4 ou mais). A numeração reinicia a cada mês, então a semana que
      // contém o dia 1º é a Semana 1 do mês novo mesmo tendo começado no anterior
      // (ex.: 30/11 a 06/12 = Semana 1 de DEZEMBRO, não Semana 5 de novembro).
      //
      // COMO ISSO VIRA SQL: numa semana seg–dom, a QUINTA-FEIRA é sempre o 4º dia
      // e a maioria (4 de 7) acompanha o mês dela. Logo, "mês da maioria" ==
      // "mês da quinta-feira" da semana — e a semana é a da quinta menos 3 dias.
      // Âncora na quinta resolve em aritmética de datas do SQLite, sem função
      // customizada (o SQLite não tem WEEKDAY nativo).
      //
      // O QUE ESTAVA ERRADO ANTES: `CAST(((dia - 1) / 7) + 1)` — blocos fixos
      // por dia do mês (1-7, 8-14, 15-21, 22-28, 29-31). Isso não é seg–dom e
      // jogava a virada do mês na semana errada: em dez/2026 a série mostrava
      // S1 = R$ 627.001,21 (só 01–04/12) quando a Semana 1 verdadeira vai de
      // 30/11 a 06/12 e vale R$ 1.315.554,40 (diferença = os R$ 688.553,19 de
      // 30/11, que a regra antiga mandava para a Semana 5 de novembro).
      //
      // O SQL abaixo devolve (mês de referência, nº da semana naquele mês):
      //   t = dia da semana da data
      //   qui = data da quinta-feira da mesma semana
      //   seg = qui - 3 dias  (segunda-feira da semana)
      //   numero = (dia da seg - 1) / 7 + 1, contado dentro do mês da quinta
      //   mes    = mês da quinta
      // Semana fora do mês de referência (ex.: 02/11 numa semana que pertence a
      // outubro) cai naturalmente na contagem do mês dela, nunca na do vizinho.
      //
      // BUG (corrigido 0.0.381, reportado pelo Silvio): a série usava
      // sqlWhereGlobalRestrictedVendasSemPeriodo, que só carrega os 5 filtros
      // globais (Grupo do Item, Utilização, Tipo de Documento, Tipo de Cliente) —
      // NÃO carrega as dimensões de Canais. Consequência: escolher
      // "Vendedor > Cliente" (ou Vendedor, Cliente, Canal, Clientes do Canal,
      // Deploy, Inside, UF) não mudava nada neste gráfico, enquanto os demais
      // respeitavam. Agora usa sqlWhereVendasSemPeriodo, a MESMA base de filtros
      // dos outros gráficos da Visão Canais (período removido, 6 meses fixos),
      // então as semanas batem com o total do mês e com o restante da tela.
      const semanaPorMes = {}
      try {
        const semRows = arrayOf(new DynamicModel({ a: '', sem: '', bruto: '', liquido: '' }))
        const semSql =
          // Faixa fixa de dias do mes (1-7, 8-14, 15-21, 22-28, 29-31) — REGRA
          // VIGENTE na Visao Canais. Revertida em 06/12/2026 a pedido do Silvio,
          // que confirmou que a regra anterior estava correta. A regra da semana
          // que contem o dia 1 vale SO para o JP-Class (src/lib/semanas.ts).
          'SELECT substr(data_lancamento, 1, 7) AS a, ' +
          'CAST(((CAST(substr(data_lancamento, 9, 2) AS INTEGER) - 1) / 7) + 1 AS INTEGER) AS sem, ' +
          'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS bruto, ' +
          'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS liquido ' +
          'FROM vendas WHERE ' +
          sqlWhereVendasSemPeriodo +
          " AND data_lancamento >= '" +
          janelaInicioIso +
          "' AND data_lancamento < '" +
          janelaFimIso +
          "' " +
          'GROUP BY substr(data_lancamento, 1, 7), sem ORDER BY 1 ASC, sem ASC'
        $app.db().newQuery(semSql).all(semRows)
        for (let si = 0; si < semRows.length; si++) {
          const ym = semRows[si].a
          const sem = parseInt(semRows[si].sem, 10)
          if (!ym || !sem || sem < 1 || sem > 5) continue
          if (!semanaPorMes[ym]) semanaPorMes[ym] = []
          semanaPorMes[ym].push({
            semana: sem,
            bruto: toNum(semRows[si].bruto),
            liquido: toNum(semRows[si].liquido),
          })
        }
      } catch (semErr) {
        console.error('dashboard_stats: quebra semanal por mes falhou:', semErr)
      }

      // Consolida as 5 semanas possíveis por mês (semanas ausentes = 0), garantindo
      // série estável para o gráfico empilhado.
      const semanasDoMes = (ym) => {
        const map = {}
        const lista = semanaPorMes[ym] || []
        for (let i = 0; i < lista.length; i++) map[lista[i].semana] = lista[i]
        const out = []
        for (let s = 1; s <= 5; s++) {
          const cur = map[s] || { bruto: 0, liquido: 0 }
          out.push({ semana: s, bruto: cur.bruto, liquido: cur.liquido })
        }
        return out
      }

      const mesMapAtual = {}
      const prevYearMap = {}
      const prevYear2Map = {}
      for (let i = 0; i < mesRows.length; i++) {
        const ym = mesRows[i].a
        if (ym) {
          const entry = {
            faturamento: toNum(mesRows[i].b),
            liquido: toNum(mesRows[i].c),
            devolucoes: toNum(mesRows[i].d),
          }
          if (ultimos6MesesAlvo.indexOf(ym) >= 0) {
            mesMapAtual[ym] = entry
          } else if (mesesAnoAnterior6.indexOf(ym) >= 0) {
            prevYearMap[ym] = toNum(mesRows[i].b)
          } else {
            prevYear2Map[ym] = toNum(mesRows[i].b)
          }
        }
      }

      vendasPorMes = []
      for (let i = 0; i < ultimos6MesesAlvo.length; i++) {
        const ym = ultimos6MesesAlvo[i]
        const p = ym.split('-')
        const y = p[0]
        const mo = parseInt(p[1], 10)
        const prevKey = String(parseInt(y, 10) - 1) + '-' + String(mo).padStart(2, '0')
        const prev2Key = String(parseInt(y, 10) - 2) + '-' + String(mo).padStart(2, '0')
        const atual = mesMapAtual[ym] || { faturamento: 0, liquido: 0, devolucoes: 0 }
        // Item 7 do plano: semanas[] carrega o Bruto e o NET de cada semana (1..5)
        // do mês, para o gráfico empilhado. `semanaBrutoTotal`/`semanaLiquidoTotal`
        // são as somas das semanas — devem bater com `bruto` e `liquido`.
        const semanas = semanasDoMes(ym)
        let semanaBrutoTotal = 0
        let semanaLiquidoTotal = 0
        for (let sw = 0; sw < semanas.length; sw++) {
          semanaBrutoTotal += semanas[sw].bruto
          semanaLiquidoTotal += semanas[sw].liquido
        }

        vendasPorMes.push({
          mes: monthNames[mo - 1] + '/' + y.slice(2),
          mesIso: ym,
          // `faturamento` e as series dos 2 anos anteriores passam a carregar o
          // VALOR TOTAL (BRUTO) = SUM(total_nf_novo), a mesma coluna do card
          // "Valor Total (Bruto)" da tela. Antes vinham de SUM(total_linha)
          // (Valor Mercadoria) e o grafico divergia do card (jul/2026:
          // 5.975.903,91 x 6.165.494,90). `valorMercadoria` preserva o numero
          // antigo para quem precisar dele.
          faturamento: brutoMap18[ym] || 0,
          liquido: atual.liquido,
          bruto: brutoMapMes[ym] || 0,
          valorMercadoria: atual.faturamento,
          devolucoes: atual.devolucoes,
          semanas: semanas,
          semanaBrutoTotal: semanaBrutoTotal,
          semanaLiquidoTotal: semanaLiquidoTotal,
          faturamento_ano_anterior: brutoMap18[prevKey] || 0,
          faturamento_ano_retrasado: brutoMap18[prev2Key] || 0,
        })
      }

      // 2.2) vendasPorAno — Mostra SEMPRE todos os anos da base respeitando SOMENTE os 5 filtros globais (Ciclo C)
      const anoSql =
        'SELECT CAST(ano AS TEXT) AS a, COALESCE(SUM(total_linha),0) AS b, ' +
        'COALESCE(SUM(total_devolucao),0) AS c ' +
        'FROM resumo_vendas_mensal WHERE ' +
        sqlWhereGlobalRestricted +
        ' AND ano >= 2015 ' +
        'GROUP BY ano ORDER BY ano ASC'
      const anoRows = skipHist ? [] : runAgg(anoSql)
      // DEFEITO CORRIGIDO 06/12/2026: vendasPorAno tambem plotava SUM(total_linha)
      // (Valor Mercadoria) sob o rotulo "Valor Total (Bruto)". Medido: 2026
      // 50.181.510,84 x card 52.486.368,99 (-2.304.858,15). Agora o Bruto de cada
      // ano sai de SUM(total_nf_novo) na base bruta `vendas`, com as MESMAS
      // dimensoes globais (sqlWhereGlobalRestrictedVendas). `valorMercadoria`
      // preserva o numero antigo; a variacao % e recalculada sobre o Bruto.
      const brutoRowsAno = arrayOf(new DynamicModel({ a: '', b: '' }))
      const brutoMapAno = {}
      try {
        const brutoSqlAno =
          'SELECT CAST(substr(data_lancamento, 1, 4) AS TEXT) AS a, ' +
          'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS b ' +
          'FROM vendas WHERE ' +
          sqlWhereGlobalRestrictedVendas +
          " AND data_lancamento >= '2015-01-01 00:00:00.000Z' " +
          'GROUP BY 1 ORDER BY 1 ASC'
        if (!skipHist) $app.db().newQuery(brutoSqlAno).all(brutoRowsAno)
        for (let bi = 0; bi < brutoRowsAno.length; bi++) {
          brutoMapAno[brutoRowsAno[bi].a] = toNum(brutoRowsAno[bi].b)
        }
      } catch (brutoErrAno) {
        console.error('dashboard_stats: bruto por ano (vendas) falhou:', brutoErrAno)
      }
      vendasPorAno = []
      let anoAnterior = null
      for (let i = 0; i < anoRows.length; i++) {
        const ano = anoRows[i].a
        const faturamentoBruto = brutoMapAno[String(ano)] || 0
        const faturamento = faturamentoBruto
        const devolucoes = toNum(anoRows[i].c)
        let variacao = null
        if (anoAnterior !== null && anoAnterior !== 0) {
          variacao = ((faturamento - anoAnterior) / anoAnterior) * 100
        }
        vendasPorAno.push({
          ano: ano,
          faturamento: faturamento,
          valorMercadoria: toNum(anoRows[i].b),
          devolucoes: devolucoes,
          variacao: variacao,
        })
        anoAnterior = faturamento
      }

      // 2.3–2.6) grupoItem, topVendedores, topClientes e estado
      // OTIMIZAÇÃO: as 4 agregações usavam 4 varreduras completas do resumo com o MESMO
      // sqlWhere. Agora uma única varredura (UNION ALL com rótulo de dimensão) produz as
      // quatro listas; a ordenação por valor DESC e o LIMIT 10 (top 10) são aplicados em JS,
      // preservando exatamente os mesmos valores/números de antes.
      const multiDimRows = arrayOf(new DynamicModel({ dim: '', k: '', v: '', v2: '' }))
      try {
        // REGRA Silvio (0.0.357): grupo/vendedor/cliente alimentam a Visão Canais e
        // somam total_nf_novo (Valor Total Bruto) — a resumo não tem a coluna, então
        // essas séries rodam na base bruta `vendas`.
        // REGRA 0.0.374 (item 1 e 4 do plano): tipo_documento, utilização e grupo
        // passam a devolver DUAS medidas por chave — v = Valor Total (Bruto)
        // (SUM(total_nf_novo)) e v2 = Valor Líquido (NET) (SUM(valor_liquido)) —
        // ambas linha a linha na base bruta. Sai o CASE "maior entre total_linha e
        // valor_liquido", que escondia o par Bruto/NET.
        const vendasDimBase = 'FROM vendas WHERE ' + sqlWhereVendas + ' GROUP BY 2'
        const vendedorDimBase = vendasDimBase
        const dimArm = (dim, keyExpr) =>
          "SELECT '" +
          dim +
          "' AS dim, " +
          keyExpr +
          ' AS k, ' +
          'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS v, ' +
          'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS v2 ' +
          vendasDimBase
        // BUG 0.0.360: ORDER BY dentro de cada braço quebra o UNION ALL do SQLite
        // ("ORDER BY clause should come after UNION ALL not before") — a agregação
        // falhava por inteiro. O ORDER BY deve vir UMA vez, no FIM do compound.
        const multiDimSql =
          dimArm('tipo_documento', "COALESCE(NULLIF(tipo_documento,''),'Sem classificação')") +
          ' UNION ALL ' +
          dimArm('utilizacao', "COALESCE(NULLIF(utilizacao,''),'Sem classificação')") +
          ' UNION ALL ' +
          dimArm('grupo', "COALESCE(NULLIF(grupo_item,''),'Sem informação')") +
          ' UNION ALL ' +
          dimArm('vendedor', "COALESCE(NULLIF(nome_vendedor,''),'Sem informação')") +
          ' UNION ALL ' +
          dimArm('cliente', "COALESCE(NULLIF(nome_cliente,''),'Sem informação')") +
          ' ORDER BY v DESC'
        $app.db().newQuery(multiDimSql).all(multiDimRows)
        // vendedorDimBase existe só para clareza do bloco acima (mesma base/where)
        if (false) console.log(vendedorDimBase)
      } catch (err) {
        console.error('dashboard_stats: agregacao multi-dimensao falhou:', err)
      }

      const dimLists = {
        grupo: [],
        vendedor: [],
        cliente: [],
        estado: [],
        tipo_documento: [],
        utilizacao: [],
      }
      for (let i = 0; i < multiDimRows.length; i++) {
        const dim = String(multiDimRows[i].dim || '')
        const key = multiDimRows[i].k || 'Sem classificação'
        const val = toNum(multiDimRows[i].v)
        const val2 = toNum(multiDimRows[i].v2)
        if (dimLists[dim]) dimLists[dim].push({ k: key, v: val, v2: val2 })
      }

      // Vendas por UF: SUM(total_nf_novo) por estado na base bruta `vendas` — a
      // resumo_vendas_mensal não tem essa coluna (ver comentário no multiDimSql).
      // Mesma convenção dos KPIs Bruto/Sem Frete: SUM linha a linha (Silvio).
      try {
        const estadoRows = arrayOf(new DynamicModel({ k: '', v: '' }))
        const estadoSql =
          "SELECT COALESCE(NULLIF(estado,''),'Sem informação') AS k, COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS v " +
          'FROM vendas WHERE ' +
          sqlWhereVendas +
          ' GROUP BY 1 ORDER BY 2 DESC'
        $app.db().newQuery(estadoSql).all(estadoRows)
        for (let i = 0; i < estadoRows.length; i++) {
          dimLists.estado.push({
            k: estadoRows[i].k || 'Sem informação',
            v: toNum(estadoRows[i].v),
          })
        }
      } catch (estadoErr) {
        console.error(
          'dashboard_stats: agregacao vendas por UF (SUM total_nf_novo) falhou:',
          estadoErr,
        )
      }

      // Item 1 e 4 do plano: as séries de grupo do item, tipo de documento e
      // utilização entregam `value` (Valor Total Bruto) e `valueLiquido`
      // (Valor Líquido NET). `value` é mantido para os consumidores antigos.
      grupoItem = dimLists.grupo.map((r) => ({
        name: r.k,
        value: r.v,
        valueLiquido: r.v2 || 0,
      }))
      topVendedores = dimLists.vendedor.slice(0, 10).map((r) => ({ name: r.k, total: r.v }))
      topClientes = dimLists.cliente.slice(0, 10).map((r) => ({ name: r.k, total: r.v }))
      estado = dimLists.estado.map((r) => ({ uf: r.k, total: r.v }))
      tipoDocumento = (dimLists.tipo_documento || []).map((r) => ({
        name: r.k,
        value: r.v,
        valueLiquido: r.v2 || 0,
      }))
      utilizacao = (dimLists.utilizacao || []).map((r) => ({
        name: r.k,
        value: r.v,
        valueLiquido: r.v2 || 0,
      }))

      // 2.7) revendasFaturamento
      const revendaConfigs = [
        { id: 'adenil', patterns: ['ADENIL', 'ADENILL'] },
        { id: 'aquarela', patterns: ['AQUARELA'] },
        { id: 'bluebird', patterns: ['BLUE BIRD'] },
        { id: 'brastech', patterns: ['BRASTECH', 'CARVALHO LIMA'] },
        { id: 'ch-suprimentos', patterns: ['CH SUPRIMENTOS'] },
        { id: 'cyancolor', patterns: ['CYANCOLOR', 'CYANPRINT', 'CYAN PRINT'] },
        { id: 'd-printer', patterns: ['D PRINTER', 'DPRINTER', 'D. PRINTER'] },
        { id: 'dental-globo', patterns: ['DENTAL GLOBO'] },
        {
          id: 'diamante-tintas',
          patterns: ['DIAMANTE COMERCIO DE TINTAS', 'DIAMANTE TINTAS', 'DIAMANTE COM DE TINTAS'],
        },
        { id: 'dj-comercio', patterns: ['DJ COMERCIO', 'DJ COMÉRCIO', 'DJ COM. DE ADESIVOS'] },
        { id: 'drucken', patterns: ['DRUCKEN'] },
        { id: 'eldorado', patterns: ['ELDORADO', 'ROBERTO LEITE DOS SANTOS'] },
        { id: 'emporio-do-adesivo', patterns: ['EMPORIO DO ADESIVO', 'EMPÓRIO DO ADESIVO'] },
        {
          id: 'formato-go',
          patterns: ['FORMATO GO', 'FORMATO GYN', 'FORMATO DIGITAL GO', 'FORMATO COM'],
        },
        {
          id: 'formato-mg',
          patterns: ['FORMATO MG', 'FORMATO BH', 'FORMATO DIGITAL MG', 'FORMATO COMERCIO'],
        },
        { id: 'impar', patterns: ['IMPAR', 'ÍMPAR'] },
        { id: 'konica-minolta', patterns: ['KONICA MINOLTA', 'KONICA'] },
        { id: 'kromadecka', patterns: ['KROMADECKA'] },
        { id: 'm2', patterns: ['M2 DIGITAL', 'M2 SOLUCOES', 'M2'] },
        { id: 'nrm-leite', patterns: ['N. R. M. LEITE', 'NRM LEITE', 'N R M LEITE', 'LEITE &'] },
        { id: 'neodent', patterns: ['NEODENT', 'JJGC IND'] },
        { id: 'nova-silk', patterns: ['NOVA SILK', 'NOVASILK'] },
        { id: 'novo-tempo-digital', patterns: ['NOVO TEMPO', 'NOVO TEMPO DIGITAL'] },
        { id: 'ocean', patterns: ['OCEAN SOLUCOES', 'OCEAN SOLUÇÕES', 'OCEAN'] },
        { id: 'plastsign', patterns: ['PLASTSIGN', 'PLAST SIGN'] },
        { id: 'substrato', patterns: ['SUBSTRATO'] },
      ]

      revendasFaturamento = {}
      for (let rIdx = 0; rIdx < revendaConfigs.length; rIdx++) {
        revendasFaturamento[revendaConfigs[rIdx].id] = { faturamento: 0, documentos: 0, itens: 0 }
      }

      try {
        const revPatternClauses = []
        for (let rIdx = 0; rIdx < revendaConfigs.length; rIdx++) {
          const pats = revendaConfigs[rIdx].patterns
          for (let pIdx = 0; pIdx < pats.length; pIdx++) {
            revPatternClauses.push("UPPER(nome_cliente) LIKE '%" + sqlEsc(pats[pIdx]) + "%'")
          }
        }
        const revMatchClause = '(' + revPatternClauses.join(' OR ') + ')'

        // REGRA Silvio (0.0.357): faturamento das revendas = SUM(total_nf_novo)
        // LINHA A LINHA na base bruta `vendas` (a resumo não tem a coluna).
        const revSql =
          "SELECT COALESCE(nome_cliente,'') AS a, COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS b, " +
          'COUNT(DISTINCT numero_nfe) AS c, COUNT(*) AS d ' +
          'FROM vendas WHERE ' +
          sqlWhereVendas +
          " AND nome_cliente IS NOT NULL AND nome_cliente != '' AND " +
          revMatchClause +
          ' GROUP BY nome_cliente'

        const revRows = arrayOf(new DynamicModel({ a: '', b: '', c: '', d: '' }))
        $app.db().newQuery(revSql).all(revRows)

        for (let i = 0; i < revRows.length; i++) {
          const clienteUpper = String(revRows[i].a || '').toUpperCase()
          const fat = toNum(revRows[i].b)
          const doc = parseInt(revRows[i].c, 10) || 0
          const itens = parseInt(revRows[i].d, 10) || 0

          for (let rIdx = 0; rIdx < revendaConfigs.length; rIdx++) {
            const rev = revendaConfigs[rIdx]
            let matches = false
            for (let pIdx = 0; pIdx < rev.patterns.length; pIdx++) {
              if (clienteUpper.indexOf(rev.patterns[pIdx]) >= 0) {
                matches = true
                break
              }
            }
            if (matches) {
              revendasFaturamento[rev.id].faturamento += fat
              revendasFaturamento[rev.id].documentos += doc
              revendasFaturamento[rev.id].itens += itens
              break
            }
          }
        }
      } catch (err) {
        console.error('dashboard_stats: revendasFaturamento falhou:', err)
      }

      // 2.8) vendasPorGrupoItemMensal — últimos 6 meses
      // REGRA DE NEGÓCIO (Visão Canais): este gráfico mostra SEMPRE os últimos 6 meses
      // completos da base, IGNORANDO o filtro de período (ano/mês/dia/dataDe/dataAte)
      // — apenas para este gráfico. Dimensões (grupo do item, canal, vendedor, cliente,
      // estado, utilização, tipo de documento etc.) continuam valendo via sqlWhereSemPeriodo.
      vendasPorGrupoItemMensal = []
      try {
        const mesesAlvoGrupo = ultimos6MesesAlvo
        const minMesTarget = mesesAlvoGrupo[0]
        const maxMesTarget = mesesAlvoGrupo[mesesAlvoGrupo.length - 1]
        // BUG 0.0.360: a query usava `ano_mes >= ... AND ano_mes <= ...` sobre a
        // base bruta `vendas` — coluna que SÓ existe no resumo; a SQL falhava
        // ("no such column: ano_mes"), o runAgg engolia o erro e o gráfico
        // "Venda Mensal por Grupo do Item" voltava vazio. Na base bruta o recorte
        // de período é FAIXA DE DATA (1º dia do 1º mês-alvo inclusivo → 1º dia do
        // mês seguinte ao último exclusivo), preservando o índice de data.
        let gyMax = parseInt(maxMesTarget.split('-')[0], 10)
        let gmNext = parseInt(maxMesTarget.split('-')[1], 10) + 1
        if (gmNext > 12) {
          gmNext = 1
          gyMax += 1
        }
        const mesSeguinteExclusive = gyMax + '-' + pad2(gmNext)
        // REGRA Silvio (0.0.357): valor do gráfico = SUM(total_nf_novo) linha a
        // linha na base bruta `vendas` (a resumo não tem a coluna).
        // Item 4 do plano: além do Bruto (total_nf_novo), devolve o Valor Líquido
        // (NET) por grupo/mês na coluna d.
        const gmSql =
          'SELECT substr(data_lancamento, 1, 7) AS a, ' +
          "COALESCE(NULLIF(grupo_item,''),'Sem informação') AS b, " +
          'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS c, ' +
          'COALESCE(SUM(COALESCE(valor_liquido,0)),0) AS d ' +
          'FROM vendas WHERE ' +
          sqlWhereVendasSemPeriodo +
          " AND data_lancamento >= '" +
          minMesTarget +
          "-01 00:00:00.000Z' AND data_lancamento < '" +
          mesSeguinteExclusive +
          "-01 00:00:00.000Z' " +
          "GROUP BY substr(data_lancamento, 1, 7), COALESCE(NULLIF(grupo_item,''),'Sem informação') " +
          'ORDER BY 1 ASC'
        const gmRows = runAgg(gmSql)

        const porMes = {}
        for (let i = 0; i < gmRows.length; i++) {
          const mes = gmRows[i].a
          const grupo = gmRows[i].b || 'Sem informação'
          const total = toNum(gmRows[i].c)
          const liquido = toNum(gmRows[i].d)
          if (!mes || !grupo) continue
          if (total === 0 && liquido === 0) continue
          if (!porMes[mes]) porMes[mes] = []
          porMes[mes].push({ grupo: grupo, total: total, liquido: liquido })
        }

        for (let i = 0; i < mesesAlvoGrupo.length; i++) {
          const mes = mesesAlvoGrupo[i]
          vendasPorGrupoItemMensal.push({
            mes: mes,
            grupos: porMes[mes] || [],
          })
        }
      } catch (err) {
        console.error('dashboard_stats: vendasPorGrupoItemMensal falhou:', err)
      }
    } // fim do if (!onlyCore) — seção 2 (Charts)

    // ============================================================
    // 3) recentSales — LIMIT 8 da tabela vendas
    // ============================================================
    const recentSales = []
    try {
      // Sem recorte de período na base bruta (sem faixa de data), limitamos o
      // ORDER BY a uma janela indexada dos últimos 2 meses da base — sem isso o
      // SQLite faria sort de toda a tabela antes do LIMIT 8 (timeout em 310k).
      let recentOrderClause = ''
      const hasFaixaData =
        vendasPeriodoViaOr || sqlVendasParts.some((p) => p.indexOf('data_lancamento >=') === 0)
      if (!hasFaixaData) {
        const pU = ultimoYmGeral.split('-')
        const yU = parseInt(pU[0], 10)
        const mU = parseInt(pU[1], 10)
        let backM = mU - 2
        let backY = yU
        if (backM < 1) {
          backM += 12
          backY -= 1
        }
        recentOrderClause =
          "data_lancamento >= '" +
          backY +
          '-' +
          String(backM).padStart(2, '0') +
          "-01 00:00:00.000Z'"
      }
      const recentSql =
        'SELECT ' +
        "COALESCE(id,'') AS id, " +
        "COALESCE(data_lancamento,'') AS data_lancamento, " +
        "COALESCE(nome_cliente,'Sem informação') AS nome_cliente, " +
        "COALESCE(vendedor_cliente,'Sem informação') AS vendedor_cliente, " +
        "COALESCE(codigo_item,'Sem informação') AS codigo_item, " +
        "COALESCE(descricao_item,'Sem informação') AS descricao_item, " +
        "COALESCE(grupo_item,'Sem informação') AS grupo_item, " +
        "COALESCE(quantidade,'') AS quantidade, " +
        "COALESCE(total_linha,'') AS total_linha " +
        'FROM vendas WHERE ' +
        sqlWhereVendas +
        (recentOrderClause ? ' AND ' + recentOrderClause : '') +
        ' ORDER BY data_lancamento DESC LIMIT 8'
      const recentRows = arrayOf(
        new DynamicModel({
          id: '',
          data_lancamento: '',
          nome_cliente: '',
          vendedor_cliente: '',
          codigo_item: '',
          descricao_item: '',
          grupo_item: '',
          quantidade: '',
          total_linha: '',
        }),
      )
      $app.db().newQuery(recentSql).all(recentRows)
      for (let i = 0; i < recentRows.length; i++) {
        const r = recentRows[i]
        recentSales.push({
          id: r.id,
          data_lancamento: r.data_lancamento,
          nome_cliente: r.nome_cliente,
          vendedor_cliente: r.vendedor_cliente,
          codigo_item: r.codigo_item,
          descricao_item: r.descricao_item,
          grupo_item: r.grupo_item,
          quantidade: toNum(r.quantidade),
          total_linha: toNum(r.total_linha),
        })
      }
    } catch (err) {
      console.error('dashboard_stats: recentSales falhou:', err)
    }

    // ============================================================
    // 4) filterOptions — Buscado das tabelas de resumo (< 20ms!)
    // ============================================================
    const distinctSummaryCol = (col, maxLimit) => {
      const rows = arrayOf(new DynamicModel({ a: '' }))
      try {
        // Para tipo_cliente, busca prioritariamente da coleção de referência tipos_cliente
        if (col === 'tipo_cliente') {
          try {
            const tcRows = arrayOf(new DynamicModel({ a: '' }))
            $app
              .db()
              .newQuery(
                "SELECT DISTINCT tipo_cliente AS a FROM tipos_cliente WHERE tipo_cliente IS NOT NULL AND TRIM(tipo_cliente) != '' ORDER BY tipo_cliente ASC",
              )
              .all(tcRows)
            if (tcRows.length > 0) {
              const tcOut = []
              for (let t = 0; t < tcRows.length; t++) {
                if (tcRows[t].a) tcOut.push(tcRows[t].a)
              }
              if (tcOut.length > 0) return tcOut
            }
          } catch (_) {}
        }

        const lim = maxLimit ? ' LIMIT ' + maxLimit : ''
        // tipo_cliente NÃO existe em resumo_vendas_mensal (é atributo do cliente,
        // não da linha de venda agregada): a query no resumo estourava
        // "no such column: tipo_cliente" a cada carga do dashboard. Para essa
        // coluna o fallback sai da base bruta `vendas`.
        const sourceTable = col === 'tipo_cliente' ? 'vendas' : 'resumo_vendas_mensal'
        $app
          .db()
          .newQuery(
            'SELECT COALESCE(' +
              col +
              ",'Sem informação') AS a FROM " +
              sourceTable +
              ' WHERE ' +
              col +
              ' IS NOT NULL AND ' +
              col +
              " != '' AND " +
              col +
              " != 'Sem informação' GROUP BY " +
              col +
              ' ORDER BY 1 ASC' +
              lim,
          )
          .all(rows)
      } catch (err) {
        console.error('dashboard_stats: DISTINCT summary ' + col + ' falhou:', err)
      }
      const out = []
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].a && rows[i].a !== 'Sem informação') out.push(rows[i].a)
      }
      return out
    }

    const cleanFilterOptions = (arr, isVendedorCliente = false) => {
      const set = new Set()
      for (let i = 0; i < arr.length; i++) {
        let v = String(arr[i] || '').trim()
        if (!v) continue
        if (v === '-Nenhum vendedor / comprador-' || v.startsWith('-Nenhum vendedor / comprador-'))
          continue
        if (isVendedorCliente && (v.startsWith(' > ') || v.startsWith('> '))) continue
        set.add(v)
      }
      return Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR'))
    }

    // ============================================================
    // Cache de 30 min das opções dinâmicas (filterOptions)
    // ============================================================
    // As opções de filtro NÃO dependem do período filtrado (vêm do resumo
    // pré-calculado, sem recorte de data), então são cacheadas por TIPO de
    // opção em globalThis.__skipFilterOptionsCache com TTL de 30 minutos.
    // Os hooks de carga (import_netsales.js,
    // consolidar_vendas.js) limpam este cache ao concluir, garantindo frescor.
    const FILTER_OPTIONS_TTL_MS = 1800000
    const getFilterOptionsCache = () => {
      if (typeof globalThis === 'undefined' || !globalThis) return null
      if (
        !globalThis.__skipFilterOptionsCache ||
        typeof globalThis.__skipFilterOptionsCache.get !== 'function'
      ) {
        globalThis.__skipFilterOptionsCache = new Map()
      }
      return globalThis.__skipFilterOptionsCache
    }
    const cachedOptions = (type, compute) => {
      try {
        const cache = getFilterOptionsCache()
        if (cache) {
          const hit = cache.get(type)
          if (hit && hit.expiresAt > Date.now() && hit.data !== null && hit.data !== undefined) {
            return hit.data
          }
        }
      } catch (_) {}
      const data = compute()
      try {
        const cache = getFilterOptionsCache()
        const isEmpty =
          data === null ||
          data === undefined ||
          (Array.isArray(data) && data.length === 0) ||
          (data &&
            typeof data === 'object' &&
            !Array.isArray(data) &&
            Object.keys(data).length === 0)
        // Resultado vazio NÃO é cacheado: uma carga em andamento não congela
        // listas vazias por 30 minutos.
        if (cache && !isEmpty) {
          cache.set(type, { data: data, expiresAt: Date.now() + FILTER_OPTIONS_TTL_MS })
        }
      } catch (_) {}
      return data
    }

    // Anos disponíveis e último período (ano/mês) — com cache de 30 min
    const basePeriodo = cachedOptions('anosPeriodo', () => {
      let anosList = []
      let maxLancamento = ''
      let ultimoAnoBase = 2026
      let ultimoMesBase = 8
      try {
        const minMaxRows = arrayOf(new DynamicModel({ min_ym: '', max_ym: '' }))
        $app
          .db()
          .newQuery(
            "SELECT COALESCE(MIN(ano_mes), '') AS min_ym, COALESCE(MAX(ano_mes), '') AS max_ym FROM resumo_vendas_mensal WHERE ano_mes >= '2015-01'",
          )
          .all(minMaxRows)

        if (minMaxRows.length > 0 && minMaxRows[0].min_ym && minMaxRows[0].max_ym) {
          const minYm = String(minMaxRows[0].min_ym || '').trim()
          const maxYm = String(minMaxRows[0].max_ym || '').trim()
          if (minYm.length >= 4 && maxYm.length >= 4) {
            const minYear = parseInt(minYm.slice(0, 4), 10)
            const maxYear = parseInt(maxYm.slice(0, 4), 10)
            maxLancamento = maxYm + '-28 00:00:00.000Z'
            if (!isNaN(minYear) && !isNaN(maxYear) && maxYear >= minYear) {
              for (let y = minYear; y <= maxYear; y++) {
                anosList.push(y)
              }
              ultimoAnoBase = maxYear
              const m = parseInt(maxYm.slice(5, 7), 10)
              if (!isNaN(m)) ultimoMesBase = m
            }
          }
        }
      } catch (err) {
        console.warn('dashboard_stats: anos min/max resumo (base vazia ou sem resumo):', err)
      }
      // Base zerada ⇒ NENHUM ano é oferecido como opção clicável: as opções de
      // Ano refletem SOMENTE os anos que existem na base ativa hoje. A janela
      // dinâmica (ano atual + 2 anteriores) continua existindo apenas como
      // DEFAULT de filtro no frontend (buildDynamicAnoDefaults), nunca como opção.
      return {
        anos: anosList,
        maxDataLancamento: maxLancamento,
        ultimoAno: ultimoAnoBase,
        ultimoMes: ultimoMesBase,
      }
    })
    const anosList = basePeriodo.anos
    const maxLancamento = basePeriodo.maxDataLancamento
    const ultimoAnoBase = basePeriodo.ultimoAno
    const ultimoMesBase = basePeriodo.ultimoMes

    // Opções de canais, clientes dos canais e inside (apenas registros onde eh_canal = 1 / true)
    // Cache de 30 min (chaves: canais, canaisClientes, inside)
    const canaisOptions = cachedOptions('canais', () => {
      const out = []
      try {
        const canalRows = arrayOf(
          new DynamicModel({
            nome_canal: '',
            deploy: '',
          }),
        )
        $app
          .db()
          .newQuery(
            "SELECT nome_canal, MAX(deploy) AS deploy FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') AND nome_canal IS NOT NULL AND nome_canal != '' GROUP BY nome_canal ORDER BY nome_canal ASC",
          )
          .all(canalRows)

        for (let i = 0; i < canalRows.length; i++) {
          const nc = (canalRows[i].nome_canal || '').trim()
          if (nc) {
            out.push({
              nome: nc,
              deploy: (canalRows[i].deploy || '').trim().toUpperCase(),
            })
          }
        }
      } catch (canalOptErr) {
        console.warn('dashboard_stats: consulta de canais warning:', canalOptErr)
      }
      return out
    })

    // Consulta de todos os clientes vinculados a canais para o filtro dependente (cache 30 min)
    const canaisClientesOptions = cachedOptions('canaisClientes', () => {
      const out = []
      try {
        const cliCanalRows = arrayOf(
          new DynamicModel({
            nome_canal: '',
            nome_cliente: '',
            codigo_cliente: '',
            deploy: '',
          }),
        )
        $app
          .db()
          .newQuery(
            "SELECT DISTINCT nome_canal, nome_cliente, codigo_cliente, deploy FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') AND nome_cliente IS NOT NULL AND nome_cliente != '' ORDER BY nome_cliente ASC",
          )
          .all(cliCanalRows)

        for (let i = 0; i < cliCanalRows.length; i++) {
          const ncli = (cliCanalRows[i].nome_cliente || '').trim()
          if (ncli) {
            out.push({
              nome_canal: (cliCanalRows[i].nome_canal || '').trim(),
              nome_cliente: ncli,
              codigo_cliente: (cliCanalRows[i].codigo_cliente || '').trim(),
              deploy: (cliCanalRows[i].deploy || '').trim().toUpperCase(),
            })
          }
        }
      } catch (cliOptErr) {
        console.warn('dashboard_stats: consulta de clientes de canais warning:', cliOptErr)
      }
      return out
    })

    // Opções deduplicadas e normalizadas de Inside (apenas registros eh_canal = 1) — cache 30 min
    //
    // BUG CORRIGIDO (2026-11-18): a lista misturava `inside` com `responsavel` e o
    // resultado vinha errado — apareciam CARINE e DIOGENES, faltando FERNANDA.
    // Motivo: `responsavel` é OUTRO campo (responsável comercial, ex.: DIOGENES,
    // Carine, Carlos), não o Inside Sales. Misturar os dois na mesma lista
    // oferecia ao usuário valores que não são Inside e mascarava quem realmente
    // é Inside (FERNANDA e PALOMA existem na origem e não apareciam).
    // Agora: `inside` é a fonte da verdade; `responsavel` só entra como fallback
    // quando NÃO existe nenhum registro com `inside` preenchido (bases antigas,
    // anteriores ao vínculo de inside sales na origem).
    const insideOptions = cachedOptions('inside', () => {
      const out = []
      try {
        const insideRows = arrayOf(
          new DynamicModel({
            inside_val: '',
            resp_val: '',
          }),
        )
        $app
          .db()
          .newQuery(
            "SELECT DISTINCT UPPER(TRIM(COALESCE(inside, ''))) AS inside_val, UPPER(TRIM(COALESCE(responsavel, ''))) AS resp_val FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') AND ((inside IS NOT NULL AND TRIM(inside) != '' AND TRIM(inside) != '-') OR (responsavel IS NOT NULL AND TRIM(responsavel) != '' AND TRIM(responsavel) != '-' AND LOWER(TRIM(responsavel)) != 'null'))",
          )
          .all(insideRows)

        const insideSet = new Set()
        const respSet = new Set()
        for (let i = 0; i < insideRows.length; i++) {
          const ins = (insideRows[i].inside_val || '').trim()
          const resp = (insideRows[i].resp_val || '').trim()
          if (ins && ins !== '-' && !insideSet.has(ins)) {
            insideSet.add(ins)
          }
          if (resp && resp !== '-' && resp !== 'NULL' && !respSet.has(resp)) {
            respSet.add(resp)
          }
        }

        if (insideSet.size > 0) {
          // Fonte da verdade: só valores reais de Inside Sales.
          insideSet.forEach((v) => out.push(v))
        } else {
          // Fallback legado: bases sem vínculo de inside sales na origem.
          respSet.forEach((v) => out.push(v))
        }
        out.sort((a, b) => a.localeCompare(b))
      } catch (insideOptErr) {
        console.warn('dashboard_stats: consulta de inside warning:', insideOptErr)
      }
      return out
    })

    // REGRAS DE OPÇÕES (decisão do usuário):
    // - Cliente/Vendedor/Grupo/Estado/Utilização/Tipo Doc/Tipo Cliente: EXCLUSIVAMENTE
    //   da base ativa (resumo pré-calculado da janela dinâmica) — a base zerada
    //   devolve listas vazias.
    // - Canal/Clientes do Canal/Inside (canais_clientes): coleção de referência que
    //   SOBREVIVE ao zeramento (fonte única "Gestão de Canais de Vendas") — são as
    //   opções legítimas desses filtros; o consolidado é derivado delas.
    const filterOptions = {
      // Lista "Vendedor > Cliente": 81,8 KB (1.334 itens) — só quando pedida
      // explicitamente (ver `includeVendedorCliente` no início do handler).
      // Sem ela o dropdown do Setup receberia [] e ficaria vazio, por isso
      // FiltrosGlobais.tsx passa includeVendedorCliente: true.
      vendedorCliente: includeVendedorCliente
        ? cachedOptions('optVendedorCliente', () =>
            cleanFilterOptions(distinctSummaryCol('vendedor_cliente', 3000), true),
          )
        : [],
      vendedor: cachedOptions('optVendedor', () =>
        cleanFilterOptions(distinctSummaryCol('nome_vendedor', 500)),
      ),
      grupoItem: cachedOptions('optGrupoItem', () =>
        cleanFilterOptions(distinctSummaryCol('grupo_item', 100)),
      ),
      estado: cachedOptions('optEstado', () =>
        cleanFilterOptions(distinctSummaryCol('estado', 50)),
      ),
      utilizacao: cachedOptions('optUtilizacao', () =>
        cleanFilterOptions(distinctSummaryCol('utilizacao', 200)),
      ),
      tipoDocumento: cachedOptions('optTipoDocumento', () =>
        cleanFilterOptions(distinctSummaryCol('tipo_documento', 50)),
      ),
      canais: canaisOptions,
      canaisClientes: canaisClientesOptions,
      inside: insideOptions,
      tipoCliente: cachedOptions('optTipoCliente', () =>
        cleanFilterOptions(distinctSummaryCol('tipo_cliente', 50)),
      ),
      anos: anosList,
      meses: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      dias: [
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
        26, 27, 28, 29, 30, 31,
      ],
      ultimoAno: ultimoAnoBase,
      ultimoMes: ultimoMesBase,
      maxDataLancamento: maxLancamento,
    }

    // ============================================================
    // 5) Queries de Análise
    // ============================================================
    // PERF (2026-11-18): também não são necessárias na parte 'core'. Medidas em
    // ~0,1s (equipamentos/insumos/clientes ativos/canal). O bloco inteiro fica
    // sob `if (!onlyCore)`; em parts='all'/'charts' executa como sempre.
    // Valores padrão das séries da seção 5 (usados quando parts='core').
    let vendasEquipamentosHistorico = []
    let vendasInsumosHistorico = []
    let clientesAtivosEquipamentos = []
    let clientesAtivosInsumos = []
    let clientesAtivosTintas = []
    let clientesAtivosAcessorios = []
    let clientesAtivosPecas = []
    let vendasPorCanal = []
    let vendasPorDeploy = []
    let canaisSummary = { canaisAtivos: 0, clientesVinculados: 0, faturamentoTotal: 0 }

    if (!onlyCore) {
      // 5.1) vendasEquipamentosHistorico — Tendência de Vendas de Equipamentos
      // REGRA DE NEGÓCIO (Ciclo C): Traz SEMPRE toda a base histórica (2015 em diante),
      // agrupada por mês (yyyy-mm), respeitando SOMENTE os 5 filtros globais (sqlWhereGlobalRestricted),
      // e ignorando todos os demais filtros (período, canal, vendedor, base, etc).
      vendasEquipamentosHistorico = []
      vendasInsumosHistorico = []

      // 5.1 + 5.2) Equipamentos e Insumos — PERF (2026-11-23)
      //
      // Antes eram DUAS varreduras completas da base bruta `vendas` desde 2015
      // (142 mil linhas cada), com o mesmo WHERE e o mesmo GROUP BY — só mudava
      // a lista de `grupo_item`. Somado ao `charts` inteiro, isso respondia por
      // segundos de espera a cada cache frio e pelo pico de ~12s quando coincidia
      // com o cron de resumos.
      //
      // Agora é UMA varredura só: agrupa por (mês, categoria) e separa em JS em
      // duas séries. Os valores são exatamente os mesmos — os filtros de grupo
      // de antes (EQUIPAMENTOS) e (PEÇAS/TINTAS/ACESSÓRIOS) são disjuntos, então
      // rotular a categoria na própria consulta não muda nenhum total.
      // Sem `ORDER BY` no SQL (a ordenação por mês é feita em JS), o que evita
      // um sort extra de todo o resultado.
      try {
        const histSql =
          'SELECT substr(data_lancamento, 1, 7) AS a, ' +
          "CASE WHEN UPPER(TRIM(COALESCE(grupo_item,''))) = 'EQUIPAMENTOS' " +
          "THEN 'EQUIPAMENTOS' ELSE 'INSUMOS' END AS cat, " +
          'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS b ' +
          'FROM vendas WHERE ' +
          sqlWhereGlobalRestrictedVendas +
          " AND data_lancamento >= '2015-01-01' " +
          " AND (UPPER(TRIM(COALESCE(grupo_item,''))) = 'EQUIPAMENTOS' " +
          "   OR UPPER(TRIM(COALESCE(grupo_item,''))) IN ('PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS')) " +
          'GROUP BY substr(data_lancamento, 1, 7), 2'

        // PERF (2026-11-28): esta série (2015+ → hoje) era a consulta mais cara
        // do 'charts' — 913 ms de 1173 ms medidos em cache frio. Mas ela só muda
        // quando entra venda nova: ficava refeita a cada troca de filtro sem
        // qualquer ganho. Agora é cacheada por 30 min, com chave que inclui o
        // WHERE dos filtros globais (é o que a consulta respeita).
        //
        // ⚠ Duas armadilhas que já quebraram esta série:
        //  1. `b: 0.0` no DynamicModel vira int64 no Go e o Scan MORRIA em
        //     qualquer valor decimal ("converting float64 (1.734e+06) to int64")
        //     — o gráfico de Equipamentos/Insumos ficou VAZIO em produção até
        //     28/11. Campo de SUM nasce como STRING e vira toNum() depois.
        //  2. o cache guarda os arrays JÁ processados; devolver o mesmo objeto
        //     para duas respostas é seguro porque ninguém muta o conteúdo depois.
        const HIST_TTL_MS = 1800000 // 30 min
        const histCacheKey =
          'equip-insumos:' +
          sqlWhereGlobalRestrictedVendas +
          ':len' +
          String(sqlWhereGlobalRestrictedVendas.length)
        let histCache = null
        try {
          if (typeof globalThis !== 'undefined' && globalThis) {
            if (
              !globalThis.__skipHistCache ||
              typeof globalThis.__skipHistCache.get !== 'function'
            ) {
              globalThis.__skipHistCache = new Map()
            }
            histCache = globalThis.__skipHistCache
          }
        } catch (histCacheErr) {
          histCache = null
        }

        let equipPorMes = null
        let insumoPorMes = null
        const histHit = histCache ? histCache.get(histCacheKey) : null
        if (histHit && histHit.expiresAt > Date.now()) {
          equipPorMes = histHit.equipPorMes
          insumoPorMes = histHit.insumoPorMes
        }

        if (!skipHist && (!equipPorMes || !insumoPorMes)) {
          const histRows = arrayOf(
            new DynamicModel({
              a: '',
              cat: '',
              b: '',
            }),
          )
          $app.db().newQuery(histSql).all(histRows)

          equipPorMes = {}
          insumoPorMes = {}
          for (let hi = 0; hi < histRows.length; hi++) {
            const periodoH = histRows[hi].a
            if (!periodoH || periodoH.indexOf('-') < 0) continue
            const valorH = toNum(histRows[hi].b)
            if (String(histRows[hi].cat) === 'EQUIPAMENTOS') equipPorMes[periodoH] = valorH
            else insumoPorMes[periodoH] = valorH
          }

          if (histCache) {
            try {
              histCache.set(histCacheKey, {
                equipPorMes: equipPorMes,
                insumoPorMes: insumoPorMes,
                expiresAt: Date.now() + HIST_TTL_MS,
              })
            } catch (_) {}
          }
        }

        // Ordena por mês (mesmo resultado do antigo ORDER BY 1 ASC)
        //
        // `|| {}` (08/12/2026): com skipHistoricos=true as duas series nao sao
        // calculadas e equipPorMes/insumoPorMes continuam null. Sem esta guarda
        // Object.keys(null) lancava 'TypeError: Cannot convert undefined or
        // null to object' a CADA requisicao da Visao Geral e da Visao Canais —
        // o catch abaixo engolia e devolvia as series vazias (que e' o
        // esperado), mas o console.error enchia o log de erro nivel 8 e
        // mascarava falhas de verdade.
        const periodos = Object.keys(equipPorMes || {})
          .concat(Object.keys(insumoPorMes || {}))
          .filter((v, i, arr) => arr.indexOf(v) === i)
          .sort()
        for (let i = 0; i < periodos.length; i++) {
          const p = periodos[i]
          if (equipPorMes[p] !== undefined) {
            vendasEquipamentosHistorico.push({ periodo: p, total: equipPorMes[p] })
          }
          if (insumoPorMes[p] !== undefined) {
            vendasInsumosHistorico.push({ periodo: p, total: insumoPorMes[p] })
          }
        }
      } catch (err) {
        console.error('dashboard_stats: historico equipamentos/insumos falhou:', err)
      }

      // 5.3) clientesAtivosEquipamentos, clientesAtivosInsumos e segregados (Tintas, Acessórios, Peças)
      // REGRA DE NEGÓCIO (Ciclo C): Mostra SEMPRE os últimos 6 meses da base (terminando no último mês disponível, ex: Ago-2026),
      // comparados com o mesmo mês do ano anterior e retrasado, independente de período/canal/vendedor/base.
      // Respeita EXCLUSIVAMENTE os 5 filtros globais:
      // - Se não houver filtros globais específicos (sqlGlobalRestrictedParts vazio), lê da tabela de resumo_clientes_ativos ultra-rápida.
      // - Se houver filtros globais ativos (tipo_documento, utilizacao, tipo_cliente, grupo_item, tipo_devolucao):
      //   consulta `resumo_vendas_mensal` (ou `vendas` se tipo_cliente estiver ativo) aplicando sqlWhereGlobalRestricted.
      clientesAtivosEquipamentos = []
      clientesAtivosInsumos = []
      clientesAtivosTintas = []
      clientesAtivosAcessorios = []
      clientesAtivosPecas = []

      try {
        const mesesAlvoClientes = ultimos6MesesAlvo
        const mesesAnoAnterior = mesesAlvoClientes.map((m) => {
          const p = m.split('-')
          const y = parseInt(p[0], 10) - 1
          return String(y) + '-' + p[1]
        })
        const mesesAnoRetrasado = mesesAlvoClientes.map((m) => {
          const p = m.split('-')
          const y = parseInt(p[0], 10) - 2
          return String(y) + '-' + p[1]
        })

        const allMesesNeeded = mesesAlvoClientes.concat(mesesAnoAnterior).concat(mesesAnoRetrasado)
        const inMesesList = allMesesNeeded.map((m) => "'" + m + "'").join(',')

        // Helper para montar série comparativa dos últimos 6 meses vs ano anterior vs ano retrasado (3 anos) a partir de mapa de contagens
        const buildSeriesFromMap = (mapData) => {
          const series = []
          for (let i = 0; i < mesesAlvoClientes.length; i++) {
            const m = mesesAlvoClientes[i]
            const p = m.split('-')
            const prevM = String(parseInt(p[0], 10) - 1) + '-' + p[1]
            const prev2M = String(parseInt(p[0], 10) - 2) + '-' + p[1]
            series.push({
              mes: m,
              clientes: mapData[m] || 0,
              clientesAnoAnterior: mapData[prevM] || 0,
              clientesAnoRetrasado: mapData[prev2M] || 0,
            })
          }
          return series
        }

        // Verificação: se houver filtros globais ativos além de grupoItem, usamos resumo_vendas_mensal (ou vendas se tipo_cliente)
        // para Equipamentos e Insumos, garantindo que tipo_documento, utilizacao e tipo_cliente reflitam em clientes ativos.
        const hasGlobalFiltersActive = sqlGlobalRestrictedParts.length > 0

        const cliEquipMap = {}
        const cliInsumosMap = {}

        if (!hasGlobalFiltersActive) {
          // Caminho rápido pré-calculado: resumo_clientes_ativos
          const cliCatSql =
            'SELECT ano_mes AS a, grupo_categoria AS b, COUNT(*) AS c ' +
            'FROM resumo_clientes_ativos WHERE ' +
            "grupo_categoria IN ('EQUIPAMENTOS', 'INSUMOS') " +
            'AND ano_mes IN (' +
            inMesesList +
            ') GROUP BY ano_mes, grupo_categoria'
          const cliCatRows = runAgg(cliCatSql)
          for (let i = 0; i < cliCatRows.length; i++) {
            const ym = cliCatRows[i].a
            const cnt = parseInt(cliCatRows[i].c, 10) || 0
            if (String(cliCatRows[i].b) === 'EQUIPAMENTOS') cliEquipMap[ym] = cnt
            else if (String(cliCatRows[i].b) === 'INSUMOS') cliInsumosMap[ym] = cnt
          }
        } else if (!hasTipoCliente) {
          // Filtros globais presentes (tipo_documento, utilizacao, grupo_item, tipo_devolucao), sem tipo_cliente:
          // resumo_vendas_mensal possui todas essas colunas!
          const cliEquipSql =
            'SELECT ano_mes AS a, COUNT(DISTINCT codigo_cliente) AS b ' +
            'FROM resumo_vendas_mensal WHERE ' +
            sqlWhereGlobalRestricted +
            " AND UPPER(TRIM(grupo_item)) = 'EQUIPAMENTOS' " +
            "AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
            'AND ano_mes IN (' +
            inMesesList +
            ') GROUP BY ano_mes'
          const cliEquipRows = runAgg(cliEquipSql)
          for (let i = 0; i < cliEquipRows.length; i++) {
            cliEquipMap[cliEquipRows[i].a] = parseInt(cliEquipRows[i].b, 10) || 0
          }

          const cliInsSql =
            'SELECT ano_mes AS a, COUNT(DISTINCT codigo_cliente) AS b ' +
            'FROM resumo_vendas_mensal WHERE ' +
            sqlWhereGlobalRestricted +
            " AND UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS') " +
            "AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
            'AND ano_mes IN (' +
            inMesesList +
            ') GROUP BY ano_mes'
          const cliInsRows = runAgg(cliInsSql)
          for (let i = 0; i < cliInsRows.length; i++) {
            cliInsumosMap[cliInsRows[i].a] = parseInt(cliInsRows[i].b, 10) || 0
          }
        } else {
          // tipo_cliente ativo: consulta a tabela vendas bruta com os 5 filtros globais
          // delimitando data_lancamento para a janela necessária (inMesesList)
          const minMesYm = allMesesNeeded.sort()[0]
          const cliEquipSql =
            'SELECT substr(data_lancamento, 1, 7) AS a, COUNT(DISTINCT codigo_cliente) AS b ' +
            'FROM vendas WHERE ' +
            sqlWhereGlobalRestrictedVendas +
            " AND UPPER(TRIM(grupo_item)) = 'EQUIPAMENTOS' " +
            "AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
            "AND data_lancamento >= '" +
            minMesYm +
            "-01 00:00:00.000Z' " +
            'GROUP BY substr(data_lancamento, 1, 7)'
          const cliEquipRows = runAgg(cliEquipSql)
          for (let i = 0; i < cliEquipRows.length; i++) {
            cliEquipMap[cliEquipRows[i].a] = parseInt(cliEquipRows[i].b, 10) || 0
          }

          const cliInsSql =
            'SELECT substr(data_lancamento, 1, 7) AS a, COUNT(DISTINCT codigo_cliente) AS b ' +
            'FROM vendas WHERE ' +
            sqlWhereGlobalRestrictedVendas +
            " AND UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS', 'TINTAS', 'ACESSÓRIOS', 'ACESSORIOS') " +
            "AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
            "AND data_lancamento >= '" +
            minMesYm +
            "-01 00:00:00.000Z' " +
            'GROUP BY substr(data_lancamento, 1, 7)'
          const cliInsRows = runAgg(cliInsSql)
          for (let i = 0; i < cliInsRows.length; i++) {
            cliInsumosMap[cliInsRows[i].a] = parseInt(cliInsRows[i].b, 10) || 0
          }
        }

        const sEquip = buildSeriesFromMap(cliEquipMap)
        for (let i = 0; i < sEquip.length; i++) clientesAtivosEquipamentos.push(sEquip[i])

        const sIns = buildSeriesFromMap(cliInsumosMap)
        for (let i = 0; i < sIns.length; i++) clientesAtivosInsumos.push(sIns[i])

        // Queries para as séries segregadas de Tintas, Acessórios e Peças
        // Se tipoCliente estiver ativo, consulta vendas; se não, consulta resumo_vendas_mensal
        if (!hasTipoCliente) {
          // Query resumo_vendas_mensal para TINTAS
          const cliTintasSql =
            'SELECT ano_mes AS a, COUNT(*) AS b ' +
            'FROM (SELECT DISTINCT ano_mes, codigo_cliente FROM resumo_vendas_mensal WHERE ' +
            sqlWhereGlobalRestricted +
            " AND UPPER(TRIM(grupo_item)) = 'TINTAS' " +
            "AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
            'AND ano_mes IN (' +
            inMesesList +
            ')) GROUP BY ano_mes'
          const cliTintasRows = runAgg(cliTintasSql)
          const cliTintasMap = {}
          for (let i = 0; i < cliTintasRows.length; i++) {
            cliTintasMap[cliTintasRows[i].a] = parseInt(cliTintasRows[i].b, 10) || 0
          }
          const sTintas = buildSeriesFromMap(cliTintasMap)
          for (let i = 0; i < sTintas.length; i++) clientesAtivosTintas.push(sTintas[i])

          // Query resumo_vendas_mensal para ACESSORIOS
          const cliAcesSql =
            'SELECT ano_mes AS a, COUNT(*) AS b ' +
            'FROM (SELECT DISTINCT ano_mes, codigo_cliente FROM resumo_vendas_mensal WHERE ' +
            sqlWhereGlobalRestricted +
            " AND UPPER(TRIM(grupo_item)) IN ('ACESSÓRIOS', 'ACESSORIOS') " +
            "AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
            'AND ano_mes IN (' +
            inMesesList +
            ')) GROUP BY ano_mes'
          const cliAcesRows = runAgg(cliAcesSql)
          const cliAcesMap = {}
          for (let i = 0; i < cliAcesRows.length; i++) {
            cliAcesMap[cliAcesRows[i].a] = parseInt(cliAcesRows[i].b, 10) || 0
          }
          const sAces = buildSeriesFromMap(cliAcesMap)
          for (let i = 0; i < sAces.length; i++) clientesAtivosAcessorios.push(sAces[i])

          // Query resumo_vendas_mensal para PECAS
          const cliPecasSql =
            'SELECT ano_mes AS a, COUNT(*) AS b ' +
            'FROM (SELECT DISTINCT ano_mes, codigo_cliente FROM resumo_vendas_mensal WHERE ' +
            sqlWhereGlobalRestricted +
            " AND UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS') " +
            "AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
            'AND ano_mes IN (' +
            inMesesList +
            ')) GROUP BY ano_mes'
          const cliPecasRows = runAgg(cliPecasSql)
          const cliPecasMap = {}
          for (let i = 0; i < cliPecasRows.length; i++) {
            cliPecasMap[cliPecasRows[i].a] = parseInt(cliPecasRows[i].b, 10) || 0
          }
          const sPecas = buildSeriesFromMap(cliPecasMap)
          for (let i = 0; i < sPecas.length; i++) clientesAtivosPecas.push(sPecas[i])
        } else {
          const minMesYm = allMesesNeeded.sort()[0]
          const runSegregadoVendas = (filtroGrupo) => {
            const sql =
              'SELECT substr(data_lancamento, 1, 7) AS a, COUNT(DISTINCT codigo_cliente) AS b ' +
              'FROM vendas WHERE ' +
              sqlWhereGlobalRestrictedVendas +
              ' AND ' +
              filtroGrupo +
              " AND codigo_cliente IS NOT NULL AND codigo_cliente != '' " +
              "AND data_lancamento >= '" +
              minMesYm +
              "-01 00:00:00.000Z' " +
              'GROUP BY substr(data_lancamento, 1, 7)'
            const rows = runAgg(sql)
            const map = {}
            for (let i = 0; i < rows.length; i++) {
              map[rows[i].a] = parseInt(rows[i].b, 10) || 0
            }
            return buildSeriesFromMap(map)
          }

          const sTintas = runSegregadoVendas("UPPER(TRIM(grupo_item)) = 'TINTAS'")
          for (let i = 0; i < sTintas.length; i++) clientesAtivosTintas.push(sTintas[i])

          const sAces = runSegregadoVendas(
            "UPPER(TRIM(grupo_item)) IN ('ACESSÓRIOS', 'ACESSORIOS')",
          )
          for (let i = 0; i < sAces.length; i++) clientesAtivosAcessorios.push(sAces[i])

          const sPecas = runSegregadoVendas("UPPER(TRIM(grupo_item)) IN ('PEÇAS', 'PECAS')")
          for (let i = 0; i < sPecas.length; i++) clientesAtivosPecas.push(sPecas[i])
        }
      } catch (err) {
        console.error('dashboard_stats: clientesAtivos queries falharam:', err)
      }

      // ============================================================
      // 5.5) Vendas por Canal & Vendas por Deploy (Visão Geral & Canais)
      // Agregação rápida cruzando canais_clientes (eh_canal = SIM/1/true) com resumo_vendas_mensal
      // Respeita todos os filtros ativos (sqlWhere)
      // ============================================================
      vendasPorCanal = []
      vendasPorDeploy = []
      canaisSummary = { canaisAtivos: 0, clientesVinculados: 0, faturamentoTotal: 0 }

      try {
        // 1. Mapa de todos os canais_clientes ativos (eh_canal = true)
        // Carrega em memória (são poucas centenas de registros na tabela canais_clientes)
        const ccMapRows = arrayOf(
          new DynamicModel({
            codigo_cliente: '',
            nome_cliente: '',
            nome_canal: '',
            deploy: '',
          }),
        )
        $app
          .db()
          .newQuery(
            "SELECT DISTINCT COALESCE(codigo_cliente,'') AS codigo_cliente, " +
              "COALESCE(nome_cliente,'') AS nome_cliente, " +
              "COALESCE(nome_canal,'') AS nome_canal, " +
              "COALESCE(deploy,'') AS deploy " +
              "FROM canais_clientes WHERE (eh_canal = 1 OR eh_canal = 'true' OR eh_canal = 'SIM' OR eh_canal = 'Sim' OR eh_canal = 's') " +
              "AND nome_canal IS NOT NULL AND nome_canal != ''",
          )
          .all(ccMapRows)

        // Mapas deduplicados: codigo_cliente -> lista de { canal, deploy }
        // e nome_cliente (fallback) -> lista de { canal, deploy }
        const codToCanalMap = {}
        const nomToCanalMap = {}
        const todosCanaisSet = new Set()
        const todosClientesSet = new Set()

        for (let i = 0; i < ccMapRows.length; i++) {
          const cod = (ccMapRows[i].codigo_cliente || '').trim()
          const nom = (ccMapRows[i].nome_cliente || '').trim().toUpperCase()
          const canal = (ccMapRows[i].nome_canal || '').trim()
          let dep = (ccMapRows[i].deploy || '').trim().toUpperCase()
          if (dep.indexOf('AGIS') >= 0) dep = 'AGIS'
          else if (dep.indexOf('ROLAND') >= 0) dep = 'ROLAND'
          else dep = 'Nenhum'

          if (canal) {
            todosCanaisSet.add(canal)
            if (cod && cod !== '-') {
              todosClientesSet.add(cod)
              if (!codToCanalMap[cod]) codToCanalMap[cod] = []
              const exists = codToCanalMap[cod].some(
                (item) => item.canal === canal && item.deploy === dep,
              )
              if (!exists) {
                codToCanalMap[cod].push({ canal: canal, deploy: dep })
              }
            }
            if (nom) {
              todosClientesSet.add(nom)
              if (!nomToCanalMap[nom]) nomToCanalMap[nom] = []
              const exists = nomToCanalMap[nom].some(
                (item) => item.canal === canal && item.deploy === dep,
              )
              if (!exists) {
                nomToCanalMap[nom].push({ canal: canal, deploy: dep })
              }
            }
          }
        }

        // 2. Consulta agrupada por cliente (codigo_cliente, nome_cliente) a partir do resumo_vendas_mensal (ou vendas se hasSearchOrDay)
        // aplicando todos os filtros ativos (sqlWhere)
        let cliSalesSql = ''
        if (!hasSearchOrDay) {
          cliSalesSql =
            "SELECT COALESCE(codigo_cliente,'') AS a, COALESCE(nome_cliente,'') AS b, COALESCE(SUM(total_linha),0) AS c, COUNT(DISTINCT qtd_documentos) AS d " +
            'FROM resumo_vendas_mensal WHERE ' +
            sqlWhere +
            ' GROUP BY codigo_cliente, nome_cliente'
        } else {
          cliSalesSql =
            "SELECT COALESCE(codigo_cliente,'') AS a, COALESCE(nome_cliente,'') AS b, COALESCE(SUM(total_linha),0) AS c, COUNT(DISTINCT numero_nfe) AS d " +
            'FROM vendas WHERE ' +
            sqlWhereVendas +
            ' GROUP BY codigo_cliente, nome_cliente'
        }

        const cliSalesRows = arrayOf(
          new DynamicModel({
            a: '',
            b: '',
            c: '',
            d: '',
          }),
        )
        $app.db().newQuery(cliSalesSql).all(cliSalesRows)

        const canalTotals = {}
        const canalClientesUnicos = {}
        const deployTotals = {
          AGIS: 0,
          Roland: 0,
          Nenhum: 0,
        }
        let totalRecorteCanais = 0
        const clientesComVendaNoRecorte = new Set()
        const canaisComVendaNoRecorte = new Set()

        for (let i = 0; i < cliSalesRows.length; i++) {
          const cod = (cliSalesRows[i].a || '').trim()
          const nom = (cliSalesRows[i].b || '').trim().toUpperCase()
          const total = toNum(cliSalesRows[i].c)
          if (total === 0) continue

          // Encontra os canais associados a este cliente
          let matches = codToCanalMap[cod]
          if (!matches || matches.length === 0) {
            matches = nomToCanalMap[nom]
          }

          if (matches && matches.length > 0) {
            // Cliente vinculado a canal(is)
            // Se houver mais de 1 canal para o mesmo cliente, distribui proporcionalmente ou associa a cada um
            const splitFactor = matches.length
            for (let m = 0; m < matches.length; m++) {
              const canalName = matches[m].canal
              const depName = matches[m].deploy
              const partTotal = total / splitFactor

              if (!canalTotals[canalName]) {
                canalTotals[canalName] = 0
                canalClientesUnicos[canalName] = new Set()
              }
              canalTotals[canalName] += partTotal
              if (cod) canalClientesUnicos[canalName].add(cod)
              else canalClientesUnicos[canalName].add(nom)

              if (depName === 'AGIS') {
                deployTotals.AGIS += partTotal
              } else if (depName === 'ROLAND') {
                deployTotals.Roland += partTotal
              } else {
                deployTotals.Nenhum += partTotal
              }

              totalRecorteCanais += partTotal
              canaisComVendaNoRecorte.add(canalName)
              if (cod) clientesComVendaNoRecorte.add(cod)
              else clientesComVendaNoRecorte.add(nom)
            }
          } else {
            // Vendas de clientes que NÃO estão vinculados a nenhum canal (Deploy: Nenhum)
            deployTotals.Nenhum += total
          }
        }

        // Ordena os canais por faturamento decrescente
        const sortedCanais = Object.keys(canalTotals).sort(
          (a, b) => canalTotals[b] - canalTotals[a],
        )

        for (let i = 0; i < sortedCanais.length; i++) {
          const cName = sortedCanais[i]
          vendasPorCanal.push({
            canal: cName,
            faturamento: canalTotals[cName],
            clientesQtd: canalClientesUnicos[cName] ? canalClientesUnicos[cName].size : 0,
          })
        }

        // Estrutura do deploy (AGIS, Roland, Nenhum)
        vendasPorDeploy.push(
          { deploy: 'AGIS', faturamento: deployTotals.AGIS, label: 'AGIS (revenda)' },
          { deploy: 'Roland', faturamento: deployTotals.Roland, label: 'Roland (direta)' },
          { deploy: 'Nenhum', faturamento: deployTotals.Nenhum, label: 'Nenhum (sem deploy)' },
        )

        canaisSummary = {
          canaisAtivos: canaisComVendaNoRecorte.size,
          clientesVinculados: clientesComVendaNoRecorte.size,
          faturamentoTotal: totalRecorteCanais,
        }
      } catch (canalAggErr) {
        console.error(
          'dashboard_stats: agregacao vendasPorCanal/vendasPorDeploy falhou:',
          canalAggErr,
        )
      }
    } // fim do if (!onlyCore) — seção 5 (Queries de Análise)

    const chartsPayload = {
      vendasPorMes: vendasPorMes,
      vendasPorAno: vendasPorAno,
      grupoItem: grupoItem,
      vendasPorGrupoItemMensal: vendasPorGrupoItemMensal,
      vendasEquipamentosPorAno: vendasEquipamentosHistorico,
      vendasInsumosPorAno: vendasInsumosHistorico,
      vendasEquipamentosHistorico: vendasEquipamentosHistorico,
      vendasInsumosHistorico: vendasInsumosHistorico,
      clientesAtivosEquipamentos: clientesAtivosEquipamentos,
      clientesAtivosInsumos: clientesAtivosInsumos,
      clientesAtivosTintas: clientesAtivosTintas,
      clientesAtivosAcessorios: clientesAtivosAcessorios,
      clientesAtivosPecas: clientesAtivosPecas,
      topVendedores: topVendedores,
      topClientes: topClientes,
      estado: estado,
      revendasFaturamento: revendasFaturamento,
      vendasPorCanal: vendasPorCanal,
      vendasPorDeploy: vendasPorDeploy,
      tipoDocumento: tipoDocumento,
      utilizacao: utilizacao,
      canaisSummary: canaisSummary,
    }

    // Montagem por parte (ver `parts` no início do handler).
    // 'all' -> payload completo, exatamente como antes.
    // 'core' -> KPIs + período + recentes + opções de filtro (os gráficos são
    //           todos vazios de propósito; o front os pede depois).
    // 'charts' -> somente `charts`, para o front completar a tela.
    let responsePayload
    if (onlyCore) {
      responsePayload = {
        kpis: kpis,
        porAno: porAno,
        recentSales: recentSales,
        filterOptions: filterOptions,
        part: 'core',
      }
    } else if (onlyCharts) {
      responsePayload = { charts: chartsPayload, part: 'charts' }
    } else {
      responsePayload = {
        kpis: kpis,
        // Breakdown por ano dos 5 KPIs de valor (ver seção 1.1). Com 1 ano só o
        // front mantém o comportamento atual (cards); com 2+ anos, plota as barras.
        porAno: porAno,
        charts: chartsPayload,
        recentSales: recentSales,
        filterOptions: filterOptions,
      }
    }

    // Salva no cache por 5 minutos
    try {
      if (typeof globalThis !== 'undefined' && globalThis) {
        if (
          !globalThis.__skipDashboardCache ||
          typeof globalThis.__skipDashboardCache.set !== 'function'
        ) {
          globalThis.__skipDashboardCache = new Map()
        }
        // Poda primeiro as entradas já expiradas (invalidação simples: TTL de
        // 5 min por chave de filtros); se ainda assim passar do limite, remove
        // a entrada mais antiga inserida.
        if (globalThis.__skipDashboardCache.size > 20) {
          const pruneNow = Date.now()
          const expiredKeys = []
          globalThis.__skipDashboardCache.forEach((entry, key) => {
            if (!entry || !(entry.expiresAt > pruneNow)) expiredKeys.push(key)
          })
          for (let pIdx = 0; pIdx < expiredKeys.length; pIdx++) {
            globalThis.__skipDashboardCache.delete(expiredKeys[pIdx])
          }
        }
        if (globalThis.__skipDashboardCache.size > 50) {
          const firstKey = globalThis.__skipDashboardCache.keys().next().value
          if (firstKey) globalThis.__skipDashboardCache.delete(firstKey)
        }
        // TTL UNIFORMIZADO EM 30 MIN (05/12/2026, pedido do Silvio).
        //
        // Antes: 5 min com recorte de periodo, 30 min sem. O aquecimento de
        // cache (/backend/v1/cache/aquecer, cron de 10 em 10 min) esbarrava
        // nisso: aquecia 11 alvos, e 5 minutos depois TODOS os alvos com
        // ano/mes - que sao justamente o padrao de abertura do painel -
        // expiravam e voltavam a custar 3-10 s. Medido em 05/12: apos aquecer,
        // a 2a chamada vinha em 0,03 s e a 6a em 2,93 s (ja expirada).
        //
        // Por que 30 min e seguro para o DADO: nada muda nesta tabela sem
        // clear() explicito. Quem escreve em `vendas` e a consolidacao
        // (consolidar_step.js) e a importacao (import_netsales_v4.js); as duas
        // limpam __skipDashboardCache e __skipFilterOptionsCache ao terminar, e
        // as duas agora disparam o aquecimento. O cron de resumos
        // (cron_reconcile_summaries) roda so entre 22h e 06h UTC e reconstroi
        // a MESMA tabela derivada - nao limpa este cache, mas tambem nao
        // altera os numeros do dashboard.
        //
        // Efeito: o cache do dia fica quente entre cargas, que e a janela real
        // de uso do painel.
        const TTL_MS = 1800000
        // CORRIGIDO 09/12/2026: a constante acima dizia 30 min desde 05/12,
        // mas o `expiresAt` abaixo gravava 300000 (5 min) na marra. O cron de
        // aquecimento roda de 20 em 20 min, então 3 de cada 4 janelas de 5 min
        // ficavam SEM cache — era aí que o Silvio sentia "alguns segundos que
        // elas não carregam". Agora o código usa a constante.
        globalThis.__skipDashboardCache.set(cacheKey, {
          data: responsePayload,
          storedAt: Date.now(),
          expiresAt: Date.now() + TTL_MS,
        })
      }
    } catch (cacheWriteErr) {
      console.warn('dashboard_stats: cache write warning:', cacheWriteErr)
    }

    // Modo lite (opcional, GET ?lite=1): devolve SÓ kpis + charts.estado,
    // sem recentSales nem filterOptions (que têm milhares de entradas).
    // Não altera a resposta padrão usada pelo painel.
    let liteQuery = null
    try {
      liteQuery = e.requestInfo().query || null
    } catch (_) {
      liteQuery = null
    }
    if (liteQuery && liteQuery.lite === '1') {
      return e.json(200, { kpis: kpis, estado: estado })
    }
    return e.json(200, responsePayload)
  } catch (err) {
    if (err && String(err.message).indexOf('TIMEOUT_EXCEEDED') >= 0) {
      return e.json(504, {
        error:
          'A consulta demorou mais do que o esperado. Por favor, refine os filtros selecionados.',
      })
    }
    console.error('dashboard_stats fatal error:', err)
    return e.json(500, {
      error: 'Erro interno ao processar dados do painel: ' + String(err),
    })
  }
}

globalThis.__dashboardStatsHandler = __dashboardStatsHandler
routerAdd('POST', '/backend/v1/dashboard/stats', globalThis.__dashboardStatsHandler)
routerAdd('GET', '/backend/v1/dashboard/stats', globalThis.__dashboardStatsHandler)
