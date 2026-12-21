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
//      de COBRANÇA — o endereço que a NF imprime: o item cujo AddressName é
//      igual ao BilltoDefault do cabeçalho ou, sem ele, o primeiro
//      AddressType='bo_BillTo'. Até 21/12/2026 esta rota gravava no item
//      'Faturamento', que é bo_ShipTo (ENTREGA) — mudava a entrega e deixava a
//      nota com o endereço velho; e nos ~60% dos BPs sem 'Faturamento' a lista
//      era reenviada intacta e a SL respondia 204 sem gravar nada (200 +
//      gravado:true + sap_status:204 com o SAP intacto).
//   7) CONFERÊNCIA: relê o BP e compara o endereço de cobrança campo a campo com
//      o aprovado. 204 não prova gravação — só vira gravado:true se o valor
//      relido bate. Sem endereço de cobrança o BP é recusado (gravado:false),
//      nunca inventado.
//   8) Conferido -> status='atualizado' + aprovador/data. Qualquer erro ->
//      status permanece 'pendente' e devolve a mensagem do SAP.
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

// Marcador de boot: este texto aparece no log do pod a cada recarga de hooks.
// Serve para provar QUAL versão do arquivo o backend em execução carregou —
// sem ele não há como distinguir "hook velho no pod" de "hook novo falhando".
// Muda de texto a cada correção; não tem efeito nenhum em request.
console.log('[aprovar-sap] BOOT hook rodada3-cobranca 0.0.890 carregado')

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
    // ---------- 2b) CONTATO editável do drawer (email/telefone/celular) ----------
    // body.contato: { email, telefone, celular } — o vendedor corrige ali mesmo.
    // E-mail precisa de @ e ponto; telefone/celular só 10 ou 11 dígitos
    // (a formatação é limpa ANTES de gravar). Telefone -> Phone1,
    // celular -> Cellular, e-mail -> EmailAddress (cabeçalho do BP, 204 provado).
    const contatoIn =
      body.contato && typeof body.contato === 'object' && !Array.isArray(body.contato)
        ? body.contato
        : null
    if (contatoIn) {
      const emailV = String(contatoIn.email || '').trim()
      const telV = String(contatoIn.telefone || '').replace(/\D/g, '')
      const celV = String(contatoIn.celular || '').replace(/\D/g, '')
      if (emailV && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailV)) {
        return e.json(400, {
          message:
            'E-mail inválido: precisa ter @ e ponto (ex.: nome@empresa.com.br). Nada foi gravado.',
          card_code: cardCode,
          gravado: false,
        })
      }
      if (telV && (telV.length < 10 || telV.length > 11)) {
        return e.json(400, {
          message:
            'Telefone inválido: use 10 ou 11 dígitos com DDD (ex.: 1140001234). Nada foi gravado.',
          card_code: cardCode,
          gravado: false,
        })
      }
      if (celV && (celV.length < 10 || celV.length > 11)) {
        return e.json(400, {
          message:
            'Celular inválido: use 10 ou 11 dígitos com DDD (ex.: 11999998888). Nada foi gravado.',
          card_code: cardCode,
          gravado: false,
        })
      }
      if (emailV) aprovados['email'] = emailV
      if (telV) aprovados['telefone'] = telV
      if (celV) aprovados['celular'] = celV
    }
    const camposGravados = Object.keys(aprovados)
    if (camposGravados.length === 0) {
      return e.json(400, {
        message:
          'Nenhum campo válido informado. Envie body.campos com ao menos um campo rf_* não vazio (rf_logradouro, rf_numero, rf_bairro, rf_municipio, rf_uf, rf_cep, rf_telefone, rf_email) e/ou body.contato (email, telefone, celular).',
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

    // ---------- 4) GET do BP (cabeçalho + lista de endereços) ----------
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

    // ---------- 4b) ALVO DO ENDEREÇO: COBRANÇA, nunca o 'Faturamento' ----------
    // CORREÇÃO DE 21/12/2026 (rodada 3). A régua correta foi provada lendo as
    // NFs: o 'Address' que a nota imprime reproduz o endereço de COBRANÇA, e o
    // 'Faturamento' do cadastro é bo_ShipTo (entrega). Gravar em 'Faturamento'
    // mudava a entrega e deixava a nota com o endereço velho — e, quando o BP
    // não tem 'Faturamento' (cerca de 60% da base), a lista era reenviada
    // intacta e a Service Layer respondia 204 sem mudar nada: 200 +
    // gravado:true + sap_status:204 com o SAP intacto (falso positivo).
    //
    // Quem é a cobrança, em ordem: (1) o item cujo AddressName é igual ao
    // BilltoDefault do cabeçalho — o campo guarda o NOME do endereço de
    // cobrança padrão (BillToDef); (2) sem BilltoDefault, o primeiro item com
    // AddressType='bo_BillTo'. Sem nenhum dos dois o BP não tem cobrança e a
    // rota devolve gravado:false — NUNCA inventa um endereço, porque criá-lo
    // mudaria o que a nota imprime.
    const enderecoCobrancaDe = (bpo) => {
      const arr = (bpo && bpo.BPAddresses) || []
      const nomeDefault = String((bpo && bpo.BilltoDefault) || '').trim()
      if (nomeDefault) {
        for (let i = 0; i < arr.length; i++) {
          if (String((arr[i] || {}).AddressName || '').trim() === nomeDefault) return arr[i]
        }
      }
      for (let i = 0; i < arr.length; i++) {
        if (String((arr[i] || {}).AddressType || '') === 'bo_BillTo') return arr[i]
      }
      return null
    }
    const endCobranca = enderecoCobrancaDe(bp)
    const nomeCobranca = endCobranca ? String(endCobranca.AddressName || '') : ''
    const bpAddress = endCobranca || { AddressName: '' }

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
        if (campo === 'rf_telefone' || campo === 'telefone') return String(bp.Phone1 || '')
        if (campo === 'rf_email' || campo === 'email') return String(bp.EmailAddress || '')
        if (campo === 'celular') return String(bp.Cellular || '')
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
        // Contato do drawer (email/telefone/celular): valor simples, sem
        // sufixo de endereço — o campo vive só no cabeçalho do BP.
        const ehContato = campo === 'email' || campo === 'telefone' || campo === 'celular'
        const antes = ehContato
          ? valorAntesDe(campo)
          : valorAntesDe(campo) + ' | end: ' + valorAntesEnd(campo)
        const recLog = new Record(colLog)
        recLog.set('card_code', cardCode)
        recLog.set('campo', campo)
        recLog.set('valor_antes', antes)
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
    // REGRA DO USUÁRIO (rodada 2): os campos Street/StreetNo/Block/ZipCode/City/
    // State NUNCA vão no body RAIZ do BusinessPartner — o Service Layer devolve
    // 400 "Property 'Street' of 'BusinessPartner' is invalid". Eles só existem
    // dentro de BPAddresses[]. O caminho de endereço é:
    //   PATCH /BusinessPartners('C02316') com body {"BPAddresses":[ LISTA
    //   INTEIRA lida no GET, com o item de COBRANÇA alterado ]} — mandar só o
    //   item alterado ZERA os outros. A 'Entrega' não é alterada.
    const cab = {} // cabeçalho do BusinessPartner (campos que o SL aceita na raiz)
    if (aprovados.rf_logradouro) cab.Address = aprovados.rf_logradouro
    if (aprovados.rf_cep) cab.ZipCode = aprovados.rf_cep
    if (aprovados.rf_bairro) cab.Block = aprovados.rf_bairro
    if (aprovados.rf_municipio) cab.City = aprovados.rf_municipio
    if (aprovados.rf_uf) cab.BillToState = aprovados.rf_uf
    if (aprovados.rf_telefone) cab.Phone1 = aprovados.rf_telefone
    if (aprovados.rf_email) cab.EmailAddress = aprovados.rf_email
    // Contato editável do drawer (mesmo caminho provado 204 do cabeçalho):
    if (aprovados.telefone) cab.Phone1 = aprovados.telefone
    if (aprovados.email) cab.EmailAddress = aprovados.email
    if (aprovados.celular) cab.Cellular = aprovados.celular

    // Endereço: campo rf_* -> propriedade do item de BPAddresses.
    const campoParaPropEnd = (campo) => {
      if (campo === 'rf_logradouro') return 'Street'
      if (campo === 'rf_numero') return 'StreetNo'
      if (campo === 'rf_bairro') return 'Block'
      if (campo === 'rf_cep') return 'ZipCode'
      if (campo === 'rf_municipio') return 'City'
      if (campo === 'rf_uf') return 'State'
      return ''
    }
    const mapaEnd = {} // prop SL -> valor aprovado
    for (let i = 0; i < camposGravados.length; i++) {
      const prop = campoParaPropEnd(camposGravados[i])
      if (prop) mapaEnd[prop] = aprovados[camposGravados[i]]
    }

    // Monta a LISTA COMPLETA de BPAddresses a partir do GET, alterando SÓ o
    // item de COBRANÇA (o mesmo que a nota imprime). Todo o restante é
    // reenviado intacto — inclusive 'Faturamento'/'Entrega'.
    const enderecoNomeAlvo = nomeCobranca
    const montarListaEnd = (alteracoes) => {
      const orig = (bp && bp.BPAddresses) || []
      const lista = []
      for (let i = 0; i < orig.length; i++) {
        const it = orig[i] || {}
        const nome = String(it.AddressName || '')
        if (nome === enderecoNomeAlvo) {
          const copia = {}
          const chaves = Object.keys(it)
          for (let j = 0; j < chaves.length; j++) copia[chaves[j]] = it[chaves[j]]
          const props = Object.keys(alteracoes)
          for (let j = 0; j < props.length; j++) copia[props[j]] = alteracoes[props[j]]
          // Endereço alterado continua sendo a cobrança: o tipo dele é
          // bo_BillTo e o cabeçalho aponta para ele em BilltoDefault. NUNCA
          // gravar BilltoDefault DENTRO do item: a Service Layer aceita o
          // campo, devolve 204 e não muda nada — era o 204 fantasma.
          lista.push(copia)
        } else {
          lista.push(it) // reenviado intacto (inclui 'Faturamento'/'Entrega')
        }
      }
      return lista
    }

    let falhou = ''
    let sapStatus = 0
    try {
      // PATCH /BusinessPartners('...') — só quando há campo de cabeçalho.
      // NUNCA inclui Street/StreetNo/Block/ZipCode/City/State aqui.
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
      // PATCH da LISTA COMPLETA de BPAddresses — só quando há campo de endereço.
      if (!falhou) {
        const propsEnd = Object.keys(mapaEnd)
        if (propsEnd.length > 0) {
          if (!nomeCobranca) {
            // BP sem endereço de cobrança: criar um aqui mudaria o que a nota
            // imprime. Recusa em vez de responder 204 sem gravar nada.
            falhou =
              'O BusinessPartner ' +
              cardCode +
              ' não tem endereço de cobrança (BilltoDefault vazio e nenhum item bo_BillTo). Nada foi gravado: criar um endereço novo mudaria o que a nota imprime.'
            marcaLogs('erro', falhou)
          } else {
            const listaEnd = montarListaEnd(mapaEnd)
            console.log(
              '[aprovar-sap] PATCH BPAddresses lista completa: ' +
                listaEnd.length +
                ' item(ns), alvo cobrança=' +
                enderecoNomeAlvo +
                ', alterando ' +
                propsEnd.join('/'),
            )
            const rEnd = slCall(
              'PATCH',
              "/BusinessPartners('" + encodeURIComponent(cardCode) + "')",
              { BPAddresses: listaEnd },
              90,
            )
            if (!sapStatus || rEnd.status > 204) sapStatus = rEnd.status
            if (rEnd.status !== 200 && rEnd.status !== 204) {
              falhou = mensagemSap(rEnd, 'PATCH BPAddresses (lista completa)')
              marcaLogs('erro', 'PATCH BPAddresses: ' + falhou)
            } else {
              // VERIFICAÇÃO (o defeito que gerou este fix): 204 não prova
              // gravação. Relê o BP, reencontra a cobrança e compara campo a
              // campo com o que foi aprovado. Se não bateu, é falso positivo
              // e a resposta tem de ser gravado:false — nunca true.
              const rChk = slCall(
                'GET',
                "/BusinessPartners('" + encodeURIComponent(cardCode) + "')",
                null,
                60,
              )
              if (rChk.status !== 200 || !rChk.json) {
                falhou =
                  'PATCH saiu (HTTP ' +
                  rEnd.status +
                  ') mas a conferência do SAP falhou (HTTP ' +
                  rChk.status +
                  ') — trate como NÃO gravado.'
                marcaLogs('erro', falhou)
              } else {
                const endDepois = enderecoCobrancaDe(rChk.json)
                const divergentes = []
                for (let c = 0; c < propsEnd.length; c++) {
                  const prop = propsEnd[c]
                  const esperado = String(mapaEnd[prop] || '')
                  const atual = String((endDepois || {})[prop] || '')
                  if (atual !== esperado)
                    divergentes.push(prop + ': ' + atual + ' (esperado ' + esperado + ')')
                }
                if (!endDepois) {
                  falhou =
                    'PATCH respondeu ' +
                    rEnd.status +
                    ' mas o SAP não tem endereço de cobrança depois da gravação — nada foi alterado.'
                  marcaLogs('erro', falhou)
                } else if (divergentes.length > 0) {
                  falhou =
                    'O SAP respondeu ' +
                    rEnd.status +
                    ' mas o endereço de cobrança "' +
                    String(endDepois.AddressName || '') +
                    '" não mudou (' +
                    divergentes.join('; ') +
                    ').'
                  marcaLogs('erro', falhou)
                } else {
                  console.log(
                    '[aprovar-sap] conferido no SAP: cobrança "' +
                      String(endDepois.AddressName || '') +
                      '" com ' +
                      propsEnd.join('/') +
                      ' iguais ao aprovado',
                  )
                }
              }
            }
          }
        }
      }
    } catch (patchErr) {
      falhou = 'Falha de rede na Service Layer: ' + String(patchErr.message || patchErr)
      marcaLogs('erro', falhou)
    }

    // ---------- 7) resultado ----------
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

    // ---------- 8) RELEITURA do BP: as colunas sap_* da coleção viram o valor
    // REAL do SAP (o drawer não é mais retrato da carga de 18/12). Se a
    // releitura falha, o status NÃO vira 'atualizado' — devolve
    // gravado:false com o aviso de "gravado mas não confirmado".
    let avisoReleitura = ''
    try {
      const rReler = slCall(
        'GET',
        "/BusinessPartners('" + encodeURIComponent(cardCode) + "')",
        null,
        60,
      )
      if (rReler.status !== 200 || !rReler.json) {
        avisoReleitura =
          'PATCH saiu (HTTP ' +
          sapStatus +
          ') mas a releitura do SAP falhou (HTTP ' +
          rReler.status +
          ') — registro permanece PENDENTE; reabra o olho e aprove de novo.'
        console.warn('[aprovar-sap] releitura: ' + avisoReleitura)
      } else {
        const bpNovo = rReler.json
        // Endereço do BP relido: MESMA régua do GET inicial (cobrança: o item
        // apontado por BilltoDefault, ou o primeiro bo_BillTo) — alimenta
        // sap_logradouro etc.
        const endNovo = enderecoCobrancaDe(bpNovo)
        const nomeSap = String(bpNovo.CardName || '')
        // Telefone/celular relidos em 10-11 dígitos: formata (dd) ddddd-dddd
        // para o drawer comparar do mesmo jeito que a carga formatou.
        const fmtTel = (v) => {
          const d = String(v || '').replace(/\D/g, '')
          if (d.length === 10) return '(' + d.slice(0, 2) + ') ' + d.slice(2, 6) + '-' + d.slice(6)
          if (d.length === 11) return '(' + d.slice(0, 2) + ') ' + d.slice(2, 7) + '-' + d.slice(7)
          return String(v || '')
        }
        const sapNovos = {
          sap_telefone: fmtTel(bpNovo.Phone1),
          sap_celular: fmtTel(bpNovo.Cellular),
          sap_email: String(bpNovo.EmailAddress || ''),
          sap_razao: nomeSap,
          sap_logradouro: endNovo ? String(endNovo.Street || '') : '',
          sap_numero: endNovo ? String(endNovo.StreetNo || '') : '',
          sap_bairro: endNovo ? String(endNovo.Block || '') : '',
          sap_municipio: endNovo ? String(endNovo.City || '') : '',
          sap_uf: endNovo ? String(endNovo.State || '') : '',
          sap_cep: endNovo ? String(endNovo.ZipCode || '') : '',
        }
        const chSap = Object.keys(sapNovos)
        for (let i3 = 0; i3 < chSap.length; i3++) {
          if (String(sapNovos[chSap[i3]] || '') !== '') record.set(chSap[i3], sapNovos[chSap[i3]])
        }
        // div_nome/n_divergencias recalculados com o SAP relido.
        const normTxt = (s) =>
          String(s || '')
            .toUpperCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
        const razaoAtual = String(record.getString('nome_cliente') || '')
        const cnpjSap = String(bpNovo.LicenceNum || '')
        const divNome = normTxt(nomeSap) !== normTxt(razaoAtual) ? 'S' : 'N'
        record.set('div_nome', divNome)
        // CNPJ é a chave da carga: um BP relido com CNPJ diferente do registro
        // vira divergência (div_nome='S' + n_divergencias) e entra no log.
        let avisoCnpj = ''
        if (cnpjSap && String(record.getString('cnpj') || '') !== cnpjSap) {
          record.set('div_nome', 'S')
          avisoCnpj = ', aviso_cnpj=' + cnpjSap
        }
        let nDiv = 0
        try {
          const flags = [
            'div_cep',
            'div_logradouro',
            'div_bairro',
            'div_municipio',
            'div_uf',
            'div_nome',
          ]
          for (let i4 = 0; i4 < flags.length; i4++) {
            if (String(record.getString(flags[i4]) || '').toUpperCase() === 'S') nDiv++
          }
        } catch (_) {}
        record.set('n_divergencias', String(nDiv))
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
            aprovador +
            ' — sap_* relidos (div_nome=' +
            divNome +
            ', n_divergencias=' +
            nDiv +
            avisoCnpj +
            ')',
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
          // Valores RELIDOS do BP: o drawer reflete na hora (sem recarregar a lista).
          sap_relido: {
            sap_telefone: String(record.getString('sap_telefone') || ''),
            sap_celular: String(record.getString('sap_celular') || ''),
            sap_email: String(record.getString('sap_email') || ''),
            sap_razao: nomeSap,
            sap_logradouro: String(record.getString('sap_logradouro') || ''),
            sap_numero: String(record.getString('sap_numero') || ''),
            sap_bairro: String(record.getString('sap_bairro') || ''),
            sap_municipio: String(record.getString('sap_municipio') || ''),
            sap_uf: String(record.getString('sap_uf') || ''),
            sap_cep: String(record.getString('sap_cep') || ''),
            div_nome: String(record.getString('div_nome') || ''),
            n_divergencias: nDiv,
          },
          log_ids: logIds,
        })
      }
    } catch (relErr) {
      avisoReleitura =
        'PATCH saiu (HTTP ' +
        sapStatus +
        ') mas a releitura do SAP falhou: ' +
        String(relErr.message || relErr)
      console.warn('[aprovar-sap] releitura: ' + avisoReleitura)
    }
    logout()
    // Releitura não confirmou: status permanece PENDENTE (nunca 'atualizado'
    // sem confirmação), logs marcados e aviso claro para o usuário.
    marcaLogs('resultado', 'releitura_falhou')
    return e.json(200, {
      ok: true,
      gravado: false,
      card_code: cardCode,
      erro: avisoReleitura,
      sap_status: sapStatus,
      log_ids: logIds,
    })
  },
  $apis.requireAuth(),
)

// ---------------------------------------------------------------------------
// DIAGNÓSTICO SOMENTE-LEITURA (21/12/2026). Sem isto não havia como provar
// qual versão do hook o backend em execução tem: o log do pod não registra
// console.log de topo de arquivo, e um PATCH de teste mexeria em cadastro real.
//
//   GET /backend/v1/meu-cadastro/fila-pendencias/aprovar-sap/diagnostico?card_code=F01701
//
// Responde o que a rota de aprovação FARIA: qual endereço ela escolheria como
// cobrança, se existe, e o antes/depois dos campos de BPAddresses. Faz SÓ GET
// na Service Layer: nenhum PATCH, nenhum log de reversão, nenhuma alteração no
// registro da fila. Serve para conferir a régua nova sem tocar em dado.
routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/fila-pendencias/aprovar-sap/diagnostico',
  (e) => {
    let cardCode = ''
    try {
      cardCode = String((e.requestInfo().query || {}).card_code || '').trim()
    } catch (_) {}
    if (!cardCode) return e.json(400, { message: 'card_code é obrigatório (query)' })

    const SAP_URL = String(
      $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
    ).replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
    if (!SAP_USER || !SAP_PASS) {
      return e.json(502, { ok: false, erro: 'Segredos SAP_B1_* não configurados.' })
    }

    let sid = ''
    const slGet = (path) => {
      const headers = { 'Content-Type': 'application/json' }
      if (sid) headers.Cookie = 'B1SESSION=' + sid
      const res = $http.send({ url: SAP_URL + path, method: 'GET', headers: headers, timeout: 60 })
      let json = null
      try {
        json = res.json
      } catch (_) {
        json = null
      }
      return { status: res.statusCode, json: json }
    }

    try {
      const loginRes = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 60,
      })
      if (loginRes.statusCode !== 200) {
        return e.json(502, {
          ok: false,
          erro: 'Login na Service Layer falhou (HTTP ' + loginRes.statusCode + ')',
        })
      }
      sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
      if (!sid) return e.json(502, { ok: false, erro: 'Login sem SessionId' })
    } catch (loginErr) {
      return e.json(502, {
        ok: false,
        erro: 'Login falhou: ' + String(loginErr.message || loginErr),
      })
    }

    const r = slGet("/BusinessPartners('" + encodeURIComponent(cardCode) + "')")
    try {
      $http.send({
        url: SAP_URL + '/Logout',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: 30,
      })
    } catch (_) {}
    if (r.status !== 200 || !r.json) {
      return e.json(200, {
        ok: false,
        card_code: cardCode,
        sap_status: r.status,
        erro: 'GET BusinessPartners falhou',
      })
    }

    const bp = r.json
    const arr = bp.BPAddresses || []
    const nomeDefault = String(bp.BilltoDefault || '').trim()
    let alvo = null
    let como = ''
    if (nomeDefault) {
      for (let i = 0; i < arr.length; i++) {
        if (String((arr[i] || {}).AddressName || '').trim() === nomeDefault) {
          alvo = arr[i]
          como = 'BilltoDefault=' + nomeDefault
          break
        }
      }
    }
    if (!alvo) {
      for (let i = 0; i < arr.length; i++) {
        if (String((arr[i] || {}).AddressType || '') === 'bo_BillTo') {
          alvo = arr[i]
          como = 'primeiro bo_BillTo'
          break
        }
      }
    }

    const enderecos = []
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i] || {}
      enderecos.push({
        AddressName: String(it.AddressName || ''),
        AddressType: String(it.AddressType || ''),
        Street: String(it.Street || ''),
        StreetNo: String(it.StreetNo || ''),
        Block: String(it.Block || ''),
        City: String(it.City || ''),
        State: String(it.State || ''),
        ZipCode: String(it.ZipCode || ''),
      })
    }

    return e.json(200, {
      ok: true,
      card_code: cardCode,
      regra: 'cobranca = BilltoDefault, senao primeiro bo_BillTo',
      BilltoDefault: nomeDefault,
      alvo_encontrado: !!alvo,
      alvo_por: como,
      alvo: alvo
        ? {
            AddressName: String(alvo.AddressName || ''),
            AddressType: String(alvo.AddressType || ''),
            Street: String(alvo.Street || ''),
            StreetNo: String(alvo.StreetNo || ''),
            Block: String(alvo.Block || ''),
            City: String(alvo.City || ''),
            State: String(alvo.State || ''),
            ZipCode: String(alvo.ZipCode || ''),
          }
        : null,
      cabecalho: {
        Address: String(bp.Address || ''),
        Phone1: String(bp.Phone1 || ''),
        EmailAddress: String(bp.EmailAddress || ''),
        BillToState: String(bp.BillToState || ''),
      },
      enderecos: enderecos,
      tem_faturamento: enderecos.some(function (x) {
        return x.AddressName === 'Faturamento'
      }),
    })
  },
  $apis.requireAuth(),
)
