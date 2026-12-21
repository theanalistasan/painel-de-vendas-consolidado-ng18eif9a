// meu_cadastro_pendencias_aprovar_sap.js — Aprovar e gravar no SAP de verdade
// (Opção B, Silvio: "não só marcar como atualizado").
//
//   POST /backend/v1/meu-cadastro/fila-pendencias/aprovar-sap
//   body: { "card_code": "C02316", "campos": { "rf_logradouro": "RUA ...", ... } }
//   resp 200: { ok, gravado:true, card_code, campos:[...], sap_status, status:'atualizado',
//               aprovado_por, aprovado_em, log_ids:[...] }
//   resp 200: { ok, gravado:false, card_code, erro:'...', sap_status:NNN, campo_erro? }
//   resp 4xx: { message } (card_code ausente, campos vazios, pendência não achada)
//
// FLUXO:
//   1) Localiza a pendência por card_code (ORDER BY criado_em — a coleção NÃO
//      tem coluna 'created'; este era o bug do 500 "no such column: created").
//   2) Valida os campos escolhidos (whitelist rf_* da coluna Receita).
//      SEM campos -> 400 e NEM CHAMA a Service Layer.
//   3) GET do BusinessPartner na Service Layer (mesmos segredos/HTTP dos crons
//      de coleta — nada de autenticação nova).
//   4) LOG DE REVERSÃO POR CAMPO: UMA LINHA na coleção
//      pendencia_aprovacao_log para CADA campo aprovado, só
//      {card_code, campo, valor_antes, valor_novo, aprovador, data} +
//      resultado. NUNCA o objeto inteiro do BusinessPartner — o 500
//      "sap_antes_cab: Must be no more than 5000 character(s)" era isto.
//      Cada linha é pequena por natureza e nunca estoura o limite.
//   5) PATCH do cabeçalho (Address/ZipCode/Block/City/BillToState/Phone1/
//      EmailAddress) quando algum desses campos foi aprovado.
//   6) PATCH do BPAddresses (Street/StreetNo/Block/ZipCode/City/State) do item
//      AddressName='Faturamento' quando algum desses campos foi aprovado.
//   7) 200/204 nos dois -> status='atualizado' + aprovador/data. Qualquer erro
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
    const esc = (v) => String(v || '').replace(/'/g, "''")

    // ── Janela SAP (regra do Silvio, 13/12/2026) ────────────────────────
    // Conversar com a Service Layer SOMENTE de segunda a sábado, 08:00-20:00
    // BRT (UTC-3 fixo) = 11:00-22:59 UTC, dias 1-6. Domingo fica fora.
    //
    // POR QUE ESTA ROTA PRECISAVA DISSO (fechado em 21/12/2026): era a ÚLTIMA
    // rota que faz PATCH REAL em BusinessPartner e não tinha checagem nenhuma
    // — podia alterar o cadastro de um cliente no SAP a qualquer hora, domingo
    // incluído. O consumidor dela é o validador temporário zz_validar_aprovar_tmp,
    // que rodava de 3 em 3 minutos; os testes de 21/12 provaram que o validador
    // chegou a mirar um cliente REAL (C02316), e só não gravou porque o SAP
    // recusou o PATCH por um campo inválido.
    //
    // Efeito colateral assumido: aprovação de cadastro fora da janela devolve
    // 409 com a mensagem — a ação fica para o próximo dia útil, como as demais
    // conversas com a SL. É a regra do Silvio aplicada por inteiro.
    {
      const agoraJanela = new Date()
      const hJanela = agoraJanela.getUTCHours()
      const dowJanela = agoraJanela.getUTCDay()
      if (dowJanela < 1 || dowJanela > 6 || hJanela < 11 || hJanela >= 23) {
        return e.json(409, {
          error: 'Fora da janela do SAP (seg-sáb, 08:00-20:00 BRT). Tente em horário comercial.',
          janela: 'seg-sab 08:00-20:00 BRT',
        })
      }
    }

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
      // Não existe ainda: o PATCH de endereço criará o endereço em branco.
      bpAddress = { AddressName: nomeFaturamento }
    }

    // ---------- 5) LOG DE REVERSÃO POR CAMPO (uma linha por campo, curto) ----------
    // Cada linha guarda SÓ {card_code, campo, valor_antes, valor_novo,
    // aprovador, data} — nada do objeto do BP. valor_antes vem do GET acima.
    let logIds = []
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
      // Campos novos por campo (o fix desta rodada — NENHUMA migration).
      const nomesCampos = [
        'card_code',
        'aprovado_por',
        'aprovado_em',
        'acao',
        'resultado',
        'erro',
        'campo',
        'valor_antes',
        'valor_novo',
      ]
      let mudou = false
      for (let i = 0; i < nomesCampos.length; i++) {
        if (existentes[nomesCampos[i]]) continue
        try {
          if (nomesCampos[i] === 'aprovado_em') {
            colLog.fields.add(new DateField({ name: nomesCampos[i] }))
          } else {
            colLog.fields.add(new TextField({ name: nomesCampos[i], max: 2000 }))
          }
          mudou = true
        } catch (errCampo) {
          console.warn('[aprovar-sap] campo log ' + nomesCampos[i] + ': ' + String(errCampo))
        }
      }
      if (mudou) $app.save(colLog)

      // UMA LINHA POR CAMPO — o snapshot do BP inteiro não entra mais aqui.
      const valorAntesDe = (campo) => {
        if (campo === 'rf_logradouro') return String(bp.Address || '')
        if (campo === 'rf_cep') return String(bp.ZipCode || '')
        if (campo === 'rf_bairro') return String(bp.Block || '')
        if (campo === 'rf_municipio') return String(bp.City || '')
        if (campo === 'rf_uf') return String(bp.BillToState || '')
        if (campo === 'rf_telefone') return String(bp.Phone1 || '')
        if (campo === 'rf_email') return String(bp.EmailAddress || '')
        return ''
      }
      const valorAntesEnd = (campo) => {
        if (campo === 'rf_logradouro') return String(bpAddress.Street || '')
        if (campo === 'rf_numero') return String(bpAddress.StreetNo || '')
        if (campo === 'rf_bairro') return String(bpAddress.Block || '')
        if (campo === 'rf_cep') return String(bpAddress.ZipCode || '')
        if (campo === 'rf_municipio') return String(bpAddress.City || '')
        if (campo === 'rf_uf') return String(bpAddress.State || '')
        return ''
      }
      for (let i = 0; i < camposGravados.length; i++) {
        const campo = camposGravados[i]
        const recLog = new Record(colLog)
        recLog.set('card_code', cardCode)
        recLog.set('campo', campo)
        recLog.set('valor_antes', valorAntesDe(campo) + ' | end: ' + valorAntesEnd(campo))
        recLog.set('valor_novo', aprovados[campo])
        recLog.set('aprovado_por', aprovador)
        recLog.set('aprovado_em', agora)
        recLog.set('acao', 'gravar_sap')
        recLog.set('resultado', 'em_andamento')
        $app.save(recLog)
        logIds.push(String(recLog.id || ''))
      }
      console.log(
        '[aprovar-sap] log de reversão: ' + logIds.length + ' linha(s) por campo para ' + cardCode,
      )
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

    // Marca em todos os logs o resultado de cada passo (campos curtos só).
    const marcaLogs = (campo, valor) => {
      for (let i = 0; i < logIds.length; i++) {
        try {
          const rl = $app.findRecordById('pendencia_aprovacao_log', logIds[i])
          rl.set(campo, valor)
          $app.save(rl)
        } catch (errL) {
          console.warn('[aprovar-sap] marcaLogs ' + campo + ': ' + String(errL))
        }
      }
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

    // BPAddresses 'Faturamento': o item é identificado pela URL — AddressName no
    // body faz o SAP devolver 400 ("Property 'AddressName' ... is invalid").
    const end = {}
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
          marcaLogs('erro', 'PATCH cabeçalho: ' + falhou)
        }
      }
      // PATCH /BusinessPartners('...')/BPAddresses('Faturamento') — só quando há
      // campo de endereço; a chave AddressName identifica a linha.
      if (!falhou) {
        const chavesEnd = Object.keys(end)
        if (chavesEnd.length > 0) {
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
            marcaLogs('erro', 'PATCH BPAddresses: ' + falhou)
          }
        }
      }
    } catch (patchErr) {
      falhou = 'Falha de rede na Service Layer: ' + String(patchErr.message || patchErr)
      marcaLogs('erro', falhou)
    }

    // ---------- 7) resultado ----------
    logout()
    if (falhou) {
      // Mantém status 'pendente'; devolve a mensagem do SAP.
      marcaLogs('resultado', 'falhou')
      console.log('[aprovar-sap] FALHOU ' + cardCode + ' — ' + falhou + ' — por ' + aprovador)
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro: falhou,
        sap_status: sapStatus,
        log_ids: logIds,
      })
    }

    // Sucesso (200/204 nos PATCHs feitos): marca o resultado nos logs por campo.
    marcaLogs('resultado', 'gravado')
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
        log_ids: logIds,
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
      log_ids: logIds,
    })
  },
  $apis.requireAuth(),
)
