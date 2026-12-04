// DIAGNOSTICO: o OData /Invoices(DocEntry) traz os impostos por linha?
// Preciso do TaxTotal por DocumentLine para calcular o Valor Liquido.
// SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/netsales/imposto_probe', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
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
      timeout: 40,
    })
    if (lg.statusCode !== 200) return e.json(502, { etapa: 'login', s: lg.statusCode })
    sid = String(lg.json.SessionId)
  } catch (err) {
    return e.json(502, { etapa: 'login', e: String(err.message || err) })
  }

  const get = (path, to) => {
    try {
      const res = $http.send({
        url: SAP_URL + path,
        method: 'GET',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: to || 30,
      })
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  const out = {}

  // 1) Uma nota real de dezembro (DocEntry 96762 veio do cursor)
  const doc = parseInt(e.requestInfo().query.doc || '96762', 10)
  const r = get('/Invoices(' + doc + ')', 40)
  out.invoice_status = r.status
  if (r.status === 200) {
    try {
      const j = JSON.parse(r.raw)
      out.campos_documento = Object.keys(j).slice(0, 40)
      out.DocTotal = j.DocTotal
      out.DocNum = j.DocNum
      out.DocDate = j.DocDate
      out.TotalVatSum = j.VatSum
      out.DocumentLines = (j.DocumentLines || []).length
      if (j.DocumentLines && j.DocumentLines.length) {
        out.campos_linha = Object.keys(j.DocumentLines[0])
        out.linha_exemplo = j.DocumentLines[0]
      }
      // A pergunta que decide: TaxTotal == VatSum? E LineTaxJurisdictions traz
      // os outros impostos do INV4 (ICMS/IPI/etc)?
      const dl = j.DocumentLines || []
      const cmp = []
      for (let i2 = 0; i2 < dl.length && i2 < 4; i2++) {
        const li = dl[i2]
        let somaJ = 0
        const jt = li.LineTaxJurisdictions || []
        for (let k2 = 0; k2 < jt.length; k2++) {
          somaJ += parseFloat(jt[k2].TaxAmount) || 0
        }
        cmp.push({
          linha: li.LineNum,
          LineTotal: li.LineTotal,
          TaxTotal: li.TaxTotal,
          TotalInclTax: li.TotalInclTax,
          nJurisdicoes: jt.length,
          somaJurisdicoes: Math.round(somaJ * 100) / 100,
          jurisicoes: jt.slice(0, 5),
        })
      }
      out.comparativo_taxa = cmp
      out.linha_exemplo = null
    } catch (err) {
      out.parse_erro = String(err.message || err).slice(0, 120)
    }
  }

  // 2) A tabela INV4 via OData existe como entidade?
  const inv4 = get('/InvoiceTaxes?$top=1', 30)
  out.invoice_taxes = { status: inv4.status }
  if (inv4.status === 200) {
    try {
      const j = JSON.parse(inv4.raw)
      if (j.value && j.value.length) out.invoice_taxes_campos = Object.keys(j.value[0])
    } catch (_) {}
  }

  try {
    $http.send({
      url: SAP_URL + '/Logout',
      method: 'POST',
      headers: { Cookie: 'B1SESSION=' + sid },
      timeout: 15,
    })
  } catch (_) {}

  return e.json(200, { success: true, diagnostico: out })
})
