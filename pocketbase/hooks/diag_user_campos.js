// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/user-campos
//
// Devolve TODOS os campos (inclusive U_*) dos usuários pedidos em `?codigos=`.
// Sem `codigos`, usa os três do SELECT do Silvio.
//
// OTIMIZAÇÃO (14/12/2026): a versão anterior varria os 295 usuários (15 páginas
// de 20) e estourava o tempo do gateway (504). Agora o Service Layer filtra
// pelo próprio UserCode na query, trazendo só o que interessa.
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

  try {
    const usuarios = []
    for (let i = 0; i < alvos.length; i++) {
      const alvo = alvos[i]
      // Filtro no servidor: um usuário por chamada. O parâmetro `codigos` também
      // aceita lista separada por vírgula, mas o SAP trata como igualdade única.
      const r = sl('GET', "/Users('" + encodeURIComponent(alvo) + "')", null, 45)
      if (r.status !== 200) {
        usuarios.push({ UserCode: alvo, _erro: 'HTTP ' + r.status, _detalhe: r.raw.slice(0, 200) })
        continue
      }
      const u = r.json || {}
      const simples = {}
      const chaves = Object.keys(u)
      for (let j = 0; j < chaves.length; j++) {
        const k = chaves[j]
        const v = u[k]
        const t = typeof v
        if (v === null) simples[k] = null
        else if (t === 'string' || t === 'number' || t === 'boolean') simples[k] = v
      }
      usuarios.push(simples)
    }

    logout()

    return e.json(200, {
      ok: true,
      pedidos: alvos,
      encontrados: usuarios.length,
      usuarios: usuarios,
      nota: 'No SQL do SAP B1, OUSR.U_NAME e a coluna do NOME do usuario; na Service Layer ela aparece como UserName. Nao e campo customizado U_*.',
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
