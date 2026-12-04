// Coleta de Tipos de Cliente (Caracteristica do PN) direto do SAP B1 (Service Layer).
// Substitui a importacao manual da planilha: cada rodada SUBSTITUI a base inteira.
//
// Job: 'sap_coleta_tipos_cliente' — 50 11 * * 1-6 (UTC)
//   America/Sao_Paulo (UTC-3): 08:50, uma vez ao dia, segunda a sábado.
//
// REGRA PERMANENTE (Silvio): NENHUM job roda entre 20h e 08h BRT (23h–11h UTC)
// de segunda a SÁBADO. Este horário já é conforme (11:50 UTC = 08h50 BRT); o dia
// foi estendido para seg-sab (1-6) para casar com a regra. Todo novo job deve
// declarar schedule dentro de 11h–22h59 UTC, seg–sáb (1-6).
//
// COMO O SERVICE LAYER REALMENTE FUNCIONA (validado em PRD, SL 1000300, 01/12/2026):
//   1) POST /SQLQueries NAO executa SQL — CRIA uma consulta salva.
//      Executar e' POST /SQLQueries('<CODIGO>')/List com body {"ParamList":"nome='valor'&..."}.
//   2) A consulta tem CODIGO FIXO (TIPO_CLIENTE_PAINEL), criada uma vez e depois PATCH (~0,5 s).
//   3) O SL devolve no maximo 20 linhas por execucao -> TOP 19.
//   4) OCQG e' BLOQUEADA no SQL ("Table 'OCQG' not accessible"), igual a OMGP no estoque.
//      O nome da caracteristica vem de GET /BusinessPartnerProperties (PropertyCode -> PropertyName),
//      e as flags QryGroup1..5 vem do proprio OCRD. O INNER JOIN do SQL original e' refeito aqui.
//   5) CASE WHEN ... END e' REJEITADO pelo SQL do SL (701 "Invalid SQL syntax").
//      validFor e CardType vem crus e o rotulo (Ativo/Inativo, Cliente/Cliente potencial) e' feito aqui.
//   6) A sessao vai no header Cookie: B1SESSION=<SessionId> do /Login (dura 30 min).
//
// REGRA DE NEGOCIO: a query do Silvio junta OCRD com OCQG por QryGroup1..5, o que devolve
// UMA LINHA POR CARACTERISTICA marcada. A base do painel e' uma linha por PN, entao
// deduplicamos por CardCode mantendo a de MENOR PropertyCode e reportamos quantos tinham mais.
// Medido em PRD (01/12/2026): 12.659 PN, 55 com mais de uma, 2.108 sem caracteristica.
//
// Regra de escopo do Skip (PocketBase JSVM): TODA a logica vive DENTRO do callback.
// Nenhum helper, const ou function no topo do arquivo (o deploy rejeita com "Hook scoping error").

cronAdd('sap_coleta_tipos_cliente', '55 11 * * 1-6', () => {
  const startedAt = Date.now()
  const inicioIso = new Date().toISOString()

  const SQL_CODE = 'TIPO_CLIENTE_PAINEL'
  const TOP_N = 19
  const MAX_PAGINAS = 1200
  const MIN_LINHAS = 100

  const SQL_TIPOS =
    'SELECT TOP ' +
    TOP_N +
    ' T0."CardCode" AS "codigo_pn", T0."CardName" AS "nome_pn",' +
    ' T0."validFor" AS "valid_for", T0."CardType" AS "card_type",' +
    ' T0."QryGroup1" AS "g1", T0."QryGroup2" AS "g2", T0."QryGroup3" AS "g3",' +
    ' T0."QryGroup4" AS "g4", T0."QryGroup5" AS "g5"' +
    ' FROM "OCRD" T0' +
    ' WHERE T0."CardType" IN (\'C\',\'L\') AND T0."CardCode" > :pc' +
    ' ORDER BY T0."CardCode"'

  const logAction = (action, details) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@sap-tipos-cliente')
      aRec.set('user_name', 'Coleta SAP B1 Tipos de Cliente')
      aRec.set('action', action)
      aRec.set('details', details)
      $app.save(aRec)
    } catch (logErr) {
      $app.logger().warn('sap_coleta_tipos: falha ao gravar audit_logs', 'err', String(logErr))
    }
  }

  const falhar = (etapa, msg) => {
    $app.logger().error('sap_coleta_tipos: ' + etapa, 'err', msg)
    logAction(
      'sap_coleta_tipos_falha',
      etapa +
        ' em ' +
        inicioIso +
        '. Base de Tipos de Cliente NAO alterada. Erro: ' +
        String(msg).slice(0, 800),
    )
    return { ok: false, etapa: etapa, detalhe: String(msg).slice(0, 400) }
  }

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  if (!SAP_USER || !SAP_PASS) {
    return falhar('Credenciais', 'Segredos SAP_B1_USER / SAP_B1_PASSWORD nao configurados.')
  }

  let sid = ''

  const slCall = (method, path, body, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
    if (body !== undefined && body !== null) opts.body = JSON.stringify(body)
    const res = $http.send(opts)
    let json = null
    try {
      json = res.json
    } catch (pErr) {
      json = null
    }
    return { status: res.statusCode, json: json, raw: String(res.raw || '') }
  }

  // 1) LOGIN — falha aqui aborta sem tocar a base
  try {
    const loginRes = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 60,
    })
    if (loginRes.statusCode !== 200) {
      throw new Error(
        'HTTP ' + loginRes.statusCode + ' — ' + String(loginRes.raw || '').slice(0, 300),
      )
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
    if (!sid) throw new Error('resposta sem SessionId no corpo')
  } catch (loginErr) {
    return falhar('Login', String(loginErr.message || loginErr))
  }

  const logout = () => {
    try {
      slCall('POST', '/Logout', null, 30)
    } catch (loErr) {
      /* sessao expira sozinha em 30 min */
    }
  }

  try {
    // 2) CARACTERISTICAS — OCQG e' bloqueada no SQL; o nome vem da entidade REST.
    //    64 propriedades = 4 paginas; sem paginar direito, codigos 1 e 2 ficam de fora.
    const props = {}
    try {
      for (let sk = 0; sk < 200; sk += 20) {
        const p = slCall('GET', '/BusinessPartnerProperties?$skip=' + sk, null, 60)
        if (p.status !== 200) {
          throw new Error('HTTP ' + p.status + ' — ' + p.raw.slice(0, 200))
        }
        const vals = (p.json && p.json.value) || []
        if (!vals.length) break
        for (let i = 0; i < vals.length; i++) {
          const cod = Number(vals[i].PropertyCode)
          if (isFinite(cod)) props[cod] = String(vals[i].PropertyName || '').trim()
        }
      }
      if (!Object.keys(props).length) throw new Error('BusinessPartnerProperties devolveu vazio')
    } catch (pErr) {
      return falhar('GET /BusinessPartnerProperties', String(pErr.message || pErr))
    }

    // 3) CONSULTA SALVA DE CODIGO FIXO: cria uma vez, depois so' PATCH quando o SQL muda.
    let estadoConsulta = ''
    try {
      const atual = slCall('GET', "/SQLQueries('" + SQL_CODE + "')", null, 60)
      if (atual.status === 200 && atual.json) {
        const textoAtual = String(atual.json.SqlText || '')
          .replace(/\s+/g, ' ')
          .trim()
        const textoNovo = SQL_TIPOS.replace(/\s+/g, ' ').trim()
        if (textoAtual === textoNovo) {
          estadoConsulta = 'mantida'
        } else {
          const p = slCall('PATCH', "/SQLQueries('" + SQL_CODE + "')", { SqlText: SQL_TIPOS }, 60)
          if (p.status !== 200 && p.status !== 204) {
            throw new Error('PATCH HTTP ' + p.status + ' — ' + p.raw.slice(0, 300))
          }
          estadoConsulta = 'atualizada'
        }
      } else {
        const c = slCall(
          'POST',
          '/SQLQueries',
          { SqlCode: SQL_CODE, SqlName: SQL_CODE, SqlText: SQL_TIPOS },
          60,
        )
        if (c.status !== 200 && c.status !== 201) {
          const p2 = slCall('PATCH', "/SQLQueries('" + SQL_CODE + "')", { SqlText: SQL_TIPOS }, 60)
          if (p2.status !== 200 && p2.status !== 204) {
            throw new Error(
              'criacao HTTP ' +
                c.status +
                ' (' +
                c.raw.slice(0, 200) +
                ') / PATCH HTTP ' +
                p2.status,
            )
          }
          estadoConsulta = 'atualizada'
        } else {
          estadoConsulta = 'criada'
        }
      }
    } catch (qErr) {
      return falhar('Preparo da consulta ' + SQL_CODE, String(qErr.message || qErr))
    }

    // 4) PAGINACAO POR KEYSET (CardCode) — ~634 paginas na base atual
    const rows = []
    let pagina = 0
    let pc = ''
    const tColeta = Date.now()
    try {
      for (pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
        const param = "pc='" + String(pc).replace(/'/g, "''") + "'"
        const r = slCall('POST', "/SQLQueries('" + SQL_CODE + "')/List", { ParamList: param }, 90)
        if (r.status !== 200) {
          throw new Error('pagina ' + pagina + ' HTTP ' + r.status + ' — ' + r.raw.slice(0, 300))
        }
        const vals = (r.json && r.json.value) || (Array.isArray(r.json) ? r.json : [])
        if (!vals.length) break
        for (let i = 0; i < vals.length; i++) rows.push(vals[i])
        pc = String(vals[vals.length - 1].codigo_pn || '')
        if (vals.length < TOP_N) break
      }
      if (pagina > MAX_PAGINAS) {
        throw new Error('limite de ' + MAX_PAGINAS + ' paginas atingido (possivel loop de keyset)')
      }
    } catch (lErr) {
      logout()
      return falhar('Execucao da consulta ' + SQL_CODE, String(lErr.message || lErr))
    }
    const duracaoColeta = Date.now() - tColeta

    // 5) GUARDA anti-base-vazia / consulta parcial
    if (!rows.length || rows.length < MIN_LINHAS) {
      logout()
      $app
        .logger()
        .warn('sap_coleta_tipos: retorno suspeito, base preservada', 'linhas', rows.length)
      return falhar(
        'Retorno vazio/parcial',
        'SAP retornou ' + rows.length + ' linha(s). Base NAO alterada.',
      )
    }

    // 6) MAPEAMENTO + DEDUPE por CardCode.
    //    JOIN com OCQG refeito aqui: QryGroupN = 'Y' marca a propriedade N (1..5).
    //    Mantem a de MENOR PropertyCode e conta quantos tinham mais de uma.
    const registros = []
    const indice = {}
    const multiplos = []
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const codigo = String(r.codigo_pn || '')
        .trim()
        .toUpperCase()
      if (!codigo) continue
      if (indice[codigo] !== undefined) continue
      const carac = []
      for (let n = 1; n <= 5; n++) {
        const marca = String(r['g' + n] == null ? '' : r['g' + n])
          .trim()
          .toUpperCase()
        if (marca === 'Y' && props[n]) carac.push(props[n])
      }
      if (carac.length > 1) multiplos.push(codigo)
      const cf = String(r.card_type || '')
        .trim()
        .toUpperCase()
      indice[codigo] = registros.length
      registros.push({
        codigo_pn: codigo,
        nome_pn: String(r.nome_pn || '').trim(),
        status_cadastro:
          String(r.valid_for || '')
            .trim()
            .toUpperCase() === 'Y'
            ? 'Ativo'
            : 'Inativo',
        tipo_pn: cf === 'C' ? 'Cliente' : cf === 'L' ? 'Cliente potencial' : '',
        tipo_cliente: carac.length ? carac[0] : '',
      })
    }

    // Guarda relativa: nao deixa uma leitura parcial encolher a base.
    let atuais = 0
    try {
      atuais = $app.countRecords('tipos_cliente')
    } catch (cErr) {
      atuais = 0
    }
    if (atuais > MIN_LINHAS && registros.length < Math.floor(atuais * 0.7)) {
      logout()
      return falhar(
        'Queda suspeita de volume',
        'SAP devolveu ' +
          registros.length +
          ' PN(s) contra ' +
          atuais +
          ' na base. Abortado para nao perder cadastro.',
      )
    }

    // 7) GRAVACAO — substituicao atomica (sem historico)
    let gravados = 0
    const agoraIso = new Date().toISOString()
    try {
      const col = $app.findCollectionByNameOrId('tipos_cliente')
      $app.runInTransaction((txApp) => {
        txApp.db().newQuery('DELETE FROM tipos_cliente').execute()
        for (let i = 0; i < registros.length; i++) {
          const r = registros[i]
          const rec = new Record(col)
          rec.set('codigo_pn', r.codigo_pn)
          rec.set('nome_pn', r.nome_pn)
          rec.set('status_cadastro', r.status_cadastro)
          rec.set('tipo_pn', r.tipo_pn)
          rec.set('tipo_cliente', r.tipo_cliente)
          rec.set('data_carga', agoraIso)
          txApp.save(rec)
          gravados++
        }
      })
    } catch (txErr) {
      logout()
      return falhar('Gravacao (transacao revertida)', String(txErr.message || txErr))
    }

    // 8) Cache de opcoes de filtro do dashboard (TTL 30 min) precisa cair.
    try {
      if (typeof globalThis !== 'undefined' && globalThis) {
        if (globalThis.__skipFilterOptionsCache && globalThis.__skipFilterOptionsCache.clear) {
          globalThis.__skipFilterOptionsCache.clear()
        }
        if (globalThis.__skipDashboardCache && globalThis.__skipDashboardCache.clear) {
          globalThis.__skipDashboardCache.clear()
        }
      }
    } catch (cacheErr) {
      /* nao critico */
    }

    logout()

    const comTipo = registros.filter((r) => r.tipo_cliente).length
    const resumo = {
      ok: true,
      linhasSap: rows.length,
      gravados: gravados,
      comCaracteristica: comTipo,
      semCaracteristica: registros.length - comTipo,
      comMultiplasCaracteristicas: multiplos.length,
      amostraMultiplos: multiplos.slice(0, 10),
      propriedades: Object.keys(props).length,
      paginas: pagina,
      consulta: estadoConsulta,
      duracaoColetaMs: duracaoColeta,
      duracaoMs: Date.now() - startedAt,
    }
    logAction(
      'sap_coleta_tipos_ok',
      'Coleta concluida em ' +
        inicioIso +
        ': ' +
        gravados +
        ' PN(s) gravados, ' +
        comTipo +
        ' com caracteristica, ' +
        (registros.length - comTipo) +
        ' sem caracteristica, ' +
        multiplos.length +
        ' com mais de uma (' +
        pagina +
        ' paginas) em ' +
        resumo.duracaoMs +
        'ms.',
    )
    $app.logger().info('sap_coleta_tipos: ok', 'gravados', gravados, 'ms', resumo.duracaoMs)
    return resumo
  } catch (fatalErr) {
    try {
      logout()
    } catch (e2) {
      /* ignore */
    }
    return falhar('Erro inesperado', String(fatalErr.message || fatalErr))
  }
})
