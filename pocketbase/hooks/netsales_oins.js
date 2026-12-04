// DIAGNOSTICO da OINS (Numeracao de Serie / Serial Numbers do SAP B1).
// Temporario. Responde: (a) a OINS existe e e acessivel no Service Layer?
// (b) SELECT * passa no validador? (c) as colunas sao as esperadas?
// (d) da para paginar e quantos registros tem?
//
// SOMENTE LEITURA. Nao grava nada no painel nem no ERP.
routerAdd('GET', '/backend/v1/netsales/oins', (e) => {
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    const role = String(e.auth.get('role') || '').toLowerCase()
    if (role === 'admin' || role === 'servico') autorizado = true
  }
  if (!autorizado) {
    throw new ApiError(401, 'Autenticação obrigatória.')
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
      return e.json(502, { success: false, etapa: 'login', status: login.statusCode })
    }
    sid = String(login.json.SessionId)
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', error: String(err.message || err) })
  }

  const sl = (method, path, body, timeout) => {
    try {
      const opts = {
        url: SAP_URL + path,
        method: method,
        headers: { 'Content-Type': 'application/json', Cookie: 'B1SESSION=' + sid },
        timeout: timeout || 60,
      }
      if (body !== undefined && body !== null) opts.body = JSON.stringify(body)
      const res = $http.send(opts)
      const st = Number(res.statusCode) || 0
      let msg = ''
      try {
        const j = res.json
        if (j && j.error && j.error.message && j.error.message.value) {
          msg = String(j.error.message.value)
        }
      } catch (_) {}
      if (!msg) msg = String(res.raw || '').slice(0, 200)
      return { status: st, msg: msg.slice(0, 300), raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, msg: 'EXCECAO ' + String(err.message || err).slice(0, 180), raw: '' }
    }
  }

  const out = {}

  // (a) A entidade REST existe? Isso NAO passa pelo validador de SQL.
  const ent = sl('GET', '/SerialNumberDetails?$top=1', null, 60)
  out.serial_number_details = { status: ent.status, msg: ent.status >= 400 ? ent.msg : 'OK' }

  // (b) SELECT * — o validador rejeita; confirmando com evidencia
  const stamp = String(Date.now()).slice(-9)
  const codStar = 'OINST' + stamp
  const cStar = sl(
    'POST',
    '/SQLQueries',
    {
      SqlCode: codStar,
      SqlName: 'OINS star',
      SqlText: 'SELECT * FROM OINS T0',
    },
    60,
  )
  out.select_star = {
    status: cStar.status,
    veredito:
      cStar.status === 201 || cStar.status === 200 || cStar.status === 204 ? 'PASSOU' : 'RECUSADO',
    msg: cStar.msg,
  }
  if (cStar.status === 201 || cStar.status === 200 || cStar.status === 204) {
    sl('DELETE', "/SQLQueries('" + codStar + "')", null, 25)
  }

  // (c) Versao com colunas nomeadas (a que serve). Primeiro descobre as colunas
  //     pela entidade REST, que nao tem validador de SQL.
  const sample = sl('GET', '/SerialNumberDetails?$top=1', null, 60)
  let campos = []
  try {
    const j = JSON.parse(sample.raw || '{}')
    if (j.value && j.value.length) campos = Object.keys(j.value[0])
  } catch (_) {}
  out.campos_disponiveis = campos

  // (d) SQL com colunas nomeadas, keyset por ItemCode+SerialNumber
  const codNome = 'OINSN' + stamp
  const sqlNome =
    'SELECT TOP 19 T0."ItemCode" AS "item", T0."SerialNumber" AS "serial", ' +
    'T0."MfrSerialNo" AS "serial_fabricante", T0."InternalSerialNumber" AS "serial_interno", ' +
    'T0."Status" AS "status" ' +
    'FROM "OINS" T0 ' +
    'WHERE T0."ItemCode" > :pi ' +
    'ORDER BY T0."ItemCode"'
  const cNome = sl(
    'POST',
    '/SQLQueries',
    {
      SqlCode: codNome,
      SqlName: 'OINS nomeado',
      SqlText: sqlNome,
    },
    60,
  )
  out.select_nomeado = {
    status: cNome.status,
    veredito:
      cNome.status === 201 || cNome.status === 200 || cNome.status === 204 ? 'PASSOU' : 'RECUSADO',
    msg: cNome.msg,
    sql: sqlNome,
  }

  if (cNome.status === 201 || cNome.status === 200 || cNome.status === 204) {
    const lst = sl(
      'POST',
      "/SQLQueries('" + codNome + "')/List",
      {
        ParamList: "pi=''",
      },
      90,
    )
    out.execucao = { status: lst.status, msg: lst.status >= 400 ? lst.msg : 'OK' }
    try {
      const j = JSON.parse(lst.raw || '{}')
      const vals = j.value || []
      out.linhas = vals.length
      out.amostra = vals.slice(0, 3)
    } catch (_) {
      out.linhas = 0
    }
    sl('DELETE', "/SQLQueries('" + codNome + "')", null, 25)
  }

  // (e) total de registros, se der
  const codCnt = 'OINSC' + stamp
  const cCnt = sl(
    'POST',
    '/SQLQueries',
    {
      SqlCode: codCnt,
      SqlName: 'OINS count',
      SqlText: 'SELECT COUNT(*) AS "qtd" FROM "OINS"',
    },
    60,
  )
  if (cCnt.status === 201 || cCnt.status === 200 || cCnt.status === 204) {
    const lst = sl('POST', "/SQLQueries('" + codCnt + "')/List", { ParamList: '' }, 90)
    try {
      const j = JSON.parse(lst.raw || '{}')
      out.total_oins = j.value && j.value.length ? j.value[0].qtd : null
    } catch (_) {
      out.total_oins = null
    }
    sl('DELETE', "/SQLQueries('" + codCnt + "')", null, 25)
  } else {
    out.count = { status: cCnt.status, msg: cCnt.msg }
  }

  try {
    sl('POST', '/Logout', null, 20)
  } catch (_) {}

  return e.json(200, { success: true, somente_leitura: true, diagnostico: out })
})
