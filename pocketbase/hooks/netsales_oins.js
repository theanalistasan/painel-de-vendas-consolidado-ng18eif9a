// DIAGNOSTICO: CustomerEquipmentCards (OData) vs SerialNumberDetails.
// Confirma a tese da Trinity (04/12/2026) contra o ERP. SOMENTE LEITURA.
routerAdd('GET', '/backend/v1/netsales/oins', (e) => {
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    const role = String(e.auth.get('role') || '').toLowerCase()
    if (role === 'admin' || role === 'servico') autorizado = true
  }
  if (!autorizado) throw new ApiError(401, 'Autenticação obrigatória.')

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
    if (login.statusCode !== 200) return e.json(502, { etapa: 'login', status: login.statusCode })
    sid = String(login.json.SessionId)
  } catch (err) {
    return e.json(502, { etapa: 'login', error: String(err.message || err) })
  }

  const get = (path, timeout) => {
    try {
      const res = $http.send({
        url: SAP_URL + path,
        method: 'GET',
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: timeout || 60,
      })
      const st = Number(res.statusCode) || 0
      let vals = []
      let primeiro = null
      let campos = []
      try {
        const j = JSON.parse(String(res.raw || '{}'))
        vals = j.value || []
        if (vals.length) {
          primeiro = vals[0]
          campos = Object.keys(vals[0])
        }
      } catch (_) {}
      let msg = ''
      if (st >= 400) msg = String(res.raw || '').slice(0, 200)
      return { status: st, n: vals.length, campos: campos, primeiro: primeiro, msg: msg }
    } catch (err) {
      return { status: -1, msg: String(err.message || err).slice(0, 150) }
    }
  }

  const out = {}

  // 1) CustomerEquipmentCards com os campos que a Trinity indicou
  out.equipment_cards = get(
    '/CustomerEquipmentCards?$top=5&$select=EquipmentCardNum,ItemCode,ManufacturerSerialNum,' +
      'InternalSerialNum,CustomerCode,CustomerName,StatusOfSerialNumber,DeliveryDate',
  )

  // 2) Teto: pede 200 e ve quantos vem
  out.teto_200 = get('/CustomerEquipmentCards?$top=200&$select=EquipmentCardNum')

  // 3) SerialNumberDetails: tem campo de cliente?
  out.serial_details = get('/SerialNumberDetails?$top=5')

  // 4) Conferir 3 seriais citados por ela
  const alvos = ['KGQ0237', 'KHE0350', 'KGR0985']
  out.seriais = {}
  for (let i = 0; i < alvos.length; i++) {
    const r = get(
      "/CustomerEquipmentCards?$top=1&$filter=ManufacturerSerialNum eq '" +
        alvos[i] +
        "'" +
        '&$select=EquipmentCardNum,ItemCode,ManufacturerSerialNum,CustomerCode,CustomerName,DeliveryDate',
    )
    out.seriais[alvos[i]] =
      r.status === 200 && r.primeiro ? r.primeiro : { status: r.status, msg: r.msg }
  }

  // 5) Quantos tem DeliveryDate preenchido (amostra de 20)
  const amostra = get(
    '/CustomerEquipmentCards?$top=20&$select=EquipmentCardNum,DeliveryDate,InvoiceNumber',
  )
  let comDelivery = 0
  let comInvoice = 0
  if (amostra.status === 200 && amostra.n) {
    // relê a lista completa para contar
    const full = get(
      '/CustomerEquipmentCards?$top=20&$select=EquipmentCardNum,DeliveryDate,InvoiceNumber',
    )
    if (full.status === 200 && full.n) {
      try {
        const res = $http.send({
          url:
            SAP_URL +
            '/CustomerEquipmentCards?$top=20&$select=EquipmentCardNum,DeliveryDate,InvoiceNumber',
          method: 'GET',
          headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
          timeout: 60,
        })
        const j = JSON.parse(String(res.raw || '{}'))
        const vals = j.value || []
        for (let i = 0; i < vals.length; i++) {
          if (vals[i].DeliveryDate) comDelivery++
          if (vals[i].InvoiceNumber) comInvoice++
        }
        out.amostra_n = vals.length
      } catch (_) {}
    }
  }
  out.preenchimento_amostra = {
    n: out.amostra_n || 0,
    com_delivery: comDelivery,
    com_invoice: comInvoice,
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
    equipment_cards: {
      status: out.equipment_cards.status,
      campos: out.equipment_cards.campos,
      primeiro: out.equipment_cards.primeiro,
      msg: out.equipment_cards.msg,
    },
    teto_pedindo_200: { status: out.teto_200.status, vieram: out.teto_200.n },
    serial_details_campos: out.serial_details.campos,
    serial_details_tem_cliente:
      out.serial_details.campos.indexOf('CustomerCode') >= 0 ||
      out.serial_details.campos.indexOf('CustomerName') >= 0,
    seriais: out.seriais,
    preenchimento_amostra: out.preenchimento_amostra,
  })
})
