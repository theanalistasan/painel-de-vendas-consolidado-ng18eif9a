// DIAGNÓSTICO TEMPORÁRIO — SOMENTE LEITURA.
// GET /backend/v1/diag/usuario-abriu?pagina=N
//
// Objetivo: descobrir QUAL campo da entidade Orders do SAP guarda quem abriu
// o pedido. A coleta atual grava `usuario_emitente` a partir de `UserSign`,
// mas o Silvio apontou que o pedido 36263 foi aberto pela Monica e a base
// mostra UserSign=431 (DIGITEC). Logo UserSign não é quem digitou.
//
// Devolve, por pedido: todos os campos candidatos a "criado/alterado por",
// e a lista de campos brutos do primeiro registro para inspeção.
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

  let pagina = 0
  try {
    const q = e.requestInfo().query || {}
    if (q.pagina) pagina = parseInt(q.pagina, 10) || 0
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
    // Sem $select no primeiro registro: quero ver TODOS os campos que o SAP devolve.
    const r0 = sl('GET', '/Orders?$top=1&$orderby=DocEntry asc', null, 55)
    if (r0.status !== 200) {
      logout()
      return e.json(502, {
        ok: false,
        etapa: 'Orders sem select',
        http: r0.status,
        detalhe: r0.raw.slice(0, 400),
      })
    }
    const amostra = ((r0.json && r0.json.value) || [])[0] || {}
    const campos = Object.keys(amostra)

    // Campos que cheiram a "quem criou / quem alterou / usuário".
    const candidatos = []
    for (let i = 0; i < campos.length; i++) {
      const c = campos[i]
      const lc = c.toLowerCase()
      if (
        lc.indexOf('user') >= 0 ||
        lc.indexOf('autor') >= 0 ||
        lc.indexOf('creat') >= 0 ||
        lc.indexOf('owner') >= 0 ||
        lc.indexOf('owner') >= 0 ||
        lc.indexOf('solicit') >= 0
      ) {
        candidatos.push({ campo: c, valor: amostra[c] })
      }
    }

    // Página de pedidos com os candidatos + UserSign para comparar.
    const camposPedido =
      'DocEntry,DocNum,DocDate,CardCode,CardName,SalesPersonCode,UserSign,DocumentStatus,DocTotal,' +
      'CreationDate,UpdateDate,' +
      (candidatos.length > 0 ? candidatos.map((c) => c.campo).join(',') : '')

    const r1 = sl(
      'GET',
      '/Orders?$top=20&$skip=' + pagina * 20 + '&$orderby=DocEntry asc&$select=' + camposPedido,
      null,
      55,
    )
    logout()

    if (r1.status !== 200) {
      return e.json(502, {
        ok: false,
        etapa: 'Orders com select',
        http: r1.status,
        detalhe: r1.raw.slice(0, 400),
        campos_orders: campos,
      })
    }

    const vals = (r1.json && r1.json.value) || []

    // Mapa InternalKey -> UserCode/UserName, para traduzir os campos numéricos.
    let usuarios = {}
    try {
      const uset = {}
      const lista = []
      for (let i = 0; i < vals.length; i++) {
        for (let c = 0; c < candidatos.length; c++) {
          const v = vals[i][candidatos[c].campo]
          if (v !== null && v !== undefined && String(v) !== '' && !isNaN(Number(v))) {
            const s = String(v)
            if (!uset[s]) {
              uset[s] = 1
              lista.push(s)
            }
          }
        }
      }
      for (let start = 0; start < lista.length; start += 15) {
        const lote = lista.slice(start, start + 15)
        const filtro = lote.map((u) => 'InternalKey eq ' + u).join(' or ')
        const rb = sl(
          'GET',
          '/Users?$select=InternalKey,UserCode,UserName&$filter=' + filtro,
          null,
          45,
        )
        const vv = (rb.json && rb.json.value) || []
        for (let i = 0; i < vv.length; i++) {
          usuarios[String(vv[i].InternalKey)] = {
            codigo: String(vv[i].UserCode || ''),
            nome: String(vv[i].UserName || ''),
          }
        }
      }
    } catch (_) {}

    return e.json(200, {
      ok: true,
      pagina: pagina,
      quantidade: vals.length,
      campos_orders_completos: campos,
      candidatos_encontrados: candidatos,
      usuarios: usuarios,
      pedidos: vals,
      leitura: 'somente GET (Login/Logout) — nenhuma escrita',
    })
  } catch (err) {
    logout()
    return e.json(502, { ok: false, etapa: 'excecao', detalhe: String(err).slice(0, 400) })
  }
})
