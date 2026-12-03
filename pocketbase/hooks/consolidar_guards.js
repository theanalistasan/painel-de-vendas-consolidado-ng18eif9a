// consolidar_guards.js — Guardas + LOCK ATÔMICO (CAS) da consolidação de vendas.
//
// 0.0.510 — recomendações do Maestro (segurança/concorrência). Refatorado fora de
// consolidar_vendas.js para não crescer o arquivo principal.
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

// Guardas das 3 rotas de consolidar. Retornam a resposta de erro (verdadeira)
// quando bloqueiam, ou null quando liberam. Grava audit com IP + user-agent
// (auditComOrigem, route_guards.js) em TODA chamada — aceita ou recusada.
var __consolidarGuard = (e, modo) => {
  // modo: 'admin' (consolidar/step) ou 'leitura' (status).
  // Goja: cada arquivo de hook tem escopo próprio — os guardas chegam via
  // globalThis (publicados no fim de route_guards.js), nunca como globais implícitos.
  var __rg = globalThis.__ROUTE_GUARDS__ || {}
  var guardErr = modo === 'admin' ? __rg.requireRoleRoute(e, 'admin') : __rg.requireAuthRoute(e)
  if (guardErr) {
    try {
      __rg.auditComOrigem(
        $app,
        'consolidar_' + modo + '_negado',
        e.auth,
        'consolidar/' + modo + ' sem permissão (401/403)',
        e,
      )
    } catch (_) {}
    return guardErr
  }
  try {
    __rg.auditComOrigem($app, 'consolidar_' + modo, e.auth, 'consolidar/' + modo + ' autorizado', e)
  } catch (_) {}
  return null
}

// 0.0.511/0512 — publica no globalThis: os consumidores (consolidar_vendas.js)
// vivem em OUTRO escopo de arquivo e leem via globalThis.__CONSOLIDAR__ —
// o acesso por nome direto lança "__consolidarGuard is not defined" no Goja.
globalThis.__CONSOLIDAR__ = {
  consolidarLockTryAcquire: consolidarLockTryAcquire,
  consolidarLockRelease: consolidarLockRelease,
  consolidarGuard: __consolidarGuard,
}
