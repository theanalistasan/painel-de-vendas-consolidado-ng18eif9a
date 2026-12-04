// GET /backend/v1/netsales/nsv2 — le a consulta oficial NSV2 do Gerenciador de
// Consultas do ERP e devolve o SqlText dela.
//
// POR QUE: eu estava RECONSTRUINDO o SQL de memoria e o validador do Service
// Layer rejeitava (701). A NSV2 ja existe, ja passa no validador e ja roda no
// ERP. O certo e partir dela.
//
// A chave que faltava (registrada na memoria): /SQLQueries lista APENAS o que
// foi criado via API. As consultas do Query Manager ficam em **/UserQueries**
// (20 por pagina, SQL no campo Query).
//
// SOMENTE LEITURA. Nao executa, nao grava, nao altera nada no SAP.
routerAdd('GET', '/backend/v1/netsales/nsv2', (e) => {
  if (!e.auth) {
    throw new ApiError(401, 'Autenticação obrigatória.')
  }
  const role = String(e.auth.get('role') || '')
  if (role !== 'admin' && role !== 'servico') {
    throw new ApiError(403, 'Somente administradores.')
  }

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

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
      return e.json(502, { etapa: 'login', status: login.statusCode })
    }
    sid = String(login.json.SessionId)
  } catch (err) {
    return e.json(502, { etapa: 'login', error: String(err.message || err) })
  }

  const get = (path) => {
    try {
      const res = $http.send({
        url: SAP_URL + path,
        method: 'GET',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: 90,
      })
      let j = null
      try {
        j = res.json
      } catch (_) {}
      return { status: res.statusCode, json: j, raw: String(res.raw || '').slice(0, 300) }
    } catch (err) {
      return { status: -1, json: null, raw: String(err.message || err) }
    }
  }

  const qs = String(e.requestInfo().query.q || '').toUpperCase()

  // Pagina /UserQueries (20 por pagina) e procura a consulta pedida
  const achados = []
  const erros = []
  for (let skip = 0; skip < 120; skip += 20) {
    const r = get('/UserQueries?$skip=' + skip)
    if (r.status !== 200) {
      erros.push('skip ' + skip + ': HTTP ' + r.status + ' ' + r.raw.slice(0, 120))
      break
    }
    const vals = (r.json && r.json.value) || []
    if (!vals.length) break
    for (let i = 0; i < vals.length; i++) {
      const it = vals[i]
      const codigo = String(it.QueryCode || '')
      if (!qs || codigo.toUpperCase().indexOf(qs) >= 0) {
        achados.push({
          QueryCode: codigo,
          QueryName: String(it.QueryName || ''),
          chars: String(it.Query || '').length,
          SqlText: String(it.Query || ''),
        })
      }
    }
  }

  try {
    $http.send({
      url: SAP_URL + '/Logout',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
      timeout: 20,
    })
  } catch (_) {}

  return e.json(200, {
    success: true,
    somente_leitura: true,
    filtro: qs || '(todos)',
    encontrados: achados.length,
    erros: erros,
    consultas: achados,
  })
})
