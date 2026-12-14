// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/user-campos
//
// Serve para o SELECT do Silvio, que usa OUSR."U_NAME" como "Nome do Usuário".
//
// No SQL do SAP B1, a tabela OUSR tem as colunas USER_CODE e U_NAME. Na
// Service Layer essas mesmas colunas aparecem como `UserCode` e `UserName`
// (o `U_NAME` do SQL NÃO é um campo customizado U_* — é o nome do usuário).
//
// Este endpoint devolve, para os UserCodes pedidos, TODOS os campos da entidade
// User (inclusive os U_* customizados) e, se algum campo apontar para um
// parceiro de negócios (CardCode), traz também o CardName do BP.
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

  // Quais UserCodes trazer. Sem parâmetro, usa os três do SELECT do Silvio.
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
    // Percorre /Users SEM $select: assim vêm todos os campos, inclusive U_*.
    const encontrados = []
    for (let p = 0; p < 60; p++) {
      const r = sl('GET', '/Users?$top=20&$skip=' + p * 20 + '&$orderby=UserCode', null, 60)
      if (r.status !== 200) {
        logout()
        return e.json(502, {
          ok: false,
          etapa: 'GET /Users',
          http: r.status,
          detalhe: r.raw.slice(0, 400),
        })
      }
      const vals = (r.json && r.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        const u = vals[i]
        const uc = String(u.UserCode || '').trim()
        if (alvos.indexOf(uc.toLowerCase()) >= 0) encontrados.push(u)
      }
      if (vals.length < 20) break
    }

    // Para cada usuário, limpa os campos pesados (objetos aninhados) mas
    // preserva os U_* e os interessantes. Se algum U_* parecer um CardCode,
    // busca o BP para trazer o CardName.
    const saida = []
    for (let i = 0; i < encontrados.length; i++) {
      const u = encontrados[i]
      const simples = {}
      const chaves = Object.keys(u)
      for (let j = 0; j < chaves.length; j++) {
        const k = chaves[j]
        const v = u[k]
        const tipo = typeof v
        if (v === null) {
          simples[k] = null
        } else if (tipo === 'string' || tipo === 'number' || tipo === 'boolean') {
          simples[k] = v
        }
        // objetos/arrays (UserPermission, Defaults...) sao omitidos de proposito
      }

      // Procura um CardCode: campos U_* cujo valor exista como BusinessPartner.
      let bpNome = ''
      let bpCampo = ''
      const possiveis = []
      for (let j = 0; j < chaves.length; j++) {
        const k = chaves[j]
        if (k.indexOf('U_') !== 0) continue
        const v = u[k]
        if (v === null || v === undefined) continue
        const s = String(v).trim()
        if (!s || s.length > 20) continue
        if (!/^[A-Za-z0-9._-]+$/.test(s)) continue
        possiveis.push({ campo: k, valor: s })
      }
      for (let j = 0; j < possiveis.length; j++) {
        const cand = possiveis[j]
        const bp = sl(
          'GET',
          "/BusinessPartners('" + encodeURIComponent(cand.valor) + "')?$select=CardCode,CardName",
          null,
          45,
        )
        if (bp.status === 200 && bp.json && bp.json.CardName) {
          bpNome = String(bp.json.CardName)
          bpCampo = cand.campo + ' = ' + cand.valor
          break
        }
      }

      simples.__bp_vinculado = bpCampo || null
      simples.__bp_nome = bpNome || null
      saida.push(simples)
    }

    logout()

    return e.json(200, {
      ok: true,
      pedidos: alvos,
      encontrados: saida.length,
      usuarios: saida,
      nota: 'No SQL do SAP B1, OUSR.U_NAME e a coluna do NOME do usuario; na Service Layer ela aparece como UserName. Nao e campo customizado.',
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
