// GET /backend/v1/netsales/usage_probe — descobre o que e cada Usage.
// O relatorio oficial filtra: so "VENDA DE MERCADORIA" entra.
// No SAP a Usage vem como CODIGO numerico; preciso do texto correspondente.
routerAdd('GET', '/backend/v1/netsales/usage_probe', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  // Distribuicao de usage no staging + quantas notas
  const st = arrayOf(new DynamicModel({ u: '', n: '', merc: '' }))
  $app
    .db()
    .newQuery(
      "SELECT COALESCE(usage,'') AS u, COUNT(*) AS n, COALESCE(SUM(mercadoria),0) AS merc " +
        'FROM netsales_staging_cursor GROUP BY usage ORDER BY n DESC',
    )
    .all(st)
  const usos = []
  for (let i = 0; i < st.length; i++) {
    usos.push({
      usage: st[i].u,
      linhas: parseInt(st[i].n, 10) || 0,
      mercadoria: Math.round((parseFloat(st[i].merc) || 0) * 100) / 100,
    })
  }

  // Se pedir o catalogo, consulta o OData de Usage (sem validador de SQL)
  let catalogo = null
  if (String(e.requestInfo().query.catalogo || '') === '1') {
    const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
    try {
      const lg = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 40,
      })
      if (lg.statusCode === 200) {
        const sid = String(lg.json.SessionId)
        const r = $http.send({
          url: SAP_URL + '/ChartOfAccounts?$top=1',
          method: 'GET',
          headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
          timeout: 30,
        })
        // Uso do documento: entidade "NCMCodes"? Nao. O correto e
        // GET /InvoiceDocumentTypes ou a lista de Usage.
        const u2 = $http.send({
          url: SAP_URL + '/UsageTypes?$top=50',
          method: 'GET',
          headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
          timeout: 30,
        })
        let itens = []
        if (u2.statusCode === 200) {
          try {
            const j = JSON.parse(String(u2.raw || '{}'))
            itens = j.value || []
          } catch (_) {}
        }
        catalogo = { status: u2.statusCode, itens: itens }
        try {
          $http.send({
            url: SAP_URL + '/Logout',
            method: 'POST',
            headers: { Cookie: 'B1SESSION=' + sid },
            timeout: 15,
          })
        } catch (_) {}
      } else {
        catalogo = { erro: 'login ' + lg.statusCode }
      }
    } catch (err) {
      catalogo = { erro: String(err.message || err).slice(0, 120) }
    }
  }

  return e.json(200, { success: true, usos: usos, catalogo: catalogo })
})
