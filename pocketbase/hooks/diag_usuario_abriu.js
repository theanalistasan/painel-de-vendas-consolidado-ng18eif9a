// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/usuario-abriu
//
// Duas perguntas, uma resposta:
//  1) Quais campos de "quem criou/alterou" existem de fato em /Orders
//     (testados um a um, porque um nome inválido derruba a consulta inteira).
//  2) Quem são os UserSign dos pedidos ABERTOS e a qual departamento cada um
//     pertence — é isso que decide o grupo ATA / REVENDA.
//
// Contexto: `UserSign` é quem criou o documento; `SalesPersonCode` é o vendedor.
// O Silvio confirmou que o pedido 36263 foi aberto pela Monica, o que bate com
// UserSign (a coleta grava usuario_emitente a partir de UserSign).
//
// NÃO grava nada: POST /Login, GETs e POST /Logout.
// JANELA: seg-sáb 08:00-20:00 BRT.
// REMOVER (repor stub vazio, sem routerAdd) depois do diagnóstico.
routerAdd('GET', '/backend/v1/diag/usuario-abriu', (e) => {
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

  let etapaPedida = ''
  try {
    const q = e.requestInfo().query || {}
    etapaPedida = String(q.etapa || '')
  } catch (_) {}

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
    const o = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 55 }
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

  // ── ETAPA A: quais campos candidatos existem em /Orders ─────────────────
  if (etapaPedida === 'campos') {
    const candidatos = [
      'UserSign',
      'UserSign2',
      'SalesPersonCode',
      'OwnerCode',
      'CreationDate',
      'CreationTime',
      'UpdateDate',
      'UpdateTime',
      'DataOwnershipfield',
      'DocumentsOwner',
      'AttachmentEntry',
      'Confirmed',
      'DocumentStatus',
      'Printed',
      'DocTime',
      'U_Usuario',
      'U_UserCode',
      'U_Abriu',
      'U_Solicitante',
    ]
    const resultado = []
    for (let i = 0; i < candidatos.length; i++) {
      const c = candidatos[i]
      const r = sl('GET', '/Orders?$top=1&$select=DocEntry,' + c, null, 45)
      resultado.push({
        campo: c,
        existe: r.status === 200,
        http: r.status,
        valor:
          r.status === 200 && r.json && r.json.value && r.json.value[0] ? r.json.value[0][c] : null,
        erro:
          r.status === 200
            ? ''
            : String(r.raw || '')
                .replace(/\s+/g, ' ')
                .slice(0, 140),
      })
    }
    logout()
    return e.json(200, { ok: true, etapa: 'campos', resultado: resultado })
  }

  // ── ETAPA B: pedidos abertos, quem abriu (UserSign) e vendedor ──────────
  try {
    const pedidos = []
    let paginas = 0
    for (let p = 0; p < 60; p++) {
      paginas = p + 1
      const r = sl(
        'GET',
        '/Orders?$top=20&$skip=' +
          p * 20 +
          '&$orderby=DocEntry asc&$select=DocEntry,DocNum,DocDate,UserSign,SalesPersonCode,CardCode,CardName,DocumentStatus,DocTotal',
        null,
        55,
      )
      if (r.status !== 200) {
        logout()
        return e.json(502, {
          ok: false,
          etapa: 'Orders abertos',
          http: r.status,
          detalhe: r.raw.slice(0, 300),
          coletados: pedidos.length,
        })
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) pedidos.push(vals[i])
      if (vals.length < 20) break
    }

    // Resolve UserSign e SalesPersonCode -> UserCode/UserName/Department
    const chaves = {}
    for (let i = 0; i < pedidos.length; i++) {
      if (pedidos[i].UserSign !== null && pedidos[i].UserSign !== undefined)
        chaves[String(pedidos[i].UserSign)] = 1
    }
    const lista = Object.keys(chaves)
    const usuarios = {}
    for (let start = 0; start < lista.length; start += 15) {
      const lote = lista.slice(start, start + 15)
      const filtro = lote.map((u) => 'InternalKey eq ' + u).join(' or ')
      const rb = sl(
        'GET',
        '/Users?$select=InternalKey,UserCode,UserName,Department&$filter=' + filtro,
        null,
        45,
      )
      const vv = (rb.json && rb.json.value) || []
      for (let i = 0; i < vv.length; i++) {
        usuarios[String(vv[i].InternalKey)] = {
          codigo: String(vv[i].UserCode || ''),
          nome: String(vv[i].UserName || ''),
          depto: vv[i].Department,
        }
      }
    }

    // Departamentos com nome
    const deptos = {}
    for (let p = 0; p < 5; p++) {
      const rd = sl('GET', '/Departments?$top=20&$skip=' + p * 20, null, 45)
      if (rd.status !== 200) break
      const vv = (rd.json && rd.json.value) || []
      if (!vv.length) break
      for (let i = 0; i < vv.length; i++) {
        const cod = vv[i].Code === null || vv[i].Code === undefined ? '' : String(vv[i].Code)
        deptos[cod] = String(vv[i].Name || '').trim()
      }
      if (vv.length < 20) break
    }

    logout()
    return e.json(200, {
      ok: true,
      etapa: 'abertos',
      paginas: paginas,
      total_pedidos: pedidos.length,
      usuarios: usuarios,
      departamentos: deptos,
      pedidos: pedidos,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
