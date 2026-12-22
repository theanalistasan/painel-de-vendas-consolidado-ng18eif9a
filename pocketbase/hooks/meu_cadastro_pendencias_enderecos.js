// meu_cadastro_pendencias_enderecos.js — Endereços do drawer "Comparação de
// cadastro" (Fila de Pendências, Meu Cadastro Roland).
//
// (a) ENDEREÇO PRINCIPAL = cobrança no SAP (BPAddresses bo_BillTo/BilltoDefault).
//     O alvo é o da Receita (Cartão CNPJ); gravar é escolha do operador (caixa
//     na coluna Receita) — nunca sobrescreve sozinho.
// (b) ENDEREÇO DE ENTREGA = bo_ShipTo/ShipToDefault, mostrado ao lado; nunca
//     é sobrescrito pela Receita.
//
// ROTAS (autenticadas):
//   GET  /backend/v1/meu-cadastro/fila-pendencias/enderecos-sap?card_code=XXX
//        lê o BP AO VIVO na Service Layer (GET BusinessPartners com
//        ShipToDefault/BilltoDefault + BPAddresses) e devolve principal,
//        entrega e entrega_vazia.
//   POST /backend/v1/meu-cadastro/fila-pendencias/enderecos/transferir
//        body { card_code, dryRun? }
//        Só com entrega VAZIA e principal do SAP divergente da Receita: passa o
//        endereço divergente (o do SAP) para a entrega e grava o da Receita no
//        principal. Snapshot de reversão em pendencia_aprovacao_log; PATCH da
//        LISTA COMPLETA de BPAddresses; RELEITURA obrigatória e comparação
//        campo a campo (204 sem mudança = FALHA, gravado:false).
//
// Medição de 22/12 (4.582 clientes com divergência de endereço): 4.471 já têm
// entrega preenchida (botão não aparece), 105 sem registro ShipTo, 6 com
// ShipTo vazio -> 111 casos habilitados.
//
// NENHUMA migration: usa pendencia_aprovacao_log (já existente) e não cria
// campo em pendencia_cadastro.
// JSVM: toda a lógica vive DENTRO do callback (pool de VM isolado).

routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/fila-pendencias/enderecos-sap',
  (e) => {
    let cardCode = ''
    try {
      cardCode = String((e.requestInfo().query || {}).card_code || '').trim()
    } catch (_) {}
    if (!cardCode) return e.json(400, { ok: false, message: 'card_code é obrigatório (query)' })

    // Janela SAP (regra do Silvio): seg-sáb 08:00-20:00 BRT = 11:00-22:59 UTC.
    {
      const d = new Date()
      const h = d.getUTCHours()
      const dow = d.getUTCDay()
      if (dow < 1 || dow > 6 || h < 11 || h >= 23) {
        return e.json(409, {
          ok: false,
          card_code: cardCode,
          erro: 'Fora da janela do SAP (seg-sáb, 08:00-20:00 BRT).',
        })
      }
    }

    const SAP_URL = String(
      $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
    ).replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
    if (!SAP_USER || !SAP_PASS) {
      return e.json(502, {
        ok: false,
        card_code: cardCode,
        erro: 'Segredos SAP_B1_* não configurados.',
      })
    }

    let sid = ''
    try {
      const login = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 60,
      })
      if (login.statusCode !== 200) {
        return e.json(502, {
          ok: false,
          card_code: cardCode,
          erro: 'Login na Service Layer falhou (HTTP ' + login.statusCode + ')',
        })
      }
      sid = login.json && login.json.SessionId ? String(login.json.SessionId) : ''
      if (!sid) return e.json(502, { ok: false, card_code: cardCode, erro: 'Login sem SessionId' })
    } catch (err) {
      return e.json(502, { ok: false, card_code: cardCode, erro: 'Login falhou: ' + String(err) })
    }

    const headers = { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid }
    const slGet = (path) => {
      const res = $http.send({ url: SAP_URL + path, method: 'GET', headers: headers, timeout: 60 })
      let json = null
      try {
        json = res.json
      } catch (_) {}
      return { status: res.statusCode, json: json }
    }
    const logout = () => {
      try {
        $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: headers, timeout: 30 })
      } catch (_) {}
    }

    let r = slGet(
      "/BusinessPartners('" +
        encodeURIComponent(cardCode) +
        "')?$select=CardCode,ShipToDefault,BilltoDefault,BPAddresses",
    )
    if (r.status !== 200 || !r.json)
      r = slGet("/BusinessPartners('" + encodeURIComponent(cardCode) + "')")
    logout()
    if (r.status !== 200 || !r.json) {
      return e.json(200, {
        ok: false,
        card_code: cardCode,
        sap_status: r.status,
        erro: 'GET BusinessPartners falhou (HTTP ' + r.status + ')',
      })
    }

    const bp = r.json
    const arr = bp.BPAddresses || []
    const nomeBill = String(bp.BilltoDefault || '').trim()
    const nomeShip = String(bp.ShipToDefault || '').trim()
    const achar = (nome, tipo) => {
      if (nome) {
        for (let i = 0; i < arr.length; i++)
          if (String((arr[i] || {}).AddressName || '').trim() === nome) return arr[i]
      }
      for (let i = 0; i < arr.length; i++)
        if (String((arr[i] || {}).AddressType || '') === tipo) return arr[i]
      return null
    }
    const itemEnd = (it) =>
      it
        ? {
            nome: String(it.AddressName || ''),
            tipo: String(it.AddressType || ''),
            logradouro: String(it.Street || ''),
            numero: String(it.StreetNo || ''),
            bairro: String(it.Block || ''),
            municipio: String(it.City || ''),
            uf: String(it.State || ''),
            cep: String(it.ZipCode || ''),
          }
        : null
    const vazio = (it) => {
      if (!it) return true
      const p = [it.Street, it.StreetNo, it.Block, it.City, it.State, it.ZipCode]
      for (let i = 0; i < p.length; i++) if (String(p[i] || '').trim()) return false
      return true
    }
    const alvoBill = achar(nomeBill, 'bo_BillTo')
    const alvoShip = achar(nomeShip, 'bo_ShipTo')

    return e.json(200, {
      ok: true,
      card_code: cardCode,
      billto_default: nomeBill,
      shipto_default: nomeShip,
      principal: itemEnd(alvoBill),
      entrega: itemEnd(alvoShip),
      entrega_vazia: vazio(alvoShip),
      tem_registro_shipto: !!alvoShip,
      total_enderecos: arr.length,
    })
  },
  $apis.requireAuth(),
)

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/enderecos/transferir',
  (e) => {
    {
      const d = new Date()
      const h = d.getUTCHours()
      const dow = d.getUTCDay()
      if (dow < 1 || dow > 6 || h < 11 || h >= 23) {
        return e.json(409, {
          ok: false,
          gravado: false,
          erro: 'Fora da janela do SAP (seg-sáb, 08:00-20:00 BRT).',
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
    if (!cardCode)
      return e.json(400, { ok: false, gravado: false, message: 'card_code é obrigatório' })
    const dryRun = body.dryRun === true || String(body.dryRun || '') === 'true'

    let aprovador = ''
    try {
      if (e.auth) aprovador = String(e.auth.getString('email') || e.auth.id || '')
    } catch (_) {}
    if (!aprovador) aprovador = 'desconhecido'
    const agora = new Date().toISOString()
    const esc = (v) => String(v || '').replace(/'/g, "''")
    const soDig = (s) => String(s || '').replace(/\D/g, '')
    const normTxt = (s) =>
      String(s || '')
        .toUpperCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    const difere = (sapV, rfV, isCep) => {
      if (!String(rfV || '').trim()) return false
      if (isCep) return soDig(sapV) !== soDig(rfV)
      return normTxt(sapV) !== normTxt(rfV)
    }
    const acharEm = (arr, nome, tipo) => {
      if (nome) {
        for (let i = 0; i < arr.length; i++)
          if (String((arr[i] || {}).AddressName || '').trim() === nome) return arr[i]
      }
      for (let i = 0; i < arr.length; i++)
        if (String((arr[i] || {}).AddressType || '') === tipo) return arr[i]
      return null
    }
    const vazioEnd = (it) => {
      if (!it) return true
      const p = [it.Street, it.StreetNo, it.Block, it.City, it.State, it.ZipCode]
      for (let i = 0; i < p.length; i++) if (String(p[i] || '').trim()) return false
      return true
    }
    const bloco = (it) => ({
      nome: String((it || {}).AddressName || ''),
      tipo: String((it || {}).AddressType || ''),
      logradouro: String((it || {}).Street || ''),
      numero: String((it || {}).StreetNo || ''),
      bairro: String((it || {}).Block || ''),
      municipio: String((it || {}).City || ''),
      uf: String((it || {}).State || ''),
      cep: String((it || {}).ZipCode || ''),
    })

    // ---------- pendência (rf_* da Receita) ----------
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
    } catch (err) {
      return e.json(500, {
        ok: false,
        gravado: false,
        erro: 'Falha ao localizar a pendência: ' + String(err),
      })
    }
    if (!pendenciaId)
      return e.json(404, { ok: false, gravado: false, message: 'Pendência não encontrada' })
    let record = null
    try {
      record = $app.findRecordById('pendencia_cadastro', pendenciaId)
    } catch (err) {
      return e.json(500, {
        ok: false,
        gravado: false,
        erro: 'Falha ao carregar a pendência: ' + String(err),
      })
    }
    const rfLogradouro = String(record.getString('rf_logradouro') || '').trim()
    const rfNumero = String(record.getString('rf_numero') || '').trim()
    const rfBairro = String(record.getString('rf_bairro') || '').trim()
    const rfMunicipio = String(record.getString('rf_municipio') || '').trim()
    const rfUf = String(record.getString('rf_uf') || '').trim()
    const rfCep = String(record.getString('rf_cep') || '').trim()
    if (!rfLogradouro && !rfCep) {
      return e.json(400, {
        ok: false,
        gravado: false,
        erro: 'A Receita não tem endereço para este cliente — nada foi gravado.',
      })
    }

    // ---------- Service Layer ----------
    const SAP_URL = String(
      $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
    ).replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
    if (!SAP_USER || !SAP_PASS)
      return e.json(502, { ok: false, gravado: false, erro: 'Segredos SAP_B1_* não configurados.' })

    let sid = ''
    try {
      const login = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 60,
      })
      if (login.statusCode !== 200)
        return e.json(502, {
          ok: false,
          gravado: false,
          erro: 'Login na Service Layer falhou: HTTP ' + login.statusCode,
        })
      sid = login.json && login.json.SessionId ? String(login.json.SessionId) : ''
      if (!sid) return e.json(502, { ok: false, gravado: false, erro: 'Login sem SessionId' })
    } catch (err) {
      return e.json(502, { ok: false, gravado: false, erro: 'Login falhou: ' + String(err) })
    }

    const slCall = (method, path, bodyReq) => {
      const opts = {
        url: SAP_URL + path,
        method: method,
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: 90,
      }
      if (bodyReq !== undefined && bodyReq !== null) opts.body = JSON.stringify(bodyReq)
      const res = $http.send(opts)
      let json = null
      try {
        json = res.json
      } catch (_) {}
      return { status: res.statusCode, json: json, raw: String(res.raw || '') }
    }
    const msgSap = (res, acao) => {
      let msg = ''
      try {
        if (res.json && res.json.error && res.json.error.message)
          msg = String(res.json.error.message.value || res.json.error.message || '')
      } catch (_) {}
      if (!msg) msg = String(res.raw || '').slice(0, 300)
      return 'SAP ' + acao + ' HTTP ' + res.status + (msg ? ' — ' + msg : '')
    }
    const logout = () => {
      try {
        slCall('POST', '/Logout', null)
      } catch (_) {}
    }

    // ---------- GET do BP ----------
    const rG = slCall('GET', "/BusinessPartners('" + encodeURIComponent(cardCode) + "')", null)
    if (rG.status !== 200 || !rG.json) {
      logout()
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro: msgSap(rG, 'GET BusinessPartners'),
        sap_status: rG.status,
      })
    }
    const bp = rG.json
    const arr = bp.BPAddresses || []
    const nomeBill = String(bp.BilltoDefault || '').trim()
    const nomeShip = String(bp.ShipToDefault || '').trim()
    const alvoBill = acharEm(arr, nomeBill, 'bo_BillTo')
    const alvoShip = acharEm(arr, nomeShip, 'bo_ShipTo')
    // Alvo de cada endereço identificado por NOME + TIPO (comparar objeto por
    // identidade ou índice não funciona: a cada leitura o JSVM devolve outro
    // objeto).
    const idxDe = (alvo) => {
      if (!alvo) return -1
      const n = String(alvo.AddressName || '').trim()
      const t = String(alvo.AddressType || '')
      for (let i = 0; i < arr.length; i++) {
        const x = arr[i] || {}
        if (String(x.AddressName || '').trim() === n && String(x.AddressType || '') === t) return i
      }
      return -1
    }
    const idxBill = idxDe(alvoBill)
    const idxShip = idxDe(alvoShip)

    if (!alvoBill) {
      logout()
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro: 'Sem endereço principal (BilltoDefault vazio e nenhum bo_BillTo) — nada gravado.',
      })
    }
    if (!vazioEnd(alvoShip)) {
      logout()
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro:
          'A entrega já está preenchida (ShipTo "' +
          String((alvoShip || {}).AddressName || '') +
          '") — a transferência só vale para entrega vazia. Nada gravado.',
      })
    }

    const divergentes = []
    if (difere(alvoBill.Street, rfLogradouro, false)) divergentes.push('logradouro')
    if (difere(alvoBill.StreetNo, rfNumero, false)) divergentes.push('número')
    if (difere(alvoBill.Block, rfBairro, false)) divergentes.push('bairro')
    if (difere(alvoBill.City, rfMunicipio, false)) divergentes.push('município')
    if (difere(alvoBill.State, rfUf, false)) divergentes.push('UF')
    if (difere(alvoBill.ZipCode, rfCep, true)) divergentes.push('CEP')
    if (divergentes.length === 0) {
      logout()
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro: 'O principal do SAP já é igual ao da Receita — nada a transferir.',
      })
    }

    const receitaProps = {}
    if (rfLogradouro) receitaProps.Street = rfLogradouro
    if (rfNumero) receitaProps.StreetNo = rfNumero
    if (rfBairro) receitaProps.Block = rfBairro
    if (rfMunicipio) receitaProps.City = rfMunicipio
    if (rfUf) receitaProps.State = rfUf
    if (rfCep) receitaProps.ZipCode = rfCep

    const principalAntes = {
      Street: String(alvoBill.Street || ''),
      StreetNo: String(alvoBill.StreetNo || ''),
      Block: String(alvoBill.Block || ''),
      City: String(alvoBill.City || ''),
      State: String(alvoBill.State || ''),
      ZipCode: String(alvoBill.ZipCode || ''),
    }
    const textoEnd = (o) => {
      const p = []
      if (o.Street) p.push(o.Street + (o.StreetNo ? ', ' + o.StreetNo : ''))
      if (o.Block) p.push(o.Block)
      if (o.City) p.push(o.City + (o.State ? '/' + o.State : ''))
      if (o.ZipCode) p.push('CEP ' + o.ZipCode)
      return p.join(' - ')
    }

    // Nome da entrega: o do registro ShipTo vazio; senão ShipToDefault ou
    // 'ENTREGA' (ou 'ENTREGA 2...' se o nome já existir).
    let nomeEntrega = ''
    if (alvoShip) {
      nomeEntrega = String(alvoShip.AddressName || '')
    } else {
      const usados = {}
      for (let i = 0; i < arr.length; i++)
        usados[
          String((arr[i] || {}).AddressName || '')
            .trim()
            .toUpperCase()
        ] = true
      const base = nomeShip || 'ENTREGA'
      nomeEntrega = base
      let k = 2
      while (usados[nomeEntrega.toUpperCase()]) {
        nomeEntrega = base + ' ' + k
        k++
      }
    }

    // Lista COMPLETA de BPAddresses: cobrança recebe a Receita; entrega recebe
    // o endereço anterior do SAP; o resto volta intacto.
    const novaLista = []
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i] || {}
      const copia = {}
      const chaves = Object.keys(it)
      for (let j = 0; j < chaves.length; j++) copia[chaves[j]] = it[chaves[j]]
      if (i === idxBill) {
        const props = Object.keys(receitaProps)
        for (let j = 0; j < props.length; j++) copia[props[j]] = receitaProps[props[j]]
        novaLista.push(copia)
      } else if (alvoShip && i === idxShip) {
        copia.Street = principalAntes.Street
        copia.StreetNo = principalAntes.StreetNo
        copia.Block = principalAntes.Block
        copia.City = principalAntes.City
        copia.State = principalAntes.State
        copia.ZipCode = principalAntes.ZipCode
        novaLista.push(copia)
      } else {
        novaLista.push(it)
      }
    }
    if (!alvoShip) {
      novaLista.push({
        AddressName: nomeEntrega,
        AddressType: 'bo_ShipTo',
        Street: principalAntes.Street,
        StreetNo: principalAntes.StreetNo,
        Block: principalAntes.Block,
        City: principalAntes.City,
        State: principalAntes.State,
        ZipCode: principalAntes.ZipCode,
      })
    }

    const cab = {}
    if (receitaProps.Street) cab.Address = receitaProps.Street
    if (receitaProps.ZipCode) cab.ZipCode = receitaProps.ZipCode
    if (receitaProps.Block) cab.Block = receitaProps.Block
    if (receitaProps.City) cab.City = receitaProps.City
    if (receitaProps.State) cab.BillToState = receitaProps.State
    if (nomeShip !== nomeEntrega) cab.ShipToDefault = nomeEntrega

    if (dryRun) {
      logout()
      return e.json(200, {
        ok: true,
        gravado: false,
        dryRun: true,
        card_code: cardCode,
        divergentes: divergentes,
        principal_antes: principalAntes,
        principal_novo: receitaProps,
        entrega_nome: nomeEntrega,
        entrega_criada: !alvoShip,
        cabecalho: cab,
        bpaddresses: novaLista,
      })
    }

    // ---------- snapshot de reversão (pendencia_aprovacao_log) ----------
    let logIds = []
    try {
      let colLog = null
      try {
        colLog = $app.findCollectionByNameOrId('pendencia_aprovacao_log')
      } catch (_) {}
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
      }
      let existentes = {}
      try {
        const linhas = arrayOf(
          new DynamicModel({ cid: '', name: '', type: '', notnull: '', dflt_value: '', pk: '' }),
        )
        $app.db().newQuery('PRAGMA table_info(pendencia_aprovacao_log)').all(linhas)
        for (let k = 0; k < linhas.length; k++) existentes[String(linhas[k].name || '')] = true
      } catch (_) {}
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
          if (nomesCampos[i] === 'aprovado_em')
            colLog.fields.add(new DateField({ name: nomesCampos[i] }))
          else colLog.fields.add(new TextField({ name: nomesCampos[i], max: 2000 }))
          mudou = true
        } catch (_) {}
      }
      if (mudou) $app.save(colLog)

      const pares = [
        {
          campo: 'endereco_principal',
          antes:
            textoEnd(principalAntes) + ' (cobrança "' + String(alvoBill.AddressName || '') + '")',
          novo: textoEnd(receitaProps),
        },
        {
          campo: 'endereco_entrega',
          antes: alvoShip
            ? '(entrega "' + String(alvoShip.AddressName || '') + '" vazia)'
            : '(sem registro ShipTo)',
          novo: textoEnd(principalAntes) + ' (entrega "' + nomeEntrega + '")',
        },
      ]
      for (let i = 0; i < pares.length; i++) {
        const recLog = new Record(colLog)
        recLog.set('card_code', cardCode)
        recLog.set('campo', pares[i].campo)
        recLog.set('valor_antes', pares[i].antes.slice(0, 1900))
        recLog.set('valor_novo', pares[i].novo.slice(0, 1900))
        recLog.set('aprovado_por', aprovador)
        recLog.set('aprovado_em', agora)
        recLog.set('acao', 'transferir_endereco')
        recLog.set('resultado', 'em_andamento')
        $app.save(recLog)
        logIds.push(String(recLog.id || ''))
      }
    } catch (errLog) {
      logout()
      return e.json(500, {
        ok: false,
        gravado: false,
        card_code: cardCode,
        erro: 'Falha ao gravar o snapshot de reversão (PATCH abortado): ' + String(errLog),
      })
    }
    const marcaLogs = (campo, valor) => {
      for (let i = 0; i < logIds.length; i++) {
        try {
          const rl = $app.findRecordById('pendencia_aprovacao_log', logIds[i])
          rl.set(campo, valor)
          $app.save(rl)
        } catch (_) {}
      }
    }

    // ---------- PATCH BPAddresses e depois cabeçalho ----------
    let falhou = ''
    let sapStatus = 0
    try {
      console.log(
        '[transferir-endereco] PATCH BPAddresses lista completa: ' +
          novaLista.length +
          ' item(ns), cobrança=' +
          String(alvoBill.AddressName || '') +
          ', entrega=' +
          nomeEntrega +
          (alvoShip ? ' (preenchida)' : ' (criada)'),
      )
      const rEnd = slCall('PATCH', "/BusinessPartners('" + encodeURIComponent(cardCode) + "')", {
        BPAddresses: novaLista,
      })
      sapStatus = rEnd.status
      if (rEnd.status !== 200 && rEnd.status !== 204) {
        falhou = msgSap(rEnd, 'PATCH BPAddresses (lista completa)')
        marcaLogs('erro', 'PATCH BPAddresses: ' + falhou)
      }
      if (!falhou && Object.keys(cab).length > 0) {
        const rCab = slCall(
          'PATCH',
          "/BusinessPartners('" + encodeURIComponent(cardCode) + "')",
          cab,
        )
        if (rCab.status !== 200 && rCab.status !== 204) {
          if (!sapStatus || rCab.status > 204) sapStatus = rCab.status
          falhou = msgSap(rCab, 'PATCH cabeçalho')
          marcaLogs('erro', 'PATCH cabeçalho: ' + falhou)
        }
      }
    } catch (patchErr) {
      falhou = 'Falha de rede na Service Layer: ' + String(patchErr.message || patchErr)
      marcaLogs('erro', falhou)
    }

    // ---------- RELEITURA obrigatória: 204 sem mudança = FALHA ----------
    let bpDepois = null
    if (!falhou) {
      const rChk = slCall('GET', "/BusinessPartners('" + encodeURIComponent(cardCode) + "')", null)
      if (rChk.status !== 200 || !rChk.json) {
        falhou =
          'PATCH saiu (HTTP ' +
          sapStatus +
          ') mas a releitura do SAP falhou (HTTP ' +
          rChk.status +
          ') — trate como NÃO gravado.'
      } else {
        bpDepois = rChk.json
        const arrD = bpDepois.BPAddresses || []
        const billD = acharEm(arrD, String(bpDepois.BilltoDefault || '').trim(), 'bo_BillTo')
        const shipD = acharEm(arrD, String(bpDepois.ShipToDefault || '').trim(), 'bo_ShipTo')
        const divs = []
        const props = ['Street', 'StreetNo', 'Block', 'City', 'State', 'ZipCode']
        if (!billD) {
          divs.push('sem endereço de cobrança depois do PATCH')
        } else {
          for (let i = 0; i < props.length; i++) {
            const p = props[i]
            const esperado = receitaProps[p] !== undefined ? receitaProps[p] : principalAntes[p]
            if (String(billD[p] || '').trim() !== String(esperado || '').trim())
              divs.push(
                'principal.' +
                  p +
                  ': "' +
                  String(billD[p] || '') +
                  '" (esperado "' +
                  esperado +
                  '")',
              )
          }
        }
        if (!shipD) {
          divs.push('entrega não encontrada depois do PATCH')
        } else {
          if (String(shipD.AddressName || '').trim() !== nomeEntrega)
            divs.push(
              'entrega.AddressName: "' +
                String(shipD.AddressName || '') +
                '" (esperado "' +
                nomeEntrega +
                '")',
            )
          for (let i = 0; i < props.length; i++) {
            const p = props[i]
            if (String(shipD[p] || '').trim() !== String(principalAntes[p] || '').trim())
              divs.push(
                'entrega.' +
                  p +
                  ': "' +
                  String(shipD[p] || '') +
                  '" (esperado "' +
                  principalAntes[p] +
                  '")',
              )
          }
        }
        if (divs.length > 0)
          falhou =
            'O SAP respondeu ' + sapStatus + ' mas a releitura não confirmou: ' + divs.join('; ')
      }
    }

    if (falhou) {
      marcaLogs('resultado', 'falhou')
      marcaLogs('erro', falhou)
      logout()
      console.log(
        '[transferir-endereco] FALHOU ' + cardCode + ' — ' + falhou + ' — por ' + aprovador,
      )
      return e.json(200, {
        ok: true,
        gravado: false,
        card_code: cardCode,
        erro: falhou,
        sap_status: sapStatus,
        log_ids: logIds,
      })
    }
    marcaLogs('resultado', 'gravado')

    // ---------- pendência local: sap_* relidos e div_* recalculadas ----------
    const arrD2 = bpDepois.BPAddresses || []
    const billD2 = acharEm(arrD2, String(bpDepois.BilltoDefault || '').trim(), 'bo_BillTo') || {}
    const shipD2 = acharEm(arrD2, String(bpDepois.ShipToDefault || '').trim(), 'bo_ShipTo') || {}
    record.set('sap_logradouro', String(billD2.Street || ''))
    record.set('sap_numero', String(billD2.StreetNo || ''))
    record.set('sap_bairro', String(billD2.Block || ''))
    record.set('sap_municipio', String(billD2.City || ''))
    record.set('sap_uf', String(billD2.State || ''))
    record.set('sap_cep', String(billD2.ZipCode || ''))
    const flagDiv = (sapV, rfV, isCep) => {
      if (!String(rfV || '').trim()) return 'N'
      if (isCep) return soDig(sapV) !== soDig(rfV) ? 'S' : 'N'
      return normTxt(sapV) !== normTxt(rfV) ? 'S' : 'N'
    }
    record.set('div_logradouro', flagDiv(billD2.Street, rfLogradouro, false))
    record.set('div_bairro', flagDiv(billD2.Block, rfBairro, false))
    record.set('div_municipio', flagDiv(billD2.City, rfMunicipio, false))
    record.set('div_uf', flagDiv(billD2.State, rfUf, false))
    record.set('div_cep', flagDiv(billD2.ZipCode, rfCep, true))
    let nDiv = 0
    const flags = ['div_cep', 'div_logradouro', 'div_bairro', 'div_municipio', 'div_uf', 'div_nome']
    for (let i = 0; i < flags.length; i++)
      if (String(record.getString(flags[i]) || '').toUpperCase() === 'S') nDiv++
    record.set('n_divergencias', String(nDiv))
    // O status NÃO vira 'atualizado' aqui: a transferência resolve o endereço,
    // mas o resto do cadastro segue pendente até o operador aprovar no rodapé.
    try {
      $app.save(record)
    } catch (errSt) {
      logout()
      return e.json(500, {
        ok: false,
        gravado: false,
        card_code: cardCode,
        erro: 'PATCH gravou no SAP mas falhou ao salvar a pendência local: ' + String(errSt),
        log_ids: logIds,
      })
    }
    logout()
    console.log(
      '[transferir-endereco] GRAVADO ' +
        cardCode +
        ' — cobrança recebeu a Receita (' +
        divergentes.join(', ') +
        '); entrega "' +
        nomeEntrega +
        '" ' +
        (alvoShip ? 'preenchida' : 'criada') +
        ' com o endereço anterior do SAP — por ' +
        aprovador,
    )
    return e.json(200, {
      ok: true,
      gravado: true,
      card_code: cardCode,
      sap_status: sapStatus || 204,
      campos: ['endereco_principal', 'endereco_entrega'],
      log_ids: logIds,
      principal: bloco(billD2),
      entrega: bloco(shipD2),
      entrega_vazia: false,
      shipto_default: String(bpDepois.ShipToDefault || ''),
      billto_default: String(bpDepois.BilltoDefault || ''),
      sap_relido: {
        sap_logradouro: String(record.getString('sap_logradouro') || ''),
        sap_numero: String(record.getString('sap_numero') || ''),
        sap_bairro: String(record.getString('sap_bairro') || ''),
        sap_municipio: String(record.getString('sap_municipio') || ''),
        sap_uf: String(record.getString('sap_uf') || ''),
        sap_cep: String(record.getString('sap_cep') || ''),
        div_logradouro: String(record.getString('div_logradouro') || ''),
        div_bairro: String(record.getString('div_bairro') || ''),
        div_municipio: String(record.getString('div_municipio') || ''),
        div_uf: String(record.getString('div_uf') || ''),
        div_cep: String(record.getString('div_cep') || ''),
        div_nome: String(record.getString('div_nome') || ''),
        n_divergencias: nDiv,
      },
    })
  },
  $apis.requireAuth(),
)
