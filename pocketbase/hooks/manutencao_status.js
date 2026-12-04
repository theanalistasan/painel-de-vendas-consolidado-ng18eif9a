// manutencao_status.js — estado público de manutenção para a tela de aviso.
//
// POR QUE EXISTE: durante a sincronização com o SAP e durante a consolidação a
// aplicação fica indisponível. A tela de aviso substitui o painel e precisa
// saber, SEM token (o usuário pode nem estar logado), quando o processo começou
// e quando terminou — e então voltar sozinha.
//
// FONTES CONSULTADAS:
//   1. Consolidação: `vendas_consolidacao_status.status = 'in_progress'`
//      (já existia; é a mesma que a tela Importar acompanha).
//   2. Coleta SAP: tabela `manutencao_sap` (id=1), marcada pelo disparo manual
//      e com validade (`expira_em`) para não prender a tela se o processo
//      morrer sem limpar.
//
// ROTAS (todas inline — o JSVM não compartilha escopo com callbacks):
//   GET  /backend/v1/manutencao/status  -> público, usado pela tela de aviso
//   POST /backend/v1/manutencao/sap     -> admin|serviço|X-Sap-Sync-Key
//                                          body {ativo:true|false, minutos:20}
//   POST /backend/v1/manutencao/liberar-lock -> admin|serviço, libera na mão o
//                                          lock de consolidação preso
//
// SALVAGUARDA PERMANENTE (incidentes 03/12 03:32 e 04/12 20:32 — 2x na semana):
// o GET de status também AUTO-LIBERA um lock de consolidação sem progresso há
// 30+ minutos. Medido em produção: cada lote grava a cada ~1s (updated_at
// acompanha) e o swap inteiro leva ~1-2 min (RENAME, 48s medido em 04/12) —
// 30 min sem progresso só acontece com o handler morto. Assim a tela volta
// sozinha, sem migração manual, e o log registra a liberação.

routerAdd('GET', '/backend/v1/manutencao/status', (e) => {
  let ativo = false
  let tipo = ''
  let etapa = ''
  let mensagem = ''
  let percentual = 0
  let iniciado = ''

  // 1) Consolidação de vendas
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
        started_at: '',
        updated_at: '',
      }),
    )
    // Sem .bind(): o runtime recusou argumentos nomeados em COALESCE (medido em
    // 04/12) e o erro caía no catch silencioso abaixo, fazendo a consolidação
    // em andamento passar despercebida pela tela de aviso.
    $app
      .db()
      .newQuery(
        "SELECT COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
          'COALESCE(lote_atual, 0) AS lote_atual, COALESCE(total_lotes, 0) AS total_lotes, ' +
          'COALESCE(registros_processados, 0) AS registros_processados, ' +
          'COALESCE(total_registros, 0) AS total_registros, ' +
          "COALESCE(mensagem, '') AS mensagem, COALESCE(started_at, '') AS started_at, " +
          "COALESCE(updated_at, '') AS updated_at " +
          'FROM vendas_consolidacao_status WHERE id = 1',
      )
      .all(rows)
    if (rows.length > 0 && String(rows[0].status) === 'in_progress') {
      // Salvaguarda: lock sem progresso há 30+ min = handler morto. Libera na
      // hora (reset completo do registro + trava do swap) e responde livre
      // já nesta chamada. Valores interpolados de propósito: timestamp ISO
      // gerado aqui — o .bind() deste runtime recusou args nomeados.
      const ultimoToque =
        Date.parse(String(rows[0].updated_at || '')) ||
        Date.parse(String(rows[0].started_at || '')) ||
        0
      const LIMITE_MIN = 30
      const semProgressoMin = ultimoToque > 0 ? Math.round((Date.now() - ultimoToque) / 60000) : -1
      if (ultimoToque > 0 && Date.now() - ultimoToque > LIMITE_MIN * 60 * 1000) {
        try {
          $app
            .db()
            .newQuery(
              "UPDATE vendas_consolidacao_status SET status = 'idle', etapa = '', " +
                'lote_atual = 0, total_lotes = 0, registros_processados = 0, total_registros = 0, ' +
                "mensagem = '', erro = '', data_carga = '', started_at = '', finished_at = '', " +
                "updated_at = '" +
                new Date().toISOString() +
                "' " +
                "WHERE id = 1 AND status = 'in_progress'",
            )
            .execute()
          try {
            $app.db().newQuery('DELETE FROM consolidacao_swap_lock WHERE id = 1').execute()
          } catch (_) {}
          console.log(
            '[manutencao_status] AUTO-LIBERACAO: lock de consolidacao preso em "' +
              String(rows[0].etapa || '') +
              '" sem progresso ha ' +
              semProgressoMin +
              ' min — resetado para idle (salvaguarda ' +
              LIMITE_MIN +
              ' min)',
          )
        } catch (errAuto) {
          console.warn('[manutencao_status] auto-liberacao falhou: ' + String(errAuto))
        }
      } else {
        ativo = true
        tipo = 'consolidacao'
        etapa = String(rows[0].etapa || '')
        mensagem = String(rows[0].mensagem || '')
        iniciado = String(rows[0].started_at || '')
        const lotes = parseInt(rows[0].total_lotes, 10) || 0
        const loteAtual = parseInt(rows[0].lote_atual, 10) || 0
        const totalReg = parseInt(rows[0].total_registros, 10) || 0
        const proc = parseInt(rows[0].registros_processados, 10) || 0
        if (etapa.indexOf('swap_bloco_') === 0) {
          // fase de swap: mostra o bloco
          const partes = etapa.split('_')
          const b = parseInt(partes[2], 10) || 0
          const t = parseInt(partes[4], 10) || 1
          percentual = Math.min(99, Math.round((b / t) * 100))
        } else if (totalReg > 0) {
          percentual = Math.min(99, Math.round((proc / totalReg) * 100))
        } else if (lotes > 0) {
          percentual = Math.min(99, Math.round((loteAtual / lotes) * 100))
        }
      }
    }
  } catch (_) {}

  // 2) Sincronização com o SAP (marcador com validade)
  if (!ativo) {
    try {
      const m = arrayOf(
        new DynamicModel({ ativo: '', mensagem: '', iniciado_em: '', expira_em: '' }),
      )
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(ativo, 0) AS ativo, COALESCE(mensagem, '') AS mensagem, " +
            "COALESCE(iniciado_em, '') AS iniciado_em, COALESCE(expira_em, '') AS expira_em " +
            'FROM manutencao_sap WHERE id = 1',
        )
        .all(m)
      if (m.length > 0 && parseInt(m[0].ativo, 10) === 1) {
        const exp = Date.parse(String(m[0].expira_em || '')) || 0
        if (!exp || Date.now() < exp) {
          ativo = true
          tipo = 'sap'
          mensagem = String(m[0].mensagem || 'Sincronizando o painel com o SAP.')
          iniciado = String(m[0].iniciado_em || '')
          etapa = 'sincronizando'
          percentual = 0
        } else {
          // expirou: limpa para não prender a tela
          try {
            $app
              .db()
              .newQuery('UPDATE manutencao_sap SET ativo = 0, updated_at = :now WHERE id = 1')
              .bind({ now: new Date().toISOString() })
              .execute()
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  return e.json(200, {
    ativo: ativo,
    tipo: tipo,
    etapa: etapa,
    mensagem: mensagem,
    percentual: percentual,
    iniciado_em: iniciado,
    verificado_em: new Date().toISOString(),
  })
})

routerAdd('POST', '/backend/v1/manutencao/sap', (e) => {
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      const r = String(e.auth.getString('role') || '').toLowerCase()
      if (r === 'admin' || r === 'servico') autorizado = true
    } catch (_) {}
  }
  if (!autorizado) {
    try {
      const expected = $secrets.get('SAP_SYNC_KEY') || ''
      const got = e.request.header.get('X-Sap-Sync-Key') || ''
      if (expected && got === expected) autorizado = true
    } catch (_) {}
  }
  if (!autorizado) {
    return e.forbiddenError('Acesso restrito: admin do painel ou X-Sap-Sync-Key.')
  }

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }
  const ligar = body.ativo !== false
  const minutos = parseInt(body.minutos, 10) || 20
  const agora = new Date()
  const expira = new Date(agora.getTime() + minutos * 60 * 1000).toISOString()
  const msg = String(body.mensagem || 'Sincronizando o painel com o SAP.')

  const msgLimpa = String(msg).replace(/'/g, "''").slice(0, 200)
  const vAtivo = ligar ? 1 : 0
  const vMsg = ligar ? "'" + msgLimpa + "'" : "''"
  const vIni = ligar ? "'" + agora.toISOString() + "'" : "''"
  const vExp = ligar ? "'" + expira + "'" : "''"
  const vNow = "'" + agora.toISOString() + "'"

  try {
    $app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO manutencao_sap (id, ativo, mensagem, iniciado_em, expira_em, updated_at) ' +
          "VALUES (1, 0, '', '', '', '')",
      )
      .execute()
    // Valores interpolados de propósito: todos são controlados aqui (0/1,
    // timestamps ISO e mensagem com aspas escapadas). O .bind() deste runtime
    // recusou os argumentos nomeados mesmo estando presentes.
    $app
      .db()
      .newQuery(
        'UPDATE manutencao_sap SET ativo = ' +
          vAtivo +
          ', mensagem = ' +
          vMsg +
          ', iniciado_em = ' +
          vIni +
          ', expira_em = ' +
          vExp +
          ', updated_at = ' +
          vNow +
          ' WHERE id = 1',
      )
      .execute()
  } catch (errUp) {
    return e.json(500, { error: String(errUp) })
  }

  return e.json(200, { ok: true, ativo: ligar, expira_em: ligar ? expira : '' })
})

// POST /backend/v1/manutencao/liberar-lock — liberação MANUAL do lock de
// consolidação preso (precedentes 03/12 03:32 e 04/12 20:32). Só admin|serviço.
// Reset completo do registro de status + trava do swap + staging. NÃO reconstrói
// o resumo do ano (faça nova consolidação ou use a migração de limpeza para
// isso) — aqui o objetivo é devolver o painel ao usuário imediatamente.
routerAdd('POST', '/backend/v1/manutencao/liberar-lock', (e) => {
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      const r = String(e.auth.getString('role') || '').toLowerCase()
      if (r === 'admin' || r === 'servico') autorizado = true
    } catch (_) {}
  }
  if (!autorizado) {
    return e.forbiddenError('Acesso restrito: admin do painel.')
  }

  const before = arrayOf(
    new DynamicModel({ status: '', etapa: '', started_at: '', updated_at: '' }),
  )
  let estadoAnterior = 'sem_registro'
  try {
    $app
      .db()
      .newQuery(
        "SELECT COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
          "COALESCE(started_at, '') AS started_at, COALESCE(updated_at, '') AS updated_at " +
          'FROM vendas_consolidacao_status WHERE id = 1',
      )
      .all(before)
    if (before.length > 0) {
      estadoAnterior =
        'status=' + String(before[0].status || '') + ' etapa=' + String(before[0].etapa || '')
    }
  } catch (_) {}

  try {
    $app
      .db()
      .newQuery(
        "UPDATE vendas_consolidacao_status SET status = 'idle', etapa = '', " +
          'lote_atual = 0, total_lotes = 0, registros_processados = 0, total_registros = 0, ' +
          "mensagem = '', erro = '', data_carga = '', started_at = '', finished_at = '', " +
          "updated_at = '" +
          new Date().toISOString() +
          "' WHERE id = 1",
      )
      .execute()
  } catch (errStatus) {
    return e.json(500, { error: 'Falha ao resetar o status: ' + String(errStatus) })
  }
  try {
    $app.db().newQuery('DELETE FROM consolidacao_swap_lock WHERE id = 1').execute()
  } catch (_) {}
  try {
    $app.db().newQuery('DELETE FROM vendas_staging').execute()
  } catch (_) {}

  console.log(
    '[manutencao_status] LIBERACAO MANUAL do lock de consolidacao (antes: ' +
      estadoAnterior +
      ') por ' +
      (e.auth ? String(e.auth.getString('email') || 'desconhecido') : 'superuser'),
  )
  return e.json(200, { ok: true, liberado: true, estado_anterior: estadoAnterior })
})
