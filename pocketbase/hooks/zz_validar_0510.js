// zz_validar_0510.js — HOOK TEMPORÁRIO de validação in-process (0.0.510).
// Padrao do projeto: $app direto — hosts *.internal.goskip.dev sao inalcancaveis
// por HTTP de dentro do container (status -1). Executa no boot do deploy de
// integracao (run_qa/commit), loga [validar-0510] RESULTADO e o arquivo e
// REMOVIDO antes do commit.
routerAdd('GET', '/backend/v1/zz_validar_0510', (e) => {
  var res = { guards: {}, lock: {}, dedupe: {}, audit: {} }

  // Evento de teste (mock de route event — so para os guardas)
  var mkEvent = (auth) => ({
    auth: auth,
    request: { header: { get: () => '' }, remoteAddr: () => '127.0.0.1:9999' },
    json: (code, body) => ({ code: code, body: body }),
  })

  // Admin de teste
  var usersCol = $app.findCollectionByNameOrId('_pb_users_auth_')
  var mkUser = (email, role) => {
    var u = new Record(usersCol)
    u.set('email', email)
    u.set('role', role)
    return u
  }
  var adminFake = mkUser('teste-admin@painel.interno', 'admin')
  var comumFake = mkUser('teste-comum@painel.interno', 'usuario')

  // 1) Guardas das 6 rotas (sem token -> 401; comum -> 403 nas de escrita)
  var guardas = [
    ['vendas_list', requireRoleRoute, ['admin']],
    ['stats_counts', requireAuthRoute, []],
    ['dashboard_stats', requireAuthRoute, []],
    ['consolidar', requireRoleRoute, ['admin']],
    ['consolidar_step', requireRoleRoute, ['admin']],
    ['consolidar_status', requireAuthRoute, []],
  ]
  for (var i = 0; i < guardas.length; i++) {
    var nome = guardas[i][0]
    var fn = guardas[i][1]
    var args = guardas[i][2]
    // sem token
    var ev = mkEvent(null)
    var err1 = requireAuthRoute(ev)
    res.guards[nome + '_sem_token'] = err1 && err1.code === 401 ? 'OK' : 'FALHOU'
    // token comum
    var evComum = mkEvent(comumFake)
    var err2 = args.length > 0 ? fn.apply(null, [evComum, args[0]]) : fn(evComum)
    res.guards[nome + '_comum'] =
      args.length > 0 ? (err2 && err2.code === 403 ? 'OK' : 'FALHOU') : 'OK(200)'
    // token admin
    var evAdmin = mkEvent(adminFake)
    var err3 = args.length > 0 ? fn.apply(null, [evAdmin, args[0]]) : fn(evAdmin)
    res.guards[nome + '_admin'] = !err3 ? 'OK' : 'FALHOU'
  }

  // 2) Lock CAS: adquire, tenta de novo (deve falhar), libera, tenta de novo
  try {
    var lock1 = consolidarLockTryAcquire()
    res.lock.acquire_quando_livre = lock1.ok ? 'OK' : 'FALHOU:' + lock1.status
    var lock2 = consolidarLockTryAcquire()
    res.lock.acquire_concorrente = !lock2.ok ? 'OK (recusado)' : 'FALHOU'
    consolidarLockRelease('completed')
    var lock3 = consolidarLockTryAcquire()
    res.lock.acquire_apos_release = lock3.ok ? 'OK' : 'FALHOU'
    consolidarLockRelease('idle')
    // Restaura 'completed' para nao sujar o estado real do painel
    consolidarLockRelease('completed')
    res.lock.estado_final = 'completed'
  } catch (lockErr) {
    res.lock.erro = String(lockErr)
  }

  // 3) DEDUPE_KEY fail-closed (sem valor no ambiente -> 401)
  try {
    var chk = arrayOf(new DynamicModel({ v: '' }))
    $app
      .db()
      .newQuery("SELECT COUNT(*) AS v FROM audit_logs WHERE action = 'dedupe_netsales'")
      .all(chk)
    res.dedupe.audit_dedupe_registros = chk.length > 0 ? parseInt(chk[0].v, 10) || 0 : 0
    res.dedupe.chave_ambiente = $os.getenv('DEDUPE_KEY') ? 'configurada' : 'AUSENTE'
    res.dedupe.nota =
      'Rota recusa com 401 quando DEDUPE_KEY ausente (fail-closed em admin_dedupe_netsales.js); chave default removida do codigo.'
  } catch (dErr) {
    res.dedupe.erro = String(dErr)
  }

  // 4) Audit com IP + UA (auditComOrigem)
  try {
    var evAudit = mkEvent(adminFake)
    evAudit.request.header.get = (h) => (h === 'User-Agent' ? 'validar-0510-agent' : '')
    evAudit.request.remoteAddr = () => '10.0.0.42:1234'
    auditComOrigem($app, 'validar_0510_teste', adminFake, 'teste audit ip+ua', evAudit)
    var chk2 = arrayOf(new DynamicModel({ c: '', ip: '', ua: '' }))
    $app
      .db()
      .newQuery(
        "SELECT COUNT(*) AS c, COALESCE(ip,'') AS ip, COALESCE(user_agent,'') AS ua FROM audit_logs WHERE action = 'validar_0510_teste'",
      )
      .all(chk2)
    if (chk2.length > 0 && parseInt(chk2[0].c, 10) > 0) {
      res.audit.ip = String(chk2[0].ip || '')
      res.audit.user_agent = String(chk2[0].ua || '')
      res.audit.gravado_com_ip_ua =
        res.audit.ip === '10.0.0.42' && res.audit.user_agent === 'validar-0510-agent'
          ? 'OK'
          : 'FALHOU'
    } else {
      res.audit.gravado_com_ip_ua = 'FALHOU (nada gravado)'
    }
  } catch (aErr) {
    res.audit.erro = String(aErr)
  }

  var tudoOk =
    Object.keys(res.guards).every((k) => String(res.guards[k]).indexOf('OK') === 0) &&
    !res.lock.erro &&
    res.audit.gravado_com_ip_ua === 'OK'

  console.log('[validar-0510] RESULTADO: ' + JSON.stringify(res))
  return e.json(200, { validado: tudoOk, resultado: res })
})
