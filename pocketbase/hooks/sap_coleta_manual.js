// Disparo MANUAL da coleta de Pedidos em Aberto do SAP B1.
// POST /backend/v1/admin/pedidos-abertos/coletar-sap
// Body opcional: {"dryRun": true} simula (extrai e calcula, NAO grava).
//
// Autorizacao: superusuario, usuario com role=admin (os mesmos de /importar),
// ou o segredo SAP_SYNC_KEY no header X-Sap-Sync-Key.
//
// Cada execucao SUBSTITUI a base inteira de pedidos_abertos (sem historico).
// Toda a logica vive DENTRO do callback (regra de escopo do Skip).
routerAdd('POST', '/backend/v1/admin/pedidos-abertos/coletar-sap', (e) => {
  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (bErr) {
    body = {}
  }
  const DRY_RUN = body.dryRun === true

  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (saErr) {
    autorizado = false
  }
  if (!autorizado && e.auth) {
    try {
      if (String(e.auth.getString('role') || '').toLowerCase() === 'admin') autorizado = true
    } catch (roleErr) {
      autorizado = false
    }
  }
  if (!autorizado) {
    const expectedKey = $secrets.get('SAP_SYNC_KEY') || ''
    const gotKey = e.request.header.get('X-Sap-Sync-Key') || ''
    if (expectedKey && gotKey === expectedKey) autorizado = true
  }
  if (!autorizado) {
    return e.forbiddenError(
      'Acesso restrito: admin do painel ou chave de sincronizacao (X-Sap-Sync-Key).',
    )
  }

  const startedAt = Date.now()
  const inicioIso = new Date().toISOString()

  // JANELA SAP (regra do Silvio, 13/12/2026): conversar com a Service Layer
  // SOMENTE de segunda a sabado, 08:00-20:00 BRT. Fora disso responde 409 e
  // NAO abre sessao no SAP. Vale para o cron, para o pipeline e para o botao
  // manual — a regra e por codigo, nao so pelo agendamento.
  const jw = (() => {
    const brt = new Date(Date.now() - 3 * 60 * 60 * 1000)
    const dow = brt.getUTCDay()
    const h = brt.getUTCHours()
    return { ok: dow >= 1 && dow <= 6 && h >= 8 && h < 20, dow: dow, h: h }
  })()
  if (!jw.ok) {
    console.log(
      '[janela-sap] coleta de pedidos bloqueada fora da janela: dia ' +
        jw.dow +
        ' ' +
        jw.h +
        'h BRT',
    )
    return e.json(409, {
      error: 'Fora da janela de comunicacao com o SAP B1 (segunda a sabado, 08:00-20:00 BRT).',
      janela: 'seg-sab 08:00-20:00 BRT',
      agora_brt: String(jw.h).padStart(2, '0') + 'h do dia ' + jw.dow + ' (0=dom, 6=sab)',
      bloqueado: true,
    })
  }

  // A coleta e' sincrona (quem dispara espera na mesma requisicao), entao nao
  // havia como a tela de login saber que o SAP estava sendo lido. Marcamos aqui
  // e limpamos em TODO caminho de saída (sucesso, dryRun e erro). A validade de
  // 20 min é a rede de segurança: se o processo morrer sem limpar, a tela de
  // aviso expira sozinha em vez de prender todo mundo fora do sistema.
  const manutencaoIniciadaEm = new Date().toISOString()
  try {
    $app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO manutencao_sap (id, ativo, mensagem, iniciado_em, expira_em, updated_at) ' +
          "VALUES (1, 0, '', '', '', '')",
      )
      .execute()
    $app
      .db()
      .newQuery(
        'UPDATE manutencao_sap SET ativo = 1, mensagem = :msg, iniciado_em = :ini, ' +
          'expira_em = :exp, updated_at = :now WHERE id = 1',
      )
      .bind({
        msg: 'Sincronizando o painel com o SAP.',
        ini: manutencaoIniciadaEm,
        exp: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
        now: manutencaoIniciadaEm,
      })
      .execute()
  } catch (manErr) {
    $app.logger().warn('sap_coleta_manual: marcador de manutencao falhou', 'err', String(manErr))
  }

  const encerrarManutencao = () => {
    try {
      $app
        .db()
        .newQuery(
          'UPDATE manutencao_sap SET ativo = 0, mensagem = :v, iniciado_em = :v, ' +
            'expira_em = :v, updated_at = :now WHERE id = 1',
        )
        .bind({ v: '', now: new Date().toISOString() })
        .execute()
    } catch (manErr) {
      $app.logger().warn('sap_coleta_manual: encerrar manutencao falhou', 'err', String(manErr))
    }
  }

  const logAction = (action, details) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@sap-coleta')
      aRec.set('user_name', 'Coleta SAP B1 (manual)')
      aRec.set('action', action)
      aRec.set('details', details)
      $app.save(aRec)
    } catch (logErr) {
      $app.logger().warn('sap_coleta_manual: falha ao gravar audit_logs', 'err', String(logErr))
    }
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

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
    $app.logger().error('sap_coleta_manual: ' + tipo + ' — base intacta', 'err', msg)
    logAction(
      'sap_coleta_falha',
      tipo + ' em ' + inicioIso + '. Base de Pedidos em Aberto NAO foi alterada. Erro: ' + msg,
    )
    encerrarManutencao()
    return e.json(502, { ok: false, erro: tipo, detalhe: msg })
  }

  if (!SAP_USER || !SAP_PASS) {
    return falhar(
      'Credenciais SAP ausentes',
      'Segredos SAP_B1_USER / SAP_B1_PASSWORD nao configurados.',
    )
  }

  // 1) LOGIN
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
    $app.logger().error('sap_coleta_manual: LOGIN FALHOU no SAP B1 — base intacta', 'err', msg)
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
    return e.json(502, { ok: false, erro: 'login', detalhe: msg })
  }

  // 2) PEDIDOS + LINHAS (DocumentLines embutido: 1 chamada por pagina de 20)
  const orders = []
  try {
    let skip = 0
    for (let page = 0; page < 100; page++) {
      const b = sapGet(
        '/Orders',
        {
          $filter: "DocumentStatus eq 'bost_Open'",
          $select:
            'DocEntry,DocNum,DocDate,CardCode,CardName,SalesPersonCode,UserSign,DocumentStatus,DocTotal,DocumentLines',
          // SEM $orderby o Service Layer nao garante ordem estavel entre paginas:
          // o $skip pode repetir uma linha de uma pagina na seguinte.
          $orderby: 'DocEntry asc',
          $skip: skip,
        },
        sid,
      )
      const vals = b && b.value ? b.value : []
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
    $app.logger().warn('sap_coleta_manual: SAP retornou 0 linhas — base preservada')
    logAction(
      'sap_coleta_falha',
      'SAP retornou 0 linha em ' + inicioIso + '. Base NAO alterada (guarda anti-base-vazia).',
    )
    encerrarManutencao()
    return e.json(409, { ok: false, erro: 'vazio', detalhe: 'SAP retornou 0 linhas' })
  }

  // 3) ITENS — 15 codigos por lote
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
      const b = sapGet(
        '/Items',
        {
          $select: 'ItemCode,ItemName,ItemsGroupCode,ItemWarehouseInfoCollection',
          $filter: filtro,
        },
        sid,
      )
      const vals = b && b.value ? b.value : []
      for (let i = 0; i < vals.length; i++) itensMap[String(vals[i].ItemCode)] = vals[i]
    }
  } catch (iErr) {
    itensErro = String(iErr.message || iErr)
    $app.logger().warn('sap_coleta_manual: /Items parcial', 'err', itensErro)
  }

  // 4) ANEXOS do SAP
  const gruposMap = {}
  try {
    let gskip = 0
    for (let gpage = 0; gpage < 30; gpage++) {
      const b = sapGet('/ItemGroups', { $select: 'Number,GroupName', $skip: gskip }, sid)
      const vals = b && b.value ? b.value : []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        gruposMap[String(vals[i].Number)] = String(vals[i].GroupName || '').trim()
      }
      gskip += vals.length
    }
  } catch (gErr) {
    $app.logger().warn('sap_coleta_manual: ItemGroups indisponivel', 'err', String(gErr))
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
      const b = sapGet(
        '/SalesPersons',
        { $select: 'SalesEmployeeCode,SalesEmployeeName', $filter: filtro },
        sid,
      )
      const vals = b && b.value ? b.value : []
      for (let i = 0; i < vals.length; i++) {
        vendedoresMap[String(vals[i].SalesEmployeeCode)] = String(
          vals[i].SalesEmployeeName || '',
        ).trim()
      }
    }
  } catch (vErr) {
    $app.logger().warn('sap_coleta_manual: SalesPersons indisponivel', 'err', String(vErr))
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
      const b = sapGet('/Users', { $select: 'InternalKey,UserCode,UserName', $filter: filtro }, sid)
      const vals = b && b.value ? b.value : []
      for (let i = 0; i < vals.length; i++) {
        const k = String(vals[i].InternalKey)
        usuariosMap[k] = String(vals[i].UserName || vals[i].UserCode || '').trim()
      }
    }
  } catch (uErr) {
    $app.logger().warn('sap_coleta_manual: Users indisponivel', 'err', String(uErr))
  }

  // Departamentos dos usuarios: separa ATA (14) / REVENDA (13) / ROLAND.
  const departamentoUsuario = {}
  try {
    for (let p = 0; p < 20; p++) {
      const b = sapGet(
        '/Users',
        {
          $select: 'InternalKey,UserCode,UserName,Department',
          $top: 20,
          $skip: p * 20,
          $orderby: 'UserCode',
        },
        sid,
      )
      const vals = b && b.value ? b.value : []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        departamentoUsuario[String(vals[i].InternalKey)] = {
          codigo: String(vals[i].UserCode || '').trim(),
          nome: String(vals[i].UserName || '').trim(),
          depto: vals[i].Department,
        }
      }
      if (vals.length < 20) break
    }
  } catch (dErr) {
    $app.logger().warn('sap_coleta_manual: Department indisponivel', 'err', String(dErr))
  }

  const grupoDoDepartamento = (d) => {
    const n = Number(d)
    if (n === 14) return 'ATA'
    if (n === 13) return 'REVENDA'
    return 'ROLAND'
  }
  const grupoPorNomeVendedor = (nome) => {
    const alvo = String(nome || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
    if (!alvo) return 'ROLAND'
    const chaves = Object.keys(departamentoUsuario)
    for (let i = 0; i < chaves.length; i++) {
      const u = departamentoUsuario[chaves[i]]
      const base = String(u.codigo || '')
        .split('.')[0]
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
      if (!base || base.length < 4) continue
      if (alvo.indexOf(base) >= 0 || base.indexOf(alvo) >= 0) {
        return grupoDoDepartamento(u.depto)
      }
    }
    return 'ROLAND'
  }
  const depositosMap = {}
  try {
    const b = sapGet('/Warehouses', { $select: 'WarehouseCode,WarehouseName' }, sid)
    const vals = b && b.value ? b.value : []
    for (let i = 0; i < vals.length; i++) {
      depositosMap[String(vals[i].WarehouseCode)] = String(vals[i].WarehouseName || '').trim()
    }
  } catch (wErr) {
    $app.logger().warn('sap_coleta_manual: Warehouses indisponivel', 'err', String(wErr))
  }

  // 5) ENRIQUECIMENTOS do painel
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
    $app.logger().warn('sap_coleta_manual: canais_clientes indisponivel', 'err', String(cErr))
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
    $app.logger().warn('sap_coleta_manual: tipos_cliente indisponivel', 'err', String(tcErr))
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
    $app.logger().warn('sap_coleta_manual: produtos indisponivel', 'err', String(pErr))
  }

  // 6) MONTA as colunas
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
  // Trava de integridade: identidade da linha e DocEntry + LineNum. Se a paginacao do SAP
  // repetir um pedido entre paginas, a linha entraria duas vezes e inflaria contagem e valor.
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
        emTransito = Number(whs[wi].Ordered || 0)
        achou = true
        break
      }
    }
    // ── OUTROS DEPÓSITOS VENDÁVEIS (pedido do Silvio, 08/12/2026) ────────
    //
    // POR QUE: o gerente comercial precisa achar um item que NÃO existe no
    // depósito do pedido mas existe no 20 ou no 30, para pedir transferência.
    // O sub-grupo antigo "Aberta (Zero)" queria dizer "zero no depósito DA
    // LINHA" — não "zero em todo lugar" — e era isso que o fazia não achar.
    //
    // O DADO JÁ VINHA E ERA JOGADO FORA: `ItemWarehouseInfoCollection` traz a
    // posição de TODOS os depósitos de cada item; o laço acima para no depósito
    // da linha e descarta o resto. Aqui aproveito o mesmo payload — nenhuma
    // consulta nova no SAP.
    //
    // VENDÁVEIS (regra do Silvio): 1, 20 e 30. Só o 20 e o 30 entram aqui
    // porque o 1 é o próprio nó "Em Estoque (Depósito 01)" da cascata — somar
    // o 1 neste campo faria o item aparecer como "tem em outro depósito"
    // quando na verdade já está no primeiro nó.
    // Os não-vendáveis (110 A-Baixar, 100 Uso e Consumo, 12 Garantia
    // Descarte, 02, 03) NÃO entram: mandar transferir sucata ou material de
    // uso interno seria pior que não mostrar nada.
    let emEstoqueOutros = 0
    let emTransitoOutros = 0
    let depOutros = ''
    let depOutrosQtd = 0
    for (let wi = 0; wi < whs.length; wi++) {
      const codDep = String(whs[wi].WarehouseCode || '')
      // '20' e '30' (o SAP devolve com zero à esquerda; o 30 vem '30')
      const ehOutroVendavel =
        codDep !== wcode &&
        (codDep === '20' || codDep === '30' || codDep === '020' || codDep === '030')
      if (!ehOutroVendavel) continue
      const qtdDep = Number(whs[wi].InStock || 0)
      emEstoqueOutros += qtdDep
      emTransitoOutros += Number(whs[wi].Ordered || 0)
      // Guarda o depósito com MAIOR saldo, para o badge da tela
      // ("30 · Terceiros: 12 un"). Desempate: o primeiro encontrado.
      if (qtdDep > depOutrosQtd) {
        depOutrosQtd = qtdDep
        depOutros = codDep
      }
    }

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
      // Dois grupos do relatorio (14/12/2026): quem abriu e o vendedor.
      grupo_emissor: grupoDoDepartamento(
        departamentoUsuario[String(l._UserSign)]
          ? departamentoUsuario[String(l._UserSign)].depto
          : null,
      ),
      grupo_vendedor: grupoPorNomeVendedor(vendedoresMap[String(l._SalesPersonCode)] || ''),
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
      em_estoque_outros: Math.round(emEstoqueOutros * 10000) / 10000,
      em_transito_outros: Math.round(emTransitoOutros * 10000) / 10000,
      deposito_outros: depOutros,
      deposito_outros_qtd: Math.round(depOutrosQtd * 10000) / 10000,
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
    linhasRepetidas: linhasRepetidas,
    itensConsultados: codigos.length,
    itensNoSAP: Object.keys(itensMap).length,
    valorEmAberto: Math.round(registros.reduce((s, r) => s + r.valor_em_aberto, 0) * 100) / 100,
    semGrupo: semGrupo,
    semUsuario: semUsuario,
    semItemNoSAP: semItem,
    semDepositoNoItem: semEstoqueDep,
    itensErro: itensErro,
    depositosConhecidos: Object.keys(depositosMap).length,
    duracaoMs: Date.now() - startedAt,
    dataCarga: agoraIso,
  }

  if (DRY_RUN) {
    $app
      .logger()
      .info(
        'sap_coleta_manual: dry-run',
        'pedidos',
        resumo.pedidos,
        'linhas',
        resumo.linhas,
        'ms',
        resumo.duracaoMs,
      )
    encerrarManutencao()
    return e.json(200, Object.assign({ dryRun: true, amostra: registros.slice(0, 3) }, resumo))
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
        // Outros depósitos vendáveis (08/12/2026): sem estas 4 linhas os campos
        // saíam nulos na base, mesmo calculados — o `set` é explícito, campo não
        // listado aqui simplesmente não é gravado. Foi o que aconteceu na 1ª
        // rodada depois da migration: tudo calculado, tudo NULL no banco.
        rec.set('em_estoque_outros', r.em_estoque_outros)
        rec.set('em_transito_outros', r.em_transito_outros)
        rec.set('deposito_outros', r.deposito_outros)
        rec.set('deposito_outros_qtd', r.deposito_outros_qtd)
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
        rec.set('grupo_emissor', r.grupo_emissor)
        rec.set('grupo_vendedor', r.grupo_vendedor)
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
    $app.logger().warn('sap_coleta_manual: cache invalidation warning', 'err', String(invErr))
  }

  resumo.gravados = gravados
  $app
    .logger()
    .info(
      'sap_coleta_manual: ok',
      'pedidos',
      resumo.pedidos,
      'linhas',
      gravados,
      'ms',
      resumo.duracaoMs,
    )
  logAction(
    'sap_coleta_ok',
    'Coleta SAP B1 (manual) ' +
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
  encerrarManutencao()
  return e.json(200, resumo)
})
