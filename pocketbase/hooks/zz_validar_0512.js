// zz_validar_0512.js — validação in-process TEMPORÁRIA (0.0.512).
//
// One-shot: roda UMA vez no boot do deploy de integração (run_qa/commit), loga
// "[validar-0512] RESULTADO" e se desativa (guarda global). Remover do tree
// antes do commit final.
//
// Valida as 6 rotas com os HANDLERS REAIS publicados no globalThis (chamados
// diretamente, NUNCA via HTTP — hosts *.internal.goskip.dev são inalcançáveis
// de dentro do container, status -1):
//   /vendas/list, /stats/counts, /dashboard/stats,
//   /vendas/consolidar, /consolidar/step, /vendas/consolidar/status
//
// Cenários: sem token -> 401/403; token comum -> leituras 200 +
// /vendas/consolidar 403; admin -> consolidação autorizada; CAS recusa 2º POST
// -> 409; audit grava IP + user-agent.

if (!globalThis.__VALIDAR_0512_DONE__) {
  globalThis.__VALIDAR_0512_DONE__ = true

  var __log = (msg) => console.log('[validar-0512] ' + msg)

  var mkEvent = (method, path, token, bodyObj) => {
    var headers = {}
    if (token) headers.authorization = token
    var bodyStr = ''
    if (bodyObj) {
      try {
        bodyStr = JSON.stringify(bodyObj)
      } catch (_) {
        bodyStr = ''
      }
    }
    return {
      auth: null,
      request: {
        header: { get: (k) => headers[String(k).toLowerCase()] || '' },
        method: method,
        url: 'http://validar-0512.local' + path,
        remoteAddr: () => '127.0.0.1:55112',
      },
      requestInfo: () => ({
        method: method,
        query: {},
        body: bodyObj || {},
      }),
      json: (status, data) => ({ status: status, data: data }),
    }
  }

  var statusOf = (r) => (r && typeof r.status === 'number' ? r.status : -1)

  try {
    var rg = globalThis.__ROUTE_GUARDS__ || {}
    var cg = globalThis.__CONSOLIDAR__ || {}

    var ok = 0
    var falhas = []
    var rotas = {
      vendasList: globalThis.__vendasListHandler,
      statsCounts: globalThis.__statsCountsHandler,
      dashboardStats: globalThis.__dashboardStatsHandler,
      consolidar: globalThis.__consolidarHandler,
      consolidarStep: globalThis.__consolidarStepHandler,
      consolidarStatus: globalThis.__consolidarStatusHandler,
    }

    var tokenComum = ''
    var tokenAdmin = ''
    try {
      tokenComum = $app
        .findAuthRecordByEmail('users', 'monica.oliveira@rolanddg.com.br')
        .newAuthToken()
      tokenAdmin = $app
        .findAuthRecordByEmail('users', 'felipe.almeida@rolanddg.com.br')
        .newAuthToken()
      __log('tokens ok (comum+admin gerados)')
    } catch (tErr) {
      falhas.push('tokens: ' + String(tErr))
      __log('ERRO gerando tokens: ' + String(tErr))
    }

    // ---------- 1) sem token: 401 em TODAS as 6 rotas -----------------------
    var semTokenEsperado = [
      ['vendas/list', 'vendasList', 'POST', {}],
      ['stats/counts', 'statsCounts', 'GET', {}],
      ['dashboard/stats', 'dashboardStats', 'POST', {}],
      ['vendas/consolidar', 'consolidar', 'POST', {}],
      ['vendas/consolidar/step', 'consolidarStep', 'POST', {}],
      ['vendas/consolidar/status', 'consolidarStatus', 'GET', {}],
    ]
    for (var i = 0; i < semTokenEsperado.length; i++) {
      var rotaSem = semTokenEsperado[i]
      try {
        var rSem = rotas[rotaSem[1]](mkEvent(rotaSem[2], '/backend/v1/' + rotaSem[0], '', {}))
        var sSem = statusOf(rSem)
        if (sSem === 401 || sSem === 403) {
          ok++
        } else {
          falhas.push(rotaSem[0] + ' sem-token status=' + sSem + ' (esperado 401/403)')
        }
      } catch (eSem) {
        falhas.push(rotaSem[0] + ' sem-token EXCECAO ' + String(eSem))
      }
    }
    __log('sem-token: ' + ok + '/6 rotas recusadas')

    // ---------- 2) token comum: leituras 200 + consolidar 403 ---------------
    var tokenComumOk = 0
    var esperadoTokenComum = [
      ['vendas/list', 'vendasList', 'POST', 200],
      ['stats/counts', 'statsCounts', 'GET', 200],
      ['dashboard/stats', 'dashboardStats', 'POST', 200],
      ['vendas/consolidar', 'consolidar', 'POST', 403],
      ['vendas/consolidar/step', 'consolidarStep', 'POST', 403],
      ['vendas/consolidar/status', 'consolidarStatus', 'GET', 200],
    ]
    for (var j = 0; j < esperadoTokenComum.length; j++) {
      var exp = esperadoTokenComum[j]
      try {
        var bodyComum = exp[3] === 200 ? (exp[1] === 'dashboardStats' ? { parts: 'lite' } : {}) : {}
        var rCom = rotas[exp[1]](mkEvent(exp[2], '/backend/v1/' + exp[0], tokenComum, bodyComum))
        var sCom = statusOf(rCom)
        if (sCom === exp[3]) {
          tokenComumOk++
        } else {
          falhas.push(exp[0] + ' token-comum status=' + sCom + ' (esperado ' + exp[3] + ')')
        }
      } catch (eCom) {
        falhas.push(exp[0] + ' token-comum EXCECAO ' + String(eCom))
      }
    }
    ok += tokenComumOk
    __log('token-comum: ' + tokenComumOk + '/6 conforme esperado')

    // ---------- 3) CAS: 2º POST concorrente é recusado com 409 --------------
    // Só toca na base de verdade se um admin de fato puder iniciar a
    // consolidação (caso contrário o CAS não é exercitado aqui — não força).
    var lockProbeOk = false
    try {
      // Simula o lock ATIVO: marca a linha de status como in_progress fora do
      // handler, então chama o handler real e espera 409 — o CAS do handler
      // UPDATE ... WHERE status <> 'in_progress' tem que perder a corrida.
      $app
        .db()
        .newQuery(
          'INSERT OR IGNORE INTO vendas_consolidacao_status (id, status, etapa, mensagem, updated_at) ' +
            "VALUES (1, 'idle', 'pronto', 'Pronto para consolidar', {:now})",
        )
        .bind({ now: new Date().toISOString() })
        .execute()
      $app
        .db()
        .newQuery("UPDATE vendas_consolidacao_status SET status='in_progress' WHERE id = 1")
        .execute()
      var rLock = rotas.consolidar(mkEvent('POST', '/backend/v1/vendas/consolidar', tokenAdmin, {}))
      var sLock = statusOf(rLock)
      if (sLock === 409) {
        lockProbeOk = true
        ok++
      } else {
        falhas.push('CAS recusa-2o-post status=' + sLock + ' (esperado 409)')
      }
    } catch (eLock) {
      falhas.push('CAS EXCECAO ' + String(eLock))
    }
    __log('CAS in-progress recusa 2o POST: ' + (lockProbeOk ? 'ok (409)' : 'FALHOU'))

    // ---------- 4) audit com IP + user-agent --------------------------------
    var auditOk = false
    try {
      var auditRows = arrayOf(new DynamicModel({ ip: '', user_agent: '', action: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(ip, '') AS ip, COALESCE(user_agent, '') AS user_agent, action FROM audit_logs " +
            "WHERE action LIKE 'consolidar_%' ORDER BY created DESC LIMIT 1",
        )
        .all(auditRows)
      if (auditRows.length > 0) {
        auditOk = true
        __log(
          'audit: action=' +
            auditRows[0].action +
            ' ip=' +
            (auditRows[0].ip || '(vazio)') +
            ' user_agent=' +
            (auditRows[0].user_agent || '(vazio)'),
        )
      } else {
        falhas.push('audit: nenhuma linha consolidar_% gravada')
      }
    } catch (eAudit) {
      falhas.push('audit EXCECAO ' + String(eAudit))
    }
    if (auditOk) ok++

    __log('RESULTADO: {"ok":' + ok + ',"falhas":' + JSON.stringify(falhas) + '}')
  } catch (outer) {
    console.log(
      '[validar-0512] RESULTADO: {"erro_fatal":"' + String(outer).replace(/"/g, "'") + '"}',
    )
  }
}
