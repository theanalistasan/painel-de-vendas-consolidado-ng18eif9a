// zz_validar_aprovar_tmp.js — VALIDADOR TEMPORÁRIO (padrão do projeto):
// prova E2E da rota aprovar-sap com PATCH REAL na Service Layer.
//
//   POST /backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar
//   Header: Authorization (superuser)
//   resp: { ok, passou, passos:[...] }
//
// CICLO COMPLETO, autolimpante:
//   1) cria BP de teste ZZAPRTESTE01 na Service Layer (NUNCA toca em cliente
//      real) + pendências de teste em pendencia_cadastro;
//   2) chama a rota real aprovada com card_code=ZZAPRTESTE01 e 3 campos rf_*
//      (logradouro/cep/telefone) via $http.send ao próprio host;
//   3) rele o BP: o que foi gravado tem de aparecer no cabeçalho E no
//      BPAddresses('Faturamento'); status local tem de estar 'atualizado';
//      log de reversão tem de existir com resultado 'gravado';
//   4) APAGA o BP de teste na Service Layer, os logs e as pendências ZZ*;
//   5) o cron temporário lê o veredito, limpa e se desarma.
//
// Regras JSVM: lógica toda INLINE no callback; DynamicModel com '' (nunca 0).

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar',
  (e) => {
    const TAG = '[validar-aprovar]'
    const CARD = 'ZZAPRTESTE01'

    // ── Janela SAP (regra do Silvio, 13/12/2026) ─────────────────────────
    // Conversar com a Service Layer SOMENTE de segunda a sabado, 08:00-20:00
    // BRT = 11:00-22:59 UTC, dias 1-6. Domingo fica fora.
    // Antes a checagem olhava SO a hora: aos domingos a rota rodava normal.
    const iso = new Date().toISOString()
    const agora = new Date(iso)
    const hora = agora.getUTCHours()
    const diaSemana = agora.getUTCDay()
    if (diaSemana < 1 || diaSemana > 6 || hora < 11 || hora >= 23) {
      return e.json(200, { ok: false, passou: false, motivo: 'fora da janela (BRT)' })
    }

    // ── Se já rodou (PASSOU/FALHOU): limpa e se desarma ──────────────────
    const host = $os.getenv('PB_INSTANCE_URL') || ''
    const token = $os.getenv('PB_SUPERUSER_TOKEN') || ''
    if (!host || !token) {
      return e.json(500, { message: 'PB_INSTANCE_URL/PB_SUPERUSER_TOKEN ausentes' })
    }
    const K = $secrets.get('NSV_PENDENCIAS_KEY') || ''
    if (!K || String(e.requestInfo().headers.get('X-Nsv-Key') || '') !== K) {
      return e.json(401, { message: 'Chave inválida.' })
    }
    let anterior = null
    try {
      const rows = arrayOf(new DynamicModel({ id: '', nome_cliente: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(nome_cliente,'') AS nome_cliente FROM pendencia_cadastro WHERE card_code = 'ZZRESULTADOAPR'",
        )
        .all(rows)
      if (rows.length) anterior = rows[0]
    } catch (_) {
      anterior = null
    }
    if (anterior) {
      const v = String(anterior.nome_cliente || '')
      if (v.indexOf('PASSOU') !== -1 || v.indexOf('FALHOU') !== -1) {
        try {
          $app.delete($app.findRecordById('pendencia_cadastro', String(anterior.id || '')))
        } catch (_) {}
        cronRemove('validar_aprovar_tmp')
        console.log(TAG + ' encerrado (' + v + ')')
        return e.json(200, { ok: true, encerrado: true, veredito: v })
      }
    }

    const passos = []
    const fim = (passou) => {
      try {
        const recRes = new Record($app.findCollectionByNameOrId('pendencia_cadastro'))
        recRes.set('card_code', 'ZZRESULTADOAPR')
        recRes.set('nome_cliente', (passou ? 'PASSOU' : 'FALHOU') + ' ' + iso)
        recRes.set('status', 'pendente')
        $app.save(recRes)
      } catch (errRes) {
        console.error(TAG + ' falha ao salvar veredito: ' + String(errRes))
      }
      console.log(TAG + ' ' + (passou ? 'PASSOU' : 'FALHOU') + ' :: ' + passos.join(' | '))
      return e.json(200, { ok: true, passou: passou, passos: passos })
    }
    const erroFatal = (msg) => {
      passos.push('FALHA: ' + msg)
      return fim(false)
    }

    // ── 1) Service Layer: login + criação do BP de teste ─────────────────
    const SAP_URL = String(
      $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
    ).replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
    if (!SAP_USER || !SAP_PASS) return erroFatal('segredos SAP ausentes')

    const slCall = (method, path, bodyReq, session, timeout) => {
      const headers = { 'Content-Type': 'application/json' }
      if (session) headers.Cookie = 'B1SESSION=' + session
      const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
      if (bodyReq !== undefined && bodyReq !== null) opts.body = JSON.stringify(bodyReq)
      const res = $http.send(opts)
      let json = null
      try {
        json = res.json
      } catch (pErr) {
        json = null
      }
      return { status: res.statusCode, json: json, raw: String(res.raw || '') }
    }

    let sid = ''
    try {
      const login = slCall(
        'POST',
        '/Login',
        { CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS },
        '',
        60,
      )
      if (login.status !== 200 || !login.json || !login.json.SessionId)
        return erroFatal('Login SL: HTTP ' + login.status + ' ' + login.raw.slice(0, 200))
      sid = String(login.json.SessionId || '')
    } catch (lgErr) {
      return erroFatal('Login SL: ' + String(lgErr))
    }
    const apagaBp = (session) => {
      try {
        slCall('DELETE', "/BusinessPartners('" + CARD + "')", null, session, 60)
      } catch (_) {}
    }
    apagaBp(sid) // vestígio de execução anterior, se houver

    const bpNovo = {
      CardCode: CARD,
      CardName: 'TESTE VALIDACAO APROVAR',
      CardType: 'cCustomer',
      Address: 'TESTE',
      ZipCode: '00000-000',
      City: 'TESTE CITY',
      Phone1: '11999990000',
      EmailAddress: 'teste.validar@naousar.com.br',
      BPAddresses: [
        {
          AddressName: 'Faturamento',
          Street: 'RUA ANTIGA TESTE',
          StreetNo: '100',
          Block: 'BAIRRO ANTIGO',
          ZipCode: '00000-000',
          City: 'TESTE CITY',
          State: 'SP',
        },
      ],
    }
    let cria = null
    try {
      cria = slCall('POST', '/BusinessPartners', bpNovo, sid, 90)
    } catch (crErr) {
      return erroFatal('criar BP: ' + String(crErr))
    }
    if (cria.status !== 201 && cria.status !== 200) {
      apagaBp(sid)
      return erroFatal('criar BP: HTTP ' + cria.status + ' ' + cria.raw.slice(0, 200))
    }
    passos.push('BP de teste criado na SL')

    // ── 2) pendências de teste locais (limpa vestígios ZZ* antes) ────────
    let colPend = null
    try {
      colPend = $app.findCollectionByNameOrId('pendencia_cadastro')
    } catch (colErr) {
      return erroFatal('coleção pendencia_cadastro: ' + String(colErr))
    }
    try {
      const velhos = arrayOf(new DynamicModel({ id: '' }))
      $app.db().newQuery("SELECT id FROM pendencia_cadastro WHERE card_code LIKE 'ZZ%'").all(velhos)
      for (let i = 0; i < velhos.length; i++) {
        try {
          $app.delete($app.findRecordById('pendencia_cadastro', String(velhos[i].id || '')))
        } catch (_) {}
      }
    } catch (_) {}

    const pendAlvo = new Record(colPend)
    pendAlvo.set('card_code', CARD)
    pendAlvo.set('nome_cliente', 'TESTE VALIDACAO APROVAR')
    pendAlvo.set('status', 'pendente')
    pendAlvo.set('area', 'ATA')
    $app.save(pendAlvo)

    // ── 3) CHAMA A ROTA APROVADA (PATCH real na SL) ──────────────────────
    let rAprova = null
    try {
      rAprova = $http.send({
        url: host + '/backend/v1/meu-cadastro/fila-pendencias/aprovar-sap',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: token },
        body: JSON.stringify({
          card_code: CARD,
          campos: {
            rf_logradouro: 'RUA NOVA TESTE',
            rf_cep: '04567-000',
            rf_telefone: '11888887777',
          },
        }),
        timeout: 120,
      })
    } catch (apErr) {
      apagaBp(sid)
      return erroFatal('aprovar-sap: ' + String(apErr))
    }
    let aprovaJson = {}
    try {
      aprovaJson = rAprova.json || {}
    } catch (_) {
      aprovaJson = {}
    }
    passos.push('aprovar-sap HTTP ' + rAprova.statusCode + ' ' + JSON.stringify(aprovaJson))

    // ── 4) rele o BP: o que foi gravado tem de estar lá ──────────────────
    let bpDepois = null
    try {
      const reler = slCall('GET', "/BusinessPartners('" + CARD + "')", null, sid, 60)
      if (reler.status === 200) bpDepois = reler.json
    } catch (_) {}
    const checagens = []
    if (bpDepois) {
      let endFat = null
      try {
        const arr = bpDepois.BPAddresses || []
        for (let i = 0; i < arr.length; i++) {
          if (String(arr[i].AddressName || '') === 'Faturamento') endFat = arr[i]
        }
      } catch (_) {}
      const pares = [
        ['cabecalho.Address', 'RUA NOVA TESTE', String(bpDepois.Address || '')],
        ['cabecalho.ZipCode', '04567-000', String(bpDepois.ZipCode || '')],
        ['cabecalho.Phone1', '11888887777', String(bpDepois.Phone1 || '')],
        [
          'BPAddresses.Street',
          'RUA NOVA TESTE',
          endFat ? String(endFat.Street || '') : '(sem endereço)',
        ],
        [
          'BPAddresses.ZipCode',
          '04567-000',
          endFat ? String(endFat.ZipCode || '') : '(sem endereço)',
        ],
      ]
      for (let i = 0; i < pares.length; i++) {
        checagens.push({
          nome: pares[i][0],
          esperado: pares[i][1],
          veio: pares[i][2],
        })
        passos.push(pares[i][0] + ' esperado=' + pares[i][1] + ' veio=' + pares[i][2])
      }
    } else {
      passos.push('releitura do BP falhou (não dá para conferir os PATCHs)')
    }

    // ── 5) status local = atualizado? log de reversão = gravado? ─────────
    let statusLocal = ''
    try {
      const rows = arrayOf(new DynamicModel({ id: '', status: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(status,'') AS status FROM pendencia_cadastro WHERE card_code='" +
            CARD +
            "'",
        )
        .all(rows)
      if (rows.length) statusLocal = String(rows[0].status || '')
    } catch (_) {}
    passos.push('status local=' + (statusLocal || 'vazio'))

    let logOk = false
    try {
      const logs = arrayOf(new DynamicModel({ id: '', resultado: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(resultado,'') AS resultado FROM pendencia_aprovacao_log WHERE card_code='" +
            CARD +
            "'",
        )
        .all(logs)
      logOk = logs.length > 0 && String(logs[0].resultado || '') === 'gravado'
      passos.push('log de reversão: ' + (logs.length ? String(logs[0].resultado) : 'AUSENTE'))
    } catch (lgE) {
      passos.push('log de reversão: erro ao consultar: ' + String(lgE))
    }

    // ── 6) veredito + limpeza ────────────────────────────────────────────
    const okRota = rAprova.statusCode === 200 && aprovaJson.gravado === true
    const confOk =
      checagens.length > 0 &&
      checagens.every((c) => String(c.veio || '') === String(c.esperado || ''))
    const passou = okRota && confOk && statusLocal === 'atualizado' && logOk

    apagaBp(sid)
    try {
      slCall('POST', '/Logout', null, sid, 30)
    } catch (_) {}
    passos.push('limpeza: BP de teste apagado na SL')

    try {
      const limpar = arrayOf(new DynamicModel({ id: '' }))
      $app.db().newQuery("SELECT id FROM pendencia_cadastro WHERE card_code LIKE 'ZZ%'").all(limpar)
      for (let i = 0; i < limpar.length; i++) {
        try {
          $app.delete($app.findRecordById('pendencia_cadastro', String(limpar[i].id || '')))
        } catch (_) {}
      }
      const limparLog = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery("SELECT id FROM pendencia_aprovacao_log WHERE card_code LIKE 'ZZ%'")
        .all(limparLog)
      for (let i = 0; i < limparLog.length; i++) {
        try {
          $app.delete($app.findRecordById('pendencia_aprovacao_log', String(limparLog[i].id || '')))
        } catch (_) {}
      }
      passos.push('limpeza: pendências/log ZZ* apagados')
    } catch (lzErr) {
      passos.push('limpeza local com erro (checar manual): ' + String(lzErr))
    }

    return fim(passou)
  },
  $apis.requireAuth(),
)

// Cron temporário que se autodisarma ao ver o veredito (padrão do projeto,
// janela permitida 08:00–20:00 BRT). Removido junto com este arquivo.
// Janela SAP (regra do Silvio, 13/12/2026): seg-sab 08:00-20:00 BRT.
// Em UTC: horas 11-22, dias 1-6. Era '*/3 * * * *' — rodava 24h, inclusive
// aos domingos, e esta rota faz PATCH REAL na Service Layer (cria e apaga um
// BP de teste). O horario era filtrado por codigo, o DIA nao: foi o furo
// corrigido em 20/12/2026.
cronAdd('validar_aprovar_tmp', '*/3 11-22 * * 1-6', () => {
  const TAG = '[validar-aprovar-cron]'
  const iso = new Date().toISOString()
  const dt = new Date(iso)
  const h = dt.getUTCHours()
  const dow = dt.getUTCDay()
  if (dow < 1 || dow > 6 || h < 11 || h >= 23) {
    console.log(TAG + ' fora da janela (dia ' + dow + ', ' + h + 'h UTC)')
    return
  }
  const host = $os.getenv('PB_INSTANCE_URL') || ''
  const token = $os.getenv('PB_SUPERUSER_TOKEN') || ''
  if (!host || !token) {
    console.error(TAG + ' env ausentes')
    return
  }
  // Veredito existente? -> remove o registro de resultado e se desarma.
  let res = null
  try {
    const rows = arrayOf(new DynamicModel({ id: '', nome_cliente: '' }))
    $app
      .db()
      .newQuery(
        "SELECT id, COALESCE(nome_cliente,'') AS nome_cliente FROM pendencia_cadastro WHERE card_code = 'ZZRESULTADOAPR'",
      )
      .all(rows)
    if (rows.length) res = rows[0]
  } catch (_) {
    res = null
  }
  if (res) {
    const v = String(res.nome_cliente || '')
    if (v.indexOf('PASSOU') !== -1 || v.indexOf('FALHOU') !== -1) {
      try {
        $app.delete($app.findRecordById('pendencia_cadastro', String(res.id || '')))
      } catch (_) {}
      cronRemove('validar_aprovar_tmp')
      console.log(TAG + ' encerrado (' + v + ')')
      return
    }
  }
  try {
    $http.send({
      url: host + '/backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: token,
        'X-Nsv-Key': $secrets.get('NSV_PENDENCIAS_KEY') || '',
      },
      body: '{}',
      timeout: 180,
    })
  } catch (errCall) {
    console.error(TAG + ' chamada falhou: ' + String(errCall))
  }
})
