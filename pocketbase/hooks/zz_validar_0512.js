// zz_validar_0512.js — validação in-process TEMPORÁRIA (0.0.512).
//
// Rota temporária GET /backend/v1/zz-validar-0512: roda a validação sob demanda.
// (hosts *.internal.goskip.dev são inalcançáveis de DENTRO do container, mas
// acessíveis de FORA — os handlers reais são chamados diretamente, NUNCA via
// HTTP interno). Remover este arquivo antes do commit final.
//
// ATENÇÃO (Goja): o callback de routerAdd NÃO vê `var`s do topo do próprio
// arquivo (medido: "__executarValidacao0512 is not defined"). Tudo que o
// callback usa vem de globalThis.
//
// Valida as 6 rotas com os HANDLERS REAIS publicados no globalThis:
//   /vendas/list, /stats/counts, /dashboard/stats,
//   /vendas/consolidar, /consolidar/step, /vendas/consolidar/status
// Cenários: sem token -> 401/403; token comum -> leituras 200 +
// /vendas/consolidar 403; CAS recusa 2º POST -> 409; audit com IP+user-agent.

globalThis.__mkEvent0512 = (method, path, token, bodyObj, authRecord) => {
  var headers = { 'user-agent': 'validar-0512-agent' }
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
    auth: authRecord || null,
    request: {
      header: { get: (k) => headers[String(k).toLowerCase()] || '' },
      method: method,
      url: 'http://validar-0512.local' + path,
      remoteAddr: () => '127.0.0.1:55112',
    },
    requestInfo: () => ({ method: method, query: {}, body: bodyObj || {}, bodyStr: bodyStr }),
    json: (status, data) => ({ status: status, data: data }),
  }
}

globalThis.__statusOf0512 = (r) => (r && typeof r.status === 'number' ? r.status : -1)

globalThis.__executarValidacao0512 = () => {
  var ok = 0
  var falhas = []
  var detalhes = []

  var rotas = {
    vendasList: globalThis.__vendasListHandler,
    statsCounts: globalThis.__statsCountsHandler,
    dashboardStats: globalThis.__dashboardStatsHandler,
    consolidar: globalThis.__consolidarHandler,
    consolidarStep: globalThis.__consolidarStepHandler,
    consolidarStatus: globalThis.__consolidarStatusHandler,
  }
  for (var nome in rotas) {
    if (typeof rotas[nome] !== 'function') {
      falhas.push('handler ausente no globalThis: ' + nome)
    }
  }

  var tokenComum = ''
  var tokenAdmin = ''
  var recordComum = null
  var recordAdmin = null
  try {
    recordComum = $app.findAuthRecordByEmail('users', 'monica.oliveira@rolanddg.com.br')
    tokenComum = recordComum.newAuthToken()
    recordAdmin = $app.findAuthRecordByEmail('users', 'felipe.almeida@rolanddg.com.br')
    tokenAdmin = recordAdmin.newAuthToken()
    detalhes.push('tokens ok (comum+admin gerados)')
  } catch (tErr) {
    falhas.push('tokens: ' + String(tErr))
  }

  // ---------- 1) sem token: 401 em TODAS as 6 rotas -------------------------
  var okSem = 0
  var semToken = [
    ['vendas/list', 'vendasList', 'POST'],
    ['stats/counts', 'statsCounts', 'GET'],
    ['dashboard/stats', 'dashboardStats', 'POST'],
    ['vendas/consolidar', 'consolidar', 'POST'],
    ['vendas/consolidar/step', 'consolidarStep', 'POST'],
    ['vendas/consolidar/status', 'consolidarStatus', 'GET'],
  ]
  for (var i = 0; i < semToken.length; i++) {
    try {
      var rSem = rotas[semToken[i][1]](
        globalThis.__mkEvent0512(semToken[i][2], '/backend/v1/' + semToken[i][0], '', {}, null),
      )
      var sSem = globalThis.__statusOf0512(rSem)
      if (sSem === 401 || sSem === 403) {
        okSem++
      } else {
        falhas.push(semToken[i][0] + ' sem-token status=' + sSem + ' (esperado 401/403)')
      }
    } catch (eSem) {
      falhas.push(semToken[i][0] + ' sem-token EXCECAO ' + String(eSem))
    }
  }
  ok += okSem
  detalhes.push('sem-token: ' + okSem + '/6 rotas recusadas')

  // ---------- 2) token comum: leituras 200 + consolidar/step 403 ------------
  if (tokenComum) {
    var okCom = 0
    var esperadoComum = [
      ['vendas/list', 'vendasList', 'POST', 200, {}],
      ['stats/counts', 'statsCounts', 'GET', 200, {}],
      ['dashboard/stats', 'dashboardStats', 'POST', 200, { parts: 'lite' }],
      ['vendas/consolidar', 'consolidar', 'POST', 403, {}],
      ['vendas/consolidar/step', 'consolidarStep', 'POST', 403, {}],
      ['vendas/consolidar/status', 'consolidarStatus', 'GET', 200, {}],
    ]
    for (var j = 0; j < esperadoComum.length; j++) {
      var exp = esperadoComum[j]
      try {
        var rCom = rotas[exp[1]](
          globalThis.__mkEvent0512(
            exp[2],
            '/backend/v1/' + exp[0],
            tokenComum,
            exp[4],
            recordComum,
          ),
        )
        var sCom = globalThis.__statusOf0512(rCom)
        if (sCom === exp[3]) {
          okCom++
        } else {
          falhas.push(exp[0] + ' token-comum status=' + sCom + ' (esperado ' + exp[3] + ')')
        }
      } catch (eCom) {
        falhas.push(exp[0] + ' token-comum EXCECAO ' + String(eCom))
      }
    }
    ok += okCom
    detalhes.push('token-comum: ' + okCom + '/6 conforme esperado')
  }

  // ---------- 3) CAS: 2º POST concorrente é recusado com 409 ----------------
  // Marca a linha de status como in_progress FORA do handler, chama o handler
  // real de iniciar e espera 409. O lock é SEMPRE restaurado ao final.
  var lockProbeOk = false
  if (tokenAdmin) {
    try {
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
      var rLock = rotas.consolidar(
        globalThis.__mkEvent0512(
          'POST',
          '/backend/v1/vendas/consolidar',
          tokenAdmin,
          {},
          recordAdmin,
        ),
      )
      var sLock = globalThis.__statusOf0512(rLock)
      if (sLock === 409) {
        lockProbeOk = true
        ok++
      } else {
        falhas.push('CAS recusa-2o-post status=' + sLock + ' (esperado 409)')
      }
    } catch (eLock) {
      falhas.push('CAS EXCECAO ' + String(eLock))
    } finally {
      try {
        $app
          .db()
          .newQuery(
            "UPDATE vendas_consolidacao_status SET status='idle', etapa='pronto', " +
              "mensagem='Pronto para consolidar', erro='' WHERE id = 1 AND status = 'in_progress'",
          )
          .execute()
      } catch (_) {}
    }
  }
  detalhes.push('CAS in-progress recusa 2o POST: ' + (lockProbeOk ? 'ok (409)' : 'FALHOU'))

  // ---------- 4) audit com IP + user-agent ----------------------------------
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
      if ((auditRows[0].ip || '') !== '' && (auditRows[0].user_agent || '') !== '') {
        auditOk = true
        ok++
      } else {
        falhas.push(
          'audit: linha sem ip/user-agent (ip=' +
            (auditRows[0].ip || '(vazio)') +
            ' user_agent=' +
            (auditRows[0].user_agent || '(vazio)') +
            ')',
        )
      }
      detalhes.push(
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
  detalhes.push('audit ip+user_agent: ' + (auditOk ? 'ok' : 'FALHOU'))

  return { ok: ok, totalTestes: 14, falhas: falhas, detalhes: detalhes }
}

// Grava o resultado em audit_logs (action='validar_0512_resultado') — a coleta
// via HTTP/logs pode estar indisponível; o banco é sempre legível.
globalThis.__gravarResultado0512 = (res) => {
  try {
    var logsCol = $app.findCollectionByNameOrId('audit_logs')
    var rec = new Record(logsCol)
    rec.set('action', 'validar_0512_resultado')
    rec.set('details', JSON.stringify(res))
    rec.set('ip', '127.0.0.1')
    rec.set('user_agent', 'validar-0512-agent')
    $app.save(rec)
    return true
  } catch (gErr) {
    console.error('[validar-0512] falha ao gravar resultado no audit_logs:', gErr)
    return false
  }
}

// Rota TEMPORÁRIA de colheita (removida junto com este arquivo antes do commit).
routerAdd('GET', '/backend/v1/zz-validar-0512', (e) => {
  var res
  try {
    res = globalThis.__executarValidacao0512()
  } catch (rErr) {
    res = { ok: -1, falhas: ['EXCECAO ' + String(rErr)], detalhes: [] }
  }
  try {
    console.log(
      '[validar-0512] RESULTADO: {"ok":' +
        res.ok +
        ',"falhas":' +
        JSON.stringify(res.falhas || []) +
        '}',
    )
  } catch (_) {}
  return e.json(200, res)
})

// Executa também no BOOT (load time): publica o resultado no banco para coleta
// via db_query — o resultado HTTP/log pode ficar fora de alcance nesta run.
try {
  var __resBoot0512 = globalThis.__executarValidacao0512()
  console.log(
    '[validar-0512] RESULTADO: {"ok":' +
      __resBoot0512.ok +
      ',"falhas":' +
      JSON.stringify(__resBoot0512.falhas || []) +
      '}',
  )
  globalThis.__gravarResultado0512(__resBoot0512)
} catch (bootErr) {
  console.error('[validar-0512] EXCECAO no boot:', bootErr)
  try {
    globalThis.__gravarResultado0512({ ok: -1, falhas: ['BOOT ' + String(bootErr)], detalhes: [] })
  } catch (_) {}
}
