// consolidar_guards.js — Guardas da consolidação de vendas (AUTÔNOMO, 0.0.514).
//
// GUARDA INLINE (globalThis não cruza arquivos neste runtime) — tudo que os
// handlers de consolidar_vendas.js precisam vive DENTRO deste arquivo (e é
// copiado para dentro dele); nada é lido de route_guards.js via globalThis.
//
// Guardas (padrão admin/reset-bases):
//   POST /backend/v1/vendas/consolidar       -> token + role admin|servico (403 p/ não-admin)
//   POST /backend/v1/vendas/consolidar/step  -> token + role admin|servico (403 p/ não-admin)
//   GET  /backend/v1/vendas/consolidar/status-> apenas token (leitura)
//
// Lock CAS (furo (i),(ii),(iii) medidos na guarda otimista de 5 min):
//   - comparação-e-troca ATÔMICA na linha de status: UPDATE ... SET status='in_progress'
//     WHERE id=1 AND status <> 'in_progress' — quem afeta 0 linhas perde (409).
//     No SQLite o UPDATE é serializado, então dois POSTs simultâneos: só um vence.
//   - cobre o estado 'completed' (nenhum dos dois "vê completed e reseta") e a
//     fase de swap (status segue 'in_progress' do início ao fim da consolidação).
//   - sem expiração de 5 min: 'error' e 'idle' LIBERAM um novo início (o operador
//     pode reter/retomar após falha), 'in_progress' NUNCA libera — o progresso é
//     retomado pelo /step, não reiniciado.
//   - liberado ao final (sucesso ou falha): setStatusFinal marca 'completed'/'error'.
//
// NÃO muda: join/dedupe do consolidador (RacNew mestra, dedupe por chave_documento+
// serial+docdate+codigo_cliente+codigo_item), ids/rotas dos endpoints.

// ---- Guardas inline (copiadas de route_guards.js) ---------------------------
// 0.0.517 — padrão THROW (ApiError): no JSVM `return e.json()` devolve null e
// NUNCA interrompe o handler — a guarda lança em vez de retornar erro.
var requireAuthRoute = (e) => {
  if (!e.auth) {
    throw new ApiError(401, 'Autenticação obrigatória.')
  }
  return null
}

var requireRoleRoute = (e, role) => {
  requireAuthRoute(e)
  var userRole = String(e.auth.get('role') || '')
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

var getClientIp = (e) => {
  try {
    var h = e.request.header
    var fwd = h.get('X-Forwarded-For')
    if (fwd) {
      var parts = String(fwd).split(',')
      var first = String(parts[0] || '').trim()
      if (first) return first
    }
    var real = h.get('X-Real-IP')
    if (real) return String(real).trim()
    return String(e.request.remoteAddr() || '').trim()
  } catch (_) {
    return ''
  }
}

var getUserAgent = (e) => {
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
var auditComOrigem = (app, action, authRecord, details, e) => {
  try {
    var logsCol = app.findCollectionByNameOrId('audit_logs')
    var record = new Record(logsCol)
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
      record.set('ip', getClientIp(e))
    } catch (_) {}
    try {
      record.set('user_agent', getUserAgent(e))
    } catch (_) {}
    app.save(record)
    return true
  } catch (errAudit) {
    console.warn('[consolidar_guards] auditoria falhou:', errAudit)
    return false
  }
}

// Guarda das rotas de consolidar. Lança ApiError quando bloqueia (padrão THROW
// 0.0.517) e retorna null quando libera. Grava audit com IP + user-agent em
// TODA chamada — aceita ou recusada.
var consolidarGuard = (e, modo) => {
  // modo: 'admin' (consolidar/step) ou 'leitura' (status).
  // Padrão THROW: a guarda lança ApiError em vez de devolver resposta de erro.
  try {
    if (modo === 'admin') requireRoleRoute(e, 'admin')
    else requireAuthRoute(e)
    auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
  } catch (guardThrow) {
    try {
      auditComOrigem(
        $app,
        'consolidar_' + modo + '_negado',
        e.auth,
        'consolidar/' + modo + ' sem permissão (401/403)',
        e,
      )
    } catch (_) {}
    throw guardThrow
  }
  return null
}

// Tenta capturar o lock (CAS atômico na linha de status id=1).
// Retorna { ok: true } ou { ok: false, status: <status atual> }.
var consolidarLockTryAcquire = () => {
  $app
    .db()
    .newQuery(
      "UPDATE vendas_consolidacao_status SET status = 'in_progress', updated_at = {:now} " +
        "WHERE id = 1 AND status <> 'in_progress'",
    )
    .bind({ now: new Date().toISOString() })
    .execute()
  // Quantas linhas a UPDATE afetou? (0 = outra consolidação venceu a corrida)
  const r = arrayOf(new DynamicModel({ changes: '' }))
  $app.db().newQuery('SELECT changes() AS changes').all(r)
  const affected = r.length > 0 ? parseInt(r[0].changes, 10) || 0 : 0
  if (affected > 0) return { ok: true }
  const st = arrayOf(new DynamicModel({ status: '' }))
  $app
    .db()
    .newQuery("SELECT COALESCE(status, '') AS status FROM vendas_consolidacao_status WHERE id = 1")
    .all(st)
  return {
    ok: false,
    status: st.length > 0 ? String(st[0].status || 'in_progress') : 'in_progress',
  }
}

// Libera o lock ao final da consolidação (sucesso ou falha). Idempotente.
var consolidarLockRelease = (statusFinal) => {
  $app
    .db()
    .newQuery(
      'UPDATE vendas_consolidacao_status SET status = {:st}, updated_at = {:now} ' +
        "WHERE id = 1 AND status = 'in_progress'",
    )
    .bind({ st: statusFinal || 'completed', now: new Date().toISOString() })
    .execute()
}
