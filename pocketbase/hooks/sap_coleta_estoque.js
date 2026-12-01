// Coleta de Estoque Real / Estoque Faltante direto do SAP B1 (Service Layer -> SQLQueries).
// Substitui a importacao manual da planilha "Estoque Real": cada rodada SUBSTITUI a base inteira.
//
// Job: 'sap_coleta_estoque_real' — 15 */3 * * * UTC
//   BRT (UTC-3): 09:15, 12:15, 15:15, 18:15, 21:15, 00:15, 03:15, 06:15 — cada 3 horas, iniciando 09:15.
//
// Regra de escopo do Skip (PocketBase JSVM): TODA a logica vive DENTRO de cada callback.
// Nenhum helper, const ou function no topo do arquivo (o deploy rejeita com "Hook scoping error").

cronAdd('sap_coleta_estoque_real', '15 */3 * * *', () => {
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

  const logAction = (action, details) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@sap-estoque')
      aRec.set('user_name', 'Coleta SAP B1 Estoque')
      aRec.set('action', action)
      aRec.set('details', details)
      $app.save(aRec)
    } catch (logErr) {
      $app.logger().warn('sap_coleta_estoque: falha ao gravar audit_logs', 'err', String(logErr))
    }
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  const falhar = (etapa, msg) => {
    $app.logger().error('sap_coleta_estoque: ' + etapa, 'err', msg)
    logAction(
      'sap_coleta_estoque_falha',
      etapa +
        ' em ' +
        inicioIso +
        '. Base de Estoque NAO alterada. Erro: ' +
        String(msg).slice(0, 800),
    )
    return { ok: false, etapa: etapa, detalhe: String(msg).slice(0, 400) }
  }

  if (!SAP_USER || !SAP_PASS) {
    return falhar('Credenciais', 'Segredos SAP_B1_USER / SAP_B1_PASSWORD nao configurados.')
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
    return falhar('Login', String(loginErr.message || loginErr))
  }

  // 2) CONSULTA (SQL do Gerenciador de Consultas replicado no Service Layer)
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

  // 3) GUARDA anti-base-vazia / consulta parcial
  if (!rows.length || rows.length < 1000) {
    $app
      .logger()
      .warn('sap_coleta_estoque: retorno suspeito, base preservada', 'linhas', rows.length)
    return falhar(
      'Retorno vazio/parcial',
      'SAP retornou ' + rows.length + ' linha(s). Base NAO alterada.',
    )
  }

  // 4) MAPEAMENTO para a colecao estoque_sap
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

  // 5) GRAVACAO — substituicao atomica (sem historico)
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

  const resumo = {
    ok: true,
    linhasSap: rows.length,
    gravados: gravados,
    itens: Object.keys(vistos).length,
    duracaoMs: Date.now() - startedAt,
  }
  logAction(
    'sap_coleta_estoque_ok',
    'Coleta concluida em ' +
      inicioIso +
      ': ' +
      gravados +
      ' linhas gravadas (' +
      resumo.itens +
      ' item/deposito) em ' +
      resumo.duracaoMs +
      'ms.',
  )
  $app.logger().info('sap_coleta_estoque: ok', 'gravados', gravados, 'ms', resumo.duracaoMs)
  return resumo
})
