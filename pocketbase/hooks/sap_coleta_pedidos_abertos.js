// Coleta de Pedidos em Aberto direto do SAP Business One (Service Layer), substituindo a
// importacao manual da planilha. Cada rodada SUBSTITUI a base inteira (sem historico).
//
// Se o login no SAP falhar, a base NAO e tocada e a falha fica registrada em audit_logs
// com a action 'sap_coleta_falha_login' (checagem de senha pedida pelo Silvio).
//
// Job: 'sap_coleta_pedidos_abertos' — 45 11,14,17,20 UTC = 08h45,11h45,14h45,17h45
// (America/Sao_Paulo), seg-sab.
// REGRA PERMANENTE (Silvio): NENHUM job roda entre 20h e 08h BRT (23h–11h UTC)
// de segunda a SABADO. O disparo das 11h UTC caia as 08h00 BRT, na borda da
// janela proibida, e foi movido para 11:45 UTC (08h45 BRT), alinhado com
// 'sap_coleta_estoque_real'. Dias permitidos: seg-sab (1-6).
// Toda a logica vive DENTRO do callback (regra de escopo do Skip: nada de helper no topo).
cronAdd('sap_coleta_pedidos_abertos', '45 11,14,17,20 * * 1-6', () => {
  const DRY_RUN = false
  const startedAt = Date.now()
  const inicioIso = new Date().toISOString()

  const logAction = (action, details) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@sap-coleta')
      aRec.set('user_name', 'Coleta SAP B1')
      aRec.set('action', action)
      aRec.set('details', details)
      $app.save(aRec)
    } catch (logErr) {
      $app.logger().warn('sap_coleta: falha ao gravar audit_logs', 'err', String(logErr))
    }
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  // Chamada ao SAP. Sempre o B1SESSION do CORPO do login (nunca o cookie SESSION do Set-Cookie).
  const sapGet = (path, params, sessionId) => {
    let qs = ''
    if (params) {
      const parts = []
      for (const k in params) {
        if (params[k] === undefined || params[k] === null) continue
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])))
      }
      if (parts.length) qs = '?' + parts.join('&')
    }
    const res = $http.send({
      url: SAP_URL + path + qs,
      method: 'GET',
      headers: sessionId ? { Cookie: 'B1SESSION=' + sessionId } : {},
      timeout: 90,
    })
    if (res.statusCode !== 200) {
      throw new Error(
        'SAP ' + path + ' HTTP ' + res.statusCode + ': ' + String(res.raw || '').slice(0, 300),
      )
    }
    return res.json
  }

  const falhar = (tipo, msg) => {
    $app.logger().error('sap_coleta: ' + tipo + ' — base intacta', 'err', msg)
    logAction(
      'sap_coleta_falha',
      tipo + ' em ' + inicioIso + '. Base de Pedidos em Aberto NAO foi alterada. Erro: ' + msg,
    )
    return { ok: false, erro: tipo, detalhe: msg }
  }

  if (!SAP_USER || !SAP_PASS) {
    return falhar(
      'Credenciais SAP ausentes',
      'Segredos SAP_B1_USER / SAP_B1_PASSWORD nao configurados.',
    )
  }

  // 1) LOGIN — falha aqui aborta sem tocar em pedidos_abertos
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
    const msg = String(loginErr.message || loginErr)
    $app.logger().error('sap_coleta: LOGIN FALHOU no SAP B1 — base intacta', 'err', msg)
    logAction(
      'sap_coleta_falha_login',
      'Login no SAP B1 (' +
        SAP_DB +
        ') falhou em ' +
        inicioIso +
        '. Base de Pedidos em Aberto NAO alterada. ' +
        'Credencial provavelmente trocada/vencida. Erro: ' +
        msg,
    )
    return { ok: false, erro: 'login', detalhe: msg }
  }

  // 2) PEDIDOS + LINHAS (DocumentLines embutido = 1 chamada por pagina de 20)
  const orders = []
  try {
    let skip = 0
    for (let page = 0; page < 100; page++) {
      const body = sapGet(
        '/Orders',
        {
          $filter: "DocumentStatus eq 'bost_Open'",
          $select:
            'DocEntry,DocNum,DocDate,CardCode,CardName,SalesPersonCode,UserSign,DocumentStatus,DocTotal,DocumentLines',
          // SEM $orderby o Service Layer nao garante ordem estavel entre paginas: o $skip pode
          // repetir uma linha de uma pagina na seguinte. DocEntry e unico, entao ordena por ele.
          $orderby: 'DocEntry asc',
          $skip: skip,
        },
        sid,
      )
      const vals = body && body.value ? body.value : []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) orders.push(vals[i])
      skip += vals.length
    }
  } catch (ordErr) {
    return falhar('Leitura de /Orders', String(ordErr.message || ordErr))
  }

  const linhas = []
  for (let oi = 0; oi < orders.length; oi++) {
    const o = orders[oi]
    const dls = o.DocumentLines || []
    for (let li = 0; li < dls.length; li++) {
      const l = dls[li]
      l._DocEntry = o.DocEntry
      l._DocNum = o.DocNum
      l._DocDate = o.DocDate
      l._CardCode = o.CardCode
      l._CardName = o.CardName
      l._SalesPersonCode = o.SalesPersonCode
      l._UserSign = o.UserSign
      linhas.push(l)
    }
  }

  if (!linhas.length) {
    // Guarda: nao apagamos a base por um retorno vazio do SAP.
    $app.logger().warn('sap_coleta: SAP retornou 0 linhas — base preservada')
    logAction(
      'sap_coleta_falha',
      'SAP retornou 0 linha em ' + inicioIso + '. Base NAO alterada (guarda anti-base-vazia).',
    )
    return { ok: false, erro: 'vazio', detalhe: 'SAP retornou 0 linhas' }
  }

  // 3) ITENS (descricao, grupo, estoque/transito por deposito) — 15 codigos por lote
  const itensMap = {}
  let itensErro = ''
  const codigosSet = {}
  const codigos = []
  for (let i = 0; i < linhas.length; i++) {
    const c = String(linhas[i].ItemCode || '')
    if (!c || codigosSet[c]) continue
    codigosSet[c] = 1
    codigos.push(c)
  }
  try {
    for (let start = 0; start < codigos.length; start += 15) {
      const lote = codigos.slice(start, start + 15)
      const filtro = lote.map((c) => "ItemCode eq '" + c.replace(/'/g, "''") + "'").join(' or ')
      const body = sapGet(
        '/Items',
        {
          $select: 'ItemCode,ItemName,ItemsGroupCode,ItemWarehouseInfoCollection',
          $filter: filtro,
        },
        sid,
      )
      const vals = body && body.value ? body.value : []
      for (let i = 0; i < vals.length; i++) itensMap[String(vals[i].ItemCode)] = vals[i]
    }
  } catch (iErr) {
    itensErro = String(iErr.message || iErr)
    $app.logger().warn('sap_coleta: /Items parcial', 'err', itensErro)
  }

  // 4) ANEXOS do SAP
  // ItemGroups: paginacao completa (94 grupos = 5 paginas). O filtro com OR de 15+
  // codigos deixava grupos de fora e o grupo caia no fallback da tabela produtos.
  const gruposMap = {}
  try {
    let gskip = 0
    for (let gpage = 0; gpage < 30; gpage++) {
      const body = sapGet('/ItemGroups', { $select: 'Number,GroupName', $skip: gskip }, sid)
      const vals = body && body.value ? body.value : []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        gruposMap[String(vals[i].Number)] = String(vals[i].GroupName || '').trim()
      }
      gskip += vals.length
    }
  } catch (gErr) {
    $app.logger().warn('sap_coleta: ItemGroups indisponivel', 'err', String(gErr))
  }

  const vendedoresMap = {}
  try {
    const vset = {}
    const vs = []
    for (let i = 0; i < orders.length; i++) {
      const v = orders[i].SalesPersonCode
      if (v === undefined || v === null) continue
      const s = String(v)
      if (vset[s]) continue
      vset[s] = 1
      vs.push(s)
    }
    for (let start = 0; start < vs.length; start += 15) {
      const lote = vs.slice(start, start + 15)
      const filtro = lote.map((v) => 'SalesEmployeeCode eq ' + v).join(' or ')
      const body = sapGet(
        '/SalesPersons',
        { $select: 'SalesEmployeeCode,SalesEmployeeName', $filter: filtro },
        sid,
      )
      const vals = body && body.value ? body.value : []
      for (let i = 0; i < vals.length; i++) {
        vendedoresMap[String(vals[i].SalesEmployeeCode)] = String(
          vals[i].SalesEmployeeName || '',
        ).trim()
      }
    }
  } catch (vErr) {
    $app.logger().warn('sap_coleta: SalesPersons indisponivel', 'err', String(vErr))
  }

  const usuariosMap = {}
  try {
    const uset = {}
    const us = []
    for (let i = 0; i < orders.length; i++) {
      const u = orders[i].UserSign
      if (u === undefined || u === null) continue
      const s = String(u)
      if (uset[s]) continue
      uset[s] = 1
      us.push(s)
    }
    for (let start = 0; start < us.length; start += 15) {
      const lote = us.slice(start, start + 15)
      const filtro = lote.map((u) => 'InternalKey eq ' + u).join(' or ')
      const body = sapGet(
        '/Users',
        { $select: 'InternalKey,UserCode,UserName', $filter: filtro },
        sid,
      )
      const vals = body && body.value ? body.value : []
      for (let i = 0; i < vals.length; i++) {
        const k = String(vals[i].InternalKey)
        usuariosMap[k] = String(vals[i].UserName || vals[i].UserCode || '').trim()
      }
    }
  } catch (uErr) {
    $app.logger().warn('sap_coleta: Users indisponivel', 'err', String(uErr))
  }

  const depositosMap = {}
  try {
    const body = sapGet('/Warehouses', { $select: 'WarehouseCode,WarehouseName' }, sid)
    const vals = body && body.value ? body.value : []
    for (let i = 0; i < vals.length; i++) {
      depositosMap[String(vals[i].WarehouseCode)] = String(vals[i].WarehouseName || '').trim()
    }
  } catch (wErr) {
    $app.logger().warn('sap_coleta: Warehouses indisponivel', 'err', String(wErr))
  }

  // 5) ENRIQUECIMENTOS das tabelas do painel (mesma semantica da importacao por planilha)
  const canaisMap = {}
  try {
    const ccRows = arrayOf(
      new DynamicModel({ codigo_cliente: '', nome_canal: '', deploy: '', inside: '' }),
    )
    $app
      .db()
      .newQuery(
        "SELECT codigo_cliente, nome_canal, deploy, inside FROM canais_clientes WHERE nome_canal IS NOT NULL AND nome_canal != ''",
      )
      .all(ccRows)
    for (let i = 0; i < ccRows.length; i++) {
      const cod = String(ccRows[i].codigo_cliente || '')
        .trim()
        .toUpperCase()
      if (!cod) continue
      let dep = String(ccRows[i].deploy || '')
        .trim()
        .toUpperCase()
      if (dep.indexOf('AGIS') >= 0) dep = 'AGIS'
      else if (dep.indexOf('ROLAND') >= 0) dep = 'ROLAND'
      else dep = 'Nenhum'
      canaisMap[cod] = {
        nome_canal: String(ccRows[i].nome_canal || '').trim(),
        deploy: dep,
        inside: String(ccRows[i].inside || '')
          .trim()
          .toUpperCase(),
      }
    }
  } catch (cErr) {
    $app.logger().warn('sap_coleta: canais_clientes indisponivel', 'err', String(cErr))
  }

  const tiposMap = {}
  try {
    const tcRows = arrayOf(
      new DynamicModel({ codigo_pn: '', status_cadastro: '', tipo_pn: '', tipo_cliente: '' }),
    )
    $app
      .db()
      .newQuery(
        'SELECT codigo_pn, status_cadastro, tipo_pn, tipo_cliente FROM tipos_cliente WHERE codigo_pn IS NOT NULL AND codigo_pn != ""',
      )
      .all(tcRows)
    for (let i = 0; i < tcRows.length; i++) {
      const cod = String(tcRows[i].codigo_pn || '')
        .trim()
        .toUpperCase()
      if (!cod) continue
      tiposMap[cod] = {
        status_cadastro: String(tcRows[i].status_cadastro || '').trim(),
        tipo_pn: String(tcRows[i].tipo_pn || '').trim(),
        tipo_cliente: String(tcRows[i].tipo_cliente || '').trim(),
      }
    }
  } catch (tcErr) {
    $app.logger().warn('sap_coleta: tipos_cliente indisponivel', 'err', String(tcErr))
  }

  const produtosMap = {}
  try {
    const pRows = arrayOf(new DynamicModel({ codigo_item: '', grupo_item: '' }))
    $app
      .db()
      .newQuery(
        'SELECT codigo_item, grupo_item FROM produtos WHERE codigo_item IS NOT NULL AND codigo_item != ""',
      )
      .all(pRows)
    for (let i = 0; i < pRows.length; i++) {
      const cod = String(pRows[i].codigo_item || '')
        .trim()
        .toUpperCase()
      if (cod && !produtosMap[cod]) produtosMap[cod] = String(pRows[i].grupo_item || '').trim()
    }
  } catch (pErr) {
    $app.logger().warn('sap_coleta: produtos indisponivel', 'err', String(pErr))
  }

  // 6) MONTA as colunas da tela de Pedidos em Aberto
  const deriveGrupoCategoria = (raw) => {
    const s = String(raw || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .trim()
    if (!s) return 'Outros'
    if (s.indexOf('INK') === 0) return 'Tintas'
    if (s.indexOf('TINTA') >= 0) return 'Tintas'
    if (s.indexOf('ACESSOR') >= 0 || s.indexOf('ACCESS') >= 0) return 'Acessórios'
    if (s.indexOf('PECA') >= 0) return 'Peças'
    if (s.indexOf('EQUIP') === 0 || s.indexOf('EQUIPAMENTO') >= 0) return 'Equipamentos'
    return 'Outros'
  }

  const agoraIso = new Date().toISOString()
  const registros = []
  let semGrupo = 0
  let semUsuario = 0
  let semItem = 0
  let semEstoqueDep = 0
  // Trava de integridade: a identidade de uma linha de pedido e DocEntry + LineNum.
  // Se a paginacao do SAP repetir um pedido entre paginas, a linha entrava duas vezes na
  // base e inflava contagem e valor. Aqui a repeticao e descartada e contada.
  const linhaVista = {}
  let linhasRepetidas = 0

  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i]
    const chaveLinha = String(l._DocEntry) + '#' + String(l.LineNum || 0)
    if (linhaVista[chaveLinha]) {
      linhasRepetidas++
      continue
    }
    linhaVista[chaveLinha] = true
    const codItem = String(l.ItemCode || '')
    const item = itensMap[codItem] || null
    if (!item) semItem++

    let grupoNome = ''
    if (item && item.ItemsGroupCode !== undefined && item.ItemsGroupCode !== null) {
      grupoNome = gruposMap[String(item.ItemsGroupCode)] || ''
    }
    if (!grupoNome) {
      const g = produtosMap[codItem.toUpperCase()] || ''
      if (g) grupoNome = g
      else semGrupo++
    }

    const usuario = usuariosMap[String(l._UserSign)] || ''
    if (!usuario) semUsuario++

    const wcode = String(l.WarehouseCode || '')
    let emEstoque = 0
    let emTransito = 0
    const whs = item && item.ItemWarehouseInfoCollection ? item.ItemWarehouseInfoCollection : []
    let achou = false
    for (let wi = 0; wi < whs.length; wi++) {
      if (String(whs[wi].WarehouseCode) === wcode) {
        emEstoque = Number(whs[wi].InStock || 0)
        // 'Ordered' = quantidade pedida/em transito para o deposito
        emTransito = Number(whs[wi].Ordered || 0)
        achou = true
        break
      }
    }
    if (!achou) semEstoqueDep++

    const qtd = Number(l.Quantity || 0)
    const qtdAberto = Number(
      l.RemainingOpenQuantity === undefined || l.RemainingOpenQuantity === null
        ? 0
        : l.RemainingOpenQuantity,
    )
    const preco = Number(l.Price || 0)
    const descPerc = Number(l.DiscountPercent || 0)
    const precoApos = Math.round(preco * (1 - descPerc / 100) * 10000) / 10000

    let statusLinha = 'Aberta'
    if (l.LineStatus === 'bost_Close') statusLinha = 'Fechada'
    else if (l.LineStatus === 'bost_Open') statusLinha = 'Aberta'
    else if (l.LineStatus) statusLinha = String(l.LineStatus)

    const canalId = String(l._CardCode || '')
      .trim()
      .toUpperCase()
    const canalInfo = canaisMap[canalId] || null
    const tcInfo = tiposMap[canalId] || null

    registros.push({
      numero_pedido: String(l._DocNum),
      data_pedido: String(l._DocDate || '').slice(0, 10),
      codigo_cliente: String(l._CardCode || ''),
      nome_cliente: String(l._CardName || ''),
      codigo_vendedor: String(
        l._SalesPersonCode === undefined || l._SalesPersonCode === null ? '' : l._SalesPersonCode,
      ),
      nome_vendedor: vendedoresMap[String(l._SalesPersonCode)] || '',
      usuario_emitente: usuario,
      linha: Number(l.LineNum || 0),
      codigo_item: codItem,
      descricao_item: String(
        l.Description || l.ItemDescription || (item ? item.ItemName : '') || '',
      ),
      grupo_item: grupoNome,
      grupo_item_derivado: deriveGrupoCategoria(grupoNome),
      qtd_solicitada: qtd,
      status_linha: statusLinha,
      qtd_aberto: qtdAberto,
      em_estoque: emEstoque,
      em_transito: emTransito,
      deposito: wcode,
      preco_unitario: preco,
      desconto_percentual: descPerc,
      preco_apos_desconto: precoApos,
      status: String(l.LineStatus || ''),
      valor_em_aberto: Math.round(precoApos * qtdAberto * 100) / 100,
      nome_canal: canalInfo ? canalInfo.nome_canal : '',
      deploy: canalInfo ? canalInfo.deploy : '',
      inside: canalInfo ? canalInfo.inside : '',
      status_cadastro: tcInfo ? tcInfo.status_cadastro : '',
      tipo_pn: tcInfo ? tcInfo.tipo_pn : '',
      tipo_cliente: tcInfo ? tcInfo.tipo_cliente : '',
      origem: 'SAP B1',
      data_carga: agoraIso,
    })
  }

  const resumo = {
    ok: true,
    pedidos: orders.length,
    linhasLidas: linhas.length,
    linhas: registros.length,
    itensConsultados: codigos.length,
    itensNoSAP: Object.keys(itensMap).length,
    valorEmAberto: Math.round(registros.reduce((s, r) => s + r.valor_em_aberto, 0) * 100) / 100,
    semGrupo: semGrupo,
    semUsuario: semUsuario,
    semItemNoSAP: semItem,
    semDepositoNoItem: semEstoqueDep,
    linhasRepetidas: linhasRepetidas,
    itensErro: itensErro,
    depositosConhecidos: Object.keys(depositosMap).length,
    duracaoMs: Date.now() - startedAt,
    dataCarga: agoraIso,
  }

  if (DRY_RUN) {
    $app
      .logger()
      .info(
        'sap_coleta: dry-run',
        'pedidos',
        resumo.pedidos,
        'linhas',
        resumo.linhas,
        'ms',
        resumo.duracaoMs,
      )
    return Object.assign({ dryRun: true, amostra: registros.slice(0, 3) }, resumo)
  }

  // 7) GRAVA — substituicao atomica, sem historico
  let gravados = 0
  try {
    const paCol = $app.findCollectionByNameOrId('pedidos_abertos')
    $app.runInTransaction((txApp) => {
      txApp.db().newQuery('DELETE FROM pedidos_abertos').execute()
      for (let i = 0; i < registros.length; i++) {
        const r = registros[i]
        const rec = new Record(paCol)
        rec.set('numero_pedido', r.numero_pedido)
        if (r.data_pedido) rec.set('data_pedido', r.data_pedido)
        rec.set('codigo_cliente', r.codigo_cliente)
        rec.set('nome_cliente', r.nome_cliente)
        rec.set('codigo_vendedor', r.codigo_vendedor)
        rec.set('nome_vendedor', r.nome_vendedor)
        rec.set('usuario_emitente', r.usuario_emitente)
        rec.set('linha', r.linha)
        rec.set('codigo_item', r.codigo_item)
        rec.set('descricao_item', r.descricao_item)
        rec.set('grupo_item', r.grupo_item)
        rec.set('grupo_item_derivado', r.grupo_item_derivado)
        rec.set('qtd_solicitada', r.qtd_solicitada)
        rec.set('status_linha', r.status_linha)
        rec.set('qtd_aberto', r.qtd_aberto)
        rec.set('em_estoque', r.em_estoque)
        rec.set('em_transito', r.em_transito)
        rec.set('deposito', r.deposito)
        rec.set('preco_unitario', r.preco_unitario)
        rec.set('desconto_percentual', r.desconto_percentual)
        rec.set('preco_apos_desconto', r.preco_apos_desconto)
        rec.set('status', r.status)
        rec.set('valor_em_aberto', r.valor_em_aberto)
        rec.set('nome_canal', r.nome_canal)
        rec.set('deploy', r.deploy)
        rec.set('inside', r.inside)
        rec.set('status_cadastro', r.status_cadastro)
        rec.set('tipo_pn', r.tipo_pn)
        rec.set('tipo_cliente', r.tipo_cliente)
        rec.set('origem', r.origem)
        rec.set('data_carga', r.data_carga)
        txApp.save(rec)
        gravados++
      }
    })
  } catch (txErr) {
    return falhar('Gravacao (transacao revertida)', String(txErr.message || txErr))
  }

  try {
    if (typeof globalThis !== 'undefined' && globalThis.__skipPedidosAbertosCache) {
      globalThis.__skipPedidosAbertosCache.clear()
    }
  } catch (invErr) {
    $app.logger().warn('sap_coleta: cache invalidation warning', 'err', String(invErr))
  }

  resumo.gravados = gravados
  $app
    .logger()
    .info('sap_coleta: ok', 'pedidos', resumo.pedidos, 'linhas', gravados, 'ms', resumo.duracaoMs)
  logAction(
    'sap_coleta_ok',
    'Coleta SAP B1 ' +
      inicioIso +
      ': ' +
      resumo.pedidos +
      ' pedidos, ' +
      gravados +
      ' linhas em ' +
      resumo.duracaoMs +
      'ms. ' +
      'R$ ' +
      resumo.valorEmAberto +
      ' em aberto. Sem grupo: ' +
      semGrupo +
      '; sem usuario: ' +
      semUsuario +
      '; item ausente no SAP: ' +
      semItem +
      '; deposito do item ausente: ' +
      semEstoqueDep +
      '.',
  )
  return resumo
})
