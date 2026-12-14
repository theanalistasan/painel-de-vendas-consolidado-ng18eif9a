// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/usuarios-grupo
//
// Traz, da entidade `Users` do SAP B1: UserCode, UserName, eMail, Locked,
// Group (código do grupo de usuário), Department (código do departamento) e
// Superuser. Também lê as entidades `UserGroups` e `Departments` para traduzir
// os códigos em nomes.
//
// NÃO grava nada: apenas POST /Login, GETs e POST /Logout.
// JANELA: respeita a regra do Silvio (seg-sáb 08:00-20:00 BRT).
//
// REMOVER (repor stub vazio, sem routerAdd) depois de entregar.
routerAdd('GET', '/backend/v1/diag/usuarios-grupo', (e) => {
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

  // Percorre uma entidade paginando por $skip (o $filter por chave dá 400 em Users).
  const paginar = (caminho, campo, limite) => {
    const out = []
    let erroHttp = 0
    let erroDetalhe = ''
    for (let p = 0; p < (limite || 100); p++) {
      const r = sl(
        'GET',
        caminho + (caminho.indexOf('?') >= 0 ? '&' : '?') + '$skip=' + p * 20,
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
      for (let i = 0; i < vals.length; i++) out.push(vals[i])
      if (vals.length < 20) break
    }
    return { itens: out, erroHttp: erroHttp, erroDetalhe: erroDetalhe }
  }

  try {
    // 1) USUÁRIOS com Group e Department
    const usRes = paginar(
      '/Users?$top=20&$orderby=UserCode&$select=UserCode,UserName,eMail,Locked,Group,Department,Superuser,Branch',
      'UserCode',
      60,
    )
    if (usRes.erroHttp) {
      logout()
      return e.json(502, {
        ok: false,
        etapa: 'GET /Users',
        http: usRes.erroHttp,
        detalhe: usRes.erroDetalhe,
        coletados: usRes.itens.length,
      })
    }

    // 2) NOMES DOS GRUPOS DE USUÁRIO (entidade UserGroups)
    const grRes = paginar('/UserGroups?$top=20&$orderby=Code', 'Code', 20)
    const mapaGrupo = {}
    for (let i = 0; i < grRes.itens.length; i++) {
      const g = grRes.itens[i]
      const cod = g.Code === null || g.Code === undefined ? '' : String(g.Code)
      mapaGrupo[cod] = String(g.Name || g.Description || '').trim()
    }

    // 3) NOMES DOS DEPARTAMENTOS (entidade Departments)
    const dpRes = paginar('/Departments?$top=20&$orderby=Code', 'Code', 20)
    const mapaDepto = {}
    for (let i = 0; i < dpRes.itens.length; i++) {
      const dep = dpRes.itens[i]
      const cod = dep.Code === null || dep.Code === undefined ? '' : String(dep.Code)
      mapaDepto[cod] = String(dep.Name || dep.Description || '').trim()
    }

    logout()

    // 4) Monta a resposta
    const usuarios = []
    const porGrupo = {}
    const porDepto = {}
    for (let i = 0; i < usRes.itens.length; i++) {
      const u = usRes.itens[i]
      const gCod = u.Group === null || u.Group === undefined ? '' : String(u.Group)
      const dCod = u.Department === null || u.Department === undefined ? '' : String(u.Department)
      const gNom = mapaGrupo[gCod] || ''
      const dNom = mapaDepto[dCod] || ''
      const item = {
        UserCode: String(u.UserCode || '').trim(),
        UserName: String(u.UserName || '').trim(),
        eMail: String(u.eMail || '').trim(),
        Locked: String(u.Locked || ''),
        Superuser: String(u.Superuser || ''),
        Branch: u.Branch === null || u.Branch === undefined ? '' : String(u.Branch),
        Group: gCod,
        GroupName: gNom,
        Department: dCod,
        DepartmentName: dNom,
      }
      usuarios.push(item)

      const chaveG = gCod + ' | ' + gNom
      porGrupo[chaveG] = (porGrupo[chaveG] || 0) + 1
      const chaveD = dCod + ' | ' + dNom
      porDepto[chaveD] = (porDepto[chaveD] || 0) + 1
    }

    usuarios.sort((a, c) => a.UserCode.localeCompare(c.UserCode))

    // 5) Os três alvos, isolados
    const alvos = ['hardtech.roland', 'digitec.roland', 'lombok.roland']
    const alvoDados = []
    for (let i = 0; i < alvos.length; i++) {
      for (let j = 0; j < usuarios.length; j++) {
        if (usuarios[j].UserCode.toLowerCase() === alvos[i]) alvoDados.push(usuarios[j])
      }
    }

    return e.json(200, {
      ok: true,
      total: usuarios.length,
      grupos_disponiveis: mapaGrupo,
      departamentos_disponiveis: mapaDepto,
      contagem_por_grupo: porGrupo,
      contagem_por_departamento: porDepto,
      alvos: alvoDados,
      usuarios: usuarios,
      erro_grupos: grRes.erroHttp ? grRes.erroHttp + ' ' + grRes.erroDetalhe : null,
      erro_departamentos: dpRes.erroHttp ? dpRes.erroHttp + ' ' + dpRes.erroDetalhe : null,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
