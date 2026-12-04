// Endpoint: POST /backend/v1/vendas/consolidar
// Endpoint: GET  /backend/v1/vendas/consolidar/status
// Endpoint: POST /backend/v1/vendas/consolidar/step
// Endpoint: POST /backend/v1/vendas/reconstruir-resumos
//
// FONTE ÚNICA (NetSales_v4): consolida a coleção `vendas` a partir de
// `netsales` (staging da carga NetSales_v4), com grupo_item da Produtos
// (join por codigo_item), tipos de cliente (join codigo_pn = codigo_cliente)
// e vendedor via vendedor_revenda.
//
// Marcador: tem_netsales = 1.
//
// ARQUITETURA RESILIENTE COM EXECUÇÃO SEGURA E PROGRESSO PERSISTIDO:
// 1. Tabela vendas_staging:
//    - O processamento grava primeiro numa tabela staging (`vendas_staging`), NUNCA destruindo a tabela `vendas` antes da hora.
//    - Somente quando o último lote conclui, a troca é feita atômica / segura, garantindo que se qualquer falha ocorrer a base antiga segue 100% íntegra.
// 2. Lotes Progressivos e Checkpoints Persistidos:
//    - POST /backend/v1/vendas/consolidar inicia ou retoma o processo com segurança.
//    - GET  /backend/v1/vendas/consolidar/status monitora lote atual, etapa, registros processados e erros.
//    - POST /backend/v1/vendas/consolidar/step executa um lote por vez (<3-5s cada), impedindo qualquer estouro de timeout HTTP!
//
// SEGURANÇA/CONCORRÊNCIA (0.0.510 — recomendações do Maestro, ver consolidar_guards.js):
//   - Guardas: consolidar e consolidar/step exigem token + role admin|servico
//     (403 para não-admin, padrão admin/reset-bases); consolidar/status exige só token.
//   - Lock atômico (CAS) na linha de status substitui a guarda otimista de 5 min:
//     cobre a fase de swap (status segue 'in_progress' do início ao fim) e o
//     estado 'completed' (dois POSTs simultâneos não resetam mais). Audit com
//     IP + user-agent em toda chamada (auditComOrigem).

// GUARDA INLINE (0.0.515): no JSVM do PocketBase o escopo de arquivo NÃO cruza
// callbacks — CADA handler define seus próprios helpers de guarda dentro do
// próprio corpo (requireAuthRoute/requireRoleRoute/getClientIp/getUserAgent/
// auditComOrigem/consolidarGuard, e nos handlers que usam, consolidarLockRelease
// e deleteEmBlocos). Nenhuma declaração top-level é referenciada em callback.
var __consolidarHandler = (e) => {
  // 0.0.510: guarda admin/serviço + audit com IP/UA — GUARDA INLINE (0.0.515).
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
      // role 'servico' é um perfil de serviço dedicado (automação) — tem os
      // poderes administrativos operacionais, mas continua sendo um usuário normal.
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

  // Grava em audit_logs com ip + user_agent. Nunca lança: falha de auditoria
  // não pode bloquear a operação principal.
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

  // Guarda das rotas de consolidar. modo: 'admin' (consolidar/step) ou 'leitura' (status).
  const consolidarGuard = (e, modo) => {
    // THROW (0.0.515): no JSVM e.json() retorna null — o antigo
    // `return guardErr` descartava o erro e prosseguia (vazava dados no 401).
    // A auditoria de negação acontece no catch do handler (erro propagado).
    if (modo === 'admin') requireRoleRoute(e, 'admin')
    else requireAuthRoute(e)
    try {
      auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
    } catch (_) {}
    return null
  }

  // Libera o lock ao final da consolidação (sucesso ou falha). Idempotente.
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

  // PERF (incidente 03/12): DELETE de tabela inteira em UMA instrução segurava
  // o lock de escrita por segundos (vendas com centenas de milhares de linhas).
  // Em blocos de rowid + commit por bloco, o lock fica sempre curto e o painel
  // segue respondendo. Verificação de término com LIMIT 1 (barato), nunca
  // COUNT(*) (varre a tabela inteira a cada iteração).
  // GUARDA INLINE (0.0.515): vive DENTRO do corpo deste handler.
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

  // BATCH_SIZE 2000 (era 10000): lote menor mantém cada /step curto o
  // suficiente para o painel seguir respondendo (<2s) durante a consolidação
  // (incidente 03/12 02:59 UTC). Nenhuma regra de join/dedupe muda.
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

    // Criação idempotente dos índices de junção nas tabelas envolvidas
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
    // O join real usa UPPER(TRIM(tc.codigo_pn)) = UPPER(TRIM(n.codigo_cliente)):
    // índice de coluna simples não é usado pelo SQLite aqui — só o de expressão é.
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_tipos_cliente_codigo_pn_norm ON tipos_cliente (UPPER(TRIM(codigo_pn)));',
        )
        .execute()
    } catch (_) {}
    // Chaves do filtro de roteamento fora-da-janela em vendas_historico
    // (findRecordsByFilter por numero_sap/numero_nfe/codigo_item/codigo_cliente)
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_vh_routing_keys ON vendas_historico (numero_sap, numero_nfe, codigo_item, codigo_cliente);',
        )
        .execute()
    } catch (_) {}
    // PERF (incidente 03/12): a paginação dos lotes usa ORDER BY id + LIMIT/OFFSET
    // sobre netsales; sem índice em id o SQLite ordenava a subquery inteira a cada lote.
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
        // Garante que nunca inserimos NULL nos campos textuais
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

    // 0.0.510 — LOCK ATÔMICO (CAS) substituindo a guarda otimista de 5 min.
    // Furos fechados (medidos no Maestro): (i) 2º POST durante o swap — agora
    // recusado (status segue 'in_progress' na fase de swap); (ii) expiração de
    // 5 min menor que a duração real (~11 min) — não existe mais janela de
    // expiração; (iii) dois POSTs ambos vendo 'completed' e resetando — o CAS
    // UPDATE ... WHERE status <> 'in_progress' só vence para UM deles.
    // 'force' NÃO existe mais: enquanto status = 'in_progress', o início é
    // sempre recusado — o progresso é retomado pelo /step, nunca reiniciado.
    // STALE LOCK (incidente 03/12): uma rodada que morre na FINALIZAÇÃO deixa
    // status 'in_progress' com lote_atual = total_lotes e staging vazio. Sem
    // válvula, todo POST seguinte responde 409 para sempre (o /step falha com
    // "Nenhum registro em staging" e nunca libera o lock). Se ninguém tocou o
    // status por mais de STALE_MS, o lock é considerado abandonado e o POST
    // assume o controle, recomeçando do lote 0.
    const STALE_MS = 10 * 60 * 1000
    const ultimoToque =
      Date.parse(String(statusRecord.updated_at || statusRecord.started_at || '')) || 0
    const lockAbandonado =
      statusRecord.status === 'in_progress' && Date.now() - ultimoToque > STALE_MS
    if (lockAbandonado) {
      console.warn(
        '[consolidar_iniciar] lock abandonado há ' +
          Math.round((Date.now() - ultimoToque) / 1000) +
          's (último lote ' +
          statusRecord.lote_atual +
          '/' +
          statusRecord.total_lotes +
          ') — assumindo novo início',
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

    // 0.0.511/0512 — helpers declarados NO ESCOPO deste handler ("deleteEmBlocos
    // is not defined" medido em produção: o iniciar declarava-o apenas no /step,
    // e o escopo de arquivo não cruza no Goja).
    const toIntLocal = (v) => {
      if (v === undefined || v === null || v === '') return 0
      const n = parseInt(v, 10)
      return isNaN(n) ? 0 : n
    }

    // CAS no próprio registro de status: UPDATE ... WHERE status <> 'in_progress'
    // vence para no máximo UM POST concorrente (o outro vê ok=false -> 409).
    const lock = { ok: false }
    // 0.0.525 — CORREÇÃO DO CAS (incidente 03/12): a verificação anterior lia
    // SELECT changes(), que neste runtime SEMPRE devolve 0 (via .all()), mesmo
    // quando o UPDATE grava com sucesso. O handler concluía que perdeu a corrida,
    // respondia 409 "Outra consolidação venceu a corrida" e DEIXAVA gravados
    // status='in_progress'/etapa='iniciando' — o lock ficava preso para sempre.
    // Foi essa a origem do lock de 03:32 que precisou de migration para sair.
    //
    // Nova verificação, SEM contar linhas: só o vencedor do CAS deixa a linha
    // id=1 com o carimbo `nowIso` que ESTE handler gerou. Os perdedores são
    // barrados pelo WHERE do UPDATE e não alteram nada, então o valor lido não
    // é o deles. Comparação exata (mesmo formato do data_carga, que volta
    // idêntico do SQLite).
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

    // Limpa staging para nova consolidação (vendas original fica intacta!)
    // deleteEmBlocos vive neste arquivo (GUARDA INLINE, 0.0.514): blocos de
    // rowid + verificação barata; lock de escrita sempre curto.
    deleteEmBlocos('vendas_staging')

    // Contagem de NetSales_v4 elegível (fonte única)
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
      // Lock liberado: nada a consolidar — status final já é 'completed'.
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
    // Lock liberado mesmo em falha de inicialização (regra: início→fim).
    // GUARDA INLINE: consolidarLockRelease vive neste arquivo.
    try {
      consolidarLockRelease('error')
    } catch (_) {}
    try {
      setStatus({
        status: 'error',
        erro: errorMsg,
        mensagem: 'Falha ao iniciar consolidação: ' + errorMsg,
      })
    } catch (_) {}

    let currentStat
    try {
      currentStat = getStatus()
    } catch (_) {
      currentStat = null
    }

    return e.json(500, {
      success: false,
      error: 'Falha ao iniciar consolidação [iniciar]: ' + errorMsg,
      message: 'Falha ao iniciar consolidação [iniciar]: ' + errorMsg,
      stage: 'iniciar',
      lote: 0,
      status: currentStat,
    })
  }
}

var __consolidarStatusHandler = (e) => {
  // 0.0.510: rota de LEITURA — exige apenas token (401 sem ele).
  // GUARDA INLINE (0.0.515): helpers vivem DENTRO do corpo deste handler.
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
    // THROW (0.0.515): no JSVM e.json() retorna null — o antigo
    // `return guardErr` descartava o erro e prosseguia (vazava dados no 401).
    if (modo === 'admin') requireRoleRoute(e, 'admin')
    else requireAuthRoute(e)
    try {
      auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
    } catch (_) {}
    return null
  }

  consolidarGuard(e, 'leitura')

  const toInt = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  try {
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

    let status
    if (rows.length === 0) {
      status = {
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
    } else {
      const r = rows[0]
      status = {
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

    return e.json(200, {
      success: true,
      status: status,
    })
  } catch (err) {
    const msg = String(err && err.message ? err.message : err)
    console.error('[consolidar_status] Falha ao consultar status:', msg)
    return e.json(500, {
      success: false,
      error: 'Erro ao consultar status da consolidação [status]: ' + msg,
      message: 'Erro ao consultar status da consolidação [status]: ' + msg,
      stage: 'status',
    })
  }
}

// Endpoint de avanço de lote: processa exatamente 1 lote (ou finalização atômica)
// e responde em menos de 3 a 5 segundos, sem risco de timeout.
var __consolidarStepHandler = (e) => {
  // 0.0.510: guarda admin/serviço + audit com IP/UA.
  // GUARDA INLINE (0.0.515): helpers vivem DENTRO do corpo deste handler
  // (deleteEmBlocos já tem cópia local mais abaixo neste mesmo corpo).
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
    // THROW (0.0.515): no JSVM e.json() retorna null — o antigo
    // `return guardErr` descartava o erro e prosseguia (vazava dados no 401).
    if (modo === 'admin') requireRoleRoute(e, 'admin')
    else requireAuthRoute(e)
    try {
      auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
    } catch (_) {}
    return null
  }

  // Libera o lock ao final da consolidação (sucesso ou falha). Idempotente.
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

  consolidarGuard(e, 'admin')

  // BATCH_SIZE 2000 (era 10000): cada /step deve terminar rápido para o
  // dashboard seguir respondendo durante a consolidação (incidente 03/12).
  const BATCH_SIZE = 2000
  const stepStartMs = Date.now()
  // Janela de tempo do step (ms): os blocos do swap param se ultrapassar.
  const STEP_MAX_WINDOW_MS = 1500

  // Helper da janela dinâmica inline.
  // JANELA AMPLIADA PARA 4 ANOS (decisão do Silvio, 2026-11-18 — opção A1):
  // era `anoFim - 2` (3 anos), o que empurrava 2023 para `vendas_historico`
  // e o deixava INVISÍVEL (nenhuma tela lê essa coleção). Com 4 anos, 2023
  // passa a fazer parte da base ativa e aparece nos gráficos e no filtro de
  // Ano. Importante: o corte precisa valer IGUAL no importador
  // (import_netsales_v4.js) e aqui — se divergirem, linhas caem no histórico
  // de um lado e na base ativa do outro.
  // JANELA AMPLIADA PARA 7 ANOS (decisão do Silvio, 2026-11-19): as bases de
  // 2019 a 2022 entram na base ATIVA (netsales -> vendas) para aparecerem nos
  // dashboards. Precisa ser idêntica à do importador (import_netsales_v4.js) e à
  // da migração 1742900010, senão a consolidação e a importação discordam sobre
  // o destino de um ano.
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

  // PERF (incidente 03/12): DELETE de tabela inteira em UMA instrução segurava
  // o lock de escrita por segundos (vendas com centenas de milhares de linhas).
  // Em blocos de rowid + commit por bloco, o lock fica sempre curto e o painel
  // segue respondendo. Verificação de término com LIMIT 1 (barato), nunca
  // COUNT(*) (varre a tabela inteira a cada iteração).
  //
  // (publicada no globalThis no fim deste arquivo, junto dos handlers).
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

    // Se todos os lotes foram gravados no staging, executa a substituição final de vendas
    if (batchIdx >= totalBatches) {
      const cntStaging = arrayOf(new DynamicModel({ c: '' }))
      $app.db().newQuery('SELECT COUNT(*) AS c FROM vendas_staging').all(cntStaging)
      const stagingCount = cntStaging.length > 0 ? toInt(cntStaging[0].c) : 0

      // 0.0.532 - REGRA DE FERRO: staging vazio NUNCA justifica zerar vendas.
      // A guarda antiga so disparava com totalRegistros > 0; com total_registros
      // = 0 o swap apagava vendas inteira, inseria nada e respondia done:true,
      // sem erro - perda total silenciosa.
      if (stagingCount === 0) {
        throw new Error(
          'Escrita bloqueada: vendas_staging esta vazia. Nada foi apagado da base vendas.',
        )
      }

      // 5000 (era 25000): o swap também é escrita em massa e participou da
      // saturação de 03/12; blocos menores = lock de escrita mais curto.
      const SWAP_CHUNK_SIZE = 5000
      // Janela de tempo deste step na fase de swap (ms): idem lotes — cada
      // step faz no máximo 2 blocos e devolve o controle ao painel.
      const SWAP_MAX_STEPS_PER_REQUEST = 2
      const swReqStart = Date.now()
      const totalSwapSteps = Math.max(1, Math.ceil(stagingCount / SWAP_CHUNK_SIZE))
      // etapa_swap indica quantos blocos já foram copiados
      // Exemplo no campo etapa: swap_bloco_X_de_Y
      // 0.0.532 - swapStep NAO vem daqui: `current` foi lido ANTES da trava.
      // O valor definitivo sai da releitura feita sob a trava (mais abaixo).
      let swapStep = 0

      // ---- 0.0.532 - TRAVA DA FASE DE SWAP --------------------------------
      // A trava de 0.0.531 (token por requisicao, liberado so no fim) matava a
      // continuacao legitima do MESMO run: o request seguinte via o token do
      // anterior e devolvia swap_busy por 10 minutos. Pior: quando a trava
      // expirava, o request que entrava decidia com base em `current`, LIDO
      // ANTES da trava - via "bloco 0" e zerava vendas de novo, apagando o que
      // a execucao anterior tinha inserido. E esse o caminho que reproduz o
      // incidente de 03/12 (5.000 de 143.061 linhas).
      //
      // Desenho novo: mutex CURTO por request (sai no finally, em qualquer
      // caminho), taken_at renovado a cada posse, roubo por CAS sobre o valor
      // lido, e o status RELIDO depois da trava - so essa leitura decide zerar
      // e qual bloco copiar.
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
          // CAS sobre o valor efetivamente lido: se outro request trocou o token
          // entre a leitura e este UPDATE, o WHERE nao casa e o roubo nao ocorre.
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

      // 0.0.532 - mutex curto: liberado no finally, em QUALQUER caminho (fim,
      // erro ou yield). Antes so saia no fim do swap inteiro.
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
        // RELEITURA OBRIGATORIA SOB A TRAVA: `current` foi lido antes dela, entao
        // pode estar velho. Daqui em diante este e o unico swapStep valido.
        const fresh = getStatus()
        const etapaFresh = String(fresh.etapa || '')
        swapStep = etapaFresh.indexOf('swap_bloco_') === 0 ? toInt(etapaFresh.split('_')[2]) : 0

        // ---- RETOMADA SEGURA ------------------------------------------------
        // So zera `vendas` quando o swap REALMENTE nao comecou. Se a etapa ja
        // indica bloco copiado, RETOMA de onde parou — nunca zera de novo, que
        // era o que destruia a base quando o swap era repetido.
        // 0.0.532 - jaNoSwap vem SO de swapStep, ja recalculado sob a trava.
        // Antes lia `current.etapa` (lido ANTES da trava): dois requests viam
        // "swap_iniciando"/bloco 0, ambos zeravam vendas e um apagava o que o
        // outro inserira. E esse o caminho que deixou 5.000 de 143.061 linhas.
        const jaNoSwap = swapStep > 0

        if (swapStep === 0 && !jaNoSwap) {
          setStatus({
            etapa: 'swap_iniciando',
            mensagem: 'Iniciando troca segura da base de vendas...',
          })
          // PERF 0.0.551 — o DELETE era o gargalo (243 s medidos em 04/12).
          // `vendas` carrega ~20 índices e cada linha removida atualiza todos
          // eles. Capturamos o SQL dos índices, derrubamos, apagamos e
          // recriamos: recriar índice em tabela vazia é quase instantâneo.
          // Se a captura falhar, cai no comportamento anterior (só apaga).
          const t0DelVendas = Date.now()
          const indSql = []
          try {
            const idx = arrayOf(new DynamicModel({ sql: '' }))
            $app
              .db()
              .newQuery(
                "SELECT COALESCE(sql, '') AS sql FROM sqlite_master " +
                  "WHERE type = 'index' AND tbl_name = 'vendas' AND sql IS NOT NULL AND sql != ''",
              )
              .all(idx)
            for (let ii = 0; ii < idx.length; ii++) {
              const s = String(idx[ii].sql || '')
              if (s) indSql.push(s)
            }
          } catch (capErr) {
            console.warn('[consolidar_step] leitura de indices falhou: ' + String(capErr))
          }
          let indicesDerrubados = 0
          for (let ii = 0; ii < indSql.length; ii++) {
            try {
              const nomeIdx = String(indSql[ii])
                .replace(/^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?/i, '')
                .split(/[\s(]/)[0]
                .replace(/[`"\[\]]/g, '')
              $app
                .db()
                .newQuery('DROP INDEX IF EXISTS "' + nomeIdx + '"')
                .execute()
              indicesDerrubados += 1
            } catch (dropErr) {
              console.warn('[consolidar_step] drop index falhou: ' + String(dropErr))
            }
          }
          deleteEmBlocos('vendas')
          let indicesRecriados = 0
          for (let ii = 0; ii < indSql.length; ii++) {
            try {
              $app.db().newQuery(String(indSql[ii])).execute()
              indicesRecriados += 1
            } catch (reIdxErr) {
              console.warn('[consolidar_step] recriar indice falhou: ' + String(reIdxErr))
            }
          }
          console.log(
            '[consolidar_step] vendas zerada em ' +
              (Date.now() - t0DelVendas) +
              'ms (indices: ' +
              indicesDerrubados +
              ' derrubados, ' +
              indicesRecriados +
              '/' +
              indSql.length +
              ' recriados)',
          )
        }

        if (swapStep < totalSwapSteps) {
          const swapOffset = swapStep * SWAP_CHUNK_SIZE
          const currentSwapStepNum = swapStep + 1
          const etapaSwap = 'swap_bloco_' + currentSwapStepNum + '_de_' + totalSwapSteps

          $app
            .db()
            .newQuery(
              `
          INSERT INTO vendas (
            id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe,
            data_lancamento, ultima_data_vencimento, docto_origem_destino,
            data_origem_destino, condicao_pagamento, codigo_cliente,
            nome_cliente, numero_linha, codigo_item, descricao_item,
            quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis,
            cofins, ipi, icms_partilha, total_linha, utilizacao,
            nome_vendedor, custo_item, nome_filial, conta, estado, cidade,
            grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam,
            numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete,
            total_nf_novo, valor_liquido, custo_total, classificacao,
            vendedor_revenda, grupo_item, vendedor_cliente, origem,
            tem_netsales,
            status_cadastro, tipo_pn, tipo_cliente,
            data_carga, created, updated
          )
          SELECT
            id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe,
            data_lancamento, ultima_data_vencimento, docto_origem_destino,
            data_origem_destino, condicao_pagamento, codigo_cliente,
            nome_cliente, numero_linha, codigo_item, descricao_item,
            quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis,
            cofins, ipi, icms_partilha, total_linha, utilizacao,
            nome_vendedor, custo_item, nome_filial, conta, estado, cidade,
            grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam,
            numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete,
            total_nf_novo, valor_liquido, custo_total, classificacao,
            vendedor_revenda, grupo_item, vendedor_cliente, origem,
            tem_netsales,
            status_cadastro, tipo_pn, tipo_cliente,
            data_carga, created, updated
          FROM vendas_staging
          WHERE SUBSTR(TRIM(COALESCE(data_lancamento, '')), 1, 10) >= {:inicioJanela}
          ORDER BY rowid ASC
          LIMIT {:limit} OFFSET {:offset};
        `,
            )
            .bind({
              inicioJanela: getJanelaDinamica().inicioISO,
              limit: SWAP_CHUNK_SIZE,
              offset: swapOffset,
            })
            .execute()

          // 0.0.532 - marca DEPOIS do insert: se o insert falhar, a etapa continua
          // apontando para ESTE bloco e a retomada o refaz, em vez de pula-lo.
          setStatus({
            etapa: etapaSwap,
            mensagem:
              'Transferindo staging para vendas (bloco ' +
              currentSwapStepNum +
              ' de ' +
              totalSwapSteps +
              ')...',
          })

          const isLastSwapStep = currentSwapStepNum >= totalSwapSteps
          if (!isLastSwapStep) {
            // Yield: dentro da mesma requisição processa no máx. 2 blocos de swap
            // (ou para antes se a janela de tempo estourar) e devolve o controle
            // ao painel — a fase de swap não pode monopolizar o banco.
            const elapsedSw = Date.now() - swReqStart
            const nextSwapStep = currentSwapStepNum
            const canContinueSwap =
              nextSwapStep < totalSwapSteps &&
              nextSwapStep - swapStep < SWAP_MAX_STEPS_PER_REQUEST &&
              elapsedSw < STEP_MAX_WINDOW_MS
            if (canContinueSwap) {
              // 0.0.532 - a etapa NAO e marcada antes do insert (ver abaixo).
              const swOffset2 = nextSwapStep * SWAP_CHUNK_SIZE
              $app
                .db()
                .newQuery(
                  `
          INSERT INTO vendas (id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe,
            data_lancamento, ultima_data_vencimento, docto_origem_destino,
            data_origem_destino, condicao_pagamento, codigo_cliente,
            nome_cliente, numero_linha, codigo_item, descricao_item,
            quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis,
            cofins, ipi, icms_partilha, total_linha, utilizacao,
            nome_vendedor, custo_item, nome_filial, conta, estado, cidade,
            grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam,
            numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete,
            total_nf_novo, valor_liquido, custo_total, classificacao,
            vendedor_revenda, grupo_item, vendedor_cliente, origem,
            tem_netsales,
            status_cadastro, tipo_pn, tipo_cliente,
            data_carga, created, updated
          )
          SELECT id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe,
            data_lancamento, ultima_data_vencimento, docto_origem_destino,
            data_origem_destino, condicao_pagamento, codigo_cliente,
            nome_cliente, numero_linha, codigo_item, descricao_item,
            quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis,
            cofins, ipi, icms_partilha, total_linha, utilizacao,
            nome_vendedor, custo_item, nome_filial, conta, estado, cidade,
            grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam,
            numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete,
            total_nf_novo, valor_liquido, custo_total, classificacao,
            vendedor_revenda, grupo_item, vendedor_cliente, origem,
            tem_netsales,
            status_cadastro, tipo_pn, tipo_cliente,
            data_carga, created, updated
          FROM vendas_staging
          WHERE SUBSTR(TRIM(COALESCE(data_lancamento, '')), 1, 10) >= {:inicioJanela}
          ORDER BY rowid ASC
          LIMIT {:limit} OFFSET {:offset};
        `,
                )
                .bind({
                  inicioJanela: getJanelaDinamica().inicioISO,
                  limit: SWAP_CHUNK_SIZE,
                  offset: swOffset2,
                })
                .execute()
              // 0.0.532 - marca DEPOIS do insert (mesmo motivo do bloco anterior).
              setStatus({
                etapa: 'swap_bloco_' + (nextSwapStep + 1) + '_de_' + totalSwapSteps,
                mensagem:
                  'Transferindo staging para vendas (bloco ' +
                  (nextSwapStep + 1) +
                  ' de ' +
                  totalSwapSteps +
                  ')...',
              })
              console.log(
                '[consolidar_step] swap blocos ' +
                  (swapStep + 1) +
                  '-' +
                  (nextSwapStep + 1) +
                  '/' +
                  totalSwapSteps +
                  ' em ' +
                  (Date.now() - swReqStart) +
                  'ms (yield de 2 blocos)',
              )
              return e.json(200, {
                success: true,
                done: false,
                swap_step: nextSwapStep + 1,
                total_swap_steps: totalSwapSteps,
                status: getStatus(),
              })
            }

            console.log(
              '[consolidar_step] swap bloco ' +
                currentSwapStepNum +
                '/' +
                totalSwapSteps +
                ' em ' +
                (Date.now() - swReqStart) +
                'ms (yield: janela de tempo)',
            )
            return e.json(200, {
              success: true,
              done: false,
              swap_step: currentSwapStepNum,
              total_swap_steps: totalSwapSteps,
              status: getStatus(),
            })
          }
        }

        // Concluiu todos os blocos de swap
        const t0SwapFim = Date.now()
        deleteEmBlocos('vendas_staging')
        console.log('[consolidar_step] staging limpo em ' + (Date.now() - t0SwapFim) + 'ms')
        // Consolidação concluída: invalida o cache de opções dinâmicas dos filtros
        // (30 min) e o cache do dashboard (5 min) para refletir os dados novos.
        try {
          if (typeof globalThis !== 'undefined' && globalThis.__skipFilterOptionsCache) {
            globalThis.__skipFilterOptionsCache = new Map()
            console.log(
              'consolidar_vendas: __skipFilterOptionsCache invalidado (consolidação concluída)',
            )
          }
        } catch (cacheErr) {
          console.warn('consolidar_vendas: falha ao invalidar cache de opções:', cacheErr)
        }
        try {
          if (typeof globalThis !== 'undefined' && globalThis.__skipDashboardCache) {
            globalThis.__skipDashboardCache.clear()
            console.log(
              'consolidar_vendas: __skipDashboardCache invalidado (consolidação concluída)',
            )
          }
        } catch (dashCacheErr) {
          console.warn('consolidar_vendas: falha ao invalidar cache do dashboard:', dashCacheErr)
        }

        setStatus({
          status: 'completed',
          etapa: 'concluido',
          lote_atual: totalBatches,
          registros_processados: stagingCount,
          total_registros: stagingCount,
          mensagem:
            'Consolidação de vendas concluída com sucesso (' + stagingCount + ' registros).',
          finished_at: new Date().toISOString(),
        })
        // Lock liberado ao final (sucesso). 0.0.510 — CAS início→fim.
        // GUARDA INLINE: consolidarLockRelease vive neste arquivo.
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

    // Processa lote atual
    const offset = batchIdx * BATCH_SIZE
    const etapa = 'gravar_lote_' + (batchIdx + 1) + '_de_' + totalBatches

    setStatus({
      status: 'in_progress',
      etapa: etapa,
      lote_atual: batchIdx,
      mensagem: 'Processando lote ' + (batchIdx + 1) + ' de ' + totalBatches + '...',
    })

    // Seleciona os registros consolidados deste lote
    // FONTE ÚNICA NetSales_v4: n = netsales (carga v4); p = produtos (grupo do
    // item por codigo_item); tc = tipos_cliente (tipo do cliente por codigo_pn).
    // Vendedor: coluna "Revenda" da planilha; quando vazia (venda direta),
    // cai para o próprio cliente -> regra de Não Comissionado (vendedor = cliente).
    const batchSelectSql =
      'SELECT ' +
      "  ('r' || substr(hex(randomblob(7)), 1, 14)) AS id, " +
      "  COALESCE(NULLIF(TRIM(n.tipo), ''), 'NF') AS tipo_documento, " +
      "  '' AS nf_entrega_futura, " +
      '  n.chave_documento AS numero_sap, n.serial AS numero_nfe, ' +
      '  n.docdate AS data_lancamento, ' +
      "  '' AS ultima_data_vencimento, '' AS docto_origem_destino, '' AS data_origem_destino, " +
      "  '' AS condicao_pagamento, n.codigo_cliente, n.nome_cliente, " +
      // numero_linha = ocorrência da linha dentro do grupo da chave de dedupe.
      // Precisa ser propagado de `netsales` (antes era 0.0 fixo), senão as
      // linhas repetidas do mesmo item na mesma nota chegam à base `vendas`
      // indistinguíveis e voltam a ser fundidas em relatórios/agrupamentos.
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
      // Serial da máquina: vem da carga do export SAP (coluna "Nr. de Serie do
      // Item" em netsales.serial_equipamento). Pode ser lista ("A,B") quando a
      // nota lançou 2 máquinas numa linha só, por isso é texto.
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

      const selectStartMs = Date.now()
      $app
        .db()
        .newQuery(batchSelectSql)
        .bind({
          limit: BATCH_SIZE,
          offset: offset,
        })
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

      // PERF (incidente 03/12 02:59 UTC): antes, cada INSERT/save gravava em
      // AUTOCOMMIT (1 fsync por linha) — 10 mil transações de 1 linha seguravam
      // o lock de escrita por dezenas de segundos e o dashboard/stats entrava
      // em fila (504 de 27-30s). Agora: UMA transação CURTA por lote (commit
      // único ao fim do lote, já com lote reduzido, 2000 linhas). Mesmas
      // linhas, mesmos campos, mesma ordem — nada muda no resultado, só na
      // duração do lock. Nunca uma transação atravessa vários lotes: o
      // commit acontece ao fim de CADA lote, antes da resposta do step.
      $app.runInTransaction((txApp) => {
        for (let i = 0; i < calculatedRows.length; i++) {
          const row = calculatedRows[i]
          const dataLanc = (row.data_lancamento || '').toString().trim()
          const foraDaJanela = isForaDaJanela(dataLanc)

          if (foraDaJanela) {
            // Roteia para vendas_historico por chave composta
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
            // Preserva proveniência do cálculo de consolidação
            record.set('tem_netsales', toInt(row.tem_netsales) === 1)
            record.set('status_cadastro', (row.status_cadastro || '').toString().trim())
            record.set('tipo_pn', (row.tipo_pn || '').toString().trim())
            record.set('tipo_cliente', (row.tipo_cliente || '').toString().trim())

            txApp.save(record)
          } else {
            // Dentro da janela dinâmica -> grava no staging de vendas para fluxo normal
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
    // Lock liberado em falha de lote (regra: início→fim, sucesso OU falha).
    // GUARDA INLINE: consolidarLockRelease vive neste arquivo.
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

// 0.0.515 — publica os 3 handlers no globalThis (validações in-process usam
// $app e chamam os handlers REAIS, nunca HTTP).
globalThis.__consolidarHandler = __consolidarHandler
globalThis.__consolidarStatusHandler = __consolidarStatusHandler
globalThis.__consolidarStepHandler = __consolidarStepHandler

routerAdd('POST', '/backend/v1/vendas/consolidar', __consolidarHandler)
routerAdd('GET', '/backend/v1/vendas/consolidar/status', __consolidarStatusHandler)
routerAdd('POST', '/backend/v1/vendas/consolidar/step', __consolidarStepHandler)

// Endpoint: POST /backend/v1/vendas/reconstruir-resumos
// Reconstrói as 3 tabelas de resumo SQLite (resumo_vendas_mensal, resumo_clientes_ativos, resumo_vendas_uf_regiao)
// de forma modular por etapa, evitando timeouts HTTP de requisições monolíticas com centenas de milhares de linhas.
//
// Suporta:
// - Sem parâmetro ou step='all': executa todo o fluxo (para rotinas de cron / cli)
// - step='setup': cria tabelas e índices se não existirem
// - step='vendas_mensal_init': limpa resumo_vendas_mensal
// - step='vendas_mensal_ano': processa resumo_vendas_mensal para um ano específico (ex: ano=2026)
// - step='clientes_ativos': processa resumo_clientes_ativos completo
// - step='vendas_uf_regiao': processa resumo_vendas_uf_regiao completo
// - step='list_anos': descobre anos presentes na tabela vendas
routerAdd('POST', '/backend/v1/vendas/reconstruir-resumos', (e) => {
  // 0.0.513 — guarda admin/serviço obrigatória (rota de escrita).
  // GUARDA INLINE (0.0.515): helpers vivem DENTRO do corpo deste callback.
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
    // THROW (0.0.515): no JSVM e.json() retorna null — o antigo
    // `return guardErr` descartava o erro e prosseguia (vazava dados no 401).
    if (modo === 'admin') requireRoleRoute(e, 'admin')
    else requireAuthRoute(e)
    try {
      auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
    } catch (_) {}
    return null
  }

  consolidarGuard(e, 'admin')

  const startTime = Date.now()
  const nowIso = new Date().toISOString()
  let stage = 'iniciar'

  const ensureTablesAndIndexes = () => {
    stage = 'garantir_tabelas_resumo'
    $app
      .db()
      .newQuery(
        `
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
      `,
      )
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
      .newQuery(
        `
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
      `,
      )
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
      .newQuery(
        `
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
      `,
      )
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
  }

  const runVendasMensalAno = (ano) => {
    stage = 'resumo_vendas_mensal_ano_' + ano
    const anoInt = parseInt(ano, 10)
    const anoStr = String(anoInt)
    const startDate = anoStr + '-01-01'
    const endDate = anoStr + '-12-31 23:59:59'

    // Limpa registros do ano antes de inserir para idempotência
    $app
      .db()
      .newQuery('DELETE FROM resumo_vendas_mensal WHERE ano = {:ano}')
      .bind({ ano: anoInt })
      .execute()

    $app
      .db()
      .newQuery(
        `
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
        WHERE data_lancamento >= {:startDate} AND data_lancamento <= {:endDate}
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
      `,
      )
      .bind({
        now: nowIso,
        startDate: startDate,
        endDate: endDate,
      })
      .execute()
  }

  const runClientesAtivos = () => {
    stage = 'resumo_clientes_ativos'
    $app.db().newQuery('DELETE FROM resumo_clientes_ativos').execute()
    $app
      .db()
      .newQuery(
        `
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
      `,
      )
      .bind({ now: nowIso })
      .execute()
  }

  const runVendasUfRegiao = () => {
    stage = 'resumo_vendas_uf_regiao'
    $app.db().newQuery('DELETE FROM resumo_vendas_uf_regiao').execute()
    $app
      .db()
      .newQuery(
        `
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
      `,
      )
      .bind({ now: nowIso })
      .execute()
  }

  try {
    let body = {}
    try {
      const parsed = e.requestInfo().body
      if (parsed && typeof parsed === 'object') body = parsed
    } catch (_) {}

    const step = (body.step || e.request.url.query().get('step') || 'all').trim()
    const targetAno = body.ano || e.request.url.query().get('ano')

    if (step === 'setup') {
      ensureTablesAndIndexes()
      return e.json(200, {
        success: true,
        step: 'setup',
        message: 'Tabelas e índices de resumo configurados com sucesso.',
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'list_anos') {
      ensureTablesAndIndexes()
      stage = 'descobrir_anos'
      const rows = arrayOf(new DynamicModel({ ano: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano FROM vendas WHERE data_lancamento IS NOT NULL AND data_lancamento >= '2015-01-01' ORDER BY ano ASC",
        )
        .all(rows)
      const anos = []
      for (let i = 0; i < rows.length; i++) {
        const a = parseInt(rows[i].ano, 10)
        if (a && a >= 2015) anos.push(a)
      }
      return e.json(200, {
        success: true,
        step: 'list_anos',
        anos: anos,
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'vendas_mensal_init') {
      ensureTablesAndIndexes()
      stage = 'vendas_mensal_init'
      $app.db().newQuery('DELETE FROM resumo_vendas_mensal').execute()
      return e.json(200, {
        success: true,
        step: 'vendas_mensal_init',
        message: 'Tabela resumo_vendas_mensal limpa com sucesso.',
        durationMs: Date.now() - startTime,
      })
    }

    if (step === 'vendas_mensal_ano') {
      ensureTablesAndIndexes()
      const anoVal = parseInt(targetAno, 10)
      if (!anoVal || isNaN(anoVal)) {
        return e.json(400, {
          success: false,
          error: "O parâmetro 'ano' é obrigatório para step='vendas_mensal_ano'.",
          stage: 'validar_ano',
        })
      }
      runVendasMensalAno(anoVal)
      return e.json(200, {
        success: true,
        step: 'vendas_mensal_ano',
        ano: anoVal,
        message: 'Resumo mensal do ano ' + anoVal + ' processado com sucesso.',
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

    // Fluxo monolítico legado (step === 'all')
    ensureTablesAndIndexes()
    stage = 'resumo_vendas_mensal'
    $app.db().newQuery('DELETE FROM resumo_vendas_mensal').execute()
    // Processa por anos sequencialmente no backend para não estourar locks
    const rowsAnos = arrayOf(new DynamicModel({ ano: '' }))
    $app
      .db()
      .newQuery(
        "SELECT DISTINCT CAST(substr(data_lancamento, 1, 4) AS INTEGER) AS ano FROM vendas WHERE data_lancamento IS NOT NULL AND data_lancamento >= '2015-01-01' ORDER BY ano ASC",
      )
      .all(rowsAnos)
    for (let i = 0; i < rowsAnos.length; i++) {
      const a = parseInt(rowsAnos[i].ano, 10)
      if (a && a >= 2015) {
        runVendasMensalAno(a)
      }
    }
    runClientesAtivos()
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
