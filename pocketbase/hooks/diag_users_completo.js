// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/users-completo
//
// Devolve TODOS os usuários da entidade `Users` com TODOS os campos,
// achatando os objetos aninhados (Defaults, UserPermission, ...) em colunas
// com nome composto. Serve para entregar o dicionário de colunas e um CSV
// completo.
//
// Cuidados aprendidos nesta base:
//  - $filter e lookup direto por UserCode devolvem 400 -> só varredura com $skip
//  - 20 registros por página
//  - não consultar BusinessPartners aqui: estoura o gateway (504)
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
    const o = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 45 }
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

  // Achata um registro: objetos viram colunas "Pai.Filho"; arrays viram
  // "Pai[0].Campo" até o 3º item (o resto é contado em "Pai.__qtd").
  const achatar = (obj, prefixo, saida, nivel) => {
    const nv = nivel || 0
    if (nv > 3) return
    const chaves = Object.keys(obj)
    for (let i = 0; i < chaves.length; i++) {
      const k = chaves[i]
      const v = obj[k]
      const nome = prefixo ? prefixo + '.' + k : k
      const t = typeof v
      if (v === null || v === undefined) {
        if (!(nome in saida)) saida[nome] = ''
      } else if (t === 'string' || t === 'number' || t === 'boolean') {
        saida[nome] = v
      } else if (Object.prototype.toString.call(v) === '[object Array]') {
        saida[nome + '.__qtd'] = v.length
        const lim = v.length > 3 ? 3 : v.length
        for (let j = 0; j < lim; j++) {
          const it = v[j]
          if (it && typeof it === 'object') achatar(it, nome + '[' + j + ']', saida, nv + 1)
          else saida[nome + '[' + j + ']'] = it
        }
      } else if (t === 'object') {
        achatar(v, nome, saida, nv + 1)
      }
    }
  }

  try {
    const registros = []
    const todasColunas = {}
    let paginas = 0
    let erroHttp = 0
    let erroDetalhe = ''

    for (let p = 0; p < 60; p++) {
      paginas = p + 1
      const r = sl('GET', '/Users?$top=20&$skip=' + p * 20 + '&$orderby=UserCode', null, 45)
      if (r.status !== 200) {
        erroHttp = r.status
        erroDetalhe = r.raw.slice(0, 300)
        break
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        const plano = {}
        achatar(vals[i], '', plano, 0)
        registros.push(plano)
        const ks = Object.keys(plano)
        for (let j = 0; j < ks.length; j++) todasColunas[ks[j]] = true
      }
      if (vals.length < 20) break
    }

    logout()

    if (erroHttp) {
      return e.json(502, {
        ok: false,
        etapa: 'GET /Users pagina ' + paginas,
        http: erroHttp,
        detalhe: erroDetalhe,
        coletados: registros.length,
      })
    }

    const colunas = Object.keys(todasColunas).sort()

    // Estatística de preenchimento por coluna (quantos registros têm valor).
    const preenchimento = {}
    for (let i = 0; i < colunas.length; i++) preenchimento[colunas[i]] = 0
    for (let i = 0; i < registros.length; i++) {
      const r = registros[i]
      for (let j = 0; j < colunas.length; j++) {
        const c = colunas[j]
        if (r[c] !== undefined && r[c] !== null && String(r[c]).trim() !== '') {
          preenchimento[c]++
        }
      }
    }

    return e.json(200, {
      ok: true,
      total: registros.length,
      paginas: paginas,
      qtd_colunas: colunas.length,
      colunas: colunas,
      preenchimento: preenchimento,
      usuarios: registros,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
