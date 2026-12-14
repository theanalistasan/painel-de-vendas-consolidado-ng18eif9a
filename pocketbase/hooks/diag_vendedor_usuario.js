// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/vendedor-usuario
//
// Pergunta: como ligar `Orders.SalesPersonCode` (o vendedor do pedido) ao
// usuário do SAP e, por ele, ao Department (14=ATA, 13=REVENDA)?
//
// Sabemos que SalesPersonCode NÃO é o InternalKey do usuário:
//   SalesPersonCode 435 = HARDTECH, mas hardtech.roland tem InternalKey 249.
// Então preciso ver todos os campos de /SalesPersons para achar a ponte.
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
    // 1) TODOS os campos de /SalesPersons (sem $select, 1 registro)
    const um = sl('GET', '/SalesPersons?$top=1', 55)
    let campos = []
    let amostra = null
    if (um.status === 200) {
      amostra = ((um.json && um.json.value) || [])[0] || null
      campos = amostra ? Object.keys(amostra) : []
    }

    // 2) Os vendedores que aparecem nos pedidos abertos, um por um
    const alvos = [1, 345, 348, 404, 431, 435]
    const vendedores = []
    for (let i = 0; i < alvos.length; i++) {
      const r = sl('GET', '/SalesPersons?$filter=SalesEmployeeCode eq ' + alvos[i] + '&$top=1', 45)
      const v = r.status === 200 ? ((r.json && r.json.value) || [])[0] || null : null
      vendedores.push({
        code: alvos[i],
        http: r.status,
        registro: v,
        erro:
          r.status === 200
            ? ''
            : String(r.raw || '')
                .replace(/\s+/g, ' ')
                .slice(0, 160),
      })
    }

    // 3) Para cada nome de vendedor, tentar casar com um UserCode .roland
    const nomes = {}
    for (let i = 0; i < vendedores.length; i++) {
      const reg = vendedores[i].registro
      if (reg && reg.SalesEmployeeName) {
        nomes[String(vendedores[i].code)] = String(reg.SalesEmployeeName)
      }
    }
    const candidatosUser = {}
    const chaves = Object.keys(nomes)
    for (let i = 0; i < chaves.length; i++) {
      const code = chaves[i]
      const nome = nomes[code]
      // procura usuário com esse nome ou com o nome normalizado no UserCode
      const alvo = nome.toUpperCase().replace(/[^A-Z0-9]/g, '')
      const achados = []
      // varredura paginada de /Users por UserName em lotes (UserCode eq dá 400)
      for (let p = 0; p < 15; p++) {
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
        for (let j = 0; j < vals.length; j++) {
          const u = vals[j]
          const uNome = String(u.UserName || '')
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '')
          const uCode = String(u.UserCode || '')
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '')
          if (
            alvo &&
            (uNome.indexOf(alvo) >= 0 || alvo.indexOf(uNome) >= 0 || uCode.indexOf(alvo) >= 0)
          ) {
            achados.push({
              UserCode: u.UserCode,
              UserName: u.UserName,
              Department: u.Department,
              InternalKey: u.InternalKey,
            })
          }
        }
        if (vals.length < 20) break
      }
      candidatosUser[code] = achados.slice(0, 5)
    }

    logout()
    return e.json(200, {
      ok: true,
      campos_salespersons: campos,
      amostra_salesperson: amostra,
      vendedores: vendedores,
      candidatos_usuario_por_vendedor: candidatosUser,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
