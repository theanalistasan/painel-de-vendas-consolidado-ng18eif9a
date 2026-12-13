// POST /backend/v1/admin/tipos-cliente/coletar-sap
// Disparo manual da coleta de Tipos de Cliente (Caracteristica do PN) no SAP B1.
// Mesma logica do cron 'sap_coleta_tipos_cliente' (a regra de escopo do Skip nao
// permite compartilhar helpers entre callbacks, por isso a duplicacao).
//
// Autorizacao: superusuario, usuario com role=admin, ou segredo SAP_SYNC_KEY
// no header X-Sap-Sync-Key (o mesmo das coletas de Pedidos e Estoque).
//
// Body opcional:
//   { "dryRun": true }                      -> consulta e devolve resumo + amostra, sem gravar
//   { "dryRun": true, "limitePaginas": 3 }  -> amostra rapida
//
// ARMADILHAS JA VALIDADAS EM PRD (01/12/2026):
//   - OCQG e' bloqueada no SQL -> nomes vem de GET /BusinessPartnerProperties (64 itens, paginar!).
//   - CASE WHEN ... END e' rejeitado (701) -> rotulos feitos aqui.
//   - Maximo 20 linhas por /List -> TOP 19 + keyset por CardCode.

routerAdd('POST', '/backend/v1/admin/tipos-cliente/coletar-sap', (e) => {
  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (bErr) {
    body = {}
  }
  const DRY_RUN = body.dryRun === true
  const LIMITE_PAGINAS =
    typeof body.limitePaginas === 'number' && body.limitePaginas > 0
      ? Math.floor(body.limitePaginas)
      : 0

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

  // JANELA SAP (regra do Silvio, 13/12/2026): somente seg-sab, 08:00-20:00 BRT.
  // Fora disso responde 409 e nao abre sessao no SAP.
  const _tw = (function () {
    const b = new Date(Date.now() - 3 * 60 * 60 * 1000)
    const d = b.getUTCDay()
    const h = b.getUTCHours()
    return { ok: d >= 1 && d <= 6 && h >= 8 && h < 20, d: d, h: h }
  })()
  if (!_tw.ok) {
    console.log('[janela-sap] tipos de cliente bloqueado: dia ' + _tw.d + ' ' + _tw.h + 'h BRT')
    return e.json(409, {
      error: 'Fora da janela de comunicacao com o SAP B1 (segunda a sabado, 08:00-20:00 BRT).',
      janela: 'seg-sab 08:00-20:00 BRT',
      agora_brt: String(_tw.h).padStart(2, '0') + 'h do dia ' + _tw.d + ' (0=dom, 6=sab)',
      bloqueado: true,
    })
  }

  const SQL_CODE = 'TIPO_CLIENTE_PAINEL'
  const TOP_N = 19
  const MAX_PAGINAS = LIMITE_PAGINAS > 0 ? LIMITE_PAGINAS : 1200
  const MIN_LINHAS = 100

  const SQL_TIPOS =
    'SELECT TOP ' +
    TOP_N +
    ' T0."CardCode" AS "codigo_pn", T0."CardName" AS "nome_pn",' +
    ' T0."validFor" AS "valid_for", T0."CardType" AS "card_type",' +
    ' T0."QryGroup1" AS "g1", T0."QryGroup2" AS "g2", T0."QryGroup3" AS "g3",' +
    ' T0."QryGroup4" AS "g4", T0."QryGroup5" AS "g5"' +
    ' FROM "OCRD" T0' +
    ' WHERE T0."CardType" IN (\'C\',\'L\') AND T0."CardCode" > :pc' +
    ' ORDER BY T0."CardCode"'

  const falhar = (etapa, msg) => {
    $app.logger().error('sap_coleta_tipos_manual: ' + etapa, 'err', msg)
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
  const slCall = (method, path, bodyObj, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
    if (bodyObj !== undefined && bodyObj !== null) opts.body = JSON.stringify(bodyObj)
    const res = $http.send(opts)
    let json = null
    try {
      json = res.json
    } catch (pErr) {
      json = null
    }
    return { status: res.statusCode, json: json, raw: String(res.raw || '') }
  }

  const logout = () => {
    try {
      slCall('POST', '/Logout', null, 30)
    } catch (loErr) {
      /* ignore */
    }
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
      throw new Error(
        'HTTP ' + loginRes.statusCode + ' — ' + String(loginRes.raw || '').slice(0, 300),
      )
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
    if (!sid) throw new Error('resposta sem SessionId no corpo')
  } catch (loginErr) {
    return falhar('Login', String(loginErr.message || loginErr))
  }

  // 1) CARACTERISTICAS (OCQG bloqueada no SQL)
  const props = {}
  try {
    for (let sk = 0; sk < 200; sk += 20) {
      const p = slCall('GET', '/BusinessPartnerProperties?$skip=' + sk, null, 60)
      if (p.status !== 200) throw new Error('HTTP ' + p.status + ' — ' + p.raw.slice(0, 200))
      const vals = (p.json && p.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        const cod = Number(vals[i].PropertyCode)
        if (isFinite(cod)) props[cod] = String(vals[i].PropertyName || '').trim()
      }
    }
    if (!Object.keys(props).length) throw new Error('BusinessPartnerProperties devolveu vazio')
  } catch (pErr) {
    logout()
    return falhar('GET /BusinessPartnerProperties', String(pErr.message || pErr))
  }

  // 2) CONSULTA SALVA DE CODIGO FIXO
  let estadoConsulta = ''
  try {
    const atual = slCall('GET', "/SQLQueries('" + SQL_CODE + "')", null, 60)
    if (atual.status === 200 && atual.json) {
      const textoAtual = String(atual.json.SqlText || '')
        .replace(/\s+/g, ' ')
        .trim()
      const textoNovo = SQL_TIPOS.replace(/\s+/g, ' ').trim()
      if (textoAtual === textoNovo) {
        estadoConsulta = 'mantida'
      } else {
        const p = slCall('PATCH', "/SQLQueries('" + SQL_CODE + "')", { SqlText: SQL_TIPOS }, 60)
        if (p.status !== 200 && p.status !== 204) {
          throw new Error('PATCH HTTP ' + p.status + ' — ' + p.raw.slice(0, 300))
        }
        estadoConsulta = 'atualizada'
      }
    } else {
      const c = slCall(
        'POST',
        '/SQLQueries',
        { SqlCode: SQL_CODE, SqlName: SQL_CODE, SqlText: SQL_TIPOS },
        60,
      )
      if (c.status !== 200 && c.status !== 201) {
        const p2 = slCall('PATCH', "/SQLQueries('" + SQL_CODE + "')", { SqlText: SQL_TIPOS }, 60)
        if (p2.status !== 200 && p2.status !== 204) {
          throw new Error(
            'criacao HTTP ' + c.status + ' / PATCH HTTP ' + p2.status + ' — ' + c.raw.slice(0, 300),
          )
        }
        estadoConsulta = 'atualizada'
      } else {
        estadoConsulta = 'criada'
      }
    }
  } catch (qErr) {
    logout()
    return falhar('Preparo da consulta ' + SQL_CODE, String(qErr.message || qErr))
  }

  // 3) PAGINACAO POR KEYSET (CardCode)
  const rows = []
  let pagina = 0
  let pc = ''
  const tColeta = Date.now()
  try {
    for (pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
      const param = "pc='" + String(pc).replace(/'/g, "''") + "'"
      const r = slCall('POST', "/SQLQueries('" + SQL_CODE + "')/List", { ParamList: param }, 90)
      if (r.status !== 200) {
        throw new Error('pagina ' + pagina + ' HTTP ' + r.status + ' — ' + r.raw.slice(0, 300))
      }
      const vals = (r.json && r.json.value) || (Array.isArray(r.json) ? r.json : [])
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) rows.push(vals[i])
      pc = String(vals[vals.length - 1].codigo_pn || '')
      if (vals.length < TOP_N) break
    }
  } catch (lErr) {
    logout()
    return falhar('Execucao da consulta ' + SQL_CODE, String(lErr.message || lErr))
  }
  const duracaoColeta = Date.now() - tColeta

  if (!rows.length) {
    logout()
    return falhar('Retorno vazio', 'SAP retornou 0 linha(s).')
  }

  // 4) MAPEAMENTO + DEDUPE por CardCode
  const registros = []
  const indice = {}
  const multiplos = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const codigo = String(r.codigo_pn || '')
      .trim()
      .toUpperCase()
    if (!codigo) continue
    if (indice[codigo] !== undefined) continue
    const carac = []
    for (let n = 1; n <= 5; n++) {
      const marca = String(r['g' + n] == null ? '' : r['g' + n])
        .trim()
        .toUpperCase()
      if (marca === 'Y' && props[n]) carac.push(props[n])
    }
    if (carac.length > 1) multiplos.push(codigo)
    const cf = String(r.card_type || '')
      .trim()
      .toUpperCase()
    indice[codigo] = registros.length
    registros.push({
      codigo_pn: codigo,
      nome_pn: String(r.nome_pn || '').trim(),
      status_cadastro:
        String(r.valid_for || '')
          .trim()
          .toUpperCase() === 'Y'
          ? 'Ativo'
          : 'Inativo',
      tipo_pn: cf === 'C' ? 'Cliente' : cf === 'L' ? 'Cliente potencial' : '',
      tipo_cliente: carac.length ? carac[0] : '',
    })
  }

  const comTipo = registros.filter((r) => r.tipo_cliente).length

  if (DRY_RUN) {
    logout()
    return e.json(200, {
      ok: true,
      dryRun: true,
      gravacaoAplicada: false,
      linhasSap: rows.length,
      pnsDistintos: registros.length,
      comCaracteristica: comTipo,
      semCaracteristica: registros.length - comTipo,
      comMultiplasCaracteristicas: multiplos.length,
      amostraMultiplos: multiplos.slice(0, 10),
      propriedades: Object.keys(props).length,
      amostra: registros.slice(0, 10),
      paginas: pagina,
      consulta: estadoConsulta,
      duracaoColetaMs: duracaoColeta,
      duracaoMs: Date.now() - startedAt,
    })
  }

  if (registros.length < MIN_LINHAS) {
    logout()
    return falhar(
      'Retorno vazio/parcial',
      'SAP retornou ' + registros.length + ' PN(s). Base NAO alterada.',
    )
  }

  let atuais = 0
  try {
    atuais = $app.countRecords('tipos_cliente')
  } catch (cErr) {
    atuais = 0
  }
  if (atuais > MIN_LINHAS && registros.length < Math.floor(atuais * 0.7)) {
    logout()
    return falhar(
      'Queda suspeita de volume',
      'SAP devolveu ' +
        registros.length +
        ' PN(s) contra ' +
        atuais +
        ' na base. Abortado para nao perder cadastro.',
    )
  }

  // 5) GRAVACAO — substituicao atomica
  let gravados = 0
  const agoraIso = new Date().toISOString()
  try {
    const col = $app.findCollectionByNameOrId('tipos_cliente')
    $app.runInTransaction((txApp) => {
      txApp.db().newQuery('DELETE FROM tipos_cliente').execute()
      for (let i = 0; i < registros.length; i++) {
        const r = registros[i]
        const rec = new Record(col)
        rec.set('codigo_pn', r.codigo_pn)
        rec.set('nome_pn', r.nome_pn)
        rec.set('status_cadastro', r.status_cadastro)
        rec.set('tipo_pn', r.tipo_pn)
        rec.set('tipo_cliente', r.tipo_cliente)
        rec.set('data_carga', agoraIso)
        txApp.save(rec)
        gravados++
      }
    })
  } catch (txErr) {
    logout()
    return falhar('Gravacao (transacao revertida)', String(txErr.message || txErr))
  }

  try {
    if (typeof globalThis !== 'undefined' && globalThis) {
      if (globalThis.__skipFilterOptionsCache && globalThis.__skipFilterOptionsCache.clear) {
        globalThis.__skipFilterOptionsCache.clear()
      }
      if (globalThis.__skipDashboardCache && globalThis.__skipDashboardCache.clear) {
        globalThis.__skipDashboardCache.clear()
      }
    }
  } catch (cacheErr) {
    /* nao critico */
  }

  try {
    const aCol = $app.findCollectionByNameOrId('audit_logs')
    const aRec = new Record(aCol)
    aRec.set('user_email', (e.auth && e.auth.getString('email')) || 'manual@sap-tipos')
    aRec.set('user_name', 'Coleta manual SAP B1 Tipos de Cliente')
    aRec.set('action', 'sap_coleta_tipos_manual')
    aRec.set(
      'details',
      'Coleta manual em ' +
        inicioIso +
        ': ' +
        gravados +
        ' PN(s) gravados, ' +
        comTipo +
        ' com caracteristica, ' +
        (registros.length - comTipo) +
        ' sem caracteristica, ' +
        multiplos.length +
        ' com mais de uma (' +
        pagina +
        ' paginas).',
    )
    $app.save(aRec)
  } catch (logErr) {
    $app.logger().warn('sap_coleta_tipos_manual: audit_logs', 'err', String(logErr))
  }

  logout()

  return e.json(200, {
    ok: true,
    linhasSap: rows.length,
    gravados: gravados,
    comCaracteristica: comTipo,
    semCaracteristica: registros.length - comTipo,
    comMultiplasCaracteristicas: multiplos.length,
    amostraMultiplos: multiplos.slice(0, 10),
    propriedades: Object.keys(props).length,
    paginas: pagina,
    consulta: estadoConsulta,
    duracaoColetaMs: duracaoColeta,
    duracaoMs: Date.now() - startedAt,
  })
})
