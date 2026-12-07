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
    // 04/12/2026 — SERVICO INTERNO DO PIPELINE: o cron das 08:15 chama esta rota
    // de dentro do pod e NAO tem sessao de usuario; a credencial dele e a chave
    // X-Sap-Sync-Key. SEM esta brecha a consolidacao automatica levava 401 e
    // continuava dependendo do botao manual — exatamente o que foi pedido para
    // acabar. Usuario logado (admin/servico) continua entrando pelo role, e
    // sem nenhuma das duas credenciais a rota segue respondendo 401.
    const chaveCron = $secrets.get('SAP_SYNC_KEY') || ''
    const chaveRecebida = e.request.header.get('X-Sap-Sync-Key') || ''
    const ehChaveServico = !!chaveCron && chaveRecebida === chaveCron
    if (!ehChaveServico) {
      if (modo === 'admin') requireRoleRoute(e, 'admin')
      else requireAuthRoute(e)
    }
    try {
      auditComOrigem(
        $app,
        'consolidar_' + modo,
        ehChaveServico ? null : e.auth,
        'consolidar/' +
          modo +
          ' autorizado (' +
          (ehChaveServico
            ? 'chave de servico do pipeline'
            : 'usuario ' + String((e.auth && e.auth.get('email')) || '')) +
          ')',
        e,
      )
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
        -- Imposto POR CODIGO (migration 1742900402). O consolidar_step ja grava
        -- estas 16 colunas no staging (INSERT com imp_10..imp_42); sem elas
        -- aqui o lote falha com "table vendas_staging has no column named
        -- imp_10" e a consolidacao inteira para. Ficavam de fora porque esta
        -- tabela e criada por SQL cru, fora das migrations do PocketBase.
        imp_10 REAL, imp_13 REAL, imp_16 REAL, imp_19 REAL,
        imp_21 REAL, imp_24 REAL, imp_25 REAL, imp_26 REAL,
        imp_27 REAL, imp_28 REAL, imp_29 REAL, imp_30 REAL,
        imp_39 REAL, imp_40 REAL, imp_41 REAL, imp_42 REAL,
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

    if (statusRecord.status === 'in_progress' && !lockAbandonado) {
      return e.json(409, {
        success: false,
        started: false,
        already_running: true,
        error: 'Outra consolidação está em andamento.',
        message: 'Outra consolidação está em andamento. Aguarde.',
        status: statusRecord,
      })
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
        status: getStatus(),
      })
    }

    deleteEmBlocos('vendas_staging')

    // Quantos registros o consolidador VAI PROCESSAR = as linhas de SERVICOS
    // excluidas (sao filtradas no SELECT do lote, ver consolidar_step.js).
    // CORRECAO 05/12/2026: total_registros governa ate onde o /step avanca
    // (lote_atual >= total_lotes conclui). Antes, total_registros usava
    // COUNT(*) SEM filtro (143.577) e total_lotes virava ceil(143577/2000)=72,
    // mas o que passa o filtro sao 143.168 -> ceil = 72 tambem, porem o
    // contador de progresso mentia e, em qualquer diferenca que cruzasse o
    // limite de lote, o swap rodava sem processar tudo. Agora conta a MESMA
    // regra do SELECT de destino.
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

globalThis.__consolidarHandler = __consolidarHandler
globalThis.__consolidarStatusHandler = __consolidarStatusHandler

routerAdd('POST', '/backend/v1/vendas/consolidar', __consolidarHandler)
routerAdd('GET', '/backend/v1/vendas/consolidar/status', __consolidarStatusHandler)
