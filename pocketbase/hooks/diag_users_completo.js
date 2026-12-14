// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/users-completo
//
// Entrega os usuários da entidade `Users` com TODAS as colunas, em duas etapas
// para não estourar o gateway:
//   1ª chamada (padrão): só metadados — colunas e preenchimento.
//   2ª chamada (?pagina=N): uma página de 20 usuários já achatada.
//
// POR QUE DUAS ETAPAS: pedir /Users sem $select (todos os campos + objetos
// aninhados) já deu "context deadline exceeded" (502) numa única requisição,
// porque a entidade Users carrega UserPermission/Defaults de cada usuário.
// O $select enxuto responde em ~40 s para os 295.
//
// NÃO grava nada: POST /Login, GETs e POST /Logout.
// JANELA: seg-sáb 08:00-20:00 BRT.
// REMOVER (repor stub vazio, sem routerAdd) depois de entregar.
routerAdd('GET', '/backend/v1/diag/users-completo', (e) => {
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

  // Campos de Users que a Service Layer expõe como escalares, com os U_*
  // confirmados nesta base. Nomes exatos, na ordem em que fazem sentido.
  const CAMPOS =
    'UserCode,UserName,eMail,Locked,Superuser,Group,Department,Branch,' +
    'MobilePhoneNumber,FaxNumber,LanguageCode,InternalKey,' +
    'LastLoginDate,LastLoginTime,LastLogoutDate,LastLogoutTime,' +
    'LastPasswordChangeDate,LastPasswordChangeTime,LastPasswordChangedBy,' +
    'CashLimit,MaxCashAmtForIncmngPayts,MaxDiscountGeneral,MaxDiscountPurchase,MaxDiscountSales,' +
    'U_ClientId,U_ClientSecret,' +
    'U_RSD_ALTER_NSERIE_EMBARCA,U_RSD_ALTER_PN_CARACTERISTICA,U_RSD_ALTER_PV_AUTORIZADO,' +
    'U_RSD_ALTER_PV_COMISSAO,U_RSD_PN_ALTER_TRANSPO,U_RSD_PN_MUDANCA_GERAL,' +
    'U_akbauthalert,U_akbdflbranch,U_akbprftblty,U_akbreseller'

  let paginaPedida = -1
  try {
    const q = e.requestInfo().query || {}
    if (q.pagina !== undefined && q.pagina !== '') paginaPedida = parseInt(q.pagina, 10)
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

  try {
    // ── ETAPA 2: uma página pedida explicitamente ──────────────────────────
    if (paginaPedida >= 0) {
      const r = sl(
        'GET',
        '/Users?$top=20&$skip=' + paginaPedida * 20 + '&$orderby=UserCode&$select=' + CAMPOS,
        null,
        55,
      )
      logout()
      if (r.status !== 200) {
        return e.json(502, {
          ok: false,
          etapa: 'pagina ' + paginaPedida,
          http: r.status,
          detalhe: r.raw.slice(0, 300),
        })
      }
      const vals = (r.json && r.json.value) || []
      return e.json(200, {
        ok: true,
        pagina: paginaPedida,
        quantidade: vals.length,
        tem_mais: vals.length === 20,
        usuarios: vals,
      })
    }

    // ── ETAPA 1: metadados (colunas + preenchimento) ──────────────────────
    const colunas = CAMPOS.split(',')
    const preenchimento = {}
    let total = 0
    let erroHttp = 0
    let erroDetalhe = ''

    for (let c = 0; c < colunas.length; c++) preenchimento[colunas[c]] = 0

    for (let p = 0; p < 60; p++) {
      const r = sl(
        'GET',
        '/Users?$top=20&$skip=' + p * 20 + '&$orderby=UserCode&$select=' + CAMPOS,
        null,
        55,
      )
      if (r.status !== 200) {
        erroHttp = r.status
        erroDetalhe = r.raw.slice(0, 300)
        break
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        total++
        const u = vals[i]
        for (let c = 0; c < colunas.length; c++) {
          const col = colunas[c]
          if (u[col] !== undefined && u[col] !== null && String(u[col]).trim() !== '') {
            preenchimento[col]++
          }
        }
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
        coletados: total,
      })
    }

    // Tradução dos departamentos (ajuda a ler o CSV).
    let mapaDepto = {}
    try {
      const lg2 = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 45,
      })
      if (lg2.statusCode === 200 && lg2.json && lg2.json.SessionId) {
        sid = String(lg2.json.SessionId)
        for (let p = 0; p < 5; p++) {
          const r = sl('GET', '/Departments?$top=20&$skip=' + p * 20, null, 45)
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
        sl('POST', '/Logout', null, 20)
      }
    } catch (_) {}

    return e.json(200, {
      ok: true,
      total: total,
      qtd_colunas: colunas.length,
      colunas: colunas,
      preenchimento: preenchimento,
      departamentos: mapaDepto,
      paginas: Math.ceil(total / 20),
      como_pegar_paginas: 'GET /backend/v1/diag/users-completo?pagina=0,1,2,...',
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
