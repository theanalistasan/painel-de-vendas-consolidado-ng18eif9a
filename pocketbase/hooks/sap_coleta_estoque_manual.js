// POST /backend/v1/admin/estoque/coletar-sap
// Disparo manual da coleta de Estoque Real / Estoque Faltante no SAP B1.
// Mesma logica do cron 'sap_coleta_estoque_real' (a regra de escopo do Skip nao
// permite compartilhar helpers entre callbacks, por isso a duplicacao).
//
// Autorizacao: superusuario, usuario com role=admin, ou segredo SAP_SYNC_KEY
// no header X-Sap-Sync-Key (o mesmo usado pela coleta de Pedidos em Aberto).
//
// Body opcional:
//   { "dryRun": true }              -> consulta e devolve a amostra, sem tocar a base.
//   { "dryRun": true, "limitePaginas": 3 } -> so' as primeiras N paginas (teste rapido).
//   { "limitePaginas": 0 }          -> coleta completa (padrao)
//
// O Service Layer devolve no maximo 20 linhas por execucao: a base completa (5.594
// linhas) exige ~280 paginas de 19 e leva ~150 s. Se o gateway cortar a conexao
// antes disso, a base NAO e' alterada (a gravacao so' acontece no fim) e o caminho
// e' deixar o cron de 08:45/12:45/16:45 rodar.

routerAdd('POST', '/backend/v1/admin/estoque/coletar-sap', (e) => {
  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (bErr) {
    body = {}
  }
  const DRY_RUN = body.dryRun === true
  const LIMITE_PAGINAS = Number(body.limitePaginas) > 0 ? Number(body.limitePaginas) : 0

  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (saErr) {
    autorizado = false
  }
  if (!autorizado && e.auth) {
    try {
      if (String(e.auth.getString('role') || '').toLowerCase() === 'admin') autorizado = true
    } catch (roleErr) {
      autorizado = false
    }
  }
  if (!autorizado) {
    const expectedKey = $secrets.get('SAP_SYNC_KEY') || ''
    const gotKey = e.request.header.get('X-Sap-Sync-Key') || ''
    if (expectedKey && gotKey === expectedKey) autorizado = true
  }
  if (!autorizado) {
    return e.forbiddenError(
      'Acesso restrito: admin do painel ou chave de sincronizacao (X-Sap-Sync-Key).',
    )
  }

  const startedAt = Date.now()
  const inicioIso = new Date().toISOString()

  // JANELA SAP (regra do Silvio, 13/12/2026): somente seg-sab, 08:00-20:00 BRT.
  // Fora disso responde 409 e nao abre sessao no SAP.
  const _jw = (function () {
    const b = new Date(Date.now() - 3 * 60 * 60 * 1000)
    const d = b.getUTCDay()
    const h = b.getUTCHours()
    return { ok: d >= 1 && d <= 6 && h >= 8 && h < 20, d: d, h: h }
  })()
  if (!_jw.ok) {
    console.log('[janela-sap] coleta de estoque bloqueada: dia ' + _jw.d + ' ' + _jw.h + 'h BRT')
    return e.json(409, {
      error: 'Fora da janela de comunicacao com o SAP B1 (segunda a sabado, 08:00-20:00 BRT).',
      janela: 'seg-sab 08:00-20:00 BRT',
      agora_brt: String(_jw.h).padStart(2, '0') + 'h do dia ' + _jw.d + ' (0=dom, 6=sab)',
      bloqueado: true,
    })
  }

  const SQL_CODE = 'EST_PAINEL'
  // O Service Layer devolve no máximo 20 linhas por execução: 20 por página
  // fecha a base de ~5.596 linhas em ~281 páginas (era TOP 19 -> ~295 idas).
  const TOP_N = 20
  const MIN_LINHAS = 1000
  // MAX_PAGINAS 600 -> 1500 (08/12/2026). Com 19 depósitos o teto antigo
  // (20 x 600 = 12.000 linhas) ficaria perto demais do movimento real e, ao
  // ultrapassar, a coleta NÃO trunca: lança erro e a base fica sem carga do dia.
  // 1500 páginas = 30.000 linhas de teto, com folga para o filtro de movimento.
  // O limite de TEMPO continua sendo o corredor HTTP de ~120 s, e é ele que o
  // filtro de movimento endereça — este teto só evita o erro seco.
  const MAX_PAGINAS = 1500

  const SQL_ESTOQUE =
    'SELECT TOP ' +
    TOP_N +
    ' T1."ItemCode" AS "codigo_item", T1."ItemName" AS "descricao_item",' +
    ' T1."FrgnName" AS "descricao_ingles", T1."MatGrp" AS "codigo_grupo",' +
    ' T1."ItmsGrpCod" AS "codigo_subgrupo", T2."ItmsGrpNam" AS "nome_subgrupo",' +
    ' T1."SWW" AS "item_code", T0."WhsCode" AS "deposito",' +
    ' T0."OnHand" AS "quantidade_estoque", T0."OnOrder" AS "em_transito",' +
    ' T0."IsCommited" AS "pedido_venda", T0."AvgPrice" AS "custo_item",' +
    ' T1."U_ULTIMAVENDA" AS "ultima_venda"' +
    ' FROM "OITM" T1' +
    ' LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode"' +
    ' LEFT JOIN "OITB" T2 ON T2."ItmsGrpCod" = T1."ItmsGrpCod"' +
    ' WHERE T1."validFor" = \'Y\'' +
    // ── DEPÓSITOS (08/12/2026, pedido do gerente comercial via Silvio) ──────
    // Antes: IN ('01','20') — só os dois de venda, 5.598 linhas.
    //
    // Agora: os 19 depósitos que o gerente quer ver no Estoque Real. MAS o
    // teto da coleta é TOP 20 x MAX_PAGINAS(600) = 12.000 linhas, e passar dele
    // não trunca: lança erro e a base FICA SEM CARGA. 2.797 itens x 19 = 53.143
    // linhas no pior caso, muito acima do teto.
    //
    // Saída: os dois de venda continuam vindo INTEIROS e os outros 17 só quando
    // têm movimento (OnHand, OnOrder ou IsCommited diferente de zero). É a
    // mesma regra que o Silvio deu para o Pedidos em Aberto, e ela corta a maior
    // parte das linhas vazias: um item sem nada no depósito não informa nada.
    //
    // CÓDIGOS: '01' e '20' são como estão no SAP; os SC têm ponto (3000.01) e
    // por isso precisam de comparação TEXTUAL — é o WhsCode real do OITW.
    //
    // IFNULL E NÃO COALESCE: o Service Layer do SAP B1 recusa COALESCE com
    // 'Invalid SQL syntax' (provado em 08/12 pela rota /diag/estoque-depositos:
    // IFNULL ACEITA e executa; COALESCE RECUSA 400 na MESMA cláusula). O
    // COALESCE que aparece nos outros hooks é SQLite do PocketBase, outro banco.
    " AND ( T0.\"WhsCode\" IN ('01','20')" +
    " OR ( T0.\"WhsCode\" IN ('02','03','11','12','30','80','90','100','110'," +
    "'3000.01','3000.02','3000.03','3000.11','3000.12','3000.30','3000.80'," +
    "'3000.90','3000.100','3000.110')" +
    ' AND ( IFNULL(T0.\"OnHand\",0) <> 0 OR IFNULL(T0.\"OnOrder\",0) <> 0' +
    ' OR IFNULL(T0.\"IsCommited\",0) <> 0 ) ) )' +
    ' AND T1."MatGrp" IN (1,2,4,5,30)' +
    ' AND (T1."ItemCode" > :pc OR (T1."ItemCode" = :pc AND T0."WhsCode" > :pw))' +
    ' ORDER BY T1."ItemCode", T0."WhsCode"'

  // ---- TRAVA DE CONCORRENCIA (04/12) ----------------------------------------
  // O cron do sistema e a chamada manual (inclusive a de um cron externo do
  // Neo) usam a MESMA consulta salva EST_PAINEL no SAP. Duas rodadas
  // simultaneas pisam no mesmo SqlText e no mesmo cursor: a que perde a
  // corrida morre no meio sem gravar e sem log de desfecho. O dry-run NAO
  // entra na trava, porque nao grava nada e serve justamente para diagnostico
  // enquanto outra coleta roda.
  // ---------------------------------------------------------------------------
  // LEASE CURTO + HEARTBEAT (04/12): 3 min renovados a cada 25 paginas.
  // Antes eram 10 min fixos: uma rodada que morria no meio prendia a trava os
  // 10 min e as seguintes recebiam 409 — exatamente o que houve 17:35Z e 17:46Z.
  const TRAVA_MINUTOS = 3
  let travaOk = false
  const soltarTrava = (desfecho) => {
    if (!travaOk) return
    travaOk = false
    try {
      $app
        .db()
        .newQuery(
          'UPDATE estoque_coleta_lock SET ativo = 0, mensagem = {:m}, updated_at = {:u} WHERE id = 1',
        )
        .bind({ m: String(desfecho).slice(0, 200), u: new Date().toISOString() })
        .execute()
    } catch (soltarErr) {
      console.log(
        '[atualizar-estoque] aviso: falha ao soltar a trava (manual) — ' +
          String(soltarErr.message || soltarErr),
      )
    }
  }

  // Renova o lease enquanto a rodada avanca (ver cron sap_coleta_estoque).
  const renovarTrava = () => {
    if (!travaOk) return
    try {
      $app
        .db()
        .newQuery('UPDATE estoque_coleta_lock SET expira_em = {:e}, updated_at = {:u} WHERE id = 1')
        .bind({
          e: new Date(Date.now() + TRAVA_MINUTOS * 60 * 1000).toISOString(),
          u: new Date().toISOString(),
        })
        .execute()
    } catch (_) {}
  }

  if (!DRY_RUN) {
    try {
      const tRows = arrayOf(
        new DynamicModel({ ativo: 0, mensagem: '', iniciado_em: '', expira_em: '' }),
      )
      $app
        .db()
        .newQuery(
          'SELECT ativo, mensagem, iniciado_em, expira_em FROM estoque_coleta_lock WHERE id = 1',
        )
        .all(tRows)
      const t = tRows.length > 0 ? tRows[0] : null
      const agora = new Date()
      let emAndamento = false
      if (t && Number(t.ativo) === 1 && t.expira_em) {
        const exp = new Date(String(t.expira_em))
        emAndamento = !isNaN(exp.getTime()) && exp.getTime() > agora.getTime()
      }
      if (t && Number(t.ativo) === 1 && !emAndamento && t.expira_em) {
        // Trava vencida ainda ativa = rodada anterior sem desfecho.
        console.log(
          '[atualizar-estoque] ORFA (manual): trava vencida de rodada sem desfecho — iniciada em ' +
            String(t.iniciado_em || '?') +
            ' (' +
            String(t.mensagem || '').slice(0, 120) +
            '), expirou em ' +
            String(t.expira_em || '?') +
            '. Liberando e seguindo.',
        )
      }
      if (emAndamento) {
        const desde = String(t.iniciado_em || '?')
        const quem = String(t.mensagem || '').slice(0, 120)
        let restaMin = TRAVA_MINUTOS
        try {
          const expMs = new Date(String(t.expira_em || '')).getTime()
          if (isFinite(expMs)) restaMin = Math.max(0, Math.ceil((expMs - agora.getTime()) / 60000))
        } catch (_) {}
        console.log(
          '[atualizar-estoque] IGNORADA (manual): coleta em andamento desde ' +
            desde +
            ' (' +
            quem +
            ').',
        )
        return e.json(409, {
          ok: false,
          etapa: 'coleta em andamento',
          detalhe:
            'Ja existe uma coleta de estoque rodando desde ' +
            desde +
            ' (' +
            quem +
            '). Aguarde ela terminar — o marcador expira em ate ' +
            restaMin +
            ' min.',
        })
      }
      const expiraEm = new Date(agora.getTime() + TRAVA_MINUTOS * 60 * 1000).toISOString()
      $app
        .db()
        .newQuery(
          'UPDATE estoque_coleta_lock SET ativo = 1, mensagem = {:m}, iniciado_em = {:i}, ' +
            'expira_em = {:e}, updated_at = {:u} WHERE id = 1',
        )
        .bind({
          m: 'coleta de estoque (manual)',
          i: inicioIso,
          e: expiraEm,
          u: agora.toISOString(),
        })
        .execute()
      travaOk = true
    } catch (travaErr) {
      console.log(
        '[atualizar-estoque] aviso: trava indisponivel (manual) — ' +
          String(travaErr.message || travaErr),
      )
    }
  }

  const falhar = (etapa, msg) => {
    const msgTxt = String(msg).slice(0, 800)
    // LOG OBRIGATORIO: console.log vai para o stream 'hooks' dos logs. Nunca
    // terminar uma chamada sem registro visivel em TODOS os desfechos.
    console.log(
      '[atualizar-estoque] FALHA (manual): ' +
        etapa +
        ' em ' +
        inicioIso +
        '. Base NAO alterada. Erro: ' +
        msgTxt,
    )
    $app.logger().error('sap_coleta_estoque_manual: ' + etapa, 'err', msg)
    soltarTrava('manual falhou: ' + etapa)
    return e.json(502, { ok: false, etapa: etapa, detalhe: String(msg).slice(0, 500) })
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

  const slCall = (method, path, bodyReq, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = {
      url: SAP_URL + path,
      method: method,
      headers: headers,
      timeout: timeout || 90,
    }
    if (bodyReq !== undefined && bodyReq !== null) opts.body = JSON.stringify(bodyReq)
    const res = $http.send(opts)
    let json = null
    try {
      json = res.json
    } catch (pErr) {
      json = null
    }
    return { status: res.statusCode, json: json, raw: String(res.raw || '') }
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
      /* sessao expira sozinha */
    }
  }

  // LOG DE INICIO (visivel no stream hooks).
  console.log('[atualizar-estoque] INICIO da coleta manual em ' + inicioIso)

  // 2) CONSULTA SALVA DE CODIGO FIXO (cria uma vez; depois so' PATCH)
  let estadoConsulta = ''
  try {
    const atual = slCall('GET', "/SQLQueries('" + SQL_CODE + "')", null, 60)
    if (atual.status === 200 && atual.json) {
      const textoAtual = String(atual.json.SqlText || '')
        .replace(/\s+/g, ' ')
        .trim()
      const textoNovo = SQL_ESTOQUE.replace(/\s+/g, ' ').trim()
      if (textoAtual === textoNovo) {
        estadoConsulta = 'mantida'
      } else {
        const p = slCall('PATCH', "/SQLQueries('" + SQL_CODE + "')", { SqlText: SQL_ESTOQUE }, 60)
        if (p.status !== 200 && p.status !== 204) {
          throw new Error('PATCH HTTP ' + p.status + ' — ' + p.raw.slice(0, 300))
        }
        estadoConsulta = 'atualizada'
      }
    } else {
      const c = slCall(
        'POST',
        '/SQLQueries',
        { SqlCode: SQL_CODE, SqlName: SQL_CODE, SqlText: SQL_ESTOQUE },
        60,
      )
      if (c.status !== 200 && c.status !== 201) {
        const p2 = slCall('PATCH', "/SQLQueries('" + SQL_CODE + "')", { SqlText: SQL_ESTOQUE }, 60)
        if (p2.status !== 200 && p2.status !== 204) {
          throw new Error(
            'criacao HTTP ' + c.status + ' (' + c.raw.slice(0, 200) + ') / PATCH HTTP ' + p2.status,
          )
        }
        estadoConsulta = 'atualizada'
      } else {
        estadoConsulta = 'criada'
      }
    }
  } catch (qErr) {
    logout()
    return falhar('Preparo da consulta ' + SQL_CODE, String(qErr.message || qErr))
  }

  // 3) NOME DO GRUPO DE MATERIAL via entidade REST (OMGP e' bloqueada no SQL)
  const grupos = {}
  try {
    let gskip = 0
    for (let gp = 0; gp < 30; gp++) {
      const g = slCall('GET', '/MaterialGroups?$skip=' + gskip, null, 60)
      if (g.status !== 200) throw new Error('HTTP ' + g.status + ' — ' + g.raw.slice(0, 200))
      const vals = (g.json && g.json.value) || []
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) {
        grupos[String(vals[i].MaterialGroupCode || '').trim()] = String(vals[i].Description || '')
      }
      gskip += vals.length
    }
    if (!Object.keys(grupos).length) throw new Error('MaterialGroups devolveu vazio')
  } catch (gErr) {
    logout()
    return falhar('GET /MaterialGroups', String(gErr.message || gErr))
  }

  // 4) PAGINACAO POR KEYSET
  const rows = []
  let pagina = 0
  let pc = ''
  let pw = ''
  const tColeta = Date.now()
  try {
    for (pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
      // EST_PAINEL referencia :pc DUAS vezes no SQL (> e =) e :pw uma vez: o
      // Service Layer casa ParamList com as OCORRENCIAS, na ordem. Com 2 pares
      // (pc,pw) a pagina com ItemCode de acento/espaco volta 400/704; com 3
      // pares (pc,pc,pw) responde 200. O formato de 2 pares fica na 2a tentativa.
      // CAUSA RAIZ MEDIDA (04/12, testado direto no SAP): o Service Layer
      // RECUSA caractere nao-ASCII no ParamList -- devolve 400/704
      // "Parameter error". Parar na pagina 242 era o ItemCode
      // "REMESSA EXPOSICAO" (com C-cedilha e til), fixo na base: todo ciclo
      // morria no mesmo ponto. Enviando o cursor SEM acento a consulta
      // responde 200 e devolve as MESMAS linhas (o banco compara sem
      // diferenciar acentuacao) -- validado: pc='REMESSA EXPOSICAO' retornou
      // o item "REMESSA EXPOSICAO" com C-cedilha.
      const semAcento = (s) => {
        const t = String(s)
        try {
          if (typeof t.normalize === 'function') {
            return t.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          }
        } catch (_) {}
        const mapa = {
          À: 'A',
          Á: 'A',
          Â: 'A',
          Ã: 'A',
          Ä: 'A',
          È: 'E',
          É: 'E',
          Ê: 'E',
          Ë: 'E',
          Ì: 'I',
          Í: 'I',
          Î: 'I',
          Ï: 'I',
          Ò: 'O',
          Ó: 'O',
          Ô: 'O',
          Õ: 'O',
          Ö: 'O',
          Ù: 'U',
          Ú: 'U',
          Û: 'U',
          Ü: 'U',
          Ç: 'C',
          Ñ: 'N',
          à: 'A',
          á: 'A',
          â: 'A',
          ã: 'A',
          ä: 'A',
          è: 'E',
          é: 'E',
          ê: 'E',
          ë: 'E',
          ì: 'I',
          í: 'I',
          î: 'I',
          ï: 'I',
          ò: 'O',
          ó: 'O',
          ô: 'O',
          õ: 'O',
          ö: 'O',
          ù: 'U',
          ú: 'U',
          û: 'U',
          ü: 'U',
          ç: 'C',
          ñ: 'N',
        }
        return t.replace(/[^\x00-\x7F]/g, (ch) => mapa[ch] || ch)
      }
      const escParam = (v) => semAcento(v).replace(/'/g, "''")
      const param = "pc='" + escParam(pc) + "'&pc='" + escParam(pc) + "'&pw='" + escParam(pw) + "'"
      const param2 = "pc='" + escParam(pc) + "'&pw='" + escParam(pw) + "'"
      // RETRY TRANSIENTE: uma unica falha 4xx/5xx na fronteira do keyset nao
      // derruba a rodada inteira. Uma segunda falha CONSECUTIVA no MESMO
      // cursor encerra a coleta.
      let r = null
      let ultimaFalha = ''
      for (let tent = 1; tent <= 2; tent++) {
        r = slCall(
          'POST',
          "/SQLQueries('" + SQL_CODE + "')/List",
          { ParamList: tent === 1 ? param : param2 },
          90,
        )
        if (r.status === 200) break
        ultimaFalha = 'pagina ' + pagina + ' HTTP ' + r.status + ' — ' + r.raw.slice(0, 300)
        console.log(
          '[atualizar-estoque] pagina ' +
            pagina +
            ' falhou (tentativa ' +
            tent +
            '): HTTP ' +
            r.status +
            '. Cursor: pc=' +
            JSON.stringify(pc) +
            ' pw=' +
            JSON.stringify(pw) +
            '. Repetindo imediatamente.',
        )
        r = null
      }
      if (r === null) throw new Error(ultimaFalha)
      const vals = (r.json && r.json.value) || (Array.isArray(r.json) ? r.json : [])
      if (!vals.length) break
      for (let i = 0; i < vals.length; i++) rows.push(vals[i])
      const ult = vals[vals.length - 1]
      pc = String(ult.codigo_item || '')
      pw = String(ult.deposito || '')
      if (pagina % 25 === 0) renovarTrava()
      if (LIMITE_PAGINAS && pagina >= LIMITE_PAGINAS) break
      if (vals.length < TOP_N) break
    }
    if (!LIMITE_PAGINAS && pagina > MAX_PAGINAS) {
      throw new Error('limite de ' + MAX_PAGINAS + ' paginas atingido')
    }
  } catch (lErr) {
    logout()
    return falhar('Execucao da consulta ' + SQL_CODE, String(lErr.message || lErr))
  }
  const duracaoColeta = Date.now() - tColeta

  // 5) GUARDA anti-base-vazia (nao vale para amostra limitada)
  if (!rows.length) {
    logout()
    return falhar('Retorno vazio', 'SAP retornou 0 linha. Base NAO alterada.')
  }
  if (!LIMITE_PAGINAS && rows.length < MIN_LINHAS) {
    logout()
    return falhar(
      'Retorno parcial',
      'SAP retornou ' + rows.length + ' linha(s). Base NAO alterada.',
    )
  }

  // 6) MAPEAMENTO
  const num = (v) => {
    const n = Number(v)
    return isFinite(n) ? n : 0
  }
  const dataCurta = (v) => {
    const s = String(v || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return ''
    return s.slice(0, 10) + ' 00:00:00.000Z'
  }
  const depositoNorm = (v) => {
    const s = String(v || '').trim()
    // CORRIGIDO 08/12/2026 — BUG QUE COLAPSARIA OS 10 DEPÓSITOS SC.
    // Antes: parseInt('3000.01', 10) === 3000. Todos os 3000.xx viravam o
    // MESMO deposito '3000' e caíam na mesma chave `vistos[codigo+'||'+dep]`:
    // 9 de 10 linhas eram descartadas em silêncio (last write wins).
    // É a mesma classe do UNIQUE(codigo_item) que zerou o depósito 20 em 27/11.
    // Agora só o INTEIRO perde o zero à esquerda ('01' -> '1'); código com
    // ponto fica como veio ('3000.01' continua '3000.01').
    if (!s) return ''
    return /^\d+$/.test(s) ? String(parseInt(s, 10)) : s
  }

  const registros = []
  const vistos = {}
  const codigosVistos = {}
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const codigo = String(r.codigo_item || '').trim()
    if (!codigo) continue
    const dep = depositoNorm(r.deposito)
    const chave = codigo + '||' + dep
    if (vistos[chave]) continue
    vistos[chave] = 1
    codigosVistos[codigo] = 1
    const cg = String(r.codigo_grupo == null ? '' : r.codigo_grupo).trim()
    registros.push({
      codigo_item: codigo,
      descricao_item: String(r.descricao_item || ''),
      descricao_ingles: String(r.descricao_ingles || ''),
      codigo_grupo: cg,
      nome_grupo: String(grupos[cg] || ''),
      codigo_subgrupo: String(r.codigo_subgrupo == null ? '' : r.codigo_subgrupo),
      nome_subgrupo: String(r.nome_subgrupo || ''),
      item_code: String(r.item_code || ''),
      deposito: dep,
      quantidade_estoque: num(r.quantidade_estoque),
      em_transito: num(r.em_transito),
      pedido_venda: num(r.pedido_venda),
      estoque_liquido: num(r.quantidade_estoque) - num(r.pedido_venda),
      custo_item: num(r.custo_item),
      ultima_venda: dataCurta(r.ultima_venda),
    })
  }
  const itens = Object.keys(codigosVistos).length

  if (DRY_RUN) {
    logout()
    return e.json(200, {
      ok: true,
      dryRun: true,
      consulta: estadoConsulta,
      paginas: pagina,
      linhasSap: rows.length,
      registros: registros.length,
      itens: itens,
      grupos: Object.keys(grupos).length,
      somaEstoque: Math.round(registros.reduce((s, r) => s + r.quantidade_estoque, 0) * 100) / 100,
      somaTransito: Math.round(registros.reduce((s, r) => s + r.em_transito, 0) * 100) / 100,
      valorImobilizado:
        Math.round(registros.reduce((s, r) => s + r.quantidade_estoque * r.custo_item, 0) * 100) /
        100,
      amostra: registros.slice(0, 5),
      duracaoColetaMs: duracaoColeta,
      duracaoMs: Date.now() - startedAt,
    })
  }

  if (LIMITE_PAGINAS) {
    logout()
    soltarTrava('coleta parcial recusada (limitePaginas sem dryRun)')
    return e.json(400, {
      ok: false,
      etapa: 'Coleta parcial',
      detalhe:
        'limitePaginas so e valido com dryRun=true — a gravacao substitui a base inteira ' +
        'e precisa das ' +
        rows.length +
        '+ linhas completas.',
    })
  }

  // 7) GRAVACAO — substituicao atomica (sem historico)
  let gravados = 0
  const agoraIso = new Date().toISOString()
  try {
    const col = $app.findCollectionByNameOrId('estoque_sap')
    $app.runInTransaction((txApp) => {
      txApp.db().newQuery('DELETE FROM estoque_sap').execute()
      for (let i = 0; i < registros.length; i++) {
        const r = registros[i]
        const rec = new Record(col)
        rec.set('codigo_item', r.codigo_item)
        if (r.descricao_item) rec.set('descricao_item', r.descricao_item)
        if (r.descricao_ingles) rec.set('descricao_ingles', r.descricao_ingles)
        if (r.codigo_grupo) rec.set('codigo_grupo', r.codigo_grupo)
        if (r.nome_grupo) rec.set('nome_grupo', r.nome_grupo)
        if (r.codigo_subgrupo) rec.set('codigo_subgrupo', r.codigo_subgrupo)
        if (r.nome_subgrupo) rec.set('nome_subgrupo', r.nome_subgrupo)
        if (r.item_code) rec.set('item_code', r.item_code)
        rec.set('deposito', r.deposito)
        rec.set('grupo_item', r.codigo_item)
        rec.set('quantidade_estoque', r.quantidade_estoque)
        rec.set('em_transito', r.em_transito)
        rec.set('pedido_venda', r.pedido_venda)
        rec.set('estoque_liquido', r.estoque_liquido)
        rec.set('custo_item', r.custo_item)
        if (r.ultima_venda) rec.set('ultima_venda', r.ultima_venda)
        rec.set('data_carga', agoraIso)
        txApp.save(rec)
        gravados++
      }
    })
  } catch (txErr) {
    logout()
    return falhar('Gravacao (transacao revertida)', String(txErr.message || txErr))
  }

  logout()

  console.log(
    '[atualizar-estoque] OK (manual): ' +
      gravados +
      ' linhas gravadas, ' +
      itens +
      ' item/deposito, ' +
      pagina +
      ' paginas, ' +
      (Date.now() - startedAt) +
      'ms.',
  )
  try {
    const aCol = $app.findCollectionByNameOrId('audit_logs')
    const aRec = new Record(aCol)
    aRec.set('user_email', (e.auth && e.auth.getString('email')) || 'manual@sap-estoque')
    aRec.set('user_name', 'Coleta manual SAP B1 Estoque')
    aRec.set('action', 'sap_coleta_estoque_manual')
    aRec.set(
      'details',
      'Coleta manual em ' +
        inicioIso +
        ': ' +
        gravados +
        ' linhas gravadas (' +
        itens +
        ' item/deposito, ' +
        pagina +
        ' paginas).',
    )
    $app.save(aRec)
  } catch (logErr) {
    $app.logger().warn('sap_coleta_estoque_manual: audit_logs', 'err', String(logErr))
  }

  // 8) HISTORICO DA COLETA — validacao incremental (mesma regra do cron).
  // Sem isto, "a rodada trouxe o mesmo de antes?" so' se responde abrindo a
  // base e comparando na mao. A variacao de linhas e' o sinal que a guarda
  // MIN_LINHAS nao pega: uma pagina perdida devolve 200 linhas a menos e passa.
  const somaSaldo = Math.round(registros.reduce((s, r) => s + r.estoque_liquido, 0) * 100) / 100
  const semSaldo = registros.filter((r) => r.estoque_liquido === null).length
  const depositosPresentes = {}
  for (let i = 0; i < registros.length; i++) depositosPresentes[registros[i].deposito] = 1

  let variacaoLinhas = 0
  let variacaoSaldo = 0
  let obsHistorico = 'Primeira rodada registrada'
  try {
    const prev = arrayOf(
      new DynamicModel({ linhas: 0, soma_saldo: 0, inserido_em: '', origem: '' }),
    )
    $app
      .db()
      .newQuery(
        'SELECT linhas, soma_saldo, inserido_em, origem FROM estoque_coleta_historico ' +
          "WHERE resultado = 'ok' ORDER BY inserido_em DESC LIMIT 1",
      )
      .all(prev)
    if (prev.length > 0) {
      variacaoLinhas = gravados - Number(prev[0].linhas || 0)
      variacaoSaldo = Math.round((somaSaldo - Number(prev[0].soma_saldo || 0)) * 100) / 100
      const pct =
        Number(prev[0].linhas) > 0
          ? Math.round((variacaoLinhas / Number(prev[0].linhas)) * 1000) / 10
          : 0
      obsHistorico =
        'vs. ' +
        String(prev[0].origem || '?') +
        ' de ' +
        String(prev[0].inserido_em || '?')
          .slice(0, 16)
          .replace('T', ' ') +
        ': ' +
        (variacaoLinhas >= 0 ? '+' : '') +
        variacaoLinhas +
        ' linhas (' +
        (pct >= 0 ? '+' : '') +
        pct +
        '%), saldo ' +
        (variacaoSaldo >= 0 ? '+' : '') +
        variacaoSaldo
    }
  } catch (histErr) {
    console.log(
      '[atualizar-estoque] aviso: nao consegui ler o historico (manual) — ' +
        String(histErr.message || histErr),
    )
  }

  try {
    $app
      .db()
      .newQuery(
        'INSERT INTO estoque_coleta_historico (id, origem, resultado, linhas, itens, depositos, ' +
          'soma_estoque, soma_transito, soma_confirmado, soma_saldo, sem_saldo, paginas, duracao_ms, ' +
          'variacao_linhas, variacao_saldo, observacao, data_carga, inserido_em) ' +
          'VALUES ({:id}, {:origem}, {:resultado}, {:linhas}, {:itens}, {:dep}, ' +
          '{:se}, {:st}, {:sc}, {:ss}, {:sem}, {:pag}, {:dur}, ' +
          '{:vl}, {:vs}, {:obs}, {:dc}, {:ie})',
      )
      .bind({
        id: 'manual-' + inicioIso,
        origem: 'manual',
        resultado: 'ok',
        linhas: gravados,
        itens: itens,
        dep: Object.keys(depositosPresentes).length,
        se: Math.round(registros.reduce((s, r) => s + r.quantidade_estoque, 0) * 100) / 100,
        st: Math.round(registros.reduce((s, r) => s + r.em_transito, 0) * 100) / 100,
        sc: Math.round(registros.reduce((s, r) => s + r.pedido_venda, 0) * 100) / 100,
        ss: somaSaldo,
        sem: semSaldo,
        pag: pagina,
        dur: Date.now() - startedAt,
        vl: variacaoLinhas,
        vs: variacaoSaldo,
        obs: obsHistorico,
        dc: agoraIso,
        ie: inicioIso,
      })
      .execute()
    console.log('[atualizar-estoque] HISTORICO (manual): ' + obsHistorico)
  } catch (insErr) {
    console.log(
      '[atualizar-estoque] aviso: falha ao gravar o historico (manual) — ' +
        String(insErr.message || insErr),
    )
  }

  soltarTrava('ultima coleta ok (manual): ' + gravados + ' linhas')

  return e.json(200, {
    ok: true,
    consulta: estadoConsulta,
    paginas: pagina,
    linhasSap: rows.length,
    gravados: gravados,
    itens: itens,
    somaEstoque: Math.round(registros.reduce((s, r) => s + r.quantidade_estoque, 0) * 100) / 100,
    somaTransito: Math.round(registros.reduce((s, r) => s + r.em_transito, 0) * 100) / 100,
    valorImobilizado:
      Math.round(registros.reduce((s, r) => s + r.quantidade_estoque * r.custo_item, 0) * 100) /
      100,
    duracaoColetaMs: duracaoColeta,
    duracaoMs: Date.now() - startedAt,
  })
})
