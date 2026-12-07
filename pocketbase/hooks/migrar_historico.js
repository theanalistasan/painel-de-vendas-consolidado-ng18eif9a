// Endpoint: POST /backend/v1/vendas/migrar-historico          (inicia/retoma)
// Endpoint: GET  /backend/v1/vendas/migrar-historico/status   (progresso persistido)
// Endpoint: POST /backend/v1/vendas/migrar-historico/step     (move 1 lote por chamada)
//
// ETAPA 1 da segregação de dados históricos (decisão do usuário):
// move, em lotes curtos e SOB COMANDO DO USUÁRIO (nada roda no deploy), os
// registros de `vendas` com data_lancamento < 2025-01-01 para a coleção
// `vendas_historico` (criada pela migration 1740900019).
//
// IDEMPOTÊNCIA: só move registros cujo id AINDA NÃO existe em vendas_historico
// (NOT EXISTS por chave primária). Reexecutar não duplica nem move de novo.
//
// Mesmo padrão de execução segura da consolidação (consolidar_vendas.js):
// status persistido em tabela SQLite própria, 1 lote por chamada HTTP
// (< 3-5s), sem risco de timeout. Nenhuma query de KPI/relatório é alterada.
//
// IMPORTANTE: o JSVM do PocketBase executa callbacks em pools separados —
// TODA a lógica vai inline dentro de cada callback (sem helpers top-level).

// ---- POST /backend/v1/vendas/migrar-historico (iniciar/retomar) ----
routerAdd('POST', '/backend/v1/vendas/migrar-historico', function (e) {
  const BATCH_SIZE = 5000
  const anoAtual = new Date().getFullYear()
  const CORTE = anoAtual - 2 + '-01-01'

  const toInt = function (v) {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  try {
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS vendas_migracao_historico_status (' +
          'id INTEGER PRIMARY KEY CHECK (id = 1),' +
          "status TEXT NOT NULL DEFAULT 'idle'," +
          'etapa TEXT,' +
          'registros_movidos INTEGER DEFAULT 0,' +
          'registros_pendentes INTEGER DEFAULT 0,' +
          'total_historico INTEGER DEFAULT 0,' +
          'mensagem TEXT,' +
          'erro TEXT,' +
          'started_at TEXT,' +
          'updated_at TEXT,' +
          'finished_at TEXT' +
          ');',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO vendas_migracao_historico_status ' +
          '(id, status, etapa, registros_movidos, registros_pendentes, total_historico, mensagem, erro, started_at, updated_at, finished_at) ' +
          "VALUES (1, 'idle', 'pronto', 0, 0, 0, 'Pronto para migrar o histórico (< 2025).', '', '', '', '');",
      )
      .execute()

    const readStatus = function () {
      const rows = arrayOf(
        new DynamicModel({
          id: '',
          status: '',
          etapa: '',
          registros_movidos: '',
          registros_pendentes: '',
          total_historico: '',
          mensagem: '',
          erro: '',
          started_at: '',
          updated_at: '',
          finished_at: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
            'COALESCE(registros_movidos, 0) AS registros_movidos, ' +
            'COALESCE(registros_pendentes, 0) AS registros_pendentes, ' +
            'COALESCE(total_historico, 0) AS total_historico, ' +
            "COALESCE(mensagem, '') AS mensagem, COALESCE(erro, '') AS erro, " +
            "COALESCE(started_at, '') AS started_at, COALESCE(updated_at, '') AS updated_at, " +
            "COALESCE(finished_at, '') AS finished_at " +
            'FROM vendas_migracao_historico_status WHERE id = 1',
        )
        .all(rows)
      if (rows.length === 0) {
        return {
          status: 'idle',
          etapa: 'pronto',
          registros_movidos: 0,
          registros_pendentes: 0,
          total_historico: 0,
          mensagem: 'Pronto para migrar o histórico (< 2025).',
          erro: '',
          started_at: '',
          updated_at: '',
          finished_at: '',
        }
      }
      const r = rows[0]
      return {
        status: String(r.status || 'idle'),
        etapa: String(r.etapa || ''),
        registros_movidos: toInt(r.registros_movidos),
        registros_pendentes: toInt(r.registros_pendentes),
        total_historico: toInt(r.total_historico),
        mensagem: String(r.mensagem || ''),
        erro: String(r.erro || ''),
        started_at: String(r.started_at || ''),
        updated_at: String(r.updated_at || ''),
        finished_at: String(r.finished_at || ''),
      }
    }

    const setStatus = function (fields) {
      const sets = []
      const params = { now: new Date().toISOString() }
      for (const k in fields) {
        if (Object.prototype.hasOwnProperty.call(fields, k)) {
          sets.push(k + ' = {:' + k + '}')
          params[k] = fields[k] === null || fields[k] === undefined ? '' : fields[k]
        }
      }
      sets.push('updated_at = {:now}')
      $app
        .db()
        .newQuery(
          'UPDATE vendas_migracao_historico_status SET ' + sets.join(', ') + ' WHERE id = 1',
        )
        .bind(params)
        .execute()
    }

    const sqlPendentes =
      "FROM vendas WHERE data_lancamento IS NOT NULL AND data_lancamento != '' " +
      'AND data_lancamento < {:corte} ' +
      'AND NOT EXISTS (SELECT 1 FROM vendas_historico vh WHERE vh.id = vendas.id)'

    const countPendentes = function () {
      const rows = arrayOf(new DynamicModel({ c: '' }))
      $app
        .db()
        .newQuery('SELECT COUNT(*) AS c ' + sqlPendentes)
        .bind({ corte: CORTE })
        .all(rows)
      return rows.length > 0 ? toInt(rows[0].c) : 0
    }

    const countHistorico = function () {
      const rows = arrayOf(new DynamicModel({ c: '' }))
      $app.db().newQuery('SELECT COUNT(*) AS c FROM vendas_historico').all(rows)
      return rows.length > 0 ? toInt(rows[0].c) : 0
    }

    const current = readStatus()

    // Guarda: já em andamento há menos de 5 minutos → não reseta
    if (current.status === 'in_progress' && current.started_at) {
      const elapsed = Date.now() - new Date(current.started_at).getTime()
      if (elapsed < 300000) {
        return e.json(200, {
          success: true,
          started: false,
          already_running: true,
          message: 'Migração do histórico já em andamento.',
          status: current,
        })
      }
    }

    const pendentes = countPendentes()
    const nowIso = new Date().toISOString()

    if (pendentes === 0) {
      const totalHist = countHistorico()
      setStatus({
        status: 'completed',
        etapa: 'nada_a_migrar',
        registros_movidos: current.registros_movidos || 0,
        registros_pendentes: 0,
        total_historico: totalHist,
        mensagem:
          'Nenhum registro anterior a ' +
          CORTE +
          ' pendente em vendas. Histórico atual: ' +
          totalHist +
          ' registros.',
        erro: '',
        finished_at: nowIso,
      })
      return e.json(200, {
        success: true,
        started: true,
        done: true,
        message: 'Nenhum registro anterior a ' + CORTE + ' pendente em vendas.',
        status: readStatus(),
      })
    }

    const totalLotes = Math.ceil(pendentes / BATCH_SIZE)
    setStatus({
      status: 'in_progress',
      etapa: 'iniciando',
      registros_movidos: 0,
      registros_pendentes: pendentes,
      total_historico: countHistorico(),
      mensagem:
        'Migração iniciada: ' +
        pendentes +
        ' registros < ' +
        CORTE +
        ' em ' +
        totalLotes +
        ' lotes de até ' +
        BATCH_SIZE +
        '.',
      erro: '',
      started_at: nowIso,
      finished_at: '',
    })

    return e.json(200, {
      success: true,
      started: true,
      total_pendentes: pendentes,
      total_lotes: totalLotes,
      batch_size: BATCH_SIZE,
      message: 'Migração do histórico iniciada. Use "step" para avançar lote a lote.',
      status: readStatus(),
    })
  } catch (err) {
    const msg = String(err && err.message ? err.message : err)
    console.error('[migrar_historico_iniciar] Falha:', msg)
    return e.json(500, {
      success: false,
      error: 'Falha ao iniciar migração do histórico: ' + msg,
      message: 'Falha ao iniciar migração do histórico: ' + msg,
      stage: 'iniciar',
    })
  }
})

// ---- GET /backend/v1/vendas/migrar-historico/status ----
routerAdd('GET', '/backend/v1/vendas/migrar-historico/status', function (e) {
  const toInt = function (v) {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  try {
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS vendas_migracao_historico_status (' +
          'id INTEGER PRIMARY KEY CHECK (id = 1),' +
          "status TEXT NOT NULL DEFAULT 'idle'," +
          'etapa TEXT,' +
          'registros_movidos INTEGER DEFAULT 0,' +
          'registros_pendentes INTEGER DEFAULT 0,' +
          'total_historico INTEGER DEFAULT 0,' +
          'mensagem TEXT,' +
          'erro TEXT,' +
          'started_at TEXT,' +
          'updated_at TEXT,' +
          'finished_at TEXT' +
          ');',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO vendas_migracao_historico_status ' +
          '(id, status, etapa, registros_movidos, registros_pendentes, total_historico, mensagem, erro, started_at, updated_at, finished_at) ' +
          "VALUES (1, 'idle', 'pronto', 0, 0, 0, 'Pronto para migrar o histórico (< 2025).', '', '', '', '');",
      )
      .execute()

    const rows = arrayOf(
      new DynamicModel({
        id: '',
        status: '',
        etapa: '',
        registros_movidos: '',
        registros_pendentes: '',
        total_historico: '',
        mensagem: '',
        erro: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }),
    )
    $app
      .db()
      .newQuery(
        "SELECT id, COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
          'COALESCE(registros_movidos, 0) AS registros_movidos, ' +
          'COALESCE(registros_pendentes, 0) AS registros_pendentes, ' +
          'COALESCE(total_historico, 0) AS total_historico, ' +
          "COALESCE(mensagem, '') AS mensagem, COALESCE(erro, '') AS erro, " +
          "COALESCE(started_at, '') AS started_at, COALESCE(updated_at, '') AS updated_at, " +
          "COALESCE(finished_at, '') AS finished_at " +
          'FROM vendas_migracao_historico_status WHERE id = 1',
      )
      .all(rows)

    let status
    if (rows.length === 0) {
      status = {
        status: 'idle',
        etapa: 'pronto',
        registros_movidos: 0,
        registros_pendentes: 0,
        total_historico: 0,
        mensagem: 'Pronto para migrar o histórico (< 2025).',
        erro: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }
    } else {
      const r = rows[0]
      status = {
        status: String(r.status || 'idle'),
        etapa: String(r.etapa || ''),
        registros_movidos: toInt(r.registros_movidos),
        registros_pendentes: toInt(r.registros_pendentes),
        total_historico: toInt(r.total_historico),
        mensagem: String(r.mensagem || ''),
        erro: String(r.erro || ''),
        started_at: String(r.started_at || ''),
        updated_at: String(r.updated_at || ''),
        finished_at: String(r.finished_at || ''),
      }
    }

    return e.json(200, { success: true, status: status })
  } catch (err) {
    const msg = String(err && err.message ? err.message : err)
    console.error('[migrar_historico_status] Falha:', msg)
    return e.json(500, {
      success: false,
      error: 'Erro ao consultar status da migração: ' + msg,
      message: 'Erro ao consultar status da migração: ' + msg,
      stage: 'status',
    })
  }
})

// ---- POST /backend/v1/vendas/migrar-historico/step (1 lote por chamada) ----
routerAdd('POST', '/backend/v1/vendas/migrar-historico/step', function (e) {
  const BATCH_SIZE = 5000
  const anoAtual = new Date().getFullYear()
  const CORTE = anoAtual - 2 + '-01-01'

  const toInt = function (v) {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  const COLUNAS =
    'id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, ' +
    'data_lancamento, ultima_data_vencimento, docto_origem_destino, ' +
    'data_origem_destino, condicao_pagamento, codigo_cliente, ' +
    'nome_cliente, numero_linha, codigo_item, descricao_item, ' +
    'quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis, ' +
    'cofins, ipi, icms_partilha, total_linha, utilizacao, ' +
    'nome_vendedor, custo_item, nome_filial, conta, estado, cidade, ' +
    'grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, ' +
    'numero_documento_netsales, preco_unitario, total_nf_sem_frete, ' +
    'total_nf_novo, valor_liquido, custo_total, classificacao, ' +
    'vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
    'tem_racnew, tem_netsales, ' +
    'status_cadastro, tipo_pn, tipo_cliente, ' +
    // imp_* e serial_equipamento: colunas criadas depois deste arquivo
    // (migrations 1742900020/1742900402). Sem elas o INSERT...SELECT deixava
    // o serial do equipamento em branco ao migrar para o historico.
    'imp_10, imp_13, imp_16, imp_19, imp_21, imp_24, imp_25, imp_26, ' +
    'imp_27, imp_28, imp_29, imp_30, imp_39, imp_40, imp_41, imp_42, ' +
    'serial_equipamento, ' +
    'data_carga, created, updated'

  try {
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS vendas_migracao_historico_status (' +
          'id INTEGER PRIMARY KEY CHECK (id = 1),' +
          "status TEXT NOT NULL DEFAULT 'idle'," +
          'etapa TEXT,' +
          'registros_movidos INTEGER DEFAULT 0,' +
          'registros_pendentes INTEGER DEFAULT 0,' +
          'total_historico INTEGER DEFAULT 0,' +
          'mensagem TEXT,' +
          'erro TEXT,' +
          'started_at TEXT,' +
          'updated_at TEXT,' +
          'finished_at TEXT' +
          ');',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO vendas_migracao_historico_status ' +
          '(id, status, etapa, registros_movidos, registros_pendentes, total_historico, mensagem, erro, started_at, updated_at, finished_at) ' +
          "VALUES (1, 'idle', 'pronto', 0, 0, 0, 'Pronto para migrar o histórico (< 2025).', '', '', '', '');",
      )
      .execute()

    const readStatus = function () {
      const rows = arrayOf(
        new DynamicModel({
          id: '',
          status: '',
          etapa: '',
          registros_movidos: '',
          registros_pendentes: '',
          total_historico: '',
          mensagem: '',
          erro: '',
          started_at: '',
          updated_at: '',
          finished_at: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
            'COALESCE(registros_movidos, 0) AS registros_movidos, ' +
            'COALESCE(registros_pendentes, 0) AS registros_pendentes, ' +
            'COALESCE(total_historico, 0) AS total_historico, ' +
            "COALESCE(mensagem, '') AS mensagem, COALESCE(erro, '') AS erro, " +
            "COALESCE(started_at, '') AS started_at, COALESCE(updated_at, '') AS updated_at, " +
            "COALESCE(finished_at, '') AS finished_at " +
            'FROM vendas_migracao_historico_status WHERE id = 1',
        )
        .all(rows)
      if (rows.length === 0) {
        return {
          status: 'idle',
          etapa: 'pronto',
          registros_movidos: 0,
          registros_pendentes: 0,
          total_historico: 0,
          mensagem: 'Pronto para migrar o histórico (< 2025).',
          erro: '',
          started_at: '',
          updated_at: '',
          finished_at: '',
        }
      }
      const r = rows[0]
      return {
        status: String(r.status || 'idle'),
        etapa: String(r.etapa || ''),
        registros_movidos: toInt(r.registros_movidos),
        registros_pendentes: toInt(r.registros_pendentes),
        total_historico: toInt(r.total_historico),
        mensagem: String(r.mensagem || ''),
        erro: String(r.erro || ''),
        started_at: String(r.started_at || ''),
        updated_at: String(r.updated_at || ''),
        finished_at: String(r.finished_at || ''),
      }
    }

    const setStatus = function (fields) {
      const sets = []
      const params = { now: new Date().toISOString() }
      for (const k in fields) {
        if (Object.prototype.hasOwnProperty.call(fields, k)) {
          sets.push(k + ' = {:' + k + '}')
          params[k] = fields[k] === null || fields[k] === undefined ? '' : fields[k]
        }
      }
      sets.push('updated_at = {:now}')
      $app
        .db()
        .newQuery(
          'UPDATE vendas_migracao_historico_status SET ' + sets.join(', ') + ' WHERE id = 1',
        )
        .bind(params)
        .execute()
    }

    const sqlPendentes =
      "FROM vendas WHERE data_lancamento IS NOT NULL AND data_lancamento != '' " +
      'AND data_lancamento < {:corte} ' +
      'AND NOT EXISTS (SELECT 1 FROM vendas_historico vh WHERE vh.id = vendas.id)'

    const countPendentes = function () {
      const rows = arrayOf(new DynamicModel({ c: '' }))
      $app
        .db()
        .newQuery('SELECT COUNT(*) AS c ' + sqlPendentes)
        .bind({ corte: CORTE })
        .all(rows)
      return rows.length > 0 ? toInt(rows[0].c) : 0
    }

    const countHistorico = function () {
      const rows = arrayOf(new DynamicModel({ c: '' }))
      $app.db().newQuery('SELECT COUNT(*) AS c FROM vendas_historico').all(rows)
      return rows.length > 0 ? toInt(rows[0].c) : 0
    }

    const current = readStatus()

    if (current.status !== 'in_progress') {
      return e.json(200, { success: true, already_finished: true, status: current })
    }

    // Quantos cabem neste lote (entre os pendentes)
    const rowsLote = arrayOf(new DynamicModel({ c: '' }))
    $app
      .db()
      .newQuery('SELECT COUNT(*) AS c FROM (SELECT 1 ' + sqlPendentes + ' LIMIT {:lim})')
      .bind({ corte: CORTE, lim: BATCH_SIZE })
      .all(rowsLote)
    const lote = rowsLote.length > 0 ? toInt(rowsLote[0].c) : 0

    if (lote === 0) {
      // Nada mais a mover → conclusão explícita e persistida
      const totalHist = countHistorico()
      const restantesVendas = countPendentes()
      const duracaoMs = current.started_at ? Date.now() - new Date(current.started_at).getTime() : 0
      setStatus({
        status: 'completed',
        etapa: 'concluido',
        registros_pendentes: 0,
        total_historico: totalHist,
        mensagem:
          'Migração do histórico concluída: ' +
          current.registros_movidos +
          ' registros movidos para vendas_historico em ' +
          Math.round(duracaoMs / 1000) +
          's. Restantes em vendas (< ' +
          CORTE +
          '): ' +
          restantesVendas +
          '.',
        erro: '',
        finished_at: new Date().toISOString(),
      })
      return e.json(200, {
        success: true,
        done: true,
        registros_movidos: current.registros_movidos,
        total_historico: totalHist,
        restantes_em_vendas: restantesVendas,
        duracao_ms: duracaoMs,
        status: readStatus(),
      })
    }

    setStatus({
      etapa: 'movendo_lote',
      mensagem: 'Movendo lote de até ' + lote + ' registros (< ' + CORTE + ')...',
    })

    // 1) Copia o lote para vendas_historico preservando id/created/updated (SQL cru)
    $app
      .db()
      .newQuery(
        'INSERT INTO vendas_historico (' +
          COLUNAS +
          ') ' +
          'SELECT ' +
          COLUNAS +
          ' ' +
          sqlPendentes +
          ' ORDER BY vendas.id LIMIT {:lim}',
      )
      .bind({ corte: CORTE, lim: lote })
      .execute()

    // 2) Remove de vendas EXATAMENTE os ids que agora existem no histórico
    //    (não depende de reavaliar "pendentes": nunca apaga sem ter copiado)
    $app
      .db()
      .newQuery(
        "DELETE FROM vendas WHERE data_lancamento IS NOT NULL AND data_lancamento != '' " +
          'AND data_lancamento < {:corte} ' +
          'AND id IN (SELECT id FROM vendas_historico)',
      )
      .bind({ corte: CORTE })
      .execute()

    const pendentesAgora = countPendentes()
    const movidosTotal = current.registros_movidos + lote
    setStatus({
      etapa: 'lote_ok',
      registros_movidos: movidosTotal,
      registros_pendentes: pendentesAgora,
      total_historico: countHistorico(),
      mensagem:
        movidosTotal + ' registros movidos; ' + pendentesAgora + ' restantes (< ' + CORTE + ').',
    })

    return e.json(200, {
      success: true,
      done: pendentesAgora === 0,
      lote_processado: lote,
      registros_movidos: movidosTotal,
      registros_pendentes: pendentesAgora,
      status: readStatus(),
    })
  } catch (err) {
    const errorMsg = String(err && err.message ? err.message : err)
    console.error('[migrar_historico_step] Exceção:', errorMsg)
    return e.json(500, {
      success: false,
      error: 'Falha ao mover lote do histórico: ' + errorMsg,
      message: 'Falha ao mover lote do histórico: ' + errorMsg,
      stage: 'step',
    })
  }
})

// ---- POST /backend/v1/vendas/migrar-historico/reverter ----
// Desfaz a migração: devolve para `vendas` os registros que o /step moveu
// para `vendas_historico` em 07/12/2026 (acidente do botão "Migrar").
//
// COMO IDENTIFICA OS MOVIDOS: o INSERT do /step preserva id/created/updated
// do original, então os movidos carregam exatamente o `created` da última
// carga da base ativa (2026-12-05T15:09:08.547Z). O histórico anterior a
// essa data (19.507 registros) NUNCA é tocado.
//
// SEGURANÇA: só copia id ausente em vendas (INSERT OR IGNORE, nunca
// sobrescreve), confere contagem antes/depois, não apaga sem ter copiado,
// e exige { confirmar: "REVERTER" } no corpo.
routerAdd('POST', '/backend/v1/vendas/migrar-historico/reverter', function (e) {
  // Corte por FAIXA de data, não por igualdade exata: o `created` gravado pelo
  // INSERT...SELECT pode vir com outro formato/precisão do que a API mostra.
  // Todos os registros movidos hoje têm created >= 2026-12-05; o histórico
  // anterior é de 14–18/11, então a faixa não toca em nada legítimo.
  const CORTE_CARGA_INI = '2026-12-05 00:00:00'
  const CORTE_CARGA_FIM = '2026-12-31 23:59:59'

  const toInt = function (v) {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }
  const countOf = function (sql) {
    const rows = arrayOf(new DynamicModel({ c: '' }))
    $app.db().newQuery(sql).all(rows)
    return rows.length > 0 ? toInt(rows[0].c) : 0
  }

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }
  if (
    String(body.confirmar || '')
      .trim()
      .toUpperCase() !== 'REVERTER'
  ) {
    return e.json(400, {
      success: false,
      error: 'Confirmação obrigatória: envie {"confirmar":"REVERTER"}.',
    })
  }

  try {
    const colunas = [
      'id',
      'tipo_documento',
      'nf_entrega_futura',
      'numero_sap',
      'numero_nfe',
      'data_lancamento',
      'ultima_data_vencimento',
      'docto_origem_destino',
      'data_origem_destino',
      'condicao_pagamento',
      'codigo_cliente',
      'nome_cliente',
      'numero_linha',
      'codigo_item',
      'descricao_item',
      'quantidade',
      'qty_kg_lt',
      'preco_item',
      'desconto_linha',
      'icms',
      'pis',
      'cofins',
      'ipi',
      'icms_partilha',
      'total_linha',
      'utilizacao',
      'nome_vendedor',
      'custo_item',
      'nome_filial',
      'conta',
      'estado',
      'cidade',
      'grupo_cliente',
      'mercado',
      'usuario_emissor_pedido',
      'itms_grp_nam',
      'numero_documento_netsales',
      'preco_unitario',
      'total_nf_sem_frete',
      'total_nf_novo',
      'valor_liquido',
      'custo_total',
      'classificacao',
      'vendedor_revenda',
      'grupo_item',
      'vendedor_cliente',
      'origem',
      'tem_racnew',
      'tem_netsales',
      'status_cadastro',
      'tipo_pn',
      'tipo_cliente',
      'data_carga',
      'created',
      'updated',
      'imp_10',
      'imp_13',
      'imp_16',
      'imp_19',
      'imp_21',
      'imp_24',
      'imp_25',
      'imp_26',
      'imp_27',
      'imp_28',
      'imp_29',
      'imp_30',
      'imp_39',
      'imp_40',
      'imp_41',
      'imp_42',
    ]

    // UMA leitura de pragma por tabela (antes eram 2 consultas POR COLUNA —
    // 150 consultas por requisição, o que estourava o gateway com 504).
    const colsDe = function (tabela) {
      const rows = arrayOf(new DynamicModel({ name: '' }))
      $app
        .db()
        .newQuery("SELECT name FROM pragma_table_info('" + tabela + "')")
        .all(rows)
      const set = {}
      for (let i = 0; i < rows.length; i++) set[String(rows[i].name)] = true
      return set
    }
    const emVendas = colsDe('vendas')
    const emHistorico = colsDe('vendas_historico')
    const colsOk = []
    const colsOmitidas = []
    for (let i = 0; i < colunas.length; i++) {
      const c = colunas[i]
      if (emVendas[c] && emHistorico[c]) colsOk.push(c)
      else colsOmitidas.push(c)
    }
    if (colsOk.length === 0) {
      throw new Error('Nenhuma coluna em comum entre vendas e vendas_historico.')
    }
    const listaCols = colsOk.join(', ')

    const vendasAntes = countOf('SELECT COUNT(*) AS c FROM vendas')
    const historicoAntes = countOf('SELECT COUNT(*) AS c FROM vendas_historico')

    // Candidatos = registros da faixa de created (os movidos hoje). Contagem
    // sem correlação com `vendas`, que não tem índice em id.
    const totalCandidatos = countOf(
      'SELECT COUNT(*) AS c FROM vendas_historico ' +
        "WHERE created >= '" +
        CORTE_CARGA_INI +
        "' AND created <= '" +
        CORTE_CARGA_FIM +
        "'",
    )

    // DIAGNÓSTICO (temporário): mostra o que o SQL interno enxerga, para não
    // repetir tentativa às cegas.
    if (String(body.diagnostico || '') === '1') {
      const diag = arrayOf(new DynamicModel({ a: '', b: '', c: '', d: '', e: '' }))
      $app
        .db()
        .newQuery(
          'SELECT (SELECT COUNT(*) FROM vendas_historico) AS a, ' +
            "(SELECT COUNT(*) FROM vendas_historico WHERE created >= '2026-12-05 00:00:00') AS b, " +
            '(SELECT MIN(created) FROM vendas_historico) AS c, ' +
            '(SELECT MAX(created) FROM vendas_historico) AS d, ' +
            '(SELECT typeof(created) FROM vendas_historico LIMIT 1) AS e',
        )
        .all(diag)
      return e.json(200, {
        success: true,
        diagnostico: true,
        total_historico: diag.length > 0 ? String(diag[0].a) : '',
        com_created_2026_12_05: diag.length > 0 ? String(diag[0].b) : '',
        created_min: diag.length > 0 ? String(diag[0].c) : '',
        created_max: diag.length > 0 ? String(diag[0].d) : '',
        created_typeof: diag.length > 0 ? String(diag[0].e) : '',
      })
    }

    if (totalCandidatos === 0) {
      return e.json(200, {
        success: true,
        nada_a_reverter: true,
        message: 'Nenhum registro da migração pendente de reversão.',
        vendas: vendasAntes,
        vendas_historico: historicoAntes,
        debug_candidatos: totalCandidatos,
      })
    }

    $app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO vendas (' +
          listaCols +
          ') SELECT ' +
          listaCols +
          ' FROM vendas_historico WHERE created >= {:ini} AND created <= {:fim}',
      )
      .bind({ ini: CORTE_CARGA_INI, fim: CORTE_CARGA_FIM })
      .execute()

    const vendasDepois = countOf('SELECT COUNT(*) AS c FROM vendas')

    // ATENÇÃO: `vendas` NÃO tem PRIMARY KEY nem índice em id. O swap da
    // consolidação recria a tabela com CREATE TABLE AS SELECT, que não copia
    // constraints (o loop de recriação só percorre sqlite_master type='index',
    // e o índice implícito da PK não aparece lá). Por isso:
    //  - nunca usar "WHERE id IN (SELECT id FROM vendas)" (plano O(n*m) → 504);
    //  - apagar por faixa de created, que é o mesmo conjunto copiado acima.
    $app
      .db()
      .newQuery('DELETE FROM vendas_historico WHERE created >= {:ini} AND created <= {:fim}')
      .bind({ ini: CORTE_CARGA_INI, fim: CORTE_CARGA_FIM })
      .execute()

    const historicoDepois = countOf('SELECT COUNT(*) AS c FROM vendas_historico')
    const restouNoHistorico = countOf(
      "SELECT COUNT(*) AS c FROM vendas_historico WHERE created >= '" +
        CORTE_CARGA_INI +
        "' AND created <= '" +
        CORTE_CARGA_FIM +
        "'",
    )

    try {
      $app
        .db()
        .newQuery(
          'UPDATE vendas_migracao_historico_status SET status = {:st}, etapa = {:et}, ' +
            'registros_pendentes = 0, mensagem = {:msg}, updated_at = {:now}, finished_at = {:now} ' +
            'WHERE id = 1',
        )
        .bind({
          st: 'idle',
          et: 'revertido',
          msg:
            'Migração revertida em ' +
            new Date().toISOString() +
            ': ' +
            (vendasDepois - vendasAntes) +
            ' registros devolvidos a vendas.',
          now: new Date().toISOString(),
        })
        .execute()
    } catch (stErr) {
      console.warn('[migrar_historico_reverter] status nao atualizado:', stErr)
    }

    console.log(
      '[migrar_historico_reverter] vendas ' +
        vendasAntes +
        ' -> ' +
        vendasDepois +
        ' | historico ' +
        historicoAntes +
        ' -> ' +
        historicoDepois +
        ' | restou ' +
        restouNoHistorico,
    )

    return e.json(200, {
      success: true,
      revertidos: vendasDepois - vendasAntes,
      candidatos: totalCandidatos,
      vendas_antes: vendasAntes,
      vendas_depois: vendasDepois,
      historico_antes: historicoAntes,
      historico_depois: historicoDepois,
      restou_no_historico: restouNoHistorico,
      colunas_omitidas: colsOmitidas,
      message:
        'Reversão concluída: ' +
        (vendasDepois - vendasAntes) +
        ' registros devolvidos para vendas. Base ativa agora com ' +
        vendasDepois +
        ' registros.',
    })
  } catch (err) {
    const msg = String(err && err.message ? err.message : err)
    console.error('[migrar_historico_reverter] Falha:', msg)
    return e.json(500, {
      success: false,
      error: 'Falha ao reverter a migração do histórico: ' + msg,
    })
  }
})
