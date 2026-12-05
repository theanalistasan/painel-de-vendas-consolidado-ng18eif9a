// GET /backend/v1/netsales/taxnames — descobre os NOMES dos staType.
//
// Já sei que OSTT dá 702 e /TaxTypes dá 400. Vou tentar as entidades OData
// que expõem os tipos de imposto e o dicionário de códigos fiscais.
//
// Somente leitura.
routerAdd('GET', '/backend/v1/netsales/taxnames', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    if (k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  const SAP_URL = String($secrets.get('SAP_B1_URL') || '').replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || ''
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  let sid = ''
  try {
    const lg = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (lg.statusCode !== 200) return e.json(502, { etapa: 'login', s: lg.statusCode })
    sid = String(lg.json.SessionId)
  } catch (err) {
    return e.json(502, { etapa: 'login', e: String(err.message || err) })
  }

  const hdr = { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid }
  const g = (path, to) => {
    try {
      const r = $http.send({ url: SAP_URL + path, method: 'GET', headers: hdr, timeout: to || 40 })
      return { status: Number(r.statusCode) || 0, raw: String(r.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  // Entidades que podem carregar a taxonomia fiscal:
  const tentativas = [
    '/TaxTypes?$top=50',
    '/TaxInvoiceTypes?$top=50',
    '/InvoiceTaxTypes?$top=50',
    '/TaxDefinition?$top=50',
    '/TaxGroups?$top=50',
    '/VatGroups?$top=50',
    '/TaxJurisdictions?$top=20',
    '/InvoiceDocumentTypes?$top=50',
  ]

  const res = {}
  for (let i = 0; i < tentativas.length; i++) {
    const t = tentativas[i]
    const r = g(t, 30)
    const nome = t.split('?')[0].replace('/', '')
    const item = { status: r.status }
    if (r.status === 200) {
      try {
        const j = JSON.parse(r.raw)
        const vals = j.value || []
        item.itens = vals.length
        if (vals.length) {
          item.campos = Object.keys(vals[0]).slice(0, 15)
          item.amostra = vals.slice(0, 6)
        }
      } catch (_) {}
    } else {
      try {
        const j = JSON.parse(r.raw)
        item.erro = j.error && j.error.message ? j.error.message.value : ''
      } catch (_) {
        item.erro = r.raw.slice(0, 100)
      }
    }
    res[nome] = item
  }

  // Uma fatura real: o DocumentLine traz TaxLiable/TaxCode; e a linha tem
  // LineTaxJurisdictions com uma lista de impostos por jurisdição.
  const q = e.requestInfo().query || {}
  const doc = parseInt(q.doc || '96723', 10)
  const inv = g('/Invoices(' + doc + ')?$select=DocEntry,DocNum', 40)
  const detalhe = { status: inv.status }
  if (inv.status === 200) {
    // segunda chamada: campos fiscais da linha
    const full = g('/Invoices(' + doc + ')', 60)
    if (full.status === 200) {
      try {
        const j = JSON.parse(full.raw)
        const dl = (j.DocumentLines || [])[0] || {}
        detalhe.campos_fiscais_linha = {
          TaxCode: dl.TaxCode,
          TaxType: dl.TaxType,
          TaxLiable: dl.TaxLiable,
          TaxTotal: dl.TaxTotal,
          VatGroup: dl.VatGroup,
        }
        const jt = dl.LineTaxJurisdictions || []
        detalhe.jurisdicoes = jt.slice(0, 10)
        detalhe.n_jurisdicoes = jt.length
        // WithholdingTaxLines traz os tipos retidos
        detalhe.withholding = (dl.WithholdingTaxLines || []).slice(0, 5)
      } catch (_) {}
    }
  }
  res.detalhe_fatura = detalhe

  try {
    $http.send({ url: SAP_URL + '/Logout', method: 'POST', headers: hdr, timeout: 15 })
  } catch (_) {}

  return e.json(200, { success: true, tentativas: res })
})
