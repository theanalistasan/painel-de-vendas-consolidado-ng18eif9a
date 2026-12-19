// meu_cadastro_pendencias_aprovar_sap.js — Aprovar e gravar no SAP de verdade
// (Opção B, Silvio: "não só marcar como atualizado").
//
//   POST /backend/v1/meu-cadastro/fila-pendencias/aprovar-sap
//   body: { "card_code": "C02316", "campos": { "rf_logradouro": "RUA ...", ... } }
//   resp 200: { ok, gravado:true, card_code, campos:[...], sap_status, status:'atualizado',
//               aprovado_por, aprovado_em, log_id }
//   resp 200: { ok, gravado:false, card_code, erro:'...', sap_status:NNN, campo_erro? }
//   resp 4xx: { message } (card_code ausente, campos vazios, pendência não achada)
//
// FLUXO:
//   1) Localiza a pendência por card_code (ORDER BY criado_em — a coleção NÃO
//      tem coluna 'created'; este era o bug do 500 "no such column: created").
//   2) Valida os campos escolhidos (whitelist rf_* da coluna Receita).
//      SEM campos -> 400 e NEM CHAMA a Service Layer.
//   3) GET do BusinessPartner na Service Layer (mesmos segredos/HTTP dos crons
//      de coleta — nada de autenticação nova) e MONTA O SNAPSHOT do que está
//      no SAP AGORA (cabeçalho + BPAddresses 'Faturamento') na coleção
//      pendencia_aprovacao_log, ANTES de qualquer PATCH.
//   4) PATCH do cabeçalho (Address/ZipCode/Block/City/BillToState/Phone1/
//      EmailAddress) quando algum desses campos foi aprovado.
//   5) PATCH do BPAddresses (Street/StreetNo/Block/ZipCode/City/State) do item
//      AddressName='Faturamento' quando algum desses campos foi aprovado.
//   6) 200/204 nos dois -> status='atualizado' + aprovador/data. Qualquer erro
//      -> status permanece 'pendente' e devolve a mensagem do SAP.
//
// CAMPOS (lado Receita -> SAP):
//   rf_logradouro -> Address + Street | rf_numero -> StreetNo
//   rf_bairro     -> Block + Block   | rf_cep -> ZipCode + ZipCode
//   rf_municipio  -> City + City     | rf_uf  -> BillToState + State
//   rf_telefone   -> Phone1 (só cabeçalho) | rf_email -> EmailAddress (só cabeçalho)
//
// IMPORTANTE (JSVM): toda a lógica vive DENTRO do corpo do callback (pool de VM
// isolado). DynamicModel: campos numéricos como '' e conversão em JS (nunca
// 0/0.0 no shape). NENHUMA migration: coleção de log criada via Collections API
// (mesma garantia de campos por PRAGMA do padrão do projeto).

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/aprovar-sap',
  (e) => {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const esc = (v) => String(v || '').replace(/'/g, "''")

    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    const cardCode = String(body.card_code || '').trim()
    if (!cardCode) {
      return e.json(400, { message: 'card_code é obrigatório (esperado body.card_code)' })
    }
    const camposIn = body.campos && typeof body.campos === 'object' ? body.campos : null

    let aprovador = ''
    try {
      if (e.auth) aprovador = String(e.auth.getString('email') || e.auth.id || '')
    } catch (_) {
      aprovador = e.auth ? String(e.auth.id || '') : ''
    }
    if (!aprovador) aprovador = 'desconhecido'

    const agora = new Date().toISOString()

    // ---------- 1) pendência por card_code (ORDER BY criado_em, NUNCA 'created') ----------
    let pendenciaId = ''
    try {
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id FROM pendencia_cadastro WHERE card_code = '" +
            esc(cardCode) +
            "' ORDER BY criado_em DESC LIMIT 1",
        )
        .all(rows)
      if (rows.length > 0) pendenciaId = String(rows[0].id || '')
    } catch (errPend) {
      return e.json(500, { message: 'Falha ao localizar a pendência: ' + String(errPend) })
    }
    if (!pendenciaId) {
      return e.json(404, { message: 'Pendência não encontrada para o card_code informado' })
    }
    let record = null
    try {
      record = $app.findRecordById('pendencia_cadastro', pendenciaId)
    } catch (errRec) {
      return e.json(500, { message: 'Falha ao carregar a pendência: ' + String(errRec) })
    }

    // ---------- 2) campos aprovados (whitelist rf_*; vazio NUNCA vai ao SAP) ----------
    const MAPA = {
      rf_logradouro: true,
      rf_numero: true,
      rf_bairro: true,
      rf_municipio: true,
      rf_uf: true,
      rf_cep: true,
      rf_telefone: true,
      rf_email: true,
    }
    const aprovados = {} // rf_* -> valor não vazio vindo do payload
    if (camposIn) {
      const chaves = Object.keys(camposIn)
      for (let i = 0; i < chaves.length; i++) {
        const k = String(chaves[i] || '')
        if (!MAPA[k]) continue // fora da whitelist: descartado
        const v = String(
          camposIn[k] === null || camposIn[k] === undefined ? '' : camposIn[k],
        ).trim()
        if (!v) continue
        aprovados[k] = v
      }
    }
    const camposGravados = Object.keys(aprovados)
    if (camposGravados.length === 0) {
      return e.json(400, {
        message:
          'Nenhum campo válido informado. Envie body.campos com ao menos um campo rf_* não vazio (rf_logradouro, rf_numero, rf_bairro, rf_municipio, rf_uf, rf_cep, rf_telefone, rf_email).',
        card_code: cardCode,
        gravado: false,
      })
    }

    // ---------- 3) Service Layer: mesmas credenciais/HTTP dos crons de coleta ----------
    const SAP_URL = String(
      $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
    ).replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
    if (!SAP_USER || !SAP_PASS) {
      return e.json(502, {
        ok: false,
        gravado: false,
        card_code: cardCode,
        erro: 'Segredos SAP_B1_USER / SAP_B1_PASSWORD não configurados no backend.',
      })
    }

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

    const mensagemSap = (res, acao) => {
      let msg = ''
      try {
        if (res.json && res.json.error && res.json.error.message)
          msg = String(res.json.error.message.value || res.json.error.message || '')
      } catch (_) {}
      if (!msg) msg = String(res.raw || '').slice(0, 300)
      return 'SAP ' + acao + ' HTTP ' + res.status + (msg ? ' — ' + msg : '')
    }

    // LOGIN (mesmo padrão dos crons sap_coleta_*)
    let sid = ''
    try {
      const loginRes = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 60,
      })
      if (loginRes.statusCode !== 200) {
        throw new Error(
          'HTTP ' + loginRes.statusCode + ' — ' + String(loginRes.raw || '').slice(0, 300),
        )
      }
      sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
      if (!sid) throw new Error('resposta sem SessionId no corpo')
    } catch (loginErr) {
      return e.json(502, {
        ok: false,
        gravado: false,
        card_code: cardCode,
        erro: 'Login na Service Layer falhou: ' + String(loginErr.message || loginErr),
      })
    }
    const logout = () => {
      try {
        slCall('POST', '/Logout', null, 30)
      } catch (loErr) {
        /* sessão expira sozinha */
      }
    }

    // Atualiza o log de reversão (definido cedo: os caminhos de erro abaixo
    // também precisam fechar o log, deixando-o em 'falhou').
    const gravaLog = (campo, valor) => {
      if (!logId) return
      try {
        const rl = $app.findRecordById('pendencia_aprovacao_log', logId)
        rl.set(campo, valor)
        $app.save(rl)
      } catch (errL) {
        console.warn('[aprovar-sap] gravaLog ' + campo + ': ' + String(errL))
      }
    }

    // ---------- 4) GET do BP (cabeçalho + BPAddresses 'Faturamento') ----------
    let bp = null
    try {
      const res = slCall(
        'GET',
        "/BusinessPartners('" + encodeURIComponent(cardCode) + "')",
        null,
        60,
      )
      if (res.status !== 200) {
        logout()
        gravaLog('resultado', 'falhou')
        gravaLog('erro', mensagemSap(res, 'GET BusinessPartners'))
        return e.json(200, {
          ok: true,
          gravado: false,
          card_code: cardCode,
          erro: mensagemSap(res, 'GET BusinessPartners'),
          sap_status: res.status,
        })
      }
      bp = res.json
    } catch (getErr) {
      logout()
      const msgGet = 'Falha ao ler o BusinessPartner: ' + String(getErr.message || getErr)
      gravaLog('resultado', 'falhou')
      gravaLog('erro', msgGet)
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro: msgGet,
      })
    }

    const nomeFaturamento = 'Faturamento'
    let bpAddress = null
    try {
      const arr = bp.BPAddresses || []
      for (let i = 0; i < arr.length; i++) {
        if (String(arr[i].AddressName || '') === nomeFaturamento) {
          bpAddress = arr[i]
          break
        }
      }
    } catch (_) {}
    if (!bpAddress) {
      // Não existe ainda: o PATCH de endereço usará o endereço em branco.
      bpAddress = { AddressName: nomeFaturamento }
    }

    // ---------- 5) SNAPSHOT ANTES DO PATCH -> coleção de log de reversão ----------
    let logId = ''
    try {
      let colLog = null
      try {
        colLog = $app.findCollectionByNameOrId('pendencia_aprovacao_log')
      } catch (_) {
        colLog = null
      }
      if (!colLog) {
        colLog = new Collection({
          name: 'pendencia_aprovacao_log',
          type: 'base',
          listRule: null,
          viewRule: null,
          createRule: null,
          updateRule: null,
          deleteRule: null,
        })
        $app.save(colLog)
        console.log('[aprovar-sap] coleção pendencia_aprovacao_log criada (minimalista)')
      }
      // Garantia de campos por PRAGMA (padrão do projeto — nomes reais das colunas).
      let existentes = {}
      try {
        const linhas = arrayOf(
          new DynamicModel({ cid: '', name: '', type: '', notnull: '', dflt_value: '', pk: '' }),
        )
        $app.db().newQuery('PRAGMA table_info(pendencia_aprovacao_log)').all(linhas)
        for (let k = 0; k < linhas.length; k++) {
          existentes[String(linhas[k].name || '')] = true
        }
      } catch (errPragma) {
        console.warn('[aprovar-sap] pragma log: ' + String(errPragma))
        existentes = {}
      }
      const nomesCampos = [
        'card_code',
        'aprovado_por',
        'aprovado_em',
        'acao',
        'resultado',
        'campos_gravados',
        'sap_antes_cab',
        'sap_antes_end',
        'sap_depois_cab',
        'sap_depois_end',
        'erro',
      ]
      let mudou = false
      for (let i = 0; i < nomesCampos.length; i++) {
        if (existentes[nomesCampos[i]]) continue
        try {
          if (nomesCampos[i] === 'aprovado_em') {
            colLog.fields.add(new DateField({ name: nomesCampos[i] }))
          } else if (nomesCampos[i].indexOf('sap_') === 0) {
            // snapshots do BP podem ser JSON grandes — sem limite de 100 chars
            colLog.fields.add(new TextField({ name: nomesCampos[i], max: 500000 }))
          } else {
            colLog.fields.add(new TextField({ name: nomesCampos[i], max: 2000 }))
          }
          mudou = true
        } catch (errCampo) {
          console.warn('[aprovar-sap] campo log ' + nomesCampos[i] + ': ' + String(errCampo))
        }
      }
      if (mudou) $app.save(colLog)

      const recLog = new Record(colLog)
      recLog.set('card_code', cardCode)
      recLog.set('aprovado_por', aprovador)
      recLog.set('aprovado_em', agora)
      recLog.set('acao', 'gravar_sap')
      recLog.set('resultado', 'em_andamento')
      recLog.set('campos_gravados', camposGravados.join(','))
      recLog.set('sap_antes_cab', JSON.stringify(bp || {}))
      recLog.set('sap_antes_end', JSON.stringify(bpAddress || {}))
      $app.save(recLog)
      logId = String(recLog.id || '')
    } catch (errLog) {
      // Sem snapshot não há como desfazer: aborta ANTES do PATCH.
      logout()
      return e.json(500, {
        ok: false,
        gravado: false,
        card_code: cardCode,
        erro: 'Falha ao gravar o log de reversão (PATCH abortado): ' + String(errLog),
      })
    }

    // ---------- 6) PATCH cabeçalho e BPAddresses ----------
    const cab = {} // cabeçalho do BusinessPartner
    if (aprovados.rf_logradouro) cab.Address = aprovados.rf_logradouro
    if (aprovados.rf_cep) cab.ZipCode = aprovados.rf_cep
    if (aprovados.rf_bairro) cab.Block = aprovados.rf_bairro
    if (aprovados.rf_municipio) cab.City = aprovados.rf_municipio
    if (aprovados.rf_uf) cab.BillToState = aprovados.rf_uf
    if (aprovados.rf_telefone) cab.Phone1 = aprovados.rf_telefone
    if (aprovados.rf_email) cab.EmailAddress = aprovados.rf_email

    const end = { AddressName: nomeFaturamento } // BPAddresses 'Faturamento'
    if (aprovados.rf_logradouro) end.Street = aprovados.rf_logradouro
    if (aprovados.rf_numero) end.StreetNo = aprovados.rf_numero
    if (aprovados.rf_bairro) end.Block = aprovados.rf_bairro
    if (aprovados.rf_cep) end.ZipCode = aprovados.rf_cep
    if (aprovados.rf_municipio) end.City = aprovados.rf_municipio
    if (aprovados.rf_uf) end.State = aprovados.rf_uf

    let falhou = ''
    let sapStatus = 0
    try {
      // PATCH /BusinessPartners('...') — só quando há campo de cabeçalho.
      const chavesCab = Object.keys(cab)
      if (chavesCab.length > 0) {
        const rCab = slCall(
          'PATCH',
          "/BusinessPartners('" + encodeURIComponent(cardCode) + "')",
          cab,
          90,
        )
        sapStatus = rCab.status
        if (rCab.status !== 200 && rCab.status !== 204) {
          falhou = mensagemSap(rCab, 'PATCH cabeçalho')
          gravaLog('sap_depois_cab', 'ERRO: ' + falhou)
        }
      }
      // PATCH /BusinessPartners('...')/BPAddresses('Faturamento') — só quando há
      // campo de endereço; a chave AddressName identifica a linha.
      if (!falhou) {
        const chavesEnd = Object.keys(end)
        if (chavesEnd.length > 1) {
          const rEnd = slCall(
            'PATCH',
            "/BusinessPartners('" +
              encodeURIComponent(cardCode) +
              "')/BPAddresses('" +
              encodeURIComponent(nomeFaturamento) +
              "')",
            end,
            90,
          )
          if (!sapStatus || rEnd.status > 204) sapStatus = rEnd.status
          if (rEnd.status !== 200 && rEnd.status !== 204) {
            falhou = mensagemSap(rEnd, 'PATCH BPAddresses')
            gravaLog('sap_depois_end', 'ERRO: ' + falhou)
          }
        }
      }
    } catch (patchErr) {
      falhou = 'Falha de rede na Service Layer: ' + String(patchErr.message || patchErr)
    }

    // ---------- 7) resultado ----------
    logout()
    if (falhou) {
      // Mantém status 'pendente'; devolve a mensagem do SAP.
      try {
        const rl = $app.findRecordById('pendencia_aprovacao_log', logId)
        rl.set('resultado', 'falhou')
        rl.set('erro', falhou)
        $app.save(rl)
      } catch (errL2) {
        console.warn('[aprovar-sap] log resultado falhou: ' + String(errL2))
      }
      console.log('[aprovar-sap] FALHOU ' + cardCode + ' — ' + falhou + ' — por ' + aprovador)
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro: falhou,
        sap_status: sapStatus,
      })
    }

    // Sucesso (200/204 nos PATCHs feitos): grava sap_depois no log e marca atualizado.
    try {
      const rl = $app.findRecordById('pendencia_aprovacao_log', logId)
      rl.set('resultado', 'gravado')
      rl.set('sap_depois_cab', JSON.stringify(cab))
      rl.set('sap_depois_end', JSON.stringify(end))
      $app.save(rl)
    } catch (errL3) {
      console.warn('[aprovar-sap] log resultado gravado: ' + String(errL3))
    }
    try {
      record.set('status', 'atualizado')
      record.set('aprovado_por', aprovador)
      record.set('aprovado_em', agora)
      $app.save(record)
    } catch (errSt) {
      return e.json(500, {
        ok: false,
        gravado: false,
        card_code: cardCode,
        erro: 'PATCH gravou no SAP mas falhou ao marcar a pendência local: ' + String(errSt),
      })
    }
    console.log(
      '[aprovar-sap] GRAVADO ' +
        cardCode +
        ' — campos: ' +
        camposGravados.join(', ') +
        ' — por ' +
        aprovador,
    )
    return e.json(200, {
      ok: true,
      gravado: true,
      card_code: cardCode,
      campos: camposGravados,
      sap_status: sapStatus || 204,
      status: 'atualizado',
      aprovado_por: aprovador,
      aprovado_em: agora,
      log_id: logId,
    })
  },
  $apis.requireAuth(),
)
