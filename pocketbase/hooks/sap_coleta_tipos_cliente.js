// Coleta de Tipos de Cliente (Característica do PN) direto do SAP B1 (Service Layer).
// Substitui a importacao manual da planilha: cada rodada SUBSTITUI a base inteira.
//
// Job: 'sap_coleta_tipos_cliente' — 50 11 * * 1-5 (UTC)
//   America/Sao_Paulo (UTC-3): 08:50, uma vez ao dia, segunda a sexta.
//
// COMO O SERVICE LAYER REALMENTE FUNCIONA (validado em PRD, SL 1000300):
//   1) POST /SQLQueries NAO executa SQL — CRIA uma consulta salva.
//      Executar e' POST /SQLQueries('<CODIGO>')/List com body {"ParamList":"nome='valor'&..."}.
//   2) A consulta tem CODIGO FIXO (TIPO_CLIENTE_PAINEL), e' criada uma vez e depois so'
//      atualizada por PATCH (~0,5 s), e a paginacao e' por keyset com ORDER BY.
//   3) O SL devolve no maximo 20 linhas por execucao -> TOP 19.
//   4) Sem ORDER BY o $skip REPETE linhas -> chave (CardCode, GroupCode) no ORDER BY.
//   5) A sessao vai no header Cookie: B1SESSION=<SessionId> do /Login (dura 30 min).
//
// REGRA DE NEGOCIO: o INNER JOIN com OCQG devolve UMA LINHA POR CARACTERISTICA marcada.
// Um parceiro com QryGroup1 e QryGroup3 aparece duas vezes. A base do painel e' uma linha
// por PN, entao deduplicamos por CardCode mantendo a de MENOR GroupCode (deterministico
// pelo ORDER BY) e reportamos quantos tinham mais de uma.
//
// Regra de escopo do Skip (PocketBase JSVM): TODA a logica vive DENTRO do callback.
// Nenhum helper, const ou function no topo do arquivo (o deploy rejeita com "Hook scoping error").

cronAdd('sap_coleta_tipos_cliente', '50 11 * * 1-5', () => {
  const startedAt = Date.now()
  const inicioIso = new Date().toISOString()

  const SQL_CODE = 'TIPO_CLIENTE_PAINEL'
  const TOP_N = 19
  const MAX_PAGINAS = 500
  const MIN_LINHAS = 100

  const SQL_TIPOS =
    'SELECT TOP ' +
    TOP_N +
    ' T0."CardCode" AS "codigo_pn", T0."CardName" AS "nome_pn",' +
    " CASE WHEN T0.\"validFor\" = 'Y' THEN 'Ativo' ELSE 'Inativo' END AS \"status_cadastro\"," +
    " CASE T0.\"CardType\" WHEN 'C' THEN 'Cliente' WHEN 'L' THEN 'Cliente potencial' END AS \"tipo_pn\"," +
    ' T1."GroupName" AS "tipo_cliente", T1."GroupCode" AS "grupo_codigo"' +
    ' FROM "OCRD" T0' +
    ' INNER JOIN "OCQG" T1 ON (' +
    ' (T1."GroupCode" = 1 AND T0."QryGroup1" = \'Y\')' +
    ' OR (T1."GroupCode" = 2 AND T0."QryGroup2" = \'Y\')' +
    ' OR (T1."GroupCode" = 3 AND T0."QryGroup3" = \'Y\')' +
    ' OR (T1."GroupCode" = 4 AND T0."QryGroup4" = \'Y\')' +
    ' OR (T1."GroupCode" = 5 AND T0."QryGroup5" = \'Y\')' +
    " ) WHERE T0.\"CardType\" IN ('C', 'L')" +
    ' AND (T0."CardCode" > :pc OR (T0."CardCode" = :pc AND T1."GroupCode" > :pg))' +
    ' ORDER BY T0."CardCode", T1."GroupCode"'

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
    // 2) CONSULTA SALVA DE CODIGO FIXO: cria uma vez, depois so' PATCH quando o SQL muda.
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

    // 3) PAGINACAO POR KEYSET (CardCode, GroupCode)
    const rows = []
    let pagina = 0
    let pc = ''
    let pg = 0
    const tColeta = Date.now()
    try {
      for (pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
        const param = "pc='" + String(pc).replace(/'/g, "''") + "'&pg=" + String(Number(pg) || 0)
        const r = slCall('POST', "/SQLQueries('" + SQL_CODE + "')/List", { ParamList: param }, 90)
        if (r.status !== 200) {
          throw new Error('pagina ' + pagina + ' HTTP ' + r.status + ' — ' + r.raw.slice(0, 300))
        }
        const vals = (r.json && r.json.value) || (Array.isArray(r.json) ? r.json : [])
        if (!vals.length) break
        for (let i = 0; i < vals.length; i++) rows.push(vals[i])
        const ult = vals[vals.length - 1]
        pc = String(ult.codigo_pn || '')
        pg = Number(ult.grupo_codigo) || 0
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

    // 4) GUARDA anti-base-vazia / consulta parcial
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

    // 5) DEDUPE por CardCode: um PN pode ter varias caracteristicas marcadas.
    //    Mantem a de MENOR GroupCode (o ORDER BY garante que ela chega primeiro).
    const registros = []
    const indice = {}
    const multiplos = []
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const codigo = String(r.codigo_pn || '')
        .trim()
        .toUpperCase()
      if (!codigo) continue
      const tipo = String(r.tipo_cliente || '').trim()
      if (indice[codigo] !== undefined) {
        const alvo = registros[indice[codigo]]
        if (tipo && alvo.tipo_cliente && tipo !== alvo.tipo_cliente) {
          if (multiplos.indexOf(codigo) === -1) multiplos.push(codigo)
        }
        continue
      }
      indice[codigo] = registros.length
      registros.push({
        codigo_pn: codigo,
        nome_pn: String(r.nome_pn || '').trim(),
        status_cadastro: String(r.status_cadastro || '').trim(),
        tipo_pn: String(r.tipo_pn || '').trim(),
        tipo_cliente: tipo,
      })
    }

    // Guarda relativa: nao deixa uma leitura parcial encolher a base pela metade.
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

    // 6) GRAVACAO — substituicao atomica (sem historico)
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

    // 7) Cache de opcoes de filtro do dashboard (TTL 30 min) precisa cair.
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
