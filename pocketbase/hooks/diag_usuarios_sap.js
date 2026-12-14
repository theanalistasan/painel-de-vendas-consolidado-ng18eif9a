// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/usuarios-sap
//
// Lista os usuários do SAP B1 (entidade `Users` da Service Layer) com
// UserCode, UserName, e-mail e status. NÃO grava nada, NÃO cria nem altera
// consulta salva: faz POST /Login, GETs e POST /Logout.
//
// Autorização: superuser, role=admin ou a chave X-Sap-Sync-Key.
// JANELA: respeita a regra do Silvio (seg-sáb 08:00-20:00 BRT).
//
// REMOVER (repor stub vazio, sem routerAdd) depois de entregar a lista.
routerAdd('GET', '/backend/v1/diag/usuarios-sap', (e) => {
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

  // Janela SAP: seg-sáb 08:00-20:00 BRT.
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

  const getCount = (v) => (Array.isArray(v) ? v.length : 0)

  try {
    // PLAYWRIGHT: descobre os campos reais da entidade Users com 1 registro.
    const amostra = sl('GET', '/Users?$top=1', null, 60)
    if (amostra.status !== 200) {
      logout()
      return e.json(502, {
        ok: false,
        etapa: 'GET /Users',
        http: amostra.status,
        detalhe: amostra.raw.slice(0, 600),
      })
    }
    const campos =
      amostra.json && amostra.json.value && amostra.json.value[0]
        ? Object.keys(amostra.json.value[0])
        : []
    const totalAmostra = amostra.json ? amostra.json['odata.count'] : null

    // Paginação por keyset em UserCode, 20 por página (limite do Service Layer).
    const usuarios = []
    let ultimo = ''
    let paginas = 0
    for (let p = 1; p <= 200; p++) {
      paginas = p
      const filtro = ultimo
        ? "&$filter=UserCode gt '" + String(ultimo).replace(/'/g, "''") + "'"
        : ''
      const r = sl(
        'GET',
        '/Users?$top=20&$orderby=UserCode' + filtro + '&$select=UserCode,UserName,eMail,Locked',
        null,
        60,
      )
      if (r.status !== 200) {
        logout()
        return e.json(502, {
          ok: false,
          etapa: 'pagina ' + p,
          http: r.status,
          detalhe: r.raw.slice(0, 400),
          coletados_ate_agora: usuarios.length,
        })
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        const u = vals[i]
        usuarios.push({
          UserCode: String(u.UserCode || '').trim(),
          UserName: String(u.UserName || '').trim(),
          eMail: String(u.eMail || '').trim(),
          Locked: String(u.Locked || ''),
        })
      }
      ultimo = String(vals[vals.length - 1].UserCode || '')
      if (vals.length < 20) break
    }

    logout()

    usuarios.sort((a, c) => a.UserCode.localeCompare(c.UserCode))
    return e.json(200, {
      ok: true,
      total: usuarios.length,
      paginas: paginas,
      campos_da_entidade: campos,
      usuarios: usuarios,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
