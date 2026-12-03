// route_guards.js — Guardas compartilhadas para as rotas customizadas /backend/v1/*.
//
// Contexto (0.0.509, achados do Maestro medidos em produção):
//   - Rotas como POST /backend/v1/vendas/list, GET /stats/counts,
//     POST /dashboard/stats e todo o grupo /consolidar estavam abertas sem token,
//     expondo dados reais (NF, cliente, valores) e permitindo operações destrutivas.
//   - O guard otimista da consolidação (5 min) deixava dois POSTs concorrentes
//     atravessarem a fase de swap; agora o lock é comparação-e-troca atômica na
//     linha de status (ver consolidar_vendas.js).
//
// Padrão de perfis (mesma tabela do Maestro):
//   público        -> apenas health
//   autenticado    -> leituras (vendas/list, dashboard/stats, stats/counts, consolidar/status)
//   admin/serviço  -> consolidar + admin/* (role 'servico' = usuário de automação)
//
// Uso no handler:
//   requireAuthRoute(e)            -> 401 se não autenticado, senão null
//   requireRoleRoute(e, 'admin')   -> 401/403 se não autenticado/sem perfil, senão null
//   getClientIp(e), getUserAgent(e) -> origem para audit logs
//   checkWriteRateLimit(e, 'import') -> 429 quando exceder, senão null
//
// IMPORTANTE (Goja/pb_hooks): cada arquivo de hook tem escopo PRÓPRIO — `var`
// no topo de um arquivo NÃO é visível nos outros. Tudo que outro hook usa é
// publicado em globalThis no fim deste arquivo (erro medido em produção 0.0.509:
// "requireAuthRoute is not defined" derrubava /stats/counts com 500).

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

// ---- Rate limit simples em memória por IP + nome da rota --------------------
// Janela deslizante por chave (rota:ip); guarda no máximo maxHits timestamps.
// Sem persistência: reinício do processo zera os contadores (aceitável — é uma
// trava de abuso, não de cobrança).
var __RATE_LIMIT_STATE__ = globalThis.__ROUTE_GUARDS_RATE__ || { buckets: {} }
globalThis.__ROUTE_GUARDS_RATE__ = __RATE_LIMIT_STATE__

var RATE_LIMITS = {
  consolidar: { windowMs: 60000, maxHits: 30 },
  import: { windowMs: 60000, maxHits: 30 },
}

var checkWriteRateLimit = (e, rota) => {
  var cfg = RATE_LIMITS[rota]
  if (!cfg) return null
  var now = Date.now()
  var key = rota + ':' + (getClientIp(e) || 'desconhecido')
  var b = __RATE_LIMIT_STATE__.buckets[key]
  if (!b || !b.hits || now - b.windowStart > cfg.windowMs) {
    __RATE_LIMIT_STATE__.buckets[key] = { windowStart: now, hits: [now] }
    return null
  }
  var hits = []
  for (var i = 0; i < b.hits.length; i++) {
    if (now - b.hits[i] <= cfg.windowMs) hits.push(b.hits[i])
  }
  hits.push(now)
  __RATE_LIMIT_STATE__.buckets[key] = { windowStart: b.windowStart, hits: hits }
  if (hits.length > cfg.maxHits) {
    console.warn('[route_guards] rate limit atingido:', key, 'hits=' + hits.length)
    return e.json(429, {
      error: 'Muitas requisições. Aguarde alguns instantes e tente novamente.',
    })
  }
  // Poda chaves paradas há mais de 1h para o objeto não crescer sem limite.
  for (var k in __RATE_LIMIT_STATE__.buckets) {
    var bk = __RATE_LIMIT_STATE__.buckets[k]
    if (bk && bk.windowStart && now - bk.windowStart > 3600000) {
      delete __RATE_LIMIT_STATE__.buckets[k]
    }
  }
  return null
}

// ---- Guardas de autenticação/perfil ----------------------------------------
// Retornam um "e.json(...)" de erro (verdadeiro) quando bloqueiam, ou null quando liberam.
var requireAuthRoute = (e) => {
  if (!e.auth) {
    return e.json(401, { error: 'Autenticação obrigatória.' })
  }
  return null
}

var requireRoleRoute = (e, role) => {
  var authErr = requireAuthRoute(e)
  if (authErr) return authErr
  var userRole = String(e.auth.get('role') || '')
  if (role === 'admin') {
    // role 'servico' é um perfil de serviço dedicado (automação) — tem os
    // poderes administrativos operacionais, mas continua sendo um usuário normal.
    if (userRole !== 'admin' && userRole !== 'servico') {
      return e.json(403, { error: 'Somente administradores podem executar esta operação.' })
    }
  } else if (role === 'servico') {
    if (userRole !== 'servico' && userRole !== 'admin') {
      return e.json(403, { error: 'Perfil insuficiente para esta operação.' })
    }
  }
  return null
}

// ---- Audit com origem -------------------------------------------------------
// Grava em audit_logs action + user_id/user_email/user_name + details + ip +
// user_agent (campo adicionado na migration 0023). Nunca lança: falha de
// auditoria não pode bloquear a operação principal.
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
    console.warn('[route_guards] auditoria falhou:', errAudit)
    return false
  }
}

// Exporta para os outros hooks (escopo de arquivo não cruza no Goja).
globalThis.getClientIp = getClientIp
globalThis.getUserAgent = getUserAgent
globalThis.checkWriteRateLimit = checkWriteRateLimit
globalThis.requireAuthRoute = requireAuthRoute
globalThis.requireRoleRoute = requireRoleRoute
globalThis.auditComOrigem = auditComOrigem
console.log(
  '[boot-guards] requireAuthRoute visível=SIM (inline) ' +
    (typeof requireAuthRoute === 'function' ? '(fn ok)' : '(NÃO fn)'),
)

// 0.0.511/0512 — OBJETO COMPARTILHADO: consumidores leem
// globalThis.__ROUTE_GUARDS__.requireAuthRoute etc. (o acesso por membro
// direto em globalThis quebrou em produção — "Object has no member").
globalThis.__ROUTE_GUARDS__ = {
  requireAuthRoute: requireAuthRoute,
  requireRoleRoute: requireRoleRoute,
  getClientIp: getClientIp,
  getUserAgent: getUserAgent,
  checkWriteRateLimit: checkWriteRateLimit,
  auditComOrigem: auditComOrigem,
}
