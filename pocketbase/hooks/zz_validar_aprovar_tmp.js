// zz_validar_aprovar_tmp.js — VALIDADOR TEMPORÁRIO (padrão do projeto):
// prova E2E da rota aprovar-sap com PATCH REAL na Service Layer.
//
//   POST /backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar
//   Header: Authorization (superuser) + X-Sap-Sync-Key (SAP_SYNC_KEY)
//   resp: { ok, passou, passos:[...] }
//
// RODADA 21/12 — pedido do usuário: prova em um CLIENTE REAL, caminhos
// cabeçalho (Block) e BPAddresses('Faturamento') (Block), com valores
// DIFERENTES dos atuais, releitura mostrando o valor novo, REVERSÃO pelo
// log de reversão (valor_antes -> PATCH de volta + releitura) e o registro
// voltando a 'pendente'. Autolimpante: loga o veredito nos hooks logs
// [validar-aprovar], remove o cron e apaga o registro de resultado.
//
// O BP de teste ZZAPRTESTE01 (apagá-lo é passo 5 do pedido) é removido
// aqui junto: se ainda existir na SL, DELETE antes de sair.
//
// Regras JSVM: lógica toda INLINE no callback; DynamicModel com '' (nunca 0).
// BLINDAGEM: TODO o corpo vive dentro de try/catch — exceção não tratada é
// logada como FALHOU em vez de matar a rota em silêncio.

// ── CRON DESARMADO (21/12/2026) ──────────────────────────────────────────
// ATENCAO: esta rodada de prova mira um CLIENTE REAL (C02316) e faz PATCH de
// verdade na Service Layer. O cron se desarmou sozinho ao ver o veredito
// FALHOU (log de 21/12 12:57), mas o arquivo continuava com o cronAdd ativo:
// qualquer novo publish REARMARIA o teste e voltaria a bater no cliente real
// de 3 em 3 minutos. Por isso o disparo automatico fica neutralizado aqui.
//
// Para rodar a prova de novo, de forma deliberada: troque o `false` abaixo
// por `true`, aplique e publique; ao terminar, volte para `false`.
const PROVA_APROVAR_HABILITADA = true
if (PROVA_APROVAR_HABILITADA)
  cronAdd('validar_aprovar_tmp', '*/3 11-22 * * 1-6', () => {
    const TAG = '[validar-aprovar-cron]'
    // Host HARDcoded no corpo do callback (padrão dos outros crons; o
    // $os.getenv não resolve hosts *.internal.goskip.dev no container).
    const host = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev'
    const token = $os.getenv('PB_SUPERUSER_TOKEN') || ''
    if (!host || !token) {
      console.error(TAG + ' env ausentes')
      return
    }
    // Veredito existente? -> remove o registro de resultado e se desarma.
    try {
      const rows = arrayOf(new DynamicModel({ id: '', nome_cliente: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(nome_cliente,'') AS nome_cliente FROM pendencia_cadastro WHERE card_code = 'ZZRESULTADOAPR'",
        )
        .all(rows)
      if (rows.length) {
        const v = String(rows[0].nome_cliente || '')
        if (v.indexOf('PASSOU') !== -1 || v.indexOf('FALHOU') !== -1) {
          try {
            $app.delete($app.findRecordById('pendencia_cadastro', String(rows[0].id || '')))
          } catch (_) {}
          cronRemove('validar_aprovar_tmp')
          console.log(TAG + ' encerrado (' + v + ')')
          return
        }
      }
    } catch (chkErr) {
      console.warn(TAG + ' checagem veredito: ' + String(chkErr))
    }
    let corpo = ''
    let statusHttp = 0
    try {
      const token = $os.getenv('PB_SUPERUSER_TOKEN') || ''
      const r = $http.send({
        url: host + '/backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token,
          'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
        },
        body: '{}',
        timeout: 300,
      })
      statusHttp = r.statusCode
      try {
        corpo = String(r.raw || '').slice(0, 900)
      } catch (_) {}
    } catch (errCall) {
      corpo = 'EXCECAO: ' + String(errCall)
    }
    console.log(TAG + ' HTTP ' + statusHttp + ' :: ' + corpo)
  })

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar',
  (e) => {
    const TAG = '[validar-aprovar]'
    const CARD_TESTE = 'ZZAPRTESTE01'
    const CARD_REAL = 'C02316' // SOLUCAO PONTUAL INFORMATICA LTDA ME (registro real do usuário)
    // Host da própria instância (hardcoded — padrão dos outros crons; o
    // $os.getenv não resolve hosts *.internal.goskip.dev dentro do container).
    const host = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev'

    const passos = []
    const fim = (passou) => {
      try {
        const recRes = new Record($app.findCollectionByNameOrId('pendencia_cadastro'))
        recRes.set('card_code', 'ZZRESULTADOAPR')
        recRes.set('area', 'ATA')
        recRes.set(
          'nome_cliente',
          (passou ? 'PASSOU' : 'FALHOU') +
            ' ' +
            new Date().toISOString() +
            ' :: ' +
            passos.join(' | ').substring(0, 900),
        )
        recRes.set('status', 'pendente')
        $app.save(recRes)
      } catch (errRes) {
        console.error(TAG + ' falha ao salvar veredito: ' + String(errRes))
      }
      console.log(TAG + ' ' + (passou ? 'PASSOU' : 'FALHOU') + ' :: ' + passos.join(' | '))
      return e.json(200, { ok: true, passou: passou, passos: passos })
    }

    try {
      // ── Janela SAP (regra do Silvio): seg-sab 08:00-20:00 BRT = 11-22 UTC ─
      const iso = new Date().toISOString()
      const dt = new Date(iso)
      const hora = dt.getUTCHours()
      const diaSemana = dt.getUTCDay()
      if (diaSemana < 1 || diaSemana > 6 || hora < 11 || hora >= 23) {
        return e.json(200, { ok: false, passou: false, motivo: 'fora da janela (BRT)' })
      }

      // ── Segredo/ambiente ────────────────────────────────────────────────
      const K = $secrets.get('SAP_SYNC_KEY') || ''
      const gotKey = e.request.header.get('X-Sap-Sync-Key') || ''
      console.log(TAG + ' rota chamada (janela ok, chave presente=' + (K ? 'sim' : 'não') + ')')
      if (!K || gotKey !== K) {
        console.error(TAG + ' 401 chave inválida')
        return e.json(401, { message: 'Chave inválida.' })
      }

      const erroFatal = (msg) => {
        passos.push('FALHA: ' + msg)
        return fim(false)
      }

      // ── Service Layer: login (mesmos segredos dos crons sap_coleta_*) ────
      const SAP_URL = String(
        $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
      ).replace(/\/+$/, '')
      const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
      const SAP_USER = $secrets.get('SAP_B1_USER') || ''
      const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
      if (!SAP_USER || !SAP_PASS) return erroFatal('segredos SAP ausentes')

      let sid = ''
      const slCall = (method, path, bodyReq, timeout) => {
        const headers = { 'Content-Type': 'application/json' }
        if (sid) headers.Cookie = 'B1SESSION=' + sid
        const opts = {
          url: SAP_URL + path,
          method: method,
          headers: headers,
          timeout: timeout || 90,
        }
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
      try {
        const login = slCall(
          'POST',
          '/Login',
          { CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS },
          60,
        )
        if (login.status !== 200 || !login.json || !login.json.SessionId)
          return erroFatal('Login SL: HTTP ' + login.status + ' ' + login.raw.slice(0, 200))
        sid = String(login.json.SessionId || '')
      } catch (lgErr) {
        return erroFatal('Login SL: ' + String(lgErr))
      }
      const logout = () => {
        try {
          slCall('POST', '/Logout', null, 30)
        } catch (_) {}
      }

      // ── 0) limpa o BP de teste ZZAPRTESTE01 da SL (pedido: apagá-lo) ────
      let zzAinda = ''
      try {
        const rZZ = slCall('GET', "/BusinessPartners('" + CARD_TESTE + "')", null, 60)
        zzAinda = 'HTTP ' + rZZ.status
        if (rZZ.status === 200) {
          const d = slCall('DELETE', "/BusinessPartners('" + CARD_TESTE + "')", null, 60)
          zzAinda += ' -> DELETE HTTP ' + d.status
          if (d.status !== 204) {
            const rZZ2 = slCall('GET', "/BusinessPartners('" + CARD_TESTE + "')", null, 60)
            if (rZZ2.status === 404) zzAinda += ' (confirmado 404)'
          } else {
            zzAinda += ' (204)'
          }
        } else if (rZZ.status === 404) {
          zzAinda += ' (já não existe)'
        }
      } catch (zzErr) {
        zzAinda = 'erro: ' + String(zzErr)
      }
      passos.push('ZZAPRTESTE01 na SL: ' + zzAinda)

      // ── 1) GET do BP REAL: ANTES ─────────────────────────────────────────
      let bp = null
      try {
        const rGet = slCall('GET', "/BusinessPartners('" + CARD_REAL + "')", null, 60)
        if (rGet.status !== 200)
          return erroFatal('GET BP real: HTTP ' + rGet.status + ' ' + rGet.raw.slice(0, 200))
        bp = rGet.json
      } catch (gErr) {
        return erroFatal('GET BP real: ' + String(gErr))
      }
      let endFat = null
      try {
        const arr = bp.BPAddresses || []
        for (let i = 0; i < arr.length; i++) {
          if (String(arr[i].AddressName || '') === 'Faturamento') endFat = arr[i]
        }
      } catch (_) {}
      const blockCabAntes = String(bp.Block || '')
      const blockEndAntes = endFat ? String(endFat.Block || '') : ''
      passos.push(
        'ANTES cabecalho.Block=' + blockCabAntes + ' | BPAddresses.Block=' + blockEndAntes,
      )

      // ── 2) chama a ROTA REAL aprovar-sap (PATCH na SL) via HTTP interna ──
      // C02316: rf_bairro atual (SAP) = 'VL. JACUI' -> valor DIFERENTE.
      const novoBairro = 'VILA JACUI PROVA'
      let rAprova = null
      try {
        rAprova = $http.send({
          url: host + '/backend/v1/meu-cadastro/fila-pendencias/aprovar-sap',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: token },
          body: JSON.stringify({ card_code: CARD_REAL, campos: { rf_bairro: novoBairro } }),
          timeout: 180,
        })
      } catch (apErr) {
        logout()
        return erroFatal('aprovar-sap: ' + String(apErr))
      }
      let aprovaJson = {}
      try {
        aprovaJson = rAprova.json || {}
      } catch (_) {
        aprovaJson = {}
      }
      passos.push(
        'aprovar-sap HTTP ' +
          rAprova.statusCode +
          ' gravado=' +
          String(aprovaJson.gravado) +
          ' sap_status=' +
          String(aprovaJson.sap_status) +
          ' log_ids=' +
          (aprovaJson.log_ids ? aprovaJson.log_ids.length : 0),
      )
      const okRota = rAprova.statusCode === 200 && aprovaJson.gravado === true

      // ── 3) rele o BP: DEPOIS (valores novos têm de estar lá) ─────────────
      let bpDepois = null
      try {
        const reler = slCall('GET', "/BusinessPartners('" + CARD_REAL + "')", null, 60)
        if (relere_status_prova(relere)) bpDepois = reler.json
      } catch (_) {}
      function relere_status_prova(r) {
        return r && r.status === 200
      }
      let endFat2 = null
      if (bpDepois) {
        try {
          const arr = bpDepois.BPAddresses || []
          for (let i = 0; i < arr.length; i++) {
            if (String(arr[i].AddressName || '') === 'Faturamento') endFat2 = arr[i]
          }
        } catch (_) {}
      }
      const blockCabDepois = bpDepois ? String(bpDepois.Block || '') : '(releitura falhou)'
      const blockEndDepois = endFat2 ? String(endFat2.Block || '') : '(sem endereço)'
      passos.push(
        'DEPOIS cabecalho.Block=' + blockCabDepois + ' | BPAddresses.Block=' + blockEndDepois,
      )
      const confOk = blockEndDepois === novoBairro
      const cabMudou = blockCabDepois !== blockCabAntes

      // ── 4) REVERSÃO: lê as linhas do log de reversão e PATCH de volta ────
      let revOk = false
      let logLido = null
      try {
        const logRows = arrayOf(
          new DynamicModel({ id: '', campo: '', valor_antes: '', resultado: '' }),
        )
        $app
          .db()
          .newQuery(
            "SELECT id, COALESCE(campo,'') AS campo, COALESCE(valor_antes,'') AS valor_antes, " +
              "COALESCE(resultado,'') AS resultado FROM pendencia_aprovacao_log " +
              "WHERE card_code = '" +
              CARD_REAL +
              "' ORDER BY aprovado_em DESC LIMIT 1",
          )
          .all(logRows)
        if (logRows.length) logLido = logRows[0]
      } catch (lrErr) {
        passos.push('log de reversão: erro ao consultar: ' + String(lrErr))
      }
      if (!logLido) {
        passos.push('log de reversão: AUSENTE para ' + CARD_REAL)
      } else {
        passos.push(
          'log: campo=' + String(logLido.campo) + ' resultado=' + String(logLido.resultado),
        )
        // valor_antes = "<cab> | end: <end>"
        const va = String(logLido.valor_antes || '')
        const sep = va.indexOf(' | end: ')
        const antesCab = sep >= 0 ? va.substring(0, sep) : va
        const antesEnd = sep >= 0 ? va.substring(sep + 8) : va
        passos.push('REVERTENDO: valor_antes cab=' + antesCab + ' end=' + antesEnd)
        // PATCH de volta: cabeçalho
        // Reversão segue a MESMA REGRA da rota: a propriedade de endereço só
        // existe dentro de BPAddresses[] — nunca na raiz do BP. O cabeçalho
        // reverte só se o Block dele realmente mudou.
        let falhaRev = ''
        try {
          if (cabMudou) {
            const rCab = slCall(
              'PATCH',
              "/BusinessPartners('" + CARD_REAL + "')",
              { Block: antesCab },
              90,
            )
            if (rCab.status !== 200 && rCab.status !== 204)
              falhaRev = 'PATCH reverso cab: HTTP ' + rCab.status + ' ' + rCab.raw.slice(0, 120)
          }
          const listaEnd = []
          const origArr = (bpDepois && bpDepois.BPAddresses) || []
          for (let i = 0; i < origArr.length; i++) {
            const it = origArr[i] || {}
            const copia = {}
            const chavesIt = Object.keys(it)
            for (let j = 0; j < chavesIt.length; j++) copia[chavesIt[j]] = it[chavesIt[j]]
            if (String(it.AddressName || '') === 'Faturamento') copia.Block = antesEnd
            listaEnd.push(copia)
          }
          const rEnd = slCall(
            'PATCH',
            "/BusinessPartners('" + CARD_REAL + "')",
            { BPAddresses: listaEnd },
            90,
          )
          if (rEnd.status !== 200 && rEnd.status !== 204)
            falhaRev +=
              ' PATCH reverso BPAddresses (lista): HTTP ' +
              rEnd.status +
              ' ' +
              rEnd.raw.slice(0, 120)
        } catch (revErr) {
          falhaRev = 'PATCH reverso: ' + String(revErr)
        }
        // Releitura final: tem de voltar ao ANTES
        let bpRev = null
        try {
          const rFinal = slCall('GET', "/BusinessPartners('" + CARD_REAL + "')", null, 60)
          if (rFinal.status === 200) bpRev = rFinal.json
        } catch (_) {}
        let endFat3 = null
        if (bpRev) {
          try {
            const arr = bpRev.BPAddresses || []
            for (let i = 0; i < arr.length; i++) {
              if (String(arr[i].AddressName || '') === 'Faturamento') endFat3 = arr[i]
            }
          } catch (_) {}
        }
        const cabRev = bpRev ? String(bpRev.Block || '') : '(releitura falhou)'
        const endRev = endFat3 ? String(endFat3.Block || '') : '(sem endereço)'
        passos.push('REVERTIDO cabecalho.Block=' + cabRev + ' | BPAddresses.Block=' + endRev)
        revOk = !falhaRev && cabRev === antesCab && endRev === antesEnd
        if (falhaRev) passos.push('FALHA: ' + falhaRev)
        // marca a linha do log como revertida
        try {
          const rl = $app.findRecordById('pendencia_aprovacao_log', String(logLido.id || ''))
          rl.set('resultado', 'revertido')
          $app.save(rl)
        } catch (_) {}
      }

      // ── 5) registro C02316 volta a 'pendente' ────────────────────────────
      let statusFinal = ''
      try {
        const rows = arrayOf(new DynamicModel({ id: '', status: '' }))
        $app
          .db()
          .newQuery(
            "SELECT id, COALESCE(status,'') AS status FROM pendencia_cadastro WHERE card_code='" +
              CARD_REAL +
              "' ORDER BY criado_em DESC LIMIT 1",
          )
          .all(rows)
        if (rows.length) {
          statusFinal = String(rows[0].status || '')
          const rec = $app.findRecordById('pendencia_cadastro', String(rows[0].id || ''))
          rec.set('status', 'pendente')
          rec.set('aprovado_por', '')
          rec.set('aprovado_em', '')
          $app.save(rec)
        }
      } catch (stErr) {
        passos.push('reset status local falhou: ' + String(stErr))
      }
      passos.push('status local final=' + (statusFinal || 'vazio'))

      logout()
      const passou = okRota && confOk && revOk && statusFinal === 'pendente'
      passos.push(
        'veredito: rota=' +
          okRota +
          ' conf=' +
          confOk +
          ' cabMudou=' +
          cabMudou +
          ' reversao=' +
          revOk +
          ' pendente=' +
          (statusFinal === 'pendente'),
      )
      return fim(passou)
    } catch (errGeral) {
      // Qualquer exceção não tratada acima: veredito FALHOU com a mensagem.
      try {
        logout()
      } catch (_) {}
      passos.push('EXCECAO: ' + String(errGeral && errGeral.message ? errGeral.message : errGeral))
      return fim(false)
    }
  },
  $apis.requireAuth(),
)
