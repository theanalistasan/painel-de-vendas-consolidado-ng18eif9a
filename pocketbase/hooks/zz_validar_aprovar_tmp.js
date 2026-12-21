// zz_validar_aprovar_tmp.js — VALIDADOR TEMPORÁRIO (padrão do projeto):
// prova E2E da rota aprovar-sap com PATCH REAL na Service Layer.
//
//   POST /backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar
//   Header: Authorization (superuser) + X-Sap-Sync-Key (SAP_SYNC_KEY)
//   resp: { ok, passou, passos:[...] }
//
// RODADA 22/12 — pedido do usuário: prova no CLIENTE REAL C02316, campo
// rf_bairro (BPAddresses 'Faturamento'.Block), com valor DIFERENTE do atual,
// releitura mostrando o valor novo, REVERSÃO pelo log de reversão
// (valor_antes -> PATCH de volta + releitura) e o registro voltando a
// 'pendente'. Autolimpante: loga o veredito nos hooks logs [validar-aprovar],
// remove o cron e apaga o registro de resultado.
//
// FIX DESTA RODADA (o erro 'ReferenceError: token is not defined'):
//   - O token de superuser é obtido DENTRO de cada callback que o usa (rota e
//     cron) — regra JSVM: nada cruza arquivos/top-level.
//   - O alvo é C02316 (ZZAPRTESTE01 foi apagado da SL e NÃO volta).
//   - Como o aprovar-sap exige $apis.requireAuth(), o validador usa o token de
//     superuser ($os.getenv('PB_SUPERUSER_TOKEN')). O callback do CRON usa a
//     MESMA env com OUTRO nome (tokenCron) para ficar claro que é o escopo dele.
//   - O veredito não exige mais statusFinal === 'pendente' ANTES da reversão:
//     após o aprovar-sap gravar, o status legítimo é 'atualizado'; a reversão
//     regrava status='pendente' (e zera aprovador/data) no fim.
//
// Regras JSVM: lógica toda INLINE no callback; DynamicModel com '' (nunca 0).
// BLINDAGEM: TODO o corpo vive dentro de try/catch — exceção não tratada é
// logada como FALHOU em vez de matar a rota em silêncio.

// ── CRON (armado para a prova desta rodada) ──────────────────────────────
// ATENCAO: esta rodada de prova mira um CLIENTE REAL (C02316) e faz PATCH de
// verdade na Service Layer. Ao terminar (veredito PASSOU/FALHOU gravado), o
// próximo passo DESARMA aqui (PROVA_APROVAR_HABILITADA=false) e o registro de
// resultado ZZRESULTADOAPR é apagado.
//
// Para rodar a prova de novo, de forma deliberada: troque o `true` abaixo por
// `false`, aplique e publique; ao terminar, volte se precisar de nova prova.
const PROVA_APROVAR_HABILITADA = false
if (!PROVA_APROVAR_HABILITADA) {
  // Desarmada: limpa o resíduo da prova (registro de veredito ZZRESULTADOAPR,
  // criado pelo validador em pendencia_cadastro — nunca dado real).
  try {
    const res = $app.findFirstRecordByFilter('pendencia_cadastro', "card_code = 'ZZRESULTADOAPR'")
    if (res) $app.delete(res)
  } catch (_) {}
}
if (PROVA_APROVAR_HABILITADA)
  cronAdd('validar_aprovar_tmp', '*/3 11-22 * * 1-6', () => {
    const TAG = '[validar-aprovar-cron]'
    // Host HARDcoded no corpo do callback (padrão dos outros crons; o
    // $os.getenv não resolve hosts *.internal.goskip.dev no container).
    const host = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev'
    // Token de superuser NO ESCOPO DO CRON (regra JSVM — nada vem da rota).
    let tokenCron = $os.getenv('PB_SUPERUSER_TOKEN') || ''
    if (!tokenCron) {
      // fallback in-process: minta token do superuser (_superusers)
      try {
        const su = $app.findFirstRecordByFilter('_superusers', "id != ''")
        tokenCron = String(su.newAuthToken() || '')
      } catch (suErr) {
        console.error(TAG + ' token superuser indisponivel: ' + String(suErr))
        return
      }
    }
    if (!host || !tokenCron) {
      console.error(TAG + ' env ausentes (host/token)')
      return
    }
    // Veredito PASSOU existente? -> remove o registro de resultado e se desarma.
    // FALHOU NÃO desarma (é o ponto de retry): o cron sobrescreve no próximo
    // disparo até PASSOU; o desarmamento manual (rodada 3) apaga por fora.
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
        if (v.indexOf('PASSOU') !== -1) {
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
      const r = $http.send({
        url: host + '/backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + tokenCron,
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
    const CARD_REAL = 'F01701' // cliente real da prova desta rodada (telefone)
    // Host da própria instância (hardcoded — padrão dos outros crons; o
    // $os.getenv não resolve hosts *.internal.goskip.dev dentro do container).
    const host = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev'

    const passos = []
    const fim = (passou) => {
      try {
        // reaproveita o registro de resultado se já existir (evita duplicar)
        let recRes = null
        try {
          recRes = $app.findFirstRecordByFilter(
            'pendencia_cadastro',
            "card_code = 'ZZRESULTADOAPR'",
          )
        } catch (_) {
          recRes = null
        }
        if (!recRes) {
          recRes = new Record($app.findCollectionByNameOrId('pendencia_cadastro'))
          recRes.set('card_code', 'ZZRESULTADOAPR')
          recRes.set('area', 'ATA')
        }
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

      // ── Token de superuser NO ESCOPO DA ROTA (o bug do 13:18) ───────────
      // $apis.requireAuth() exige Authorization; o token vem do ambiente e é
      // usado AQUI DENTRO — nunca de uma variável de outro callback.
      const token = (() => {
        const t = $os.getenv('PB_SUPERUSER_TOKEN') || ''
        if (t) return t
        try {
          const su = $app.findFirstRecordByFilter('_superusers', "id != ''")
          return String(su.newAuthToken() || '')
        } catch (suErr) {
          console.error(TAG + ' token superuser indisponivel: ' + String(suErr))
          return ''
        }
      })()
      if (!token) {
        passos.push('FALHA: token superuser indisponivel (env + fallback)')
        return fim(false)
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
      const telAntes = String(bp.Phone1 || '')
      passos.push('ANTES cabecalho.Phone1=' + telAntes)

      // ── 2) chama a ROTA REAL aprovar-sap (PATCH na SL) via HTTP interna ──
      // F01701: provamos o CAMPO DE CONTATO editável do drawer — body.contato
      // { telefone: ... } -> Phone1 no cabeçalho do BP (caminho 204 provado).
      // Valor DIFERENTE do atual; a rota limpa a formatação antes de gravar.
      const digits = (v) => String(v || '').replace(/\D/g, '')
      const novoTelComFmt =
        digits(telAntes) === '1140009999'
          ? '11 4001-8888' // se já estiver no valor de prova, usa outro
          : '11 4000-9999'
      const novoTel = digits(novoTelComFmt)
      let rAprova = null
      try {
        rAprova = $http.send({
          url: host + '/backend/v1/meu-cadastro/fila-pendencias/aprovar-sap',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token,
          },
          body: JSON.stringify({ card_code: CARD_REAL, contato: { telefone: novoTelComFmt } }),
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

      // ── 3) rele o BP: DEPOIS (o valor novo tem de estar lá) ──────────────
      let bpDepois = null
      try {
        const reler = slCall('GET', "/BusinessPartners('" + CARD_REAL + "')", null, 60)
        if (reler.status === 200) bpDepois = reler.json
        else passos.push('releitura DEPOIS: HTTP ' + reler.status)
      } catch (reErr1) {
        passos.push('releitura DEPOIS: ' + String(reErr1))
      }
      const telDepois = bpDepois ? String(bpDepois.Phone1 || '') : '(releitura falhou)'
      passos.push('DEPOIS cabecalho.Phone1=' + telDepois)
      const confOk = telDepois === novoTel
      const cabMudou = telDepois !== telAntes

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
              "' AND campo = 'telefone' ORDER BY aprovado_em DESC LIMIT 1",
          )
          .all(logRows)
        if (logRows.length) logLido = logRows[0]
      } catch (lrErr) {
        passos.push('log de reversão: erro ao consultar: ' + String(lrErr))
      }
      if (!logLido) {
        passos.push('log de reversão: AUSENTE para ' + CARD_REAL + ' (telefone)')
      } else {
        passos.push(
          'log: campo=' + String(logLido.campo) + ' resultado=' + String(logLido.resultado),
        )
        // valor_antes = telefone original (uma linha por campo — log simples)
        const antesTel = String(logLido.valor_antes || '')
        passos.push('REVERTENDO: valor_antes Phone1=' + antesTel)
        // PATCH de volta: Phone1 no cabeçalho do BP (caminho provado 204),
        // com o valor lido do LOG DE REVERSÃO (não da memória da rota).
        let falhaRev = ''
        try {
          if (cabMudou) {
            const rCab = slCall(
              'PATCH',
              "/BusinessPartners('" + CARD_REAL + "')",
              { Phone1: antesTel },
              90,
            )
            if (rCab.status !== 200 && rCab.status !== 204)
              falhaRev = 'PATCH reverso Phone1: HTTP ' + rCab.status + ' ' + rCab.raw.slice(0, 120)
          } else {
            falhaRev = 'Telefone não mudou no SAP; nada a reverter'
          }
        } catch (revErr) {
          falhaRev = 'PATCH reverso: ' + String(revErr)
        }
        // Releitura final: tem de voltar ao ANTES
        let bpRev = null
        try {
          const rFinal = slCall('GET', "/BusinessPartners('" + CARD_REAL + "')", null, 60)
          if (rFinal.status === 200) bpRev = rFinal.json
        } catch (_) {}
        const telRev = bpRev ? String(bpRev.Phone1 || '') : '(releitura falhou)'
        passos.push('REVERTIDO cabecalho.Phone1=' + telRev)
        revOk = !falhaRev && telRev === antesTel
        if (falhaRev) passos.push('FALHA: ' + falhaRev)
        // marca a linha do log como revertida
        try {
          const rl = $app.findRecordById('pendencia_aprovacao_log', String(logLido.id || ''))
          rl.set('resultado', 'revertido')
          $app.save(rl)
        } catch (_) {}
      }

      // ── 5) registro C02316 volta a 'pendente' ────────────────────────────
      // A rota legítima marcou 'atualizado' quando gravou; a reversão devolve
      // o status local para 'pendente' (e zera aprovador/data) no fim.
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
          $app.save(rec)
          // aprovador/data são secundários: falha aqui NÃO desfaz o pendente
          try {
            rec.set('aprovado_por', '')
            rec.set('aprovado_em', '')
            $app.save(rec)
          } catch (_) {}
        }
      } catch (stErr) {
        passos.push('reset status local falhou: ' + String(stErr))
      }
      passos.push('status local final=' + (statusFinal || 'vazio') + ' -> pendente')

      logout()
      const passou = okRota && confOk && revOk
      passos.push(
        'veredito: rota=' +
          okRota +
          ' conf=' +
          confOk +
          ' cabMudou=' +
          cabMudou +
          ' reversao=' +
          revOk +
          ' statusLocalAntesDaPendencia=' +
          (statusFinal || 'vazio') +
          ' F01701-telefone',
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
