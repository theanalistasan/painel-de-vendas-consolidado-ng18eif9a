// VALIDAÇÃO TEMPORÁRIA — 0.0.509 — REMOVER após validação (antes do commit).
// Prova in-process (sem HTTP — hosts *.shrd03.internal.goskip.dev são
// inalcançáveis de dentro do container) de que os blocos do consolidador
// (lote de 2000 + swap em blocos) convivem com a leitura do dashboard:
// após CADA bloco de escrita, executa as MESMAS queries de KPI/resumo que o
// dashboard_stats.js usa e mede a duração — o objetivo é que todas fiquem
// < 2s durante a consolidação.
//
// SEGURANÇA DA BASE (dryRun de dados):
// - NUNCA toca a tabela `vendas` real (o swap roda contra a scratch
//   vendas_valid509, DROPada ao final).
// - Grava 1 lote real (2000 linhas) em vendas_staging — tabela transient por
//   design (toda consolidação a limpa no iniciar) — e a limpa ao final.
// - Restaura a linha vendas_consolidacao_status ao estado anterior.
// - Sem cron novo (regra do Silvio): executa uma única vez no boot do
//   processo (top-level do hook), no deploy.
const __runValidar0509 = () => {
  // guarda global: roda UMA única vez, mesmo se o load E o onServe chamarem
  if (typeof globalThis !== 'undefined' && globalThis.__validar0509Rodou) return
  if (typeof globalThis !== 'undefined') globalThis.__validar0509Rodou = true
  console.log('[validar-0509] início ' + new Date().toISOString())

  const toInt = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  const BATCH_SIZE = 2000
  const out = { passos: [], dashboard_max_ms: 0, ok: true }

  // ---------- helpers de leitura ----------
  const q = (sql, bind, model) => {
    const rows = arrayOf(model)
    const qq = $app.db().newQuery(sql)
    if (bind) qq.bind(bind)
    qq.all(rows)
    return rows
  }

  // Queries de KPI/resumo — MESMAS do dashboard_stats.js (seção 1) com os
  // filtros padrão do painel (tipo_documento='NF', utilizacao VENDA*, sem
  // SERVICOS, janela 2019+). Retorna duração em ms de cada uma.
  const medirDashboard = (rotulo) => {
    const t0 = Date.now()
    // (a) KPIs de linha — FROM resumo_vendas_mensal (caminho rápido do painel)
    const kpiRows = q(
      'SELECT ' +
        'COALESCE(SUM(total_linha),0) AS a, ' +
        'COALESCE(SUM(valor_liquido),0) AS b, ' +
        'COALESCE(SUM(quantidade),0) AS c, ' +
        'COALESCE(SUM(qtd_documentos),0) AS d, ' +
        'COALESCE(SUM(total_devolucao),0) AS e ' +
        'FROM resumo_vendas_mensal WHERE ' +
        "ano_mes >= '2019-01' AND " +
        "UPPER(TRIM(COALESCE(tipo_documento,''))) = 'NF' AND " +
        "UPPER(TRIM(COALESCE(utilizacao,''))) LIKE 'VENDA%'",
      null,
      new DynamicModel({ a: '', b: '', c: '', d: '', e: '' }),
    )
    const tKpi = Date.now() - t0

    // (b) Valores por NF — SUM linha a linha na base bruta `vendas`
    // (total_nf_sem_frete/total_nf_novo NÃO existem no resumo)
    const t1 = Date.now()
    const nfRows = q(
      'SELECT COALESCE(SUM(COALESCE(total_nf_sem_frete,0)),0) AS f, ' +
        'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS g ' +
        'FROM vendas WHERE ' +
        "data_lancamento >= '2019-01-01' AND " +
        "(UPPER(TRIM(COALESCE(codigo_item,''))) != 'SERVICOS') AND " +
        "UPPER(TRIM(COALESCE(tipo_documento,''))) = 'NF' AND " +
        "UPPER(TRIM(COALESCE(utilizacao,''))) LIKE 'VENDA%'",
      null,
      new DynamicModel({ f: '', g: '' }),
    )
    const tNf = Date.now() - t1

    const total = tKpi + tNf
    if (total > out.dashboard_max_ms) out.dashboard_max_ms = total
    if (total >= 2000) out.ok = false
    const linha =
      rotulo +
      ' dashboard: kpi_resumo=' +
      tKpi +
      'ms, nf_bruta=' +
      tNf +
      'ms, total=' +
      total +
      'ms' +
      (total < 2000 ? ' (<2s OK)' : ' (>=2s FALHOU)')
    console.log('[validar-0509] ' + linha)
    out.passos.push({
      bloco: rotulo,
      dashboard_kpi_ms: tKpi,
      dashboard_nf_ms: tNf,
      dashboard_total_ms: total,
    })
    return total
  }

  // deleteEmBlocos — MESMA estratégia do consolidador (blocos de rowid,
  // commit por bloco, verificação LIMIT 1). Retorna duração ms.
  const deleteEmBlocos = (tabela) => {
    const t0 = Date.now()
    const CHUNK = 20000
    const existe = arrayOf(new DynamicModel({ r: '' }))
    for (;;) {
      $app
        .db()
        .newQuery(
          'DELETE FROM ' +
            tabela +
            ' WHERE rowid IN (SELECT rowid FROM ' +
            tabela +
            ' LIMIT {:lim});',
        )
        .bind({ lim: CHUNK })
        .execute()
      existe.length = 0
      $app
        .db()
        .newQuery('SELECT rowid AS r FROM ' + tabela + ' LIMIT 1')
        .all(existe)
      if (existe.length === 0) break
    }
    return Date.now() - t0
  }

  try {
    // ---------- 0) garante tabelas do consolidador (idempotente, como no hook) ----------
    $app
      .db()
      .newQuery(
        `CREATE TABLE IF NOT EXISTS vendas_consolidacao_status (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL,
        etapa TEXT,
        lote_atual INTEGER DEFAULT 0,
        total_lotes INTEGER DEFAULT 0,
        registros_processados INTEGER DEFAULT 0,
        total_registros INTEGER DEFAULT 0,
        mensagem TEXT,
        erro TEXT,
        data_carga TEXT,
        started_at TEXT,
        updated_at TEXT,
        finished_at TEXT
      );`,
      )
      .execute()
    $app
      .db()
      .newQuery(
        `CREATE TABLE IF NOT EXISTS vendas_staging (
        id TEXT PRIMARY KEY,
        tipo_documento TEXT, nf_entrega_futura TEXT, numero_sap TEXT, numero_nfe TEXT,
        data_lancamento TEXT, ultima_data_vencimento TEXT, docto_origem_destino TEXT,
        data_origem_destino TEXT, condicao_pagamento TEXT, codigo_cliente TEXT,
        nome_cliente TEXT, numero_linha REAL, codigo_item TEXT, descricao_item TEXT,
        quantidade REAL, qty_kg_lt REAL, preco_item REAL, desconto_linha REAL,
        icms REAL, pis REAL, cofins REAL, ipi REAL, icms_partilha REAL,
        total_linha REAL, utilizacao TEXT, nome_vendedor TEXT, custo_item REAL,
        nome_filial TEXT, conta TEXT, estado TEXT, cidade TEXT, grupo_cliente TEXT,
        mercado TEXT, usuario_emissor_pedido TEXT, itms_grp_nam TEXT,
        numero_documento_netsales TEXT, serial_equipamento TEXT, preco_unitario REAL,
        total_nf_sem_frete REAL, total_nf_novo REAL, valor_liquido REAL,
        custo_total REAL, classificacao TEXT, vendedor_revenda TEXT, grupo_item TEXT,
        vendedor_cliente TEXT, origem TEXT, tem_netsales INTEGER,
        status_cadastro TEXT, tipo_pn TEXT, tipo_cliente TEXT,
        data_carga TEXT, created TEXT, updated TEXT
      );`,
      )
      .execute()
    try {
      $app.db().newQuery('CREATE INDEX IF NOT EXISTS idx_netsales_id ON netsales (id);').execute()
    } catch (_) {}
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_netsales_join_keys ON netsales (chave_documento, serial, docdate, codigo_cliente, codigo_item);',
        )
        .execute()
    } catch (_) {}
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_produtos_codigo_item_join ON produtos (codigo_item);',
        )
        .execute()
    } catch (_) {}
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_tipos_cliente_codigo_pn_norm ON tipos_cliente (UPPER(TRIM(codigo_pn)));',
        )
        .execute()
    } catch (_) {}

    // ---------- 1) preserva o estado da tabela de status ----------
    const priorRows = q(
      'SELECT status, etapa, mensagem, erro, data_carga, started_at FROM vendas_consolidacao_status WHERE id = 1',
      null,
      new DynamicModel({
        status: '',
        etapa: '',
        mensagem: '',
        erro: '',
        data_carga: '',
        started_at: '',
      }),
    )
    const prior = priorRows.length > 0 ? priorRows[0] : null

    // ---------- 2) baseline: dashboard SEM consolidação ----------
    medirDashboard('baseline')

    // ---------- 3) BLOCO 1 do consolidador: limpar staging (iniciar) ----------
    const tDelStaging = deleteEmBlocos('vendas_staging')
    console.log('[validar-0509] step iniciar.delete_staging ' + tDelStaging + 'ms')
    out.passos.push({ bloco: 'iniciar_delete_staging_ms', duracao: tDelStaging })

    // ---------- 4) BLOCO 2 do consolidador: 1 lote REAL (batch select + transação) ----------
    const t0Lote = Date.now()
    // MESMA batchSelectSql do consolidador (join/dedupe inalterados)
    const batchSelectSql =
      'SELECT ' +
      "  ('r' || substr(hex(randomblob(7)), 1, 14)) AS id, " +
      "  COALESCE(NULLIF(TRIM(n.tipo), ''), 'NF') AS tipo_documento, " +
      "  '' AS nf_entrega_futura, " +
      '  n.chave_documento AS numero_sap, n.serial AS numero_nfe, ' +
      '  n.docdate AS data_lancamento, ' +
      "  '' AS ultima_data_vencimento, '' AS docto_origem_destino, '' AS data_origem_destino, " +
      "  '' AS condicao_pagamento, n.codigo_cliente, n.nome_cliente, " +
      "  COALESCE(n.numero_linha, 0) AS numero_linha, n.codigo_item, COALESCE(n.descrip, '') AS descricao_item, " +
      '  COALESCE(n.quantidade, 0.0) AS quantidade, 0.0 AS qty_kg_lt, 0.0 AS preco_item, ' +
      '  0.0 AS desconto_linha, 0.0 AS icms, 0.0 AS pis, ' +
      '  0.0 AS cofins, 0.0 AS ipi, 0.0 AS icms_partilha, ' +
      "  COALESCE(n.valor_mercadoria, 0.0) AS total_linha, COALESCE(n.usage, '') AS utilizacao, " +
      "  COALESCE(NULLIF(TRIM(n.revenda), ''), n.nome_cliente) AS nome_vendedor, " +
      '  0.0 AS custo_item, ' +
      "  '' AS nome_filial, '' AS conta, " +
      "  COALESCE(n.estado, '') AS estado, COALESCE(n.municipio, '') AS cidade, " +
      "  COALESCE(n.grupo_cliente, '') AS grupo_cliente, COALESCE(n.mercado, '') AS mercado, " +
      "  COALESCE(n.usuario_emissor, '') AS usuario_emissor_pedido, COALESCE(n.itms_grp_nam, '') AS itms_grp_nam, " +
      "  COALESCE(n.numero_documento, '') AS numero_documento_netsales, " +
      "  COALESCE(n.serial_equipamento, '') AS serial_equipamento, COALESCE(n.preco_unitario, 0.0) AS preco_unitario, " +
      '  COALESCE(n.total_nf_sem_frete, 0.0) AS total_nf_sem_frete, COALESCE(n.total_nf_novo, 0.0) AS total_nf_novo, ' +
      '  COALESCE(n.valor_liquido, 0.0) AS valor_liquido, COALESCE(n.custo_total, 0.0) AS custo_total, ' +
      "  COALESCE(n.classificacao, '') AS classificacao, COALESCE(n.vendedor_revenda, '') AS vendedor_revenda, " +
      "  COALESCE(NULLIF(p.grupo_item, ''), NULLIF(n.itms_grp_nam, ''), 'Não Categorizado') AS grupo_item, " +
      "  (COALESCE(NULLIF(TRIM(n.revenda), ''), n.nome_cliente) || ' > ' || n.nome_cliente) AS vendedor_cliente, " +
      "  'Consolidado' AS origem, " +
      '  1 AS tem_netsales, ' +
      "  COALESCE(NULLIF(tc.status_cadastro, ''), NULLIF(n.status_cadastro, ''), '') AS status_cadastro, " +
      "  COALESCE(NULLIF(tc.tipo_pn, ''), NULLIF(n.tipo_pn, ''), '') AS tipo_pn, " +
      "  COALESCE(NULLIF(tc.tipo_cliente, ''), NULLIF(n.tipo_cliente, ''), '') AS tipo_cliente " +
      'FROM (' +
      '  SELECT * FROM netsales ' +
      "  WHERE UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS' " +
      '  ORDER BY id ASC ' +
      '  LIMIT {:limit} OFFSET {:offset}' +
      ') n ' +
      'LEFT JOIN produtos p ' +
      '  ON p.codigo_item = n.codigo_item ' +
      'LEFT JOIN tipos_cliente tc ' +
      '  ON UPPER(TRIM(tc.codigo_pn)) = UPPER(TRIM(n.codigo_cliente))'

    const rowsModel = new DynamicModel({
      id: '',
      tipo_documento: '',
      nf_entrega_futura: '',
      numero_sap: '',
      numero_nfe: '',
      data_lancamento: '',
      ultima_data_vencimento: '',
      docto_origem_destino: '',
      data_origem_destino: '',
      condicao_pagamento: '',
      codigo_cliente: '',
      nome_cliente: '',
      numero_linha: '',
      codigo_item: '',
      descricao_item: '',
      quantidade: '',
      qty_kg_lt: '',
      preco_item: '',
      desconto_linha: '',
      icms: '',
      pis: '',
      cofins: '',
      ipi: '',
      icms_partilha: '',
      total_linha: '',
      utilizacao: '',
      nome_vendedor: '',
      custo_item: '',
      nome_filial: '',
      conta: '',
      estado: '',
      cidade: '',
      grupo_cliente: '',
      mercado: '',
      usuario_emissor_pedido: '',
      itms_grp_nam: '',
      numero_documento_netsales: '',
      serial_equipamento: '',
      preco_unitario: '',
      total_nf_sem_frete: '',
      total_nf_novo: '',
      valor_liquido: '',
      custo_total: '',
      classificacao: '',
      vendedor_revenda: '',
      grupo_item: '',
      vendedor_cliente: '',
      origem: '',
      tem_netsales: '',
      status_cadastro: '',
      tipo_pn: '',
      tipo_cliente: '',
    })
    const nowIso = new Date().toISOString()
    const loteRows = q(batchSelectSql, { limit: BATCH_SIZE, offset: 0 }, rowsModel)
    const tSelect = Date.now() - t0Lote

    const insStaging =
      'INSERT INTO vendas_staging (' +
      '  id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, ' +
      '  data_lancamento, ultima_data_vencimento, docto_origem_destino, ' +
      '  data_origem_destino, condicao_pagamento, codigo_cliente, ' +
      '  nome_cliente, numero_linha, codigo_item, descricao_item, ' +
      '  quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis, ' +
      '  cofins, ipi, icms_partilha, total_linha, utilizacao, ' +
      '  nome_vendedor, custo_item, nome_filial, conta, estado, cidade, ' +
      '  grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, ' +
      '  numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete, ' +
      '  total_nf_novo, valor_liquido, custo_total, classificacao, ' +
      '  vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
      '  tem_netsales, ' +
      '  status_cadastro, tipo_pn, tipo_cliente, ' +
      '  data_carga, created, updated' +
      ') VALUES (' +
      '  {:id}, {:tipo_documento}, {:nf_entrega_futura}, {:numero_sap}, {:numero_nfe}, ' +
      '  {:data_lancamento}, {:ultima_data_vencimento}, {:docto_origem_destino}, ' +
      '  {:data_origem_destino}, {:condicao_pagamento}, {:codigo_cliente}, ' +
      '  {:nome_cliente}, {:numero_linha}, {:codigo_item}, {:descricao_item}, ' +
      '  {:quantidade}, {:qty_kg_lt}, {:preco_item}, {:desconto_linha}, {:icms}, {:pis}, ' +
      '  {:cofins}, {:ipi}, {:icms_partilha}, {:total_linha}, {:utilizacao}, ' +
      '  {:nome_vendedor}, {:custo_item}, {:nome_filial}, {:conta}, {:estado}, {:cidade}, ' +
      '  {:grupo_cliente}, {:mercado}, {:usuario_emissor_pedido}, {:itms_grp_nam}, ' +
      '  {:numero_documento_netsales}, {:serial_equipamento}, {:preco_unitario}, {:total_nf_sem_frete}, ' +
      '  {:total_nf_novo}, {:valor_liquido}, {:custo_total}, {:classificacao}, ' +
      '  {:vendedor_revenda}, {:grupo_item}, {:vendedor_cliente}, {:origem}, ' +
      '  {:tem_netsales}, ' +
      '  {:status_cadastro}, {:tipo_pn}, {:tipo_cliente}, ' +
      '  {:now}, {:now}, {:now}' +
      ')'

    $app.runInTransaction((txApp) => {
      for (let i = 0; i < loteRows.length; i++) {
        const row = loteRows[i]
        txApp
          .db()
          .newQuery(insStaging)
          .bind({
            id: row.id,
            tipo_documento: row.tipo_documento || '',
            nf_entrega_futura: '',
            numero_sap: row.numero_sap || '',
            numero_nfe: row.numero_nfe || '',
            data_lancamento: row.data_lancamento || '',
            ultima_data_vencimento: '',
            docto_origem_destino: '',
            data_origem_destino: '',
            condicao_pagamento: '',
            codigo_cliente: row.codigo_cliente || '',
            nome_cliente: row.nome_cliente || '',
            numero_linha: parseFloat(row.numero_linha) || 0,
            codigo_item: row.codigo_item || '',
            descricao_item: row.descricao_item || '',
            quantidade: parseFloat(row.quantidade) || 0,
            qty_kg_lt: 0,
            preco_item: 0,
            desconto_linha: 0,
            icms: 0,
            pis: 0,
            cofins: 0,
            ipi: 0,
            icms_partilha: 0,
            total_linha: parseFloat(row.total_linha) || 0,
            utilizacao: row.utilizacao || '',
            nome_vendedor: row.nome_vendedor || '',
            custo_item: 0,
            nome_filial: '',
            conta: '',
            estado: row.estado || '',
            cidade: row.cidade || '',
            grupo_cliente: row.grupo_cliente || '',
            mercado: row.mercado || '',
            usuario_emissor_pedido: row.usuario_emissor_pedido || '',
            itms_grp_nam: row.itms_grp_nam || '',
            numero_documento_netsales: row.numero_documento_netsales || '',
            serial_equipamento: row.serial_equipamento || '',
            preco_unitario: parseFloat(row.preco_unitario) || 0,
            total_nf_sem_frete: parseFloat(row.total_nf_sem_frete) || 0,
            total_nf_novo: parseFloat(row.total_nf_novo) || 0,
            valor_liquido: parseFloat(row.valor_liquido) || 0,
            custo_total: parseFloat(row.custo_total) || 0,
            classificacao: row.classificacao || '',
            vendedor_revenda: row.vendedor_revenda || '',
            grupo_item: row.grupo_item || 'Não Categorizado',
            vendedor_cliente: row.vendedor_cliente || '',
            origem: 'Consolidado',
            tem_netsales: toInt(row.tem_netsales),
            status_cadastro: row.status_cadastro || '',
            tipo_pn: row.tipo_pn || '',
            tipo_cliente: row.tipo_cliente || '',
            now: nowIso,
          })
          .execute()
      }
    })
    const tLote = Date.now() - t0Lote
    if (tLote >= 2000) out.ok = false
    console.log(
      '[validar-0509] step lote_1 select=' +
        tSelect +
        'ms, total=' +
        tLote +
        'ms, linhas=' +
        loteRows.length,
    )
    out.passos.push({
      bloco: 'lote_1',
      select_ms: tSelect,
      total_ms: tLote,
      linhas: loteRows.length,
    })

    // dashboard imediatamente APÓS o step do lote (leitura durante a consolidação)
    medirDashboard('apos_lote_1')

    // ---------- 5) BLOCO 3 do consolidador: swap contra tabela SCRATCH ----------
    // A tabela `vendas` REAL NUNCA é tocada; a scratch reproduz a mecânica do
    // swap (INSERT ... SELECT por blocos de rowid ORDER BY rowid LIMIT/OFFSET).
    $app.db().newQuery('DROP TABLE IF EXISTS vendas_valid509').execute()
    $app
      .db()
      .newQuery('CREATE TABLE vendas_valid509 AS SELECT * FROM vendas_staging WHERE 1 = 0')
      .execute()

    const t0Swap = Date.now()
    $app
      .db()
      .newQuery(
        'INSERT INTO vendas_valid509 SELECT * FROM vendas_staging ORDER BY rowid ASC LIMIT {:limit} OFFSET {:offset};',
      )
      .bind({ limit: 5000, offset: 0 })
      .execute()
    const tSwap = Date.now() - t0Swap
    console.log('[validar-0509] step swap_bloco_1(scratch) ' + tSwap + 'ms')
    out.passos.push({ bloco: 'swap_bloco_scratch', total_ms: tSwap })

    // dashboard imediatamente APÓS o bloco do swap
    medirDashboard('apos_swap_bloco_1')

    // ---------- 6) BLOCO 4 do consolidador: limpar staging (fim do swap) ----------
    const tLimpaStaging = deleteEmBlocos('vendas_staging')
    console.log('[validar-0509] step staging_limpo ' + tLimpaStaging + 'ms')
    out.passos.push({ bloco: 'staging_limpo_ms', duracao: tLimpaStaging })

    // ---------- 7) limpeza total: DROP da scratch + restaurar status ----------
    $app.db().newQuery('DROP TABLE IF EXISTS vendas_valid509').execute()
    const sets = []
    const params = { now: new Date().toISOString() }
    const restore = {
      status: prior ? prior.status : 'idle',
      etapa: prior ? prior.etapa : 'pronto',
      mensagem: prior ? prior.mensagem : 'Pronto para consolidar',
      erro: prior ? prior.erro : '',
      data_carga: prior ? prior.data_carga : '',
      started_at: prior ? prior.started_at : '',
      finished_at: '',
    }
    for (const k in restore) {
      sets.push(k + ' = {:' + k + '}')
      params[k] = restore[k] === null || restore[k] === undefined ? '' : restore[k]
    }
    sets.push('updated_at = {:now}')
    $app
      .db()
      .newQuery('UPDATE vendas_consolidacao_status SET ' + sets.join(', ') + ' WHERE id = 1')
      .bind(params)
      .execute()

    out.ok = out.ok && out.dashboard_max_ms < 2000
    console.log(
      '[validar-0509] RESULTADO: ' +
        JSON.stringify({
          ok: out.ok,
          dashboard_max_ms: out.dashboard_max_ms,
          limite_ms: 2000,
          passos: out.passos,
        }),
    )
  } catch (err) {
    const msg = String(err && err.message ? err.message : err)
    out.ok = false
    out.erro = msg
    console.error('[validar-0509] RESULTADO: ' + JSON.stringify(out))
    console.error('[validar-0509] erro: ' + msg)
  }
}

// Dispara no load do hook (o top-level de um pb_hook roda uma única vez, no
// boot do processo). Sem cron (regra do Silvio: janela proibida 23:00–11:00 UTC).
// A guarda global acima garante que nunca roda duas vezes no mesmo processo.
try {
  __runValidar0509()
} catch (eTop) {
  console.error('[validar-0509] falha no load: ' + eTop)
}
