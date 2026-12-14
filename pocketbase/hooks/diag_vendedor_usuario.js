// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/vendedor-usuario
//
// Pergunta: como ligar `Orders.SalesPersonCode` ao Department do usuário
// (14 = ATA, 13 = REVENDA)? SalesPersonCode NÃO é o InternalKey do usuário:
//   435 = HARDTECH em /SalesPersons, mas hardtech.roland tem InternalKey 249.
//
// /SalesPersons NÃO aceita $filter (400). Só varredura com $skip.
//
// NÃO grava nada: POST /Login, GETs e POST /Logout.
// REMOVER (repor stub vazio, sem routerAdd) depois do diagnóstico.
routerAdd('GET', '/backend/v1/diag/vendedor-usuario', (e) => {
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      if (String(e.auth.getString('role') || '').toLowerCase() === 'admin') autorizado = true
    } catch (_) {}
  }
  if (!autorizado) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    const got = e.request.header.get('X-Sap-Sync-Key') || ''
    if (k && got === k) autorizado = true
  }
  if (!autorizado) return e.forbiddenError('Acesso restrito: admin ou X-Sap-Sync-Key.')

  const b = new Date(Date.now() - 3 * 60 * 60 * 1000)
  const dow = b.getUTCDay()
  const hh = b.getUTCHours()
  if (!(dow >= 1 && dow <= 6 && hh >= 8 && hh < 20)) {
    return e.json(409, {
      error: 'Fora da janela de comunicacao com o SAP B1 (seg-sab 08:00-20:00 BRT).',
      agora_brt: String(hh).padStart(2, '0') + 'h dia ' + dow,
    })
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_USER || !SAP_PASS) return e.json(500, { error: 'Segredos SAP nao configurados.' })

  let sid = ''
  const sl = (method, path, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const r = $http.send({
      url: SAP_URL + path,
      method: method,
      headers: headers,
      timeout: timeout || 55,
    })
    let j = null
    try {
      j = r.json
    } catch (_) {
      j = null
    }
    return { status: r.statusCode, json: j, raw: String(r.raw || '') }
  }

  try {
    const lg = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (lg.statusCode !== 200) {
      return e.json(502, { ok: false, etapa: 'Login', detalhe: String(lg.raw || '').slice(0, 300) })
    }
    sid = lg.json && lg.json.SessionId ? String(lg.json.SessionId) : ''
    if (!sid) return e.json(502, { ok: false, etapa: 'Login', detalhe: 'sem SessionId' })
  } catch (err) {
    return e.json(502, { ok: false, etapa: 'Login', detalhe: String(err).slice(0, 300) })
  }

  const logout = () => {
    try {
      sl('POST', '/Logout', null, 20)
    } catch (_) {}
  }

  try {
    // 1) Todos os vendedores (varredura, porque $filter dá 400)
    const todos = []
    let pags = 0
    for (let p = 0; p < 60; p++) {
      pags = p + 1
      const r = sl(
        'GET',
        '/SalesPersons?$top=20&$skip=' +
          p * 20 +
          '&$select=SalesEmployeeCode,SalesEmployeeName,EmployeeID,Remarks,U_RSD_REVENDA,Active,Locked',
        50,
      )
      if (r.status !== 200) {
        logout()
        return e.json(502, {
          ok: false,
          etapa: 'SalesPersons pagina ' + pags,
          http: r.status,
          detalhe: r.raw.slice(0, 300),
          coletados: todos.length,
        })
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) todos.push(vals[i])
      if (vals.length < 20) break
    }

    // 2) Os 6 que aparecem nos pedidos, destacados
    const alvos = [1, 345, 348, 404, 431, 435]
    const destacados = []
    for (let i = 0; i < todos.length; i++) {
      const c = todos[i].SalesEmployeeCode
      if (alvos.indexOf(Number(c)) >= 0) destacados.push(todos[i])
    }

    // 3) Todos os usuários, para casar nome e achar .roland
    const usuarios = []
    for (let p = 0; p < 20; p++) {
      const ru = sl(
        'GET',
        '/Users?$top=20&$skip=' +
          p * 20 +
          '&$orderby=UserCode&$select=UserCode,UserName,Department,InternalKey',
        50,
      )
      if (ru.status !== 200) break
      const vals = (ru.json && ru.json.value) || []
      if (!vals.length) break
      for (let j = 0; j < vals.length; j++) usuarios.push(vals[j])
      if (vals.length < 20) break
    }

    logout()
    return e.json(200, {
      ok: true,
      total_salespersons: todos.length,
      paginas: pags,
      destacados: destacados,
      total_usuarios: usuarios.length,
      usuarios: usuarios,
      todos_salespersons: todos,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
