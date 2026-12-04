var __consolidarHandler = (e) => {
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      throw new ApiError(401, 'Autenticação obrigatória.')
    }
    return null
  }

  const requireRoleRoute = (e, role) => {
    const authErr = requireAuthRoute(e)
    if (authErr) return authErr
    const userRole = String(e.auth.get('role') || '')
    if (role === 'admin') {
      if (userRole !== 'admin' && userRole !== 'servico') {
        throw new ApiError(403, 'Somente administradores podem executar esta operação.')
      }
    } else if (role === 'servico') {
      if (userRole !== 'servico' && userRole !== 'admin') {
        throw new ApiError(403, 'Perfil insuficiente para esta operação.')
      }
    }
    return null
  }

  const getClientIp = (e) => {
    try {
      const h = e.request.header
      const fwd = h.get('X-Forwarded-For')
      if (fwd) {
        const parts = String(fwd).split(',')
        const first = String(parts[0] || '').trim()
        if (first) return first
      }
      const real = h.get('X-Real-IP')
      if (real) return String(real).trim()
      return String(e.request.remoteAddr() || '').trim()
    } catch (_) {
      return ''
    }
  }

  const getUserAgent = (e) => {
    try {
      return String(e.request.header.get('User-Agent') || '')
        .trim()
        .slice(0, 300)
    } catch (_) {
      return ''
    }
  }

  const auditComOrigem = (app, action, authRecord, details, evt) => {
    try {
      const logsCol = app.findCollectionByNameOrId('audit_logs')
      const record = new Record(logsCol)
      record.set('action', action)
      if (authRecord) {
        try {
          record.set('user_id', authRecord.get('id'))
          record.set('user_email', authRecord.get('email') || '')
          record.set('user_name', authRecord.get('name') || '')
        } catch (_) {}
      }
      record.set('details', details || '')
      try {
        record.set('ip', getClientIp(evt))
      } catch (_) {}
      try {
        record.set('user_agent', getUserAgent(evt))
      } catch (_) {}
      app.save(record)
      return true
    } catch (errAudit) {
      console.warn('[consolidar_vendas] auditoria falhou:', errAudit)
      return false
    }
  }

  const consolidarGuard = (e, modo) => {
    if (modo === 'admin') requireRoleRoute(e, 'admin')
    else requireAuthRoute(e)
    try {
      auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
    } catch (_) {}
    return null
  }

  const consolidarLockRelease = (statusFinal) => {
    $app
      .db()
      .newQuery(
        'UPDATE vendas_consolidacao_status SET status = {:st}, updated_at = {:now} ' +
          "WHERE id = 1 AND status = 'in_progress'",
      )
      .bind({ st: statusFinal || 'completed', now: new Date().toISOString() })
      .execute()
  }

  const deleteEmBlocos = (tabela) => {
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
  }

  consolidarGuard(e, 'admin')

  const BATCH_SIZE = 2000

  const toInt = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  const ensureTables = () => {
    $app
      .db()
      .newQuery(
        `
      CREATE TABLE IF NOT EXISTS vendas_consolidacao_status (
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
      );
    `,
      )
      .execute()

    $app
      .db()
      .newQuery(
        `
      INSERT OR IGNORE INTO vendas_consolidacao_status (
        id, status, etapa, lote_atual, total_lotes, registros_processados, total_registros, mensagem, erro, data_carga, started_at, updated_at, finished_at
      ) VALUES (
        1, 'idle', 'pronto', 0, 0, 0, 0, 'Pronto para consolidar', '', '', '', '', ''
      );
    `,
      )
      .execute()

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
          'CREATE INDEX IF NOT EXISTS idx_tipos_cliente_codigo_pn_join ON tipos_cliente (codigo_pn);',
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
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_vh_routing_keys ON vendas_historico (numero_sap, numero_nfe, codigo_item, codigo_cliente);',
        )
        .execute()
    } catch (_) {}
    try {
      $app.db().newQuery('CREATE INDEX IF NOT EXISTS idx_netsales_id ON netsales (id);').execute()
    } catch (_) {}

    $app
      .db()
      .newQuery(
        `
      CREATE TABLE IF NOT EXISTS vendas_staging (
        id TEXT PRIMARY KEY,
        tipo_documento TEXT,
        nf_entrega_futura TEXT,
        numero_sap TEXT,
        numero_nfe TEXT,
        data_lancamento TEXT,
        ultima_data_vencimento TEXT,
        docto_origem_destino TEXT,
        data_origem_destino TEXT,
        condicao_pagamento TEXT,
        codigo_cliente TEXT,
        nome_cliente TEXT,
        numero_linha REAL,
        codigo_item TEXT,
        descricao_item TEXT,
        quantidade REAL,
        qty_kg_lt REAL,
        preco_item REAL,
        desconto_linha REAL,
        icms REAL,
        pis REAL,
        cofins REAL,
        ipi REAL,
        icms_partilha REAL,
        total_linha REAL,
        utilizacao TEXT,
        nome_vendedor TEXT,
        custo_item REAL,
        nome_filial TEXT,
        conta TEXT,
        estado TEXT,
        cidade TEXT,
        grupo_cliente TEXT,
        mercado TEXT,
        usuario_emissor_pedido TEXT,
        itms_grp_nam TEXT,
        numero_documento_netsales TEXT,
        serial_equipamento TEXT,
        preco_unitario REAL,
        total_nf_sem_frete REAL,
        total_nf_novo REAL,
        valor_liquido REAL,
        custo_total REAL,
        classificacao TEXT,
        vendedor_revenda TEXT,
        grupo_item TEXT,
        vendedor_cliente TEXT,
        origem TEXT,
        tem_netsales INTEGER,
        status_cadastro TEXT,
        tipo_pn TEXT,
        tipo_cliente TEXT,
        data_carga TEXT,
        created TEXT,
        updated TEXT
      );
    `,
      )
      .execute()
  }

  const getStatus = () => {
    ensureTables()
    const rows = arrayOf(
      new DynamicModel({
        id: '',
        status: '',
        etapa: '',
        lote_atual: '',
        total_lotes: '',
        registros_processados: '',
        total_registros: '',
        mensagem: '',
        erro: '',
        data_carga: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }),
    )
    $app
      .db()
      .newQuery(
        `SELECT
          id,
          COALESCE(status, '') AS status,
          COALESCE(etapa, '') AS etapa,
          COALESCE(lote_atual, 0) AS lote_atual,
          COALESCE(total_lotes, 0) AS total_lotes,
          COALESCE(registros_processados, 0) AS registros_processados,
          COALESCE(total_registros, 0) AS total_registros,
          COALESCE(mensagem, '') AS mensagem,
          COALESCE(erro, '') AS erro,
          COALESCE(data_carga, '') AS data_carga,
          COALESCE(started_at, '') AS started_at,
          COALESCE(updated_at, '') AS updated_at,
          COALESCE(finished_at, '') AS finished_at
        FROM vendas_consolidacao_status WHERE id = 1`,
      )
      .all(rows)
    if (rows.length === 0) {
      return {
        status: 'idle',
        etapa: 'pronto',
        lote_atual: 0,
        total_lotes: 0,
        registros_processados: 0,
        total_registros: 0,
        mensagem: 'Pronto para consolidar',
        erro: '',
        data_carga: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }
    }
    const r = rows[0]
    return {
      status: String(r.status || 'idle'),
      etapa: String(r.etapa || ''),
      lote_atual: toInt(r.lote_atual),
      total_lotes: toInt(r.total_lotes),
      registros_processados: toInt(r.registros_processados),
      total_registros: toInt(r.total_registros),
      mensagem: String(r.mensagem || ''),
      erro: String(r.erro || ''),
      data_carga: String(r.data_carga || ''),
      started_at: String(r.started_at || ''),
      updated_at: String(r.updated_at || ''),
      finished_at: String(r.finished_at || ''),
    }
  }

  const setStatus = (fields) => {
    ensureTables()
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
      .newQuery('UPDATE vendas_consolidacao_status SET ' + sets.join(', ') + ' WHERE id = 1')
      .bind(params)
      .execute()
  }

  const nowIso = new Date().toISOString()
  ensureTables()

  try {
    const statusRecord = getStatus()

    const STALE_MS = 10 * 60 * 1000
    const ultimoToque =
      Date.parse(String(statusRecord.updated_at || statusRecord.started_at || '')) || 0
    const lockAbandonado =
      statusRecord.status === 'in_progress' && Date.now() - ultimoToque > STALE_MS
    if (lockAbandonado) {
      console.warn(
        '[consolidar_iniciar] lock abandonado ha ' +
          Math.round((Date.now() - ultimoToque) / 1000) +
          's (ultimo lote ' +
          statusRecord.lote_atual +
          '/' +
          statusRecord.total_lotes +
          ') - assumindo novo inicio',
      )
    }

    if (statusRecord.status === 'in_progress' && !lockAbandonado) {
      return e.json(409, {
        success: false,
        started: false,
        already_running: true,
        error: 'Outra consolidação está em andamento.',
        message:
          'Outra consolidação está em andamento. Aguarde a conclusão (ou um erro) para iniciar novamente.',
        status: statusRecord,
      })
    }

    const toIntLocal = (v) => {
      if (v === undefined || v === null || v === '') return 0
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    const lock = { ok: false }
    $app
      .db()
      .newQuery(
        "UPDATE vendas_consolidacao_status SET status = 'in_progress', etapa = 'iniciando', updated_at = {:now} " +
          "WHERE id = 1 AND (COALESCE(status, '') <> 'in_progress' OR COALESCE(updated_at, '') < {:staleCut})",
      )
      .bind({
        now: nowIso,
        staleCut: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      })
      .execute()
    const lockVerify = arrayOf(new DynamicModel({ status: '', etapa: '', updated_at: '' }))
    $app
      .db()
      .newQuery(
        "SELECT COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
          "COALESCE(updated_at, '') AS updated_at FROM vendas_consolidacao_status WHERE id = 1",
      )
      .all(lockVerify)
    lock.ok =
      lockVerify.length > 0 &&
      String(lockVerify[0].status || '') === 'in_progress' &&
      String(lockVerify[0].updated_at || '') === String(nowIso)

    if (!lock.ok) {
      return e.json(409, {
        success: false,
        started: false,
        already_running: true,
        error: 'Outra consolidação venceu a corrida pelo lock.',
        message: 'Outra consolidação venceu a corrida pelo lock. Aguarde.',
        status: getStatus(),
      })
    }

    deleteEmBlocos('vendas_staging')

    const totalNetsalesRows = arrayOf(new DynamicModel({ total: '' }))
    $app
      .db()
      .newQuery(
        "SELECT COUNT(*) AS total FROM netsales WHERE UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS'",
      )
      .all(totalNetsalesRows)

    const totalRegistrosNetsales =
      totalNetsalesRows.length > 0 ? toInt(totalNetsalesRows[0].total) : 0

    if (totalRegistrosNetsales === 0) {
      consolidarLockRelease('completed')
      setStatus({
        status: 'completed',
        etapa: 'sem_registros',
        lote_atual: 0,
        total_lotes: 0,
        registros_processados: 0,
        total_registros: 0,
        mensagem: 'Nenhum registro encontrado em NetSales_v4 (netsales).',
        data_carga: nowIso,
        finished_at: nowIso,
      })

      return e.json(200, {
        success: true,
        started: true,
        total_consolidado: 0,
        data_carga: nowIso,
        message: 'Nenhum registro encontrado na base NetSales_v4 (netsales) para consolidar.',
        status: getStatus(),
      })
    }

    const totalBatches = Math.ceil(totalRegistrosNetsales / BATCH_SIZE)

    setStatus({
      status: 'in_progress',
      etapa: 'iniciando',
      lote_atual: 0,
      total_lotes: totalBatches,
      registros_processados: 0,
      total_registros: totalRegistrosNetsales,
      mensagem:
        'Iniciando consolidação em ' +
        totalBatches +
        ' lotes de até ' +
        BATCH_SIZE +
        ' registros...',
      erro: '',
      data_carga: nowIso,
      started_at: nowIso,
      finished_at: '',
    })

    return e.json(200, {
      success: true,
      started: true,
      total_batches: totalBatches,
      batch_size: BATCH_SIZE,
      total_registros: totalRegistrosNetsales,
      data_carga: nowIso,
      status: getStatus(),
      message: 'Consolidação iniciada com sucesso. Acompanhando progresso...',
    })
  } catch (err) {
    const errorMsg = String(err && err.message ? err.message : err)
    console.error('[consolidar_iniciar] Falha ao iniciar:', errorMsg)
    try {
      consolidarLockRelease('error')
    } catch (_) {}
    return e.json(500, {
      success: false,
      error: errorMsg,
      status: getStatus(),
    })
  }
}

var __consolidarStatusHandler = (e) => {
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      throw new ApiError(401, 'Autenticação obrigatória.')
    }
    return null
  }
  requireAuthRoute(e)

  const toInt = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  try {
    const rows = arrayOf(
      new DynamicModel({
        status: '',
        etapa: '',
        lote_atual: '',
        total_lotes: '',
        registros_processados: '',
        total_registros: '',
        mensagem: '',
        erro: '',
        data_carga: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }),
    )
    $app
      .db()
      .newQuery(
        `SELECT
          COALESCE(status, '') AS status,
          COALESCE(etapa, '') AS etapa,
          COALESCE(lote_atual, 0) AS lote_atual,
          COALESCE(total_lotes, 0) AS total_lotes,
          COALESCE(registros_processados, 0) AS registros_processados,
          COALESCE(total_registros, 0) AS total_registros,
          COALESCE(mensagem, '') AS mensagem,
          COALESCE(erro, '') AS erro,
          COALESCE(data_carga, '') AS data_carga,
          COALESCE(started_at, '') AS started_at,
          COALESCE(updated_at, '') AS updated_at,
          COALESCE(finished_at, '') AS finished_at
        FROM vendas_consolidacao_status WHERE id = 1`,
      )
      .all(rows)

    if (rows.length === 0) {
      return e.json(200, {
        success: true,
        status: { status: 'idle', etapa: 'pronto', lote_atual: 0, total_lotes: 0 },
      })
    }
    const r = rows[0]
    return e.json(200, {
      success: true,
      status: {
        status: String(r.status || 'idle'),
        etapa: String(r.etapa || ''),
        lote_atual: toInt(r.lote_atual),
        total_lotes: toInt(r.total_lotes),
        registros_processados: toInt(r.registros_processados),
        total_registros: toInt(r.total_registros),
        mensagem: String(r.mensagem || ''),
        erro: String(r.erro || ''),
        data_carga: String(r.data_carga || ''),
        started_at: String(r.started_at || ''),
        updated_at: String(r.updated_at || ''),
        finished_at: String(r.finished_at || ''),
      },
    })
  } catch (err) {
    return e.json(500, {
      success: false,
      error: String(err && err.message ? err.message : err),
    })
  }
}

var __consolidarStepHandler = (e) => {
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      throw new ApiError(401, 'Autenticação obrigatória.')
    }
    return null
  }

  const requireRoleRoute = (e, role) => {
    const authErr = requireAuthRoute(e)
    if (authErr) return authErr
    const userRole = String(e.auth.get('role') || '')
    if (role === 'admin') {
      if (userRole !== 'admin' && userRole !== 'servico') {
        throw new ApiError(403, 'Somente administradores podem executar esta operação.')
      }
    } else if (role === 'servico') {
      if (userRole !== 'servico' && userRole !== 'admin') {
        throw new ApiError(403, 'Perfil insuficiente para esta operação.')
      }
    }
    return null
  }

  const getClientIp = (e) => {
    try {
      const h = e.request.header
      const fwd = h.get('X-Forwarded-For')
      if (fwd) {
        const parts = String(fwd).split(',')
        const first = String(parts[0] || '').trim()
        if (first) return first
      }
      const real = h.get('X-Real-IP')
      if (real) return String(real).trim()
      return String(e.request.remoteAddr() || '').trim()
    } catch (_) {
      return ''
    }
  }

  const getUserAgent = (e) => {
    try {
      return String(e.request.header.get('User-Agent') || '')
        .trim()
        .slice(0, 300)
    } catch (_) {
      return ''
    }
  }

  const auditComOrigem = (app, action, authRecord, details, evt) => {
    try {
      const logsCol = app.findCollectionByNameOrId('audit_logs')
      const record = new Record(logsCol)
      record.set('action', action)
      if (authRecord) {
        try {
          record.set('user_id', authRecord.get('id'))
          record.set('user_email', authRecord.get('email') || '')
          record.set('user_name', authRecord.get('name') || '')
        } catch (_) {}
      }
      record.set('details', details || '')
      try {
        record.set('ip', getClientIp(evt))
      } catch (_) {}
      try {
        record.set('user_agent', getUserAgent(evt))
      } catch (_) {}
      app.save(record)
      return true
    } catch (errAudit) {
      console.warn('[consolidar_vendas] auditoria falhou:', errAudit)
      return false
    }
  }

  const consolidarGuard = (e, modo) => {
    if (modo === 'admin') requireRoleRoute(e, 'admin')
    else requireAuthRoute(e)
    try {
      auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
    } catch (_) {}
    return null
  }

  const consolidarLockRelease = (statusFinal) => {
    $app
      .db()
      .newQuery(
        'UPDATE vendas_consolidacao_status SET status = {:st}, updated_at = {:now} ' +
          "WHERE id = 1 AND status = 'in_progress'",
      )
      .bind({ st: statusFinal || 'completed', now: new Date().toISOString() })
      .execute()
  }

  const deleteEmBlocos = (tabela) => {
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
  }

  consolidarGuard(e, 'admin')

  const BATCH_SIZE = 2000
  const stepStartMs = Date.now()
  const STEP_MAX_WINDOW_MS = 1500

  const ANO_INICIAL_FIXO = 2019
  const JANELA_ANOS = 7
  const getJanelaDinamica = () => {
    const anoFim = new Date().getFullYear()
    const anoInicio = Math.min(ANO_INICIAL_FIXO, anoFim - JANELA_ANOS + 1)
    return {
      anoInicio,
      anoFim,
      inicioISO: `${anoInicio}-01-01`,
      fimISO: `${anoFim}-12-31`,
    }
  }

  const isForaDaJanela = (dataLancamento) => {
    if (!dataLancamento || typeof dataLancamento !== 'string') return false
    const d = dataLancamento.trim().slice(0, 10)
    if (d.length < 10) return false
    const { inicioISO } = getJanelaDinamica()
    return d < inicioISO
  }

  const toInt = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  const toNum = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseFloat(v)
    return isNaN(n) ? 0 : n
  }

  const setStatus = (fields) => {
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
      .newQuery('UPDATE vendas_consolidacao_status SET ' + sets.join(', ') + ' WHERE id = 1')
      .bind(params)
      .execute()
  }

  const getStatus = () => {
    const rows = arrayOf(
      new DynamicModel({
        status: '',
        etapa: '',
        lote_atual: '',
        total_lotes: '',
        registros_processados: '',
        total_registros: '',
        mensagem: '',
        erro: '',
        data_carga: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }),
    )
    $app
      .db()
      .newQuery(
        `SELECT
          COALESCE(status, '') AS status,
          COALESCE(etapa, '') AS etapa,
          COALESCE(lote_atual, 0) AS lote_atual,
          COALESCE(total_lotes, 0) AS total_lotes,
          COALESCE(registros_processados, 0) AS registros_processados,
          COALESCE(total_registros, 0) AS total_registros,
          COALESCE(mensagem, '') AS mensagem,
          COALESCE(erro, '') AS erro,
          COALESCE(data_carga, '') AS data_carga,
          COALESCE(started_at, '') AS started_at,
          COALESCE(updated_at, '') AS updated_at,
          COALESCE(finished_at, '') AS finished_at
        FROM vendas_consolidacao_status WHERE id = 1`,
      )
      .all(rows)
    if (rows.length === 0) {
      return {
        status: 'idle',
        etapa: 'pronto',
        lote_atual: 0,
        total_lotes: 0,
        registros_processados: 0,
        total_registros: 0,
        mensagem: '',
        erro: '',
        data_carga: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }
    }
    const r = rows[0]
    return {
      status: String(r.status || 'idle'),
      etapa: String(r.etapa || ''),
      lote_atual: toInt(r.lote_atual),
      total_lotes: toInt(r.total_lotes),
      registros_processados: toInt(r.registros_processados),
      total_registros: toInt(r.total_registros),
      mensagem: String(r.mensagem || ''),
      erro: String(r.erro || ''),
      data_carga: String(r.data_carga || ''),
      started_at: String(r.started_at || ''),
      updated_at: String(r.updated_at || ''),
      finished_at: String(r.finished_at || ''),
    }
  }

  try {
    const current = getStatus()

    if (current.status !== 'in_progress') {
      return e.json(200, {
        success: true,
        already_finished: true,
        status: current,
      })
    }

    const batchIdx = current.lote_atual
    const totalBatches = current.total_lotes
    const totalRegistros = current.total_registros
    const nowIso = current.data_carga || new Date().toISOString()

    if (batchIdx >= totalBatches) {
      const cntStaging = arrayOf(new DynamicModel({ c: '' }))
      $app.db().newQuery('SELECT COUNT(*) AS c FROM vendas_staging').all(cntStaging)
      const stagingCount = cntStaging.length > 0 ? toInt(cntStaging[0].c) : 0

      if (stagingCount === 0) {
        throw new Error(
          'Escrita bloqueada: vendas_staging esta vazia. Nada foi apagado da base vendas.',
        )
      }

      const SWAP_CHUNK_SIZE = 5000
      const SWAP_MAX_STEPS_PER_REQUEST = 2
      const STEP_MAX_WINDOW_MS_SWAP = 1500
      const swReqStart = Date.now()
      const totalSwapSteps = Math.max(1, Math.ceil(stagingCount / SWAP_CHUNK_SIZE))
      let swapStep = 0

      const meuToken = nowIso + '-' + String(Math.random()).slice(2, 10) + '-' + Date.now()
      const agoraIso = () => new Date().toISOString()
      let souDonoDoSwap = false
      let motivoBusy = ''
      try {
        $app
          .db()
          .newQuery(
            'INSERT OR IGNORE INTO consolidacao_swap_lock (id, token, taken_at) VALUES (1, {:tk}, {:now})',
          )
          .bind({ tk: meuToken, now: agoraIso() })
          .execute()
        const dono = arrayOf(new DynamicModel({ token: '', taken_at: '' }))
        $app
          .db()
          .newQuery(
            "SELECT COALESCE(token, '') AS token, COALESCE(taken_at, '') AS taken_at " +
              'FROM consolidacao_swap_lock WHERE id = 1',
          )
          .all(dono)
        const tokenLido = dono.length > 0 ? String(dono[0].token || '') : ''
        const takenLido = dono.length > 0 ? String(dono[0].taken_at || '') : ''
        const expirado = Date.now() - (Date.parse(takenLido) || 0) > 10 * 60 * 1000
        if (tokenLido === meuToken) {
          souDonoDoSwap = true
          $app
            .db()
            .newQuery(
              'UPDATE consolidacao_swap_lock SET taken_at = {:now} WHERE id = 1 AND token = {:tk}',
            )
            .bind({ tk: meuToken, now: agoraIso() })
            .execute()
        } else if (!tokenLido || expirado) {
          $app
            .db()
            .newQuery(
              'UPDATE consolidacao_swap_lock SET token = {:tk}, taken_at = {:now} ' +
                'WHERE id = 1 AND COALESCE(token, {:vazio}) = {:lido}',
            )
            .bind({ tk: meuToken, now: agoraIso(), vazio: '', lido: tokenLido })
            .execute()
          const conf = arrayOf(new DynamicModel({ token: '' }))
          $app
            .db()
            .newQuery(
              "SELECT COALESCE(token, '') AS token FROM consolidacao_swap_lock WHERE id = 1",
            )
            .all(conf)
          if (conf.length > 0 && String(conf[0].token || '') === meuToken) {
            souDonoDoSwap = true
            console.log(
              '[consolidar_step] swap: trava assumida (dono anterior: ' +
                (tokenLido || 'vazio') +
                ')',
            )
          } else {
            motivoBusy = 'outra execucao tomou a trava primeiro'
          }
        } else {
          motivoBusy = 'outra execucao esta no swap agora'
        }
      } catch (swapLockErr) {
        console.warn('[consolidar_step] swap lock indisponivel: ' + String(swapLockErr))
        souDonoDoSwap = true
      }

      if (!souDonoDoSwap) {
        console.log(
          '[consolidar_step] swap ocupado (' + motivoBusy + ') - devolvendo sem tocar em vendas',
        )
        return e.json(200, {
          success: true,
          done: false,
          swap_busy: true,
          message: 'Swap em andamento em outra execucao. Aguarde e chame /step novamente.',
          status: getStatus(),
        })
      }

      const liberaTravaSwap = () => {
        try {
          $app
            .db()
            .newQuery('DELETE FROM consolidacao_swap_lock WHERE id = 1 AND token = {:tk}')
            .bind({ tk: meuToken })
            .execute()
        } catch (liberaErr) {
          console.warn('[consolidar_step] swap lock release: ' + String(liberaErr))
        }
      }

      try {
        const fresh = getStatus()
        const etapaFresh = String(fresh.etapa || '')
        swapStep = etapaFresh.indexOf('swap_bloco_') === 0 ? toInt(etapaFresh.split('_')[2]) : 0

        const jaNoSwap = swapStep > 0

        if (swapStep === 0 && !jaNoSwap) {
          setStatus({
            etapa: 'swap_iniciando',
            mensagem: 'Iniciando troca segura da base de vendas...',
          })
          const t0SwapRename = Date.now()
          let linhasTrocadas = 0
          // Colunas de `vendas_staging` na ordem do CREATE TABLE. Nomear as
          // colunas no INSERT e no SELECT é obrigatório: `vendas` tem
          // `tem_racnew` e `serial_equipamento` em posições diferentes.
          const COLS_SQL =
            'id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, ' +
            'data_lancamento, ultima_data_vencimento, docto_origem_destino, ' +
            'data_origem_destino, condicao_pagamento, codigo_cliente, ' +
            'nome_cliente, numero_linha, codigo_item, descricao_item, ' +
            'quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis, ' +
            'cofins, ipi, icms_partilha, total_linha, utilizacao, ' +
            'nome_vendedor, custo_item, nome_filial, conta, estado, cidade, ' +
            'grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, ' +
            'numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete, ' +
            'total_nf_novo, valor_liquido, custo_total, classificacao, ' +
            'vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
            'tem_netsales, status_cadastro, tipo_pn, tipo_cliente, data_carga, created, updated'
          $app.runInTransaction((txApp) => {
            const db = txApp.db()
            const rac = arrayOf(new DynamicModel({ c: '' }))
            db.newQuery(
              "SELECT COUNT(*) AS c FROM pragma_table_info('vendas') WHERE name = 'tem_racnew'",
            ).all(rac)
            const temRac = rac.length > 0 && toInt(rac[0].c) > 0

            db.newQuery('DROP TABLE IF EXISTS vendas_swap_new').execute()
            db.newQuery('CREATE TABLE vendas_swap_new AS SELECT * FROM vendas LIMIT 0').execute()

            db.newQuery(
              'INSERT INTO vendas_swap_new (' +
                COLS_SQL +
                (temRac ? ', tem_racnew' : '') +
                ') SELECT ' +
                COLS_SQL +
                (temRac ? ', 0' : '') +
                " FROM vendas_staging WHERE SUBSTR(TRIM(COALESCE(data_lancamento, '')), 1, 10) >= {:inicio}",
            )
              .bind({ inicio: getJanelaDinamica().inicioISO })
              .execute()

            const cnt = arrayOf(new DynamicModel({ c: '' }))
            db.newQuery('SELECT COUNT(*) AS c FROM vendas_swap_new').all(cnt)
            linhasTrocadas = cnt.length > 0 ? toInt(cnt[0].c) : 0
            if (linhasTrocadas === 0) {
              throw new Error('Troca bloqueada: tabela nova vazia. Base preservada.')
            }

            db.newQuery('DROP TABLE IF EXISTS vendas_swap_old').execute()
            db.newQuery('ALTER TABLE vendas RENAME TO vendas_swap_old').execute()
            db.newQuery('ALTER TABLE vendas_swap_new RENAME TO vendas').execute()
          })
          console.log(
            '[consolidar_step] vendas trocada por RENAME em ' +
              (Date.now() - t0SwapRename) +
              'ms (' +
              linhasTrocadas +
              ' linhas)',
          )

          try {
            const idx = arrayOf(new DynamicModel({ sql: '' }))
            $app
              .db()
              .newQuery(
                "SELECT COALESCE(sql, '') AS sql FROM sqlite_master " +
                  "WHERE type = 'index' AND tbl_name = 'vendas_swap_old' AND sql IS NOT NULL",
              )
              .all(idx)
            let recriados = 0
            for (let ii = 0; ii < idx.length; ii++) {
              let sql = String(idx[ii].sql || '')
              if (!sql) continue
              const nome = sql
                .replace(/^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?/i, '')
                .split(/[\s(]/)[0]
                .replace(/[`"\[\]]/g, '')
              sql = sql.split('vendas_swap_old').join('vendas')
              try {
                $app
                  .db()
                  .newQuery('DROP INDEX IF EXISTS "' + nome + '"')
                  .execute()
              } catch (_) {}
              try {
                $app.db().newQuery(sql).execute()
                recriados += 1
              } catch (e2) {
                console.warn('[consolidar_step] indice ' + nome + ': ' + String(e2))
              }
            }
            console.log('[consolidar_step] indices recriados: ' + recriados + '/' + idx.length)
            $app.db().newQuery('DROP TABLE IF EXISTS vendas_swap_old').execute()
          } catch (idxErr) {
            console.warn('[consolidar_step] indices do swap: ' + String(idxErr))
          }

          swapStep = totalSwapSteps
        }

        deleteEmBlocos('vendas_staging')

        try {
          if (typeof globalThis !== 'undefined' && globalThis.__skipFilterOptionsCache) {
            globalThis.__skipFilterOptionsCache = new Map()
          }
        } catch (_) {}
        try {
          if (typeof globalThis !== 'undefined' && globalThis.__skipDashboardCache) {
            globalThis.__skipDashboardCache.clear()
          }
        } catch (_) {}

        setStatus({
          status: 'completed',
          etapa: 'concluido',
          lote_atual: totalBatches,
          registros_processados: stagingCount,
          total_registros: stagingCount,
          mensagem:
            'Consolidacao de vendas concluida com sucesso (' + stagingCount + ' registros).',
          finished_at: new Date().toISOString(),
        })
        consolidarLockRelease('completed')

        return e.json(200, {
          success: true,
          done: true,
          status: getStatus(),
        })
      } finally {
        liberaTravaSwap()
      }
    }

    const offset = batchIdx * BATCH_SIZE
    const etapa = 'gravar_lote_' + (batchIdx + 1) + ' de ' + totalBatches

    setStatus({
      status: 'in_progress',
      etapa: etapa,
      lote_atual: batchIdx,
      mensagem: 'Processando lote ' + (batchIdx + 1) + ' de ' + totalBatches + '...',
    })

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

    const selectStartMs = Date.now()
    try {
      const calculatedRows = arrayOf(
        new DynamicModel({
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
        }),
      )
      $app
        .db()
        .newQuery(batchSelectSql)
        .bind({ limit: BATCH_SIZE, offset: offset })
        .all(calculatedRows)

      const selectMs = Date.now() - selectStartMs
      if (selectMs > STEP_MAX_WINDOW_MS * 0.5) {
        console.warn(
          '[consolidar_step] SELECT do lote ' +
            (batchIdx + 1) +
            ' levou ' +
            selectMs +
            'ms (lento — investigar índices netsales/produtos/tipos_cliente)',
        )
      }

      if (!calculatedRows || calculatedRows.length === 0) {
        console.warn(
          '[consolidar_step] Lote ' +
            (batchIdx + 1) +
            ' sem linhas retornadas pela query (calculatedRows vazio, offset ' +
            offset +
            '). Avançando lote.',
        )
        const processedNowEmpty = Math.min((batchIdx + 1) * BATCH_SIZE, totalRegistros)
        const nextBatchEmpty = batchIdx + 1
        setStatus({
          lote_atual: nextBatchEmpty,
          registros_processados: processedNowEmpty,
          mensagem:
            'Lote ' +
            (batchIdx + 1) +
            ' de ' +
            totalBatches +
            ' concluído (~' +
            processedNowEmpty +
            ' registros).',
        })
        return e.json(200, {
          success: true,
          done: false,
          batch_processed: batchIdx + 1,
          total_batches: totalBatches,
          registros_processados: processedNowEmpty,
          total_registros: totalRegistros,
          status: getStatus(),
        })
      }

      let historicoCol = null
      try {
        historicoCol = $app.findCollectionByNameOrId('vendas_historico')
      } catch (_) {}

      $app.runInTransaction((txApp) => {
        for (let i = 0; i < calculatedRows.length; i++) {
          const row = calculatedRows[i]
          const dataLanc = (row.data_lancamento || '').toString().trim()
          const foraDaJanela = isForaDaJanela(dataLanc)

          if (foraDaJanela) {
            const numeroSap = (row.numero_sap || '').toString().trim()
            const numeroNfe = (row.numero_nfe || '').toString().trim()
            const codigoItem = (row.codigo_item || '').toString().trim()
            const codigoCliente = (row.codigo_cliente || '').toString().trim()

            const filter =
              "numero_sap = '" +
              numeroSap +
              "' && numero_nfe = '" +
              numeroNfe +
              "' && codigo_item = '" +
              codigoItem +
              "' && codigo_cliente = '" +
              codigoCliente +
              "'"
            let found = []
            try {
              found = $app.findRecordsByFilter('vendas_historico', filter, '', 1, 0) || []
            } catch (fErr) {
              found = []
            }

            let record
            if (found && found.length > 0) {
              record = found[0]
            } else {
              record = new Record(historicoCol)
            }

            record.set('tipo_documento', (row.tipo_documento || '').toString().trim())
            record.set('nf_entrega_futura', (row.nf_entrega_futura || '').toString().trim())
            record.set('numero_sap', numeroSap)
            record.set('numero_nfe', numeroNfe)
            record.set('data_lancamento', dataLanc)
            record.set(
              'ultima_data_vencimento',
              (row.ultima_data_vencimento || '').toString().trim(),
            )
            record.set('docto_origem_destino', (row.docto_origem_destino || '').toString().trim())
            record.set('data_origem_destino', (row.data_origem_destino || '').toString().trim())
            record.set('condicao_pagamento', (row.condicao_pagamento || '').toString().trim())
            record.set('codigo_cliente', codigoCliente)
            record.set('nome_cliente', (row.nome_cliente || '').toString().trim())
            record.set('numero_linha', toNum(row.numero_linha))
            record.set('codigo_item', codigoItem)
            record.set('descricao_item', (row.descricao_item || '').toString().trim())
            record.set('quantidade', toNum(row.quantidade))
            record.set('qty_kg_lt', toNum(row.qty_kg_lt))
            record.set('preco_item', toNum(row.preco_item))
            record.set('desconto_linha', toNum(row.desconto_linha))
            record.set('icms', toNum(row.icms))
            record.set('pis', toNum(row.pis))
            record.set('cofins', toNum(row.cofins))
            record.set('ipi', toNum(row.ipi))
            record.set('icms_partilha', toNum(row.icms_partilha))
            record.set('total_linha', toNum(row.total_linha))
            record.set('utilizacao', (row.utilizacao || '').toString().trim())
            record.set('nome_vendedor', (row.nome_vendedor || '').toString().trim())
            record.set('custo_item', toNum(row.custo_item))
            record.set('nome_filial', (row.nome_filial || '').toString().trim())
            record.set('conta', (row.conta || '').toString().trim())
            record.set('estado', (row.estado || '').toString().trim())
            record.set('cidade', (row.cidade || '').toString().trim())
            record.set('grupo_cliente', (row.grupo_cliente || '').toString().trim())
            record.set('mercado', (row.mercado || '').toString().trim())
            record.set(
              'usuario_emissor_pedido',
              (row.usuario_emissor_pedido || '').toString().trim(),
            )
            record.set('itms_grp_nam', (row.itms_grp_nam || '').toString().trim())
            record.set(
              'numero_documento_netsales',
              (row.numero_documento_netsales || '').toString().trim(),
            )
            record.set('serial_equipamento', (row.serial_equipamento || '').toString().trim())
            record.set('preco_unitario', toNum(row.preco_unitario))
            record.set('total_nf_sem_frete', toNum(row.total_nf_sem_frete))
            record.set('total_nf_novo', toNum(row.total_nf_novo))
            record.set('valor_liquido', toNum(row.valor_liquido))
            record.set('custo_total', toNum(row.custo_total))
            record.set('classificacao', (row.classificacao || '').toString().trim())
            record.set('vendedor_revenda', (row.vendedor_revenda || '').toString().trim())
            record.set('grupo_item', (row.grupo_item || '').toString().trim())
            record.set('vendedor_cliente', (row.vendedor_cliente || '').toString().trim())
            record.set('origem', 'Consolidado')
            record.set('data_carga', nowIso)
            record.set('tem_netsales', toInt(row.tem_netsales) === 1)
            record.set('status_cadastro', (row.status_cadastro || '').toString().trim())
            record.set('tipo_pn', (row.tipo_pn || '').toString().trim())
            record.set('tipo_cliente', (row.tipo_cliente || '').toString().trim())

            txApp.save(record)
          } else {
            txApp
              .db()
              .newQuery(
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
                  ')',
              )
              .bind({
                id: row.id,
                tipo_documento: row.tipo_documento || '',
                nf_entrega_futura: row.nf_entrega_futura || '',
                numero_sap: row.numero_sap || '',
                numero_nfe: row.numero_nfe || '',
                data_lancamento: dataLanc,
                ultima_data_vencimento: row.ultima_data_vencimento || '',
                docto_origem_destino: row.docto_origem_destino || '',
                data_origem_destino: row.data_origem_destino || '',
                condicao_pagamento: row.condicao_pagamento || '',
                codigo_cliente: row.codigo_cliente || '',
                nome_cliente: row.nome_cliente || '',
                numero_linha: toNum(row.numero_linha),
                codigo_item: row.codigo_item || '',
                descricao_item: row.descricao_item || '',
                quantidade: toNum(row.quantidade),
                qty_kg_lt: toNum(row.qty_kg_lt),
                preco_item: toNum(row.preco_item),
                desconto_linha: toNum(row.desconto_linha),
                icms: toNum(row.icms),
                pis: toNum(row.pis),
                cofins: toNum(row.cofins),
                ipi: toNum(row.ipi),
                icms_partilha: toNum(row.icms_partilha),
                total_linha: toNum(row.total_linha),
                utilizacao: row.utilizacao || '',
                nome_vendedor: row.nome_vendedor || '',
                custo_item: toNum(row.custo_item),
                nome_filial: row.nome_filial || '',
                conta: row.conta || '',
                estado: row.estado || '',
                cidade: row.cidade || '',
                grupo_cliente: row.grupo_cliente || '',
                mercado: row.mercado || '',
                usuario_emissor_pedido: row.usuario_emissor_pedido || '',
                itms_grp_nam: row.itms_grp_nam || '',
                numero_documento_netsales: row.numero_documento_netsales || '',
                serial_equipamento: row.serial_equipamento || '',
                preco_unitario: toNum(row.preco_unitario),
                total_nf_sem_frete: toNum(row.total_nf_sem_frete),
                total_nf_novo: toNum(row.total_nf_novo),
                valor_liquido: toNum(row.valor_liquido),
                custo_total: toNum(row.custo_total),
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
        }
      })

      console.log(
        '[consolidar_step] lote ' +
          (batchIdx + 1) +
          '/' +
          totalBatches +
          ' gravado em ' +
          (Date.now() - stepStartMs) +
          'ms (' +
          calculatedRows.length +
          ' linhas, transação única)',
      )
    } catch (insertErr) {
      const dbErrMsg = String(insertErr && insertErr.message ? insertErr.message : insertErr)
      if (dbErrMsg.indexOf('no rows in result set') >= 0) {
        console.warn(
          '[consolidar_step] lote sem linhas, avançando: ' +
            dbErrMsg +
            ' (lote ' +
            (batchIdx + 1) +
            ', offset ' +
            offset +
            ')',
        )
        const processedNowNoRows = Math.min((batchIdx + 1) * BATCH_SIZE, totalRegistros)
        const nextBatchNoRows = batchIdx + 1
        setStatus({
          lote_atual: nextBatchNoRows,
          registros_processados: processedNowNoRows,
          mensagem:
            'Lote ' +
            (batchIdx + 1) +
            ' de ' +
            totalBatches +
            ' concluído (~' +
            processedNowNoRows +
            ' registros).',
        })
        return e.json(200, {
          success: true,
          done: false,
          batch_processed: batchIdx + 1,
          total_batches: totalBatches,
          registros_processados: processedNowNoRows,
          total_registros: totalRegistros,
          status: getStatus(),
        })
      }

      console.error(
        '[consolidar_step] Erro ao gravar lote ' +
          (batchIdx + 1) +
          ' (offset ' +
          offset +
          ', limit ' +
          BATCH_SIZE +
          '): ' +
          dbErrMsg,
      )
      throw new Error(
        'Falha ao gravar lote ' +
          (batchIdx + 1) +
          ' no staging (offset ' +
          offset +
          '): ' +
          dbErrMsg,
      )
    }

    const processedNow = Math.min((batchIdx + 1) * BATCH_SIZE, totalRegistros)
    const nextBatch = batchIdx + 1

    setStatus({
      lote_atual: nextBatch,
      registros_processados: processedNow,
      mensagem:
        'Lote ' +
        (batchIdx + 1) +
        ' de ' +
        totalBatches +
        ' concluído (~' +
        processedNow +
        ' registros).',
    })

    return e.json(200, {
      success: true,
      done: false,
      batch_processed: batchIdx + 1,
      total_batches: totalBatches,
      registros_processados: processedNow,
      total_registros: totalRegistros,
      status: getStatus(),
    })
  } catch (err) {
    const errorMsg = String(err && err.message ? err.message : err)
    console.error('[consolidar_step] Exceção capturada:', errorMsg)
    try {
      consolidarLockRelease('error')
    } catch (_) {}
    let current
    try {
      current = getStatus()
    } catch (_) {
      current = {
        status: 'error',
        etapa: 'desconhecida',
        lote_atual: 0,
        total_lotes: 0,
        registros_processados: 0,
        total_registros: 0,
        mensagem: '',
        erro: '',
      }
    }

    const currentEtapa = current.etapa || 'processamento'
    const currentLote = (current.lote_atual || 0) + 1
    const detailedError =
      'Falha na etapa [' + currentEtapa + '] (Lote ' + currentLote + '): ' + errorMsg

    try {
      setStatus({
        status: 'error',
        erro: detailedError,
        mensagem: detailedError,
      })
    } catch (saveErr) {
      console.error('[consolidar_step] Não foi possível salvar status de erro:', saveErr)
    }

    let finalStatus
    try {
      finalStatus = getStatus()
    } catch (_) {
      finalStatus = current
    }

    return e.json(500, {
      success: false,
      error: detailedError,
      message: detailedError,
      stage: currentEtapa,
      lote: currentLote,
      status: finalStatus,
    })
  }
}

globalThis.__consolidarHandler = __consolidarHandler
globalThis.__consolidarStatusHandler = __consolidarStatusHandler
globalThis.__consolidarStepHandler = __consolidarStepHandler

routerAdd('POST', '/backend/v1/vendas/consolidar', __consolidarHandler)
routerAdd('GET', '/backend/v1/vendas/consolidar/status', __consolidarStatusHandler)
routerAdd('POST', '/backend/v1/vendas/consolidar/step', __consolidarStepHandler)

routerAdd('POST', '/backend/v1/vendas/reconstruir-resumos', (e) => {
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      throw new ApiError(401, 'Autenticação obrigatória.')
    }
    return null
  }
  const requireRoleRoute = (e, role) => {
    requireAuthRoute(e)
    const userRole = String(e.auth.get('role') || '')
    if (role === 'admin') {
      if (userRole !== 'admin' && userRole !== 'servico') {
        throw new ApiError(403, 'Somente administradores podem executar esta operação.')
      }
    }
    return null
  }
  requireRoleRoute(e, 'admin')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }
  const step = String(body.step || 'all')
  const startTime = Date.now()
  const nowIso = new Date().toISOString()

  const ensureTablesAndIndexes = () => {
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS resumo_vendas_mensal (' +
          'id INTEGER PRIMARY KEY AUTOINCREMENT, ano_mes TEXT, ano INTEGER, mes INTEGER, ' +
          'tem_netsales INTEGER, grupo_item TEXT, estado TEXT, nome_vendedor TEXT, ' +
          'vendedor_cliente TEXT, codigo_cliente TEXT, nome_cliente TEXT, tipo_documento TEXT, ' +
          'utilizacao TEXT, total_linha REAL, valor_liquido REAL, quantidade REAL, ' +
          'total_devolucao REAL, qtd_documentos INTEGER, qtd_itens INTEGER, ' +
          'data_carga TEXT, created TEXT, updated TEXT)',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS resumo_clientes_ativos (' +
          'id INTEGER PRIMARY KEY AUTOINCREMENT, codigo_cliente TEXT, nome_cliente TEXT, ' +
          'ano INTEGER, mes INTEGER, valor_liquido REAL, qtd_documentos INTEGER, ' +
          'data_carga TEXT, created TEXT, updated TEXT)',
      )
      .execute()
    $app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS resumo_vendas_uf_regiao (' +
          'id INTEGER PRIMARY KEY AUTOINCREMENT, estado TEXT, regiao TEXT, ano INTEGER, ' +
          'mes INTEGER, valor_liquido REAL, quantidade REAL, qtd_documentos INTEGER, ' +
          'data_carga TEXT, created TEXT, updated TEXT)',
      )
      .execute()
  }

  const runVendasMensalAno = (ano) => {
    $app
      .db()
      .newQuery('DELETE FROM resumo_vendas_mensal WHERE ano = {:ano}')
      .bind({ ano: ano })
      .execute()
    $app
      .db()
      .newQuery(
        'INSERT INTO resumo_vendas_mensal (' +
          'ano_mes, ano, mes, tem_netsales, grupo_item, estado, nome_vendedor, ' +
          'vendedor_cliente, codigo_cliente, nome_cliente, tipo_documento, utilizacao, ' +
          'total_linha, valor_liquido, quantidade, total_devolucao, qtd_documentos, qtd_itens, ' +
          'data_carga, created, updated) ' +
          'SELECT ' +
          '  substr(data_lancamento,1,7) AS ano_mes, ' +
          '  CAST(substr(data_lancamento,1,4) AS INTEGER) AS ano, ' +
          '  CAST(substr(data_lancamento,6,2) AS INTEGER) AS mes, ' +
          '  tem_netsales, grupo_item, estado, nome_vendedor, ' +
          '  vendedor_cliente, codigo_cliente, nome_cliente, tipo_documento, utilizacao, ' +
          '  SUM(total_linha), SUM(valor_liquido), SUM(quantidade), 0, ' +
          '  COUNT(DISTINCT numero_nfe), COUNT(*) , ' +
          '  :now, :now, :now ' +
          'FROM vendas ' +
          'WHERE CAST(substr(data_lancamento,1,4) AS INTEGER) = :ano ' +
          'GROUP BY ano_mes, ano, mes, tem_netsales, grupo_item, estado, nome_vendedor, ' +
          '  vendedor_cliente, codigo_cliente, nome_cliente, tipo_documento, utilizacao',
      )
      .bind({ ano: ano, now: nowIso })
      .execute()
  }

  const runClientesAtivos = () => {
    $app.db().newQuery('DELETE FROM resumo_clientes_ativos').execute()
    $app
      .db()
      .newQuery(
        'INSERT INTO resumo_clientes_ativos (' +
          'codigo_cliente, nome_cliente, ano, mes, valor_liquido, qtd_documentos, ' +
          'data_carga, created, updated) ' +
          'SELECT codigo_cliente, nome_cliente, ' +
          '  CAST(substr(data_lancamento,1,4) AS INTEGER), ' +
          '  CAST(substr(data_lancamento,6,2) AS INTEGER), ' +
          '  SUM(valor_liquido), COUNT(DISTINCT numero_nfe), ' +
          '  :now, :now, :now ' +
          'FROM vendas WHERE data_lancamento IS NOT NULL ' +
          'GROUP BY codigo_cliente, nome_cliente, 3, 4',
      )
      .bind({ now: nowIso })
      .execute()
  }

  const runVendasUfRegiao = () => {
    $app.db().newQuery('DELETE FROM resumo_vendas_uf_regiao').execute()
    $app
      .db()
      .newQuery(
        'INSERT INTO resumo_vendas_uf_regiao (' +
          'estado, regiao, ano, mes, valor_liquido, quantidade, qtd_documentos, ' +
          'data_carga, created, updated) ' +
          'SELECT estado, ' +
          '  CASE estado ' +
          "    WHEN 'AC' THEN 'Norte' WHEN 'AP' THEN 'Norte' WHEN 'AM' THEN 'Norte' " +
          "    WHEN 'PA' THEN 'Norte' WHEN 'RO' THEN 'Norte' WHEN 'RR' THEN 'Norte' WHEN 'TO' THEN 'Norte' " +
          "    WHEN 'AL' THEN 'Nordeste' WHEN 'BA' THEN 'Nordeste' WHEN 'CE' THEN 'Nordeste' " +
          "    WHEN 'MA' THEN 'Nordeste' WHEN 'PB' THEN 'Nordeste' WHEN 'PE' THEN 'Nordeste' " +
          "    WHEN 'PI' THEN 'Nordeste' WHEN 'RN' THEN 'Nordeste' WHEN 'SE' THEN 'Nordeste' " +
          "    WHEN 'DF' THEN 'Centro-Oeste' WHEN 'GO' THEN 'Centro-Oeste' " +
          "    WHEN 'MT' THEN 'Centro-Oeste' WHEN 'MS' THEN 'Centro-Oeste' " +
          "    WHEN 'ES' THEN 'Sudeste' WHEN 'MG' THEN 'Sudeste' WHEN 'RJ' THEN 'Sudeste' " +
          "    WHEN 'SP' THEN 'Sudeste' " +
          "    WHEN 'PR' THEN 'Sul' WHEN 'RS' THEN 'Sul' WHEN 'SC' THEN 'Sul' " +
          "    ELSE 'Não informado' END, " +
          '  CAST(substr(data_lancamento,1,4) AS INTEGER), ' +
          '  CAST(substr(data_lancamento,6,2) AS INTEGER), ' +
          '  SUM(valor_liquido), SUM(quantidade), COUNT(DISTINCT numero_nfe), ' +
          '  :now, :now, :now ' +
          'FROM vendas WHERE data_lancamento IS NOT NULL ' +
          'GROUP BY estado, 2, 3, 4',
      )
      .bind({ now: nowIso })
      .execute()
  }

  let stage = 'inicio'
  try {
    if (step === 'setup') {
      ensureTablesAndIndexes()
      return e.json(200, { success: true, step: 'setup', durationMs: Date.now() - startTime })
    }

    if (step === 'list_anos') {
      const rowsAnos = arrayOf(new DynamicModel({ ano: '' }))
      $app
        .db()
        .newQuery(
          'SELECT DISTINCT CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano FROM vendas ' +
            "WHERE data_lancamento IS NOT NULL AND data_lancamento >= '2015-01-01' ORDER BY ano ASC",
        )
        .all(rowsAnos)
      return e.json(200, {
        success: true,
        step: 'list_anos',
        anos: rowsAnos.map((r) => parseInt(r.ano, 10)).filter((a) => a && a >= 2015),
      })
    }

    if (step === 'vendas_mensal_init') {
      ensureTablesAndIndexes()
      $app.db().newQuery('DELETE FROM resumo_vendas_mensal').execute()
      return e.json(200, {
        success: true,
        step: 'vendas_mensal_init',
        message: 'Resumo mensal limpo.',
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'vendas_mensal_ano') {
      ensureTablesAndIndexes()
      const ano = parseInt(body.ano, 10)
      if (!ano) {
        return e.json(400, { success: false, error: 'ano obrigatorio para vendas_mensal_ano' })
      }
      runVendasMensalAno(ano)
      return e.json(200, {
        success: true,
        step: 'vendas_mensal_ano',
        ano: ano,
        message: 'Resumo mensal do ano ' + ano + ' reconstruído.',
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'clientes_ativos') {
      ensureTablesAndIndexes()
      runClientesAtivos()
      return e.json(200, {
        success: true,
        step: 'clientes_ativos',
        message: 'Resumo de clientes ativos reconstruído com sucesso.',
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'vendas_uf_regiao') {
      ensureTablesAndIndexes()
      runVendasUfRegiao()
      return e.json(200, {
        success: true,
        step: 'vendas_uf_regiao',
        message: 'Resumo de vendas por UF e Região reconstruído com sucesso.',
        durationMs: Date.now() - startTime,
      })
    }

    ensureTablesAndIndexes()
    stage = 'resumo_vendas_mensal'
    $app.db().newQuery('DELETE FROM resumo_vendas_mensal').execute()
    const rowsAnos = arrayOf(new DynamicModel({ ano: '' }))
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano FROM vendas ' +
          "WHERE data_lancamento IS NOT NULL AND data_lancamento >= '2015-01-01' ORDER BY ano ASC",
      )
      .all(rowsAnos)
    for (let i = 0; i < rowsAnos.length; i++) {
      const a = parseInt(rowsAnos[i].ano, 10)
      if (a && a >= 2015) {
        runVendasMensalAno(a)
      }
    }
    stage = 'clientes_ativos'
    runClientesAtivos()
    stage = 'vendas_uf_regiao'
    runVendasUfRegiao()

    const durationMs = Date.now() - startTime
    return e.json(200, {
      success: true,
      step: 'all',
      message: 'Reconstrução de resumos concluída com sucesso em ' + durationMs + 'ms.',
      durationMs: durationMs,
      data_carga: nowIso,
    })
  } catch (err) {
    const errorMsg = String(err && err.message ? err.message : err)
    console.error('[reconstruir_resumos] Falha na etapa [' + stage + ']:', errorMsg)
    return e.json(500, {
      success: false,
      error: 'Falha na reconstrução de resumos na etapa [' + stage + ']: ' + errorMsg,
      stage: stage,
    })
  }
})
