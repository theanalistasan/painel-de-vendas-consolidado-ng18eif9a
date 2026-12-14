// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/usuarios-uname
//
// Traz da entidade `Users` do SAP B1: UserCode, UserName, U_name (campo de
// usuário customizado), eMail, Locked, Group, Department + nome do depto.
//
// Primeiro confirma se `U_name` existe na entidade (tentando o $select); se o
// SAP recusar, devolve o erro e a lista completa de campos U_* disponíveis,
// para o Silvio saber o nome real do campo.
//
// NÃO grava nada: POST /Login, GETs e POST /Logout.
// JANELA: seg-sáb 08:00-20:00 BRT.
//
// REMOVER (repor stub vazio, sem routerAdd) depois de entregar.
routerAdd('GET', '/backend/v1/diag/usuarios-uname', (e) => {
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

  try {
    // 1) SONDAGEM: U_name existe? Pede 1 registro só com ele.
    const teste = sl('GET', '/Users?$top=1&$select=UserCode,U_name', null, 60)
    const unameExiste = teste.status === 200
    let detalheTeste = ''
    if (!unameExiste) detalheTeste = 'HTTP ' + teste.status + ' ' + teste.raw.slice(0, 400)

    // 2) Lista de campos U_* reais da entidade (para o caso de o nome ser outro).
    let camposU = []
    try {
      const meta = sl('GET', '/Users?$top=1', null, 60)
      if (meta.status === 200 && meta.json && meta.json.value && meta.json.value[0]) {
        const ks = Object.keys(meta.json.value[0])
        for (let i = 0; i < ks.length; i++) {
          if (String(ks[i]).indexOf('U_') === 0) camposU.push(ks[i])
        }
        camposU.sort()
      }
    } catch (_) {}

    // 3) Departamentos (para traduzir o código).
    const mapaDepto = {}
    for (let p = 0; p < 20; p++) {
      const r = sl('GET', '/Departments?$top=20&$skip=' + p * 20, null, 60)
      if (r.status !== 200) break
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        const dep = vals[i]
        const cod = dep.Code === null || dep.Code === undefined ? '' : String(dep.Code)
        mapaDepto[cod] = String(dep.Name || dep.Description || '').trim()
      }
      if (vals.length < 20) break
    }

    // 4) Usuários. Se U_name existe entra no select; senão pede sem ele.
    const camposBase = 'UserCode,UserName,eMail,Locked,Group,Department,Superuser'
    const sel = unameExiste ? camposBase + ',U_name' : camposBase
    const usuarios = []
    let erroHttp = 0
    let erroDetalhe = ''
    for (let p = 0; p < 60; p++) {
      const r = sl(
        'GET',
        '/Users?$top=20&$skip=' + p * 20 + '&$orderby=UserCode&$select=' + sel,
        null,
        60,
      )
      if (r.status !== 200) {
        erroHttp = r.status
        erroDetalhe = r.raw.slice(0, 300)
        break
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        const u = vals[i]
        const gCod = u.Group === null || u.Group === undefined ? '' : String(u.Group)
        const dCod = u.Department === null || u.Department === undefined ? '' : String(u.Department)
        usuarios.push({
          UserCode: String(u.UserCode || '').trim(),
          UserName: String(u.UserName || '').trim(),
          U_name:
            unameExiste && u.U_name !== null && u.U_name !== undefined
              ? String(u.U_name).trim()
              : '',
          eMail: String(u.eMail || '').trim(),
          Locked: String(u.Locked || ''),
          Superuser: String(u.Superuser || ''),
          Group: gCod,
          Department: dCod,
          DepartmentName: mapaDepto[dCod] || '',
        })
      }
      if (vals.length < 20) break
    }

    logout()

    if (erroHttp) {
      return e.json(502, {
        ok: false,
        etapa: 'GET /Users',
        http: erroHttp,
        detalhe: erroDetalhe,
        coletados: usuarios.length,
      })
    }

    usuarios.sort((a, c) => a.UserCode.localeCompare(c.UserCode))

    // 5) Quantos U_name vieram preenchidos (prova de que o campo tem dado).
    let comUname = 0
    for (let i = 0; i < usuarios.length; i++) {
      if (usuarios[i].U_name) comUname++
    }

    const alvos = ['hardtech.roland', 'digitec.roland', 'lombok.roland']
    const alvoDados = []
    for (let i = 0; i < alvos.length; i++) {
      for (let j = 0; j < usuarios.length; j++) {
        if (usuarios[j].UserCode.toLowerCase() === alvos[i]) alvoDados.push(usuarios[j])
      }
    }

    return e.json(200, {
      ok: true,
      uname_existe: unameExiste,
      detalhe_teste: detalheTeste || null,
      campos_U_disponiveis: camposU,
      total: usuarios.length,
      com_uname_preenchido: comUname,
      departamentos: mapaDepto,
      alvos: alvoDados,
      usuarios: usuarios,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
