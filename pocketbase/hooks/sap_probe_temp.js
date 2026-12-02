// SONDA TEMPORARIA — inspeciona consultas salvas e testa endpoints do SAP B1.
// Remover depois da investigacao. Protegida por X-Sap-Sync-Key (SAP_SYNC_KEY).
//
// Regra de escopo do Skip (PocketBase JSVM): toda a logica vive DENTRO do callback.

routerAdd('POST', '/backend/v1/admin/sap-probe', (e) => {
  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (bErr) {
    body = {}
  }

  const expectedKey = $secrets.get('SAP_SYNC_KEY') || ''
  const gotKey = e.request.header.get('X-Sap-Sync-Key') || ''
  if (!expectedKey || gotKey !== expectedKey) {
    return e.json(403, { ok: false, erro: 'chave invalida' })
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  let sid = ''
  const slCall = (method, path, payload, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
    if (payload !== undefined && payload !== null) opts.body = JSON.stringify(payload)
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
    if (login.status !== 200) {
      return e.json(200, {
        ok: false,
        etapa: 'login',
        status: login.status,
        raw: login.raw.slice(0, 400),
      })
    }
    sid = login.json && login.json.SessionId ? String(login.json.SessionId) : ''
    if (!sid) return e.json(200, { ok: false, etapa: 'login', erro: 'sem SessionId' })
  } catch (loginErr) {
    return e.json(200, { ok: false, etapa: 'login', erro: String(loginErr.message || loginErr) })
  }

  const logout = () => {
    try {
      slCall('POST', '/Logout', null, 30)
    } catch (loErr) {
      /* expira sozinha */
    }
  }

  const action = String(body.action || 'list')

  try {
    if (action === 'list') {
      const todas = []
      let skip = 0
      for (let p = 0; p < 40; p++) {
        const r = slCall(
          'GET',
          '/SQLQueries?$select=SqlCode,SqlName&$top=20&$skip=' + skip,
          null,
          60,
        )
        if (r.status !== 200) {
          logout()
          return e.json(200, {
            ok: false,
            etapa: 'list',
            status: r.status,
            raw: r.raw.slice(0, 500),
            parciais: todas,
          })
        }
        const vals = (r.json && r.json.value) || []
        if (!vals.length) break
        for (let i = 0; i < vals.length; i++) todas.push(vals[i])
        skip += vals.length
      }
      logout()
      return e.json(200, { ok: true, total: todas.length, consultas: todas })
    }

    if (action === 'read') {
      const code = String(body.code || '')
      const r = slCall('GET', "/SQLQueries('" + code + "')", null, 60)
      logout()
      if (r.status !== 200) {
        return e.json(200, { ok: false, status: r.status, raw: r.raw.slice(0, 500) })
      }
      const j = r.json || {}
      return e.json(200, {
        ok: true,
        SqlCode: j.SqlCode,
        SqlName: j.SqlName,
        tamanhoSql: String(j.SqlText || '').length,
        sql: String(j.SqlText || '').slice(0, 12000),
      })
    }

    if (action === 'run') {
      const code = String(body.code || '')
      const params = String(body.params || '')
      const t = Date.now()
      const r = slCall('POST', "/SQLQueries('" + code + "')/List", { ParamList: params }, 240)
      const ms = Date.now() - t
      logout()
      if (r.status !== 200) {
        return e.json(200, { ok: false, status: r.status, ms: ms, raw: r.raw.slice(0, 800) })
      }
      const vals = (r.json && r.json.value) || (Array.isArray(r.json) ? r.json : [])
      return e.json(200, {
        ok: true,
        ms: ms,
        linhas: vals.length,
        amostra: vals.slice(0, 5),
        colunas: vals.length ? Object.keys(vals[0]) : [],
      })
    }

    // action=raw: GET/POST em qualquer caminho do Service Layer (exploracao)
    if (action === 'raw') {
      const r = slCall(
        String(body.method || 'GET'),
        String(body.path || '/'),
        body.payload === undefined ? null : body.payload,
        180,
      )
      logout()
      return e.json(200, {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        tamanho: String(r.raw || '').length,
        raw: r.raw,
      })
    }

    // action=editquery: cria/atualiza a consulta temporaria com o SQL enviado
    if (action === 'editquery') {
      const code = String(body.code || 'PROBE_TMP')
      const sql = String(body.sql || '')
      const atual = slCall('GET', "/SQLQueries('" + code + "')", null, 60)
      let st = 0
      if (atual.status === 200) {
        const p = slCall('PATCH', "/SQLQueries('" + code + "')", { SqlText: sql }, 60)
        st = p.status
      } else {
        const c = slCall('POST', '/SQLQueries', { SqlCode: code, SqlName: code, SqlText: sql }, 60)
        st = c.status
        if (st !== 200 && st !== 201) {
          const p2 = slCall('PATCH', "/SQLQueries('" + code + "')", { SqlText: sql }, 60)
          st = p2.status
        }
      }
      logout()
      return e.json(200, { ok: st === 200 || st === 201 || st === 204, status: st })
    }

    logout()
    return e.json(200, { ok: false, erro: 'action desconhecida: ' + action })
  } catch (err) {
    try {
      logout()
    } catch (e2) {
      /* ignore */
    }
    return e.json(200, { ok: false, etapa: action, erro: String(err.message || err) })
  }
})
