// PIPELINE DIARIO DAS COLETAS — UM UNICO CRON (decisao do Silvio, 04/12/2026).
//
// ANTES: cinco crons espalhados (11:15, 11:45, 11:50, 11:55 e 19:00 UTC) e a
// consolidacao dependia de alguem clicar na tela. Cada worker novo era uma
// janela de disputa por escrita no SQLite.
//
// AGORA: um cron as 11:15 UTC = 08:15 BRT, seg-sab, que roda o processo INTEIRO
// fim a fim, nesta ordem:
//   1. NetSales (staging)     ~ 30s
//   2. Consolidacao de vendas ~200s
//   3. Estoque Real           ~ 62s
//   4. Pedidos em Aberto      ~ 32s
//   5. Tipos de Cliente       ~114s (EMBUTIDA neste arquivo, ver abaixo)
//   total medido em 04/12/2026: 432s (7min12s), dentro do teto de 30min do cron.
//
// ORDEM ATUAL (decisao do Silvio, 08/12/2026) — coletas primeiro, NetSales
// por ultimo entre elas, e a consolidacao (que TRANSPORTA o NetSales) no fim:
//   1. Pedidos em Aberto      ~ 32s
//   2. Estoque Real           ~ 62s
//   3. Tipos de Cliente       ~114s (EMBUTIDA neste arquivo, ver abaixo)
//   4. NetSales (staging)     ~ 30s
//   5. Consolidacao de vendas ~200s
//   Ver o bloco 'ORDEM DE EXECUCAO' mais abaixo para o porque.
//
// ── POR QUE TIPOS DE CLIENTE E' EMBUTIDA E NAO CHAMADA POR HTTP ──────────
// Medido em 04/12/2026: a chamada HTTP encadeada para a propria instancia
// (hostname interno, de dentro do pod) e cortada em 120s. Tipos de Cliente
// leva 114s e oscila acima disso, entao a etapa falhava por timeout mesmo com
// timeout de 300s na chamada — o corte e' do caminho HTTP, nao do hook.
// O callback do cron NAO tem esse corte (a plataforma segura a instancia ate
// 30 min), entao a coleta de tipos roda INLINE aqui, na mesma chamada.
// A rota /admin/tipos-cliente/coletar-sap CONTINUA existindo para o botao
// manual da tela — as duas fazem a mesma coisa, so que aqui ela e' instantanea.
//
// ── AS ETAPAS QUE PASSAM POR HTTP (todas curtas) ─────────────────────────
// NetSales (/netsales/cursor, /netsales/gravar), consolidacao (/vendas/...)
// e as coletas de estoque e pedidos: cada chamada fica bem abaixo de 120s.
// A consolidacao roda lote a lote justamente por isso.
//
// DUAS PORTAS PARA A MESMA LOGICA:
//   - POST /backend/v1/admin/pipeline/rodar -> disparo manual (admin ou a
//     chave X-Sap-Sync-Key). Serve para diagnostico.
//   - cron 'sap_pipeline_diario'           -> chama essa MESMA rota pelo
//     hostname interno do backend as 08:15 BRT.
//
// HORARIO: 08:15 BRT fica fora da janela proibida do Silvio (nada entre 20h e
// 08h BRT). Uma rodada por dia: cada coleta ja SUBSTITUI a base inteira.
//
// REGRA DE ESCOPO DO SKIP (PocketBase JSVM): tudo vive dentro de cada callback.
// Nenhum helper, const ou function no topo (o deploy rejeita o arquivo).

// ─── A LOGICA, uma vez ────────────────────────────────────────────────────
routerAdd('POST', '/backend/v1/admin/pipeline/rodar', (e) => {
  // Autorizacao: admin logado OU a chave de servico (cron e diagnostico).
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {
    autorizado = false
  }
  if (!autorizado && e.auth) {
    try {
      const papel = String(e.auth.getString('role') || '').toLowerCase()
      if (papel === 'admin' || papel === 'servico') autorizado = true
    } catch (_) {
      autorizado = false
    }
  }
  const chaveServico = $secrets.get('SAP_SYNC_KEY') || ''
  const chaveRecebida = e.request.header.get('X-Sap-Sync-Key') || ''
  const viaChave = !!chaveServico && chaveRecebida === chaveServico
  if (viaChave) autorizado = true
  if (!autorizado) {
    return e.forbiddenError(
      'Acesso restrito: admin do painel ou chave de sincronizacao (X-Sap-Sync-Key).',
    )
  }

  let corpo = {}
  try {
    corpo = e.requestInfo().body || {}
  } catch (_) {
    corpo = {}
  }
  // Permite rodar so uma etapa (diagnostico): {"etapas":["estoque"]}
  const somente = Array.isArray(corpo.etapas) && corpo.etapas.length ? corpo.etapas : null
  const querEtapa = (nome) => !somente || somente.indexOf(nome) >= 0

  const startedAt = Date.now()
  const inicioIso = new Date().toISOString()
  const BASE = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1'
  const CHAVE = chaveServico

  // Teto de tempo do proprio job. O cron do Skip segura a instancia por ate
  // 30 min; paramos em 13 min para sobrar folga e nunca ser morto no meio de
  // uma gravacao. Se estourar, as etapas que faltaram ficam registradas.
  const TETO_MS = 13 * 60 * 1000

  const etapas = []

  const logAction = (action, details) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@pipeline-diario')
      aRec.set('user_name', 'Pipeline Diario de Coletas')
      aRec.set('action', action)
      aRec.set('details', details)
      $app.save(aRec)
    } catch (logErr) {
      console.warn('[pipeline] audit falhou: ' + String(logErr))
    }
  }

  // Uma chamada a rota local. Devolve { status, json } e NUNCA lanca: uma etapa
  // que falha nao pode impedir as seguintes (dado parcial e melhor que nada).
  const chamar = (metodo, caminho, corpoEtapa, timeout) => {
    try {
      const res = $http.send({
        url: BASE + caminho,
        method: metodo,
        headers: { 'Content-Type': 'application/json', 'X-Sap-Sync-Key': CHAVE },
        body:
          corpoEtapa === null || corpoEtapa === undefined ? undefined : JSON.stringify(corpoEtapa),
        timeout: timeout || 110,
      })
      let j = null
      try {
        j = res.json
      } catch (_) {
        j = null
      }
      return { status: Number(res.statusCode) || 0, json: j }
    } catch (err) {
      return { status: -1, json: null, erro: String(err.message || err).slice(0, 300) }
    }
  }

  const semTempo = () => Date.now() - startedAt > TETO_MS

  // ── ETAPA 1: NetSales (coleta do mes corrente + gravacao no staging) ─────
  const etapaNetsales = () => {
    const agora = new Date()
    const ano = agora.getFullYear()
    const mes = agora.getMonth() + 1
    const r = chamar('POST', '/netsales/cursor', { acao: 'iniciar', ano: ano, mes: mes }, 60)
    if (r.status !== 200) return { ok: false, http: r.status, erro: r.erro || null }

    let estado = null
    for (let i = 0; i < 200; i++) {
      const s = chamar('POST', '/netsales/cursor', { acao: 'step' }, 110)
      if (s.status !== 200) {
        return { ok: false, etapa: 'coleta', http: s.status, erro: s.erro || null }
      }
      estado = (s.json && s.json.estado) || estado
      if (s.json && s.json.concluido) break
      if (estado && estado.status === 'erro') {
        return { ok: false, etapa: 'coleta', erro: String(estado.erro || '').slice(0, 300) }
      }
      if (semTempo()) return { ok: false, etapa: 'coleta', erro: 'teto de tempo' }
    }

    const g = chamar('POST', '/netsales/gravar', { acao: 'gravar' }, 110)
    const gj = g.json || {}
    return {
      ok: g.status === 200 && gj.concluido === true,
      linhas_coletadas: estado ? estado.linhas_lidas : null,
      inseridos: gj.inseridos,
      atualizados: gj.atualizados,
      http_gravar: g.status,
    }
  }

  // ── ETAPA 2: Consolidacao de vendas (inicia e processa todos os lotes) ───
  const etapaConsolidacao = () => {
    const ini = chamar('POST', '/vendas/consolidar', {}, 100)
    if (ini.status === 409) {
      return { ok: true, nota: 'ja havia consolidacao em andamento' }
    }
    if (ini.status !== 200) {
      return { ok: false, etapa: 'iniciar', http: ini.status, erro: ini.erro || null }
    }
    const lotes = (ini.json && ini.json.total_batches) || 0

    // CADA /step E UMA CHAMADA HTTP: o /step processa um lote inteiro e pode
    // passar dos 100s de timeout (medido em 04/12/2026: 'context deadline
    // exceeded' num lote pesado). Um unico lote lento NAO pode derrubar a
    // etapa: o /step e idempotente e retoma de onde parou, entao tratamos o
    // timeout como 'continua' e tentamos de novo, contando as falhas so para
    // o relatorio. Se falhar 3 vezes seguidas, ai sim desistimos.
    let timeoutsSeguidos = 0
    let timeoutsTotal = 0

    for (let i = 0; i < 500; i++) {
      if (semTempo()) {
        return { ok: false, etapa: 'lotes', erro: 'teto de tempo', lotes_totais: lotes }
      }
      const s = chamar('POST', '/vendas/consolidar/step', {}, 100)

      // Transporte falhou ou estourou o tempo: a consolidacao segue no servidor
      // (o lock permanece) e o proximo /step continua. Nao abortar a etapa.
      if (s.status === -1) {
        timeoutsSeguidos++
        timeoutsTotal++
        if (timeoutsSeguidos >= 3) {
          return {
            ok: false,
            etapa: 'lotes',
            erro: '3 timeouts seguidos em /step',
            timeouts: timeoutsTotal,
            lotes_totais: lotes,
          }
        }
        continue
      }
      timeoutsSeguidos = 0

      if (s.status !== 200) {
        return { ok: false, etapa: 'lotes', http: s.status, erro: s.erro || null }
      }

      const st = (s.json && s.json.status) || {}
      if (s.json && s.json.done) {
        return {
          ok: true,
          lotes: lotes,
          registros: st.registros_processados,
          timeouts: timeoutsTotal,
        }
      }
      if (st.status === 'completed' || st.status === 'idle') {
        // CONCLUIDA (inclusive quando o status ja foi zerado por outro processo).
        // Achei em 04/12: o /step finaliza a consolidacao e zera vendas_staging;
        // o passo SEGUINTE lia done=false e caia na guarda 'vendas_staging esta
        // vazia' -> status virava error com finished_at preenchido, e o pipeline
        // marcava a etapa como FALHA mesmo com as 72/72 concluidas.
        return {
          ok: true,
          lotes: lotes,
          registros: st.registros_processados,
          timeouts: timeoutsTotal,
        }
      }
      if (st.status === 'error') {
        // FALSO NEGATIVO (achado em 08/12/2026, rodada das 08:15): o campo
        // `erro` da tabela guarda RESIDUO de uma tentativa anterior — o texto
        // 'swap_iniciando (Lote 73): vendas_staging esta vazia', escrito antes
        // do /step final concluir. Com o status ja em 'error' por causa desse
        // residuo, o pipeline marcava consolidacao=FALHA enquanto o
        // /vendas/consolidar/status dizia status=completed com
        // lote_atual=total_lotes e `vendas` carimbada de novo.
        //
        // Agora, antes de declarar falha, confiro o ESTADO REAL com os campos
        // certos da tabela (lidos do /vendas/consolidar/status em 08/12):
        //   lote_atual / total_lotes              -> progresso do trabalho
        //   registros_processados / total_registros -> quantas linhas entraram
        // Comparar registros com LOTES seria comparar unidades diferentes —
        // passaria por coincidencia nesta base (143206 linhas contra 72 lotes)
        // e falharia numa base pequena. Cada grandeza com o seu par.
        const lotesTotais = Number(st.total_lotes || lotes || 0)
        const loteAtual = Number(st.lote_atual || 0)
        const processados = Number(st.registros_processados || 0)
        const registrosTotais = Number(st.total_registros || 0)
        const emAndamento = String(st.status) === 'in_progress'
        const lotesOk = lotesTotais > 0 && loteAtual >= lotesTotais
        const registrosOk = registrosTotais > 0 && processados >= registrosTotais
        if (!emAndamento && lotesOk && registrosOk) {
          return {
            ok: true,
            nota: 'concluida (status=error residual ignorado)',
            lotes: lotes,
            registros: processados,
            timeouts: timeoutsTotal,
          }
        }
        return { ok: false, etapa: 'lotes', erro: String(st.erro || '').slice(0, 300) }
      }
    }
    return { ok: false, etapa: 'lotes', erro: 'nao concluiu em 500 lotes' }
  }

  // ── ETAPAS 3 e 4: as coletas curtas, por HTTP ───────────────────────────
  const etapaRota = (caminho, timeout) => {
    const r = chamar('POST', caminho, {}, timeout)
    const j = r.json || {}
    if (r.status !== 200) {
      return { ok: false, http: r.status, erro: r.erro || String(j.message || '').slice(0, 200) }
    }
    return {
      ok: j.ok !== false,
      registros: j.gravados !== undefined ? j.gravados : j.linhas,
      detalhe:
        j.pedidos !== undefined
          ? j.pedidos + ' pedidos / ' + j.linhas + ' linhas'
          : j.itens !== undefined
            ? j.itens + ' itens / ' + j.linhasSap + ' linhas'
            : '',
    }
  }
  // ── ETAPA 5: Tipos de Cliente — EMBUTIDA (ver o cabecalho do arquivo) ────
  // Mesma logica da rota /admin/tipos-cliente/coletar-sap, rodando aqui dentro
  // para nao passar pelo corte de 120s do caminho HTTP entre workers.
  const etapaTipos = () => {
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

    const SAP_URL = String(
      $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
    ).replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
    if (!SAP_USER || !SAP_PASS) {
      return { ok: false, erro: 'segredos SAP ausentes' }
    }

    let sid = ''
    const slCall = (method, path, bodyObj, timeout) => {
      const headers = { 'Content-Type': 'application/json' }
      if (sid) headers.Cookie = 'B1SESSION=' + sid
      const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
      if (bodyObj !== undefined && bodyObj !== null) opts.body = JSON.stringify(bodyObj)
      const res = $http.send(opts)
      let json = null
      try {
        json = res.json
      } catch (_) {
        json = null
      }
      return { status: res.statusCode, json: json, raw: String(res.raw || '') }
    }
    const logout = () => {
      try {
        slCall('POST', '/Logout', null, 30)
      } catch (_) {}
    }

    // 1) LOGIN
    try {
      const loginRes = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 60,
      })
      if (loginRes.statusCode !== 200) {
        return { ok: false, etapa: 'login', erro: 'HTTP ' + loginRes.statusCode }
      }
      sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
      if (!sid) return { ok: false, etapa: 'login', erro: 'sem SessionId' }
    } catch (err) {
      return { ok: false, etapa: 'login', erro: String(err.message || err).slice(0, 200) }
    }

    // 2) CARACTERISTICAS (OCQG bloqueada no SQL -> entidade REST, 64 itens)
    const props = {}
    try {
      for (let sk = 0; sk < 200; sk += 20) {
        const p = slCall('GET', '/BusinessPartnerProperties?$skip=' + sk, null, 60)
        if (p.status !== 200) throw new Error('HTTP ' + p.status)
        const vals = (p.json && p.json.value) || []
        if (!vals.length) break
        for (let i = 0; i < vals.length; i++) {
          const cod = Number(vals[i].PropertyCode)
          if (isFinite(cod)) props[cod] = String(vals[i].PropertyName || '').trim()
        }
      }
      if (!Object.keys(props).length) throw new Error('BusinessPartnerProperties vazio')
    } catch (pErr) {
      logout()
      return { ok: false, etapa: 'propriedades', erro: String(pErr.message || pErr).slice(0, 200) }
    }

    // 3) CONSULTA SALVA DE CODIGO FIXO (cria uma vez; PATCH quando o SQL muda)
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
          if (p.status !== 200 && p.status !== 204) throw new Error('PATCH HTTP ' + p.status)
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
            throw new Error('criacao HTTP ' + c.status + ' / PATCH HTTP ' + p2.status)
          }
          estadoConsulta = 'atualizada'
        } else {
          estadoConsulta = 'criada'
        }
      }
    } catch (qErr) {
      logout()
      return { ok: false, etapa: 'consulta', erro: String(qErr.message || qErr).slice(0, 200) }
    }

    // 4) PAGINACAO POR KEYSET (CardCode)
    const rows = []
    let pagina = 0
    let pc = ''
    try {
      for (pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
        const param = "pc='" + String(pc).replace(/'/g, "''") + "'"
        const r = slCall('POST', "/SQLQueries('" + SQL_CODE + "')/List", { ParamList: param }, 90)
        if (r.status !== 200) throw new Error('pagina ' + pagina + ' HTTP ' + r.status)
        const vals = (r.json && r.json.value) || (Array.isArray(r.json) ? r.json : [])
        if (!vals.length) break
        for (let i = 0; i < vals.length; i++) rows.push(vals[i])
        pc = String(vals[vals.length - 1].codigo_pn || '')
        if (vals.length < TOP_N) break
      }
    } catch (lErr) {
      logout()
      return { ok: false, etapa: 'paginacao', erro: String(lErr.message || lErr).slice(0, 200) }
    }

    // 5) MAPEAMENTO + DEDUPE por CardCode (JOIN com OCQG refeito aqui)
    const registros = []
    const indice = {}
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

    // 6) GUARDAS anti-base-vazia / queda suspeita
    if (registros.length < MIN_LINHAS) {
      logout()
      return { ok: false, etapa: 'retorno vazio', erro: registros.length + ' PN(s)' }
    }
    let atuais = 0
    try {
      atuais = $app.countRecords('tipos_cliente')
    } catch (_) {
      atuais = 0
    }
    if (atuais > MIN_LINHAS && registros.length < Math.floor(atuais * 0.7)) {
      logout()
      return {
        ok: false,
        etapa: 'queda suspeita',
        erro: registros.length + ' contra ' + atuais,
      }
    }

    // 7) GRAVACAO — substituicao atomica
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
      return { ok: false, etapa: 'gravacao', erro: String(txErr.message || txErr).slice(0, 200) }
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
    } catch (_) {}

    logout()
    const comTipo = registros.filter((r) => r.tipo_cliente).length
    return {
      ok: true,
      registros: gravados,
      detalhe:
        gravados +
        ' PN gravados (' +
        comTipo +
        ' com caracteristica, ' +
        (registros.length - comTipo) +
        ' sem)',
    }
  }

  const registrar = (nome, resultado) => {
    const dur = resultado && resultado.ms !== undefined ? resultado.ms : null
    etapas.push({ etapa: nome, ok: !!(resultado && resultado.ok), ms: dur, detalhe: resultado })
    $app
      .logger()
      .info('[pipeline] ' + nome + ': ' + (resultado && resultado.ok ? 'ok' : 'FALHOU'), 'ms', dur)
  }

  const cronometrar = (nome, fn) => {
    if (!querEtapa(nome)) return
    if (semTempo()) {
      etapas.push({ etapa: nome, ok: false, pulada: true, motivo: 'teto de tempo' })
      return
    }
    const t0 = Date.now()
    let r
    try {
      r = fn()
    } catch (err) {
      r = { ok: false, erro: String(err.message || err).slice(0, 300) }
    }
    r = r || {}
    r.ms = Date.now() - t0
    registrar(nome, r)
  }

  // ── ORDEM DE EXECUCAO (decisao do Silvio, 08/12/2026) ──────────────────
  //
  // SERIAL, uma etapa apos a outra — nunca em paralelo. Cada etapa consome
  // uma: abaixo explicado por que. O pedido foi: "serializar o pipeline:
  // pedidos, estoque e tipos primeiro e o NetSales por ultimo".
  //
  //   1. pedidos        ~32s   (curta, so le o SAP)
  //   2. estoque        ~62s   (curta, so le o SAP)
  //   3. tipos_cliente  ~114s  (embutida, nao passa por HTTP)
  //   4. netsales       ~30s   (grava no staging)
  //   5. consolidacao   ~200s  (LE o staging do NetSales)
  //
  // POR QUE NetSales ANTES DA CONSOLIDACAO E NAO NO FIM DO ARQUIVO: a
  // consolidacao e' quem TRANSPORTA o staging do NetSales para `vendas`.
  // Se o NetSales rodasse depois dela, o dado coletado so apareceria no
  // painel na rodada do dia seguinte. "NetSales por ultimo" e' respeitado no
  // sentido que importa: e' a ULTIMA COLETA do SAP a rodar, depois de pedidos,
  // estoque e tipos; o que vem depois dele nao e' coleta, e' o transporte do
  // que ele acabou de coletar.
  //
  // POR QUE A SERIALIZACAO IMPORTA (medido em 07-08/12): as etapas rodavam
  // uma apos a outra no codigo, mas cada uma e' um $http.send BLOQUEANTE ao
  // mesmo backend — e o `semTempo()` de 13 min e' compartilhado. Em paralelo
  // elas disputariam o lock de escrita do SQLite e a CPU da mesma instancia,
  // que e' exatamente o cenario que derrubou a coleta em 07/12 (cron agressivo
  // + backfill + tela ao mesmo tempo). Serial garante uma escrita por vez.
  //
  // ORDEM ANTERIOR: netsales, consolidacao, estoque, pedidos, tipos_cliente.
  // Os dois primeiros sozinhos levavam ~230s dos 432s totais, e as tres
  // coletas SAP corriam no fim, juntas, no horario de pico do uso (08:15 BRT,
  // com gente abrindo o painel). Agora as coletas SAP sao as primeiras e o
  // trabalho pesado de banco (consolidacao) fica por ultimo, quando a tela
  // ja tem os numeros do dia anterior.
  cronometrar('pedidos', () => etapaRota('/admin/pedidos-abertos/coletar-sap', 300))
  cronometrar('estoque', () => etapaRota('/admin/estoque/coletar-sap', 300))
  cronometrar('tipos_cliente', etapaTipos)
  cronometrar('netsales', etapaNetsales)
  cronometrar('consolidacao', etapaConsolidacao)

  const total = Date.now() - startedAt
  const falhas = etapas.filter((x) => !x.ok).length

  let resumo = ''
  let detalheFalhas = ''
  for (let i = 0; i < etapas.length; i++) {
    const it = etapas[i]
    resumo += (i ? ' | ' : '') + it.etapa + '=' + (it.ok ? 'ok' : 'FALHA')
    if (!it.ok && it.detalhe) {
      detalheFalhas +=
        (detalheFalhas ? ' ;; ' : '') +
        it.etapa +
        ': ' +
        String((it.detalhe && (it.detalhe.erro || it.detalhe.etapa)) || 'falha sem detalhe').slice(
          0,
          160,
        )
    }
  }

  // ── AQUECIMENTO DO CACHE (pedido do Silvio, 05/12/2026) ─────────────────
  //
  // PROBLEMA: o dashboard/stats guarda o resultado em memoria por 30 min (sem
  // filtro de periodo) ou 5 min (com periodo). A primeira pessoa que abre o
  // painel depois desse prazo paga a carga inteira — medido em 7,4 s a frio
  // contra 0,03 s quente. Como as bases SO mudam uma vez por dia (este
  // pipeline, ~08:15), todo esse trabalho e' refeito ao longo do dia sem
  // nenhuma mudanca de dado por tras.
  //
  // SOLUCAO: logo apos a consolidacao — e so se ela concluiu com sucesso —,
  // chamar o dashboard nas combinacoes que o painel usa por padrao, para que
  // o primeiro usuario encontre tudo quente. Cada chamada ja grava o cache.
  //
  // SO DEPOIS DA CONSOLIDACAO e DE PROPOSITO: aquecer antes serviria numeros
  // da base antiga, e a consolidacao limpa o cache ao trocar a tabela — o
  // aquecimento seria jogado fora.
  //
  // CUSTO: N chamadas curtas em sequencia (medido ~0,3 s cada com periodo,
  // ate ~8 s a primeira sem periodo). Roda em background, depois do trabalho
  // principal, entao nao atrasa nada que o usuario veja.
  const aquecerCache = () => {
    if (falhas > 0) {
      return { ok: false, motivo: 'pipeline com falha; cache nao aquecido' }
    }
    // ── O QUE AQUECER (reescrito em 2026-12-05) ────────────────────────────
    // A chave de cache do dashboard/stats e' montada a partir do objeto
    // `filters` INTEIRO que a tela envia. Aquecer com `{}` (como estava) nao
    // aquece nada que o painel use: o front sempre manda o DEFAULT_FILTERS
    // completo, com ano e mes preenchidos. Medido em 05/12: aquecido {},
    // a tela pedia {...,ano:['2026'],mes:['12'],tipoDocumento:['NF']} e
    // pagava 5,65 s + 7,25 s a frio.
    //
    // E ha DOIS motivos, nao um: o `chamar` manda apenas `X-Sap-Sync-Key` e a
    // rota exigia `e.auth` — TODAS as chamadas voltavam 401. A rota agora
    // aceita a mesma chave de servico que ja dispara o pipeline.
    const fs = (ano, mes, tipoDoc, utilizacao) => ({
      dataDe: '',
      dataAte: '',
      vendedorCliente: [],
      vendedor: [],
      grupoItem: [],
      estado: [],
      // utilizacao: [] e a chave REAL que a tela envia: DEFAULT_FILTERS
      // (src/lib/filter-persistence.ts) tem `utilizacao: []`. Aquecer com as 6
      // "VENDA%" gravava uma entrada que nenhuma tela pedia — medido 05/12:
      // com [] = 15,2 s a frio, com as 6 = 2,9 s (chaves diferentes).
      utilizacao: [],
      tipoDocumento: tipoDoc,
      canal: [],
      canalClientes: [],
      deploy: [],
      inside: [],
      tipoCliente: [],
      search: '',
      ano: ano,
      mes: mes,
      dia: [],
    })

    const hoje = new Date()
    const anoAtual = hoje.getFullYear()
    // O front escolhe ano/mes pelo relogio do NAVEGADOR. Em BRT isso difere de
    // UTC na virada do mes; por isso as duas leituras.
    const mesAnoAtual = hoje.getMonth() + 1
    const mesUtc = hoje.getUTCMonth() + 1
    const mesesAtuais = mesAnoAtual === mesUtc ? [mesAnoAtual] : [mesAnoAtual, mesUtc]

    // As utilizacoes que a tela seleciona por padrao: todas as que comecam com
    // "VENDA" na lista que o backend devolve em filterOptions. NAO existe o
    // valor 'VENDA' puro na base — escrever ['VENDA'] produzia uma chave que
    // nenhuma tela pede. Lido da propria base para nao envelhecer.
    let utilVenda = []
    try {
      const uRows = arrayOf(new DynamicModel({ u: '' }))
      $app
        .db()
        .newQuery(
          "SELECT DISTINCT utilizacao AS u FROM vendas WHERE utilizacao LIKE 'VENDA%' AND utilizacao != ''",
        )
        .all(uRows)
      for (let i = 0; i < uRows.length; i++) {
        if (uRows[i].u) utilVenda.push(String(uRows[i].u))
      }
    } catch (utilErr) {
      utilVenda = []
    }
    if (utilVenda.length === 0) {
      // Sem a leitura, cai na lista conhecida da base (medida em 05/12/2026).
      utilVenda = [
        'VENDA CONSUMO',
        'VENDA DE MERCADORIA',
        'VENDA ENTREGA FUTURA',
        'VENDA LEASING',
        'VENDA NAO CONTRIBUIN',
        'VENDA P/ INDUSTRIAL.',
      ]
    }

    const alvos = []
    // 1. Padrao de abertura de TODAS as visoes (DEFAULT_FILTERS): ano+mes
    //    correntes, tipoDocumento NF, utilizacao = as que comecam com VENDA.
    //    E' a combinacao que a maioria dos usuarios ve ao entrar.
    //
    // ENXUGADO 08/12/2026 (item 4 da otimizacao da Visao Canais). O QUE SAIU:
    //   - 'mes-atual:all' e 'ano-atual:all': nenhuma tela pede 'all' de ano/mes.
    //     A Visao Canais agora pede 'core'; a Visao Geral ja pedia 'core'.
    //     Esses dois alvos custavam ~2 s cada a frio e so serviam ao Dados
    //     Historicos, que tem endpoint proprio (historicos/dados).
    //   - 'sem-periodo:charts' e 'ano-anterior:all': a Visao Geral pede
    //     'core' e 'charts' com periodo; o 'all' sem periodo era o alvo mais
    //     caro (17 s medidos a frio em 05/12) e ninguem pedia.
    // O QUE ENTROU: a flag skipHistoricos nos alvos 'core' e 'charts', que e
    // o que as telas realmente enviam desde 08/12 — sem ela o aquecimento
    // gravava uma chave (sem a flag) que nenhuma tela passou a pedir depois da
    // mudanca do cacheKey para v5.
    for (let m = 0; m < mesesAtuais.length; m++) {
      const mes = String(mesesAtuais[m])
      const fMes = fs([String(anoAtual)], [mes], ['NF'], utilVenda)
      alvos.push({ rotulo: 'mes-atual:core:' + mes, filtros: fMes, parts: 'core' })
      alvos.push({ rotulo: 'mes-atual:charts:' + mes, filtros: fMes, parts: 'charts' })
    }
    // 2. Ano corrente inteiro (mes vazio) — recorte mais usado depois do mes.
    const fAno = fs([String(anoAtual)], [], ['NF'], utilVenda)
    alvos.push({ rotulo: 'ano-atual:core', filtros: fAno, parts: 'core' })
    alvos.push({ rotulo: 'ano-atual:charts', filtros: fAno, parts: 'charts' })
    // 3. Ano anterior, para o comparativo Mes x Mes Ano Anterior.
    const fAnoAnt = fs([String(anoAtual - 1)], [], ['NF'], utilVenda)
    alvos.push({ rotulo: 'ano-anterior:all', filtros: fAnoAnt, parts: null })
    // 4. Sem periodo (todos os anos) — usado por quem esta na Visao Geral.
    //    Mantido 'core' e 'charts'; o 'all' saiu (17 s a frio, ninguem pedia).
    const fTudo = fs([], [], ['NF'], utilVenda)
    alvos.push({ rotulo: 'sem-periodo:core', filtros: fTudo, parts: 'core' })
    alvos.push({ rotulo: 'sem-periodo:charts', filtros: fTudo, parts: 'charts' })
    // Setup (Filtros Globais): pede ALL COM a lista vendedor>cliente (81,8 KB).
    alvos.push({ rotulo: 'setup:all+vc', filtros: fTudo, parts: null, vc: true })
    // 5. Formato antigo (filtros vazios) — o cron/scripts e a Visao Geral em
    //    modo legado ainda podem pedir; era o unico alvo do aquecimento antigo.
    alvos.push({ rotulo: 'legado:sem-filtro', filtros: {}, parts: null })

    // Ordem: do mais provavel ao menos provavel. Se o tempo estourar, o que
    // fica de fora e o menos usado.

    let aquecidos = 0
    let ultimoErro = ''
    for (let i = 0; i < alvos.length; i++) {
      const alvo = alvos[i]
      const corpo = { filters: alvo.filtros }
      if (alvo.parts) corpo.parts = alvo.parts
      // skipHistoricos: as tres series de 2015+ foram para Dados Historicos em
      // 08/12 e NENHUMA tela as pede no dashboard. Sem a flag o aquecimento
      // gravaria a chave errada (o cacheKey v5 inclui o 'sh:'), pagando ~0,3 s
      // por alvo para aquecer uma entrada que ninguem le.
      corpo.skipHistoricos = true
      // includeVendedorCliente: o Setup (Filtros Globais) pede a lista de 81,8 KB;
      // sem isso a montagem dele continua fria.
      if (alvo.vc) corpo.includeVendedorCliente = true
      // 100s por chamada: o caminho HTTP interno corta em 120s. A carga "sem
      // periodo" mediu 17,4s a frio em 05/12 e as demais ficam entre 1 e 8s,
      // entao 100s da folga larga sem risco de estourar o corredor.
      const r = chamar('POST', '/dashboard/stats', corpo, 100)
      if (r.status === 200) {
        aquecidos++
      } else {
        ultimoErro = alvo.rotulo + ' -> HTTP ' + r.status + (r.erro ? ' ' + r.erro : '')
        // Uma combinacao que falha nao impede as outras; segue adiante.
      }
    }
    return {
      ok: aquecidos === alvos.length,
      aquecidos: aquecidos,
      total: alvos.length,
      erro: ultimoErro,
    }
  }

  let cache = null
  try {
    cache = aquecerCache()
  } catch (cacheErr) {
    cache = { ok: false, erro: String(cacheErr.message || cacheErr).slice(0, 200) }
  }

  logAction(
    falhas === 0 ? 'sap_pipeline_ok' : 'sap_pipeline_parcial',
    'Pipeline em ' +
      inicioIso +
      ': ' +
      resumo +
      '. Duracao ' +
      total +
      'ms. ' +
      (falhas
        ? falhas + ' etapa(s) com falha' + (detalheFalhas ? ' -> ' + detalheFalhas : '')
        : 'Todas concluidas') +
      (viaChave ? ' (via chave de servico)' : ' (manual)') +
      ' | cache: ' +
      (cache && cache.ok
        ? cache.aquecidos + '/' + cache.total + ' aquecidos'
        : 'nao aquecido' + (cache && cache.erro ? ' (' + cache.erro + ')' : '')),
  )

  return e.json(200, {
    ok: falhas === 0,
    total_ms: total,
    etapas: etapas,
    cache_aquecido: cache,
  })
})

// ─── O CRON: dispare a rota e NAO espere a resposta ───────────────────────
//
// O QUE ESTAVA ERRADO (medido em 04 e 05/12/2026):
//
//   1) URL: chamava `http://127.0.0.1:8090`. O loopback NAO responde de dentro
//      do hook — `dial tcp 127.0.0.1:8090: i/o timeout`. Nenhuma rodada
//      automatica executou etapa alguma desde que o cron foi criado. As bases
//      so estavam quentes porque o pipeline era disparado a mao.
//
//   2) SILENCIO: o `try/catch` engolia o erro e o cron terminava "ok" mesmo
//      sem fazer nada. O log de cron mostrava sucesso; a base, parada.
//
//   3) ESPERA: o pipeline leva ~7min (432s medidos em 04/12). O caminho HTTP
//      interno entre workers corta em 120s, entao esperar a resposta 200 e'
//      impossivel: o cron morreria em 2min e o trabalho continuaria no
//      servidor, sem ninguem para registrar o resultado.
//
// A CORRECAO: dispara pelo hostname interno com timeout CURTO e trata a
// resposta como aceite, nao como conclusao.
//   - 200/202 -> disparado e rodando em background (o pipeline se registra no
//                audit_logs no fim, com sap_pipeline_ok / sap_pipeline_parcial)
//   - -1 (timeout de 60s) -> o disparo chegou, o pipeline seguiu; tambem e'
//                aceite, porque o backend continua processando a requisicao
//                depois que o cliente desiste
//   - 4xx/5xx -> falha de verdade: LANCA, e o Skip registra o cron como `failed`
//
// O acompanhamento e' pelo audit_logs (`sap_pipeline_ok`), que ja gravava o
// resultado de cada execucao. O cron nao tenta mais ser o relatorio.
//
// NAO aumentar esse timeout para >60s: nao serve para esperar o pipeline, so
// para confirmar que o disparo foi aceito. O cron do Skip segura a instancia
// por 30min e matar o callback no meio nao interrompe o trabalho em background
// — mas mantem o log limpo.
cronAdd('sap_pipeline_diario', '15 11 * * 1-6', () => {
  const INICIO = new Date().toISOString()
  let statusCode = 0
  let aceito = false
  let motivo = ''

  try {
    const res = $http.send({
      url: 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1/admin/pipeline/rodar',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
      },
      body: JSON.stringify({ source: 'cron' }),
      // So confirma o ACEITE do disparo (ver o bloco acima).
      timeout: 60,
    })
    statusCode = Number(res.statusCode) || 0
    if (statusCode === 200 || statusCode === 202) {
      aceito = true
      motivo = 'HTTP ' + statusCode
    } else {
      motivo = 'HTTP ' + statusCode
    }
  } catch (err) {
    // Timeout de 60s com o pipeline rodando: o disparo FOI aceito.
    // Qualquer outra falha de transporte (DNS, conexao recusada) nao e'.
    const msg = String((err && err.message) || err)
    if (/timeout|deadline|i\/o timeout|context/i.test(msg)) {
      aceito = true
      motivo = 'disparo aceito (pipeline segue em background; cliente desistiu de esperar)'
    } else {
      motivo = msg.slice(0, 300)
    }
  }

  // Registra nos DOIS casos: o disparo precisa deixar rastro legivel no audit.
  try {
    const aCol = $app.findCollectionByNameOrId('audit_logs')
    const aRec = new Record(aCol)
    aRec.set('user_email', 'sistema@pipeline-diario')
    aRec.set('user_name', 'Pipeline Diario de Coletas')
    aRec.set('action', aceito ? 'sap_pipeline_disparado' : 'sap_pipeline_disparo_falhou')
    aRec.set(
      'details',
      'Cron as ' +
        INICIO +
        ': ' +
        motivo +
        (aceito
          ? '. Resultado sera registrado como sap_pipeline_ok/sap_pipeline_parcial ao terminar.'
          : '. NENHUMA etapa rodou — disparar manualmente.'),
    )
    $app.save(aRec)
  } catch (logErr) {
    console.warn('[sap_pipeline_diario] audit do disparo falhou: ' + String(logErr))
  }

  if (!aceito) {
    // Lancar faz o Skip marcar o cron como `failed` — sem isto, uma falha de
    // disparo aparece como `ok` no log e ninguem descobre.
    console.error('[sap_pipeline_diario] disparo NAO aceito: ' + motivo)
    throw new Error('pipeline nao aceitou o disparo: ' + motivo)
  }

  console.log('[sap_pipeline_diario] ' + motivo)
})
