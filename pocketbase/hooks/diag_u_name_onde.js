// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/u-name-onde
//
// `U_name` NÃO existe na entidade Users (o SAP responde -1000 "Property 'U_name'
// of 'User' is invalid"). Este endpoint procura onde ele existe, sondando as
// entidades candidatas com $top=1&$select=U_name.
//
// Também devolve os campos U_* de cada candidata que responder 200 sem U_name,
// para o Silvio ver o nome real do campo.
//
// NÃO grava nada: POST /Login, GETs e POST /Logout.
// JANELA: seg-sáb 08:00-20:00 BRT.
// REMOVER (repor stub vazio, sem routerAdd) depois de entregar.
routerAdd('GET', '/backend/v1/diag/u-name-onde', (e) => {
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
  const sl = (method, path, body, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const o = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 60 }
    if (body !== undefined && body !== null) o.body = JSON.stringify(body)
    const r = $http.send(o)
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
      timeout: 60,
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
      sl('POST', '/Logout', null, 30)
    } catch (_) {}
  }

  // Entidades onde um U_name costuma aparecer (campos de usuário customizados).
  const candidatas = [
    'Users',
    'BusinessPartners',
    'Items',
    'Orders',
    'Invoices',
    'PurchaseOrders',
    'PurchaseInvoices',
    'Employees',
    'SalesPersons',
    'UserDefaultGroups',
  ]

  const resultado = []
  for (let i = 0; i < candidatas.length; i++) {
    const ent = candidatas[i]
    const teste = sl('GET', '/' + ent + '?$top=1&$select=U_name', null, 45)
    const tem = teste.status === 200
    let errMsg = ''
    if (!tem) {
      try {
        errMsg = String(teste.json.error.message.value || '').slice(0, 120)
      } catch (_) {
        errMsg = 'HTTP ' + teste.status
      }
    }

    // Campos U_* da entidade (quando ela responde ao $top=1 completo).
    let camposU = []
    if (!tem) {
      const meta = sl('GET', '/' + ent + '?$top=1', null, 45)
      if (meta.status === 200 && meta.json && meta.json.value && meta.json.value[0]) {
        const ks = Object.keys(meta.json.value[0])
        for (let j = 0; j < ks.length; j++) {
          if (String(ks[j]).indexOf('U_') === 0) camposU.push(ks[j])
        }
        camposU.sort()
      } else if (meta.status !== 200) {
        camposU = ['(entidade inacessivel: HTTP ' + meta.status + ')']
      }
    }

    resultado.push({
      entidade: ent,
      tem_U_name: tem,
      http: teste.status,
      erro: errMsg || null,
      campos_U: camposU,
    })
  }

  logout()

  const achou = []
  for (let i = 0; i < resultado.length; i++) {
    if (resultado[i].tem_U_name) achou.push(resultado[i].entidade)
  }

  return e.json(200, {
    ok: true,
    onde_tem_U_name: achou,
    sondagem: resultado,
    leitura: 'somente GET (Login/Logout) — nenhuma escrita',
  })
})
