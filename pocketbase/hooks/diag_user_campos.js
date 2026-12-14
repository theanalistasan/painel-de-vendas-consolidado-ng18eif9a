// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/user-campos?codigos=a,b
//
// Testa TRÊS formas de buscar um usuário pelo UserCode na Service Layer e
// devolve qual delas funciona, com os campos completos (inclusive U_*) de quem
// responder. Serve para o SELECT do Silvio, que usa OUSR.U_NAME (no SQL) —
// na Service Layer esse campo é `UserName`, não um U_* customizado.
//
// NÃO grava nada: POST /Login, GETs e POST /Logout.
// JANELA: seg-sáb 08:00-20:00 BRT.
// REMOVER (repor stub vazio, sem routerAdd) depois de entregar.
routerAdd('GET', '/backend/v1/diag/user-campos', (e) => {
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

  let alvos = ['hardtech.roland', 'digitec.roland', 'lombok.roland']
  try {
    const q = e.requestInfo().query || {}
    if (q.codigos) {
      const lista = String(q.codigos)
        .split(',')
        .map(function (s) {
          return String(s).trim().toLowerCase()
        })
        .filter(function (s) {
          return !!s
        })
      if (lista.length) alvos = lista
    }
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

  // Limpa o registro: só escalares (strings/numbers/bools), sem objetos aninhados.
  const achatar = (u) => {
    const out = {}
    const chaves = Object.keys(u)
    for (let j = 0; j < chaves.length; j++) {
      const k = chaves[j]
      const v = u[k]
      const t = typeof v
      if (v === null) out[k] = null
      else if (t === 'string' || t === 'number' || t === 'boolean') out[k] = v
    }
    return out
  }

  try {
    const alvo = alvos[0]
    const esc = String(alvo).replace(/'/g, "''")
    const tentativas = []
    const achados = []

    // A) $filter=UserCode eq '...'
    const a = sl('GET', '/Users?$top=1&$filter=UserCode eq ' + "'" + esc + "'", null, 45)
    tentativas.push({
      forma: "A) $filter=UserCode eq '<code>'",
      http: a.status,
      erro: a.status === 200 ? null : String(a.raw).slice(0, 160),
      achou: a.status === 200 ? ((a.json && a.json.value) || []).length : 0,
    })
    if (a.status === 200 && a.json && a.json.value && a.json.value[0]) {
      achados.push(achatar(a.json.value[0]))
    }

    // B) /Users('<code>') com quotes duplas internas
    if (!achados.length) {
      const bb = sl('GET', '/Users(' + encodeURIComponent(alvo) + ')', null, 45)
      tentativas.push({
        forma: "B) /Users('<code>')",
        http: bb.status,
        erro: bb.status === 200 ? null : String(bb.raw).slice(0, 160),
        achou: bb.status === 200 && bb.json && bb.json.UserCode ? 1 : 0,
      })
      if (bb.status === 200 && bb.json && bb.json.UserCode) achados.push(achatar(bb.json))
    }

    // C) Fallback: varrer com $select mínimo e parar quando achar os alvos.
    if (!achados.length) {
      const faltam = {}
      for (let i = 0; i < alvos.length; i++) faltam[alvos[i]] = true
      let restantes = alvos.length
      let paginas = 0
      for (let p = 0; p < 20 && restantes > 0; p++) {
        paginas = p + 1
        const r = sl(
          'GET',
          '/Users?$top=20&$skip=' +
            p * 20 +
            '&$orderby=UserCode&$select=UserCode,UserName,eMail,Locked,Group,Department,Superuser,Branch',
          null,
          45,
        )
        if (r.status !== 200) break
        const vals = (r.json && r.json.value) || []
        if (!vals.length) break
        for (let i = 0; i < vals.length; i++) {
          const u = vals[i]
          const uc = String(u.UserCode || '')
            .trim()
            .toLowerCase()
          if (faltam[uc]) {
            faltam[uc] = false
            restantes--
            achados.push(achatar(u))
          }
        }
        if (vals.length < 20) break
      }
      tentativas.push({
        forma: 'C) varredura com $select (parou ao achar)',
        http: 200,
        erro: null,
        achou: achados.length,
        paginas: paginas,
      })
    }

    logout()

    return e.json(200, {
      ok: true,
      teste_com: alvo,
      tentativas: tentativas,
      encontrados: achados.length,
      usuarios: achados,
      nota: 'No SQL do SAP B1, OUSR.U_NAME e a coluna do NOME do usuario. Na Service Layer ela aparece como UserName — nao e campo customizado U_*.',
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
