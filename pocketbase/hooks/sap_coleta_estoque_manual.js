// POST /backend/v1/admin/estoque/coletar-sap
// Disparo manual da coleta de Estoque Real / Estoque Faltante no SAP B1.
// Mesma logica do cron 'sap_coleta_estoque_real' (a regra de escopo do Skip nao
// permite compartilhar helpers entre callbacks, por isso a duplicacao).
//
// Autorizacao: superusuario, usuario com role=admin, ou segredo SAP_SYNC_KEY
// no header X-Sap-Sync-Key (o mesmo usado pela coleta de Pedidos em Aberto).
//
// Body opcional: { "dryRun": true } -> consulta e devolve a amostra sem tocar a base.

routerAdd('POST', '/backend/v1/admin/estoque/coletar-sap', (e) => {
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

  const SQL_ESTOQUE = `SELECT
    T1."ItemCode"      AS codigo_item,
    T1."ItemName"      AS descricao_item,
    T1."FrgnName"      AS descricao_ingles,
    T1."MatGrp"        AS codigo_grupo,
    T3."Descrip"       AS nome_grupo,
    T1."ItmsGrpCod"    AS codigo_subgrupo,
    T2."ItmsGrpNam"    AS nome_subgrupo,
    T1."SWW"           AS item_code,
    T0."WhsCode"       AS deposito,
    T0."OnHand"        AS quantidade_estoque,
    T0."OnOrder"       AS em_transito,
    T0."IsCommited"    AS pedido_venda,
    (IFNULL(T0."OnHand",0) - IFNULL(T0."IsCommited",0)) AS estoque_liquido,
    T0."AvgPrice"      AS custo_item,
    T1."U_ULTIMAVENDA" AS ultima_venda
FROM "SBO_ROLAND_PRD"."OITM" T1
LEFT JOIN "SBO_ROLAND_PRD"."OITW" T0 ON T1."ItemCode" = T0."ItemCode"
LEFT JOIN "SBO_ROLAND_PRD"."OITB" T2 ON T2."ItmsGrpCod" = T1."ItmsGrpCod"
LEFT JOIN "SBO_ROLAND_PRD"."OMGP" T3 ON T3."MatGrp" = T1."MatGrp"
WHERE T1."validFor" = 'Y'
  AND T0."WhsCode" IN ('01','20')
  AND T1."MatGrp" IN (1,2,4,5,30)`

  const inicioIso = new Date().toISOString()
  const startedAt = Date.now()

  const falhar = (etapa, msg) => {
    $app.logger().error('sap_coleta_estoque_manual: ' + etapa, 'err', msg)
    return e.json(502, { ok: false, etapa: etapa, detalhe: String(msg).slice(0, 500) })
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_USER || !SAP_PASS) {
    return falhar('Credenciais', 'Segredos SAP_B1_USER / SAP_B1_PASSWORD nao configurados.')
  }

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
    return falhar('Login', String(loginErr.message || loginErr))
  }

  let rows = []
  try {
    const qRes = $http.send({
      url: SAP_URL + '/SQLQueries',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
      body: JSON.stringify({ SqlText: SQL_ESTOQUE }),
      timeout: 180,
    })
    if (qRes.statusCode !== 200) {
      throw new Error('HTTP ' + qRes.statusCode + ' — ' + String(qRes.raw || '').slice(0, 500))
    }
    rows = qRes.json && qRes.json.value ? qRes.json.value : []
    if (!rows.length && Array.isArray(qRes.json)) rows = qRes.json
  } catch (qErr) {
    return falhar('Consulta SQLQueries', String(qErr.message || qErr))
  }

  if (!rows.length || rows.length < 1000) {
    return falhar('Retorno vazio/parcial', 'SAP retornou ' + rows.length + ' linha(s).')
  }

  const num = (v) => {
    const n = Number(v)
    return isFinite(n) ? n : 0
  }
  const dataCurta = (v) => {
    const s = String(v || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return ''
    return s.slice(0, 10) + ' 00:00:00.000Z'
  }
  const depositoNorm = (v) => {
    const s = String(v || '').trim()
    const n = parseInt(s, 10)
    return isFinite(n) ? String(n) : s
  }

  const registros = []
  const vistos = {}
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const codigo = String(r.codigo_item || '').trim()
    if (!codigo) continue
    const dep = depositoNorm(r.deposito)
    const chave = codigo + '||' + dep
    if (vistos[chave]) continue
    vistos[chave] = 1
    registros.push({
      codigo_item: codigo,
      descricao_item: String(r.descricao_item || ''),
      descricao_ingles: String(r.descricao_ingles || ''),
      codigo_grupo: String(r.codigo_grupo == null ? '' : r.codigo_grupo),
      nome_grupo: String(r.nome_grupo || ''),
      codigo_subgrupo: String(r.codigo_subgrupo == null ? '' : r.codigo_subgrupo),
      nome_subgrupo: String(r.nome_subgrupo || ''),
      item_code: String(r.item_code || ''),
      deposito: dep,
      quantidade_estoque: num(r.quantidade_estoque),
      em_transito: num(r.em_transito),
      pedido_venda: num(r.pedido_venda),
      estoque_liquido: num(r.estoque_liquido),
      custo_item: num(r.custo_item),
      ultima_venda: dataCurta(r.ultima_venda),
    })
  }

  if (DRY_RUN) {
    return e.json(200, {
      ok: true,
      dryRun: true,
      linhasSap: rows.length,
      registros: registros.length,
      amostra: registros.slice(0, 5),
      duracaoMs: Date.now() - startedAt,
    })
  }

  let gravados = 0
  try {
    const col = $app.findCollectionByNameOrId('estoque_sap')
    $app.runInTransaction((txApp) => {
      txApp.db().newQuery('DELETE FROM estoque_sap').execute()
      for (let i = 0; i < registros.length; i++) {
        const r = registros[i]
        const rec = new Record(col)
        rec.set('codigo_item', r.codigo_item)
        if (r.descricao_item) rec.set('descricao_item', r.descricao_item)
        if (r.descricao_ingles) rec.set('descricao_ingles', r.descricao_ingles)
        if (r.codigo_grupo) rec.set('codigo_grupo', r.codigo_grupo)
        if (r.nome_grupo) rec.set('nome_grupo', r.nome_grupo)
        if (r.codigo_subgrupo) rec.set('codigo_subgrupo', r.codigo_subgrupo)
        if (r.nome_subgrupo) rec.set('nome_subgrupo', r.nome_subgrupo)
        if (r.item_code) rec.set('item_code', r.item_code)
        rec.set('deposito', r.deposito)
        rec.set('grupo_item', r.codigo_item)
        rec.set('quantidade_estoque', r.quantidade_estoque)
        rec.set('em_transito', r.em_transito)
        rec.set('pedido_venda', r.pedido_venda)
        rec.set('estoque_liquido', r.estoque_liquido)
        rec.set('custo_item', r.custo_item)
        if (r.ultima_venda) rec.set('ultima_venda', r.ultima_venda)
        rec.set('data_carga', new Date().toISOString())
        txApp.save(rec)
        gravados++
      }
    })
  } catch (txErr) {
    return falhar('Gravacao (transacao revertida)', String(txErr.message || txErr))
  }

  try {
    const aCol = $app.findCollectionByNameOrId('audit_logs')
    const aRec = new Record(aCol)
    aRec.set('user_email', (e.auth && e.auth.getString('email')) || 'manual@sap-estoque')
    aRec.set('user_name', 'Coleta manual SAP B1 Estoque')
    aRec.set('action', 'sap_coleta_estoque_manual')
    aRec.set(
      'details',
      'Coleta manual em ' +
        inicioIso +
        ': ' +
        gravados +
        ' linhas gravadas (' +
        Object.keys(vistos).length +
        ' item/deposito).',
    )
    $app.save(aRec)
  } catch (logErr) {
    $app.logger().warn('sap_coleta_estoque_manual: audit_logs', 'err', String(logErr))
  }

  return e.json(200, {
    ok: true,
    linhasSap: rows.length,
    gravados: gravados,
    itens: Object.keys(vistos).length,
    duracaoMs: Date.now() - startedAt,
  })
})
