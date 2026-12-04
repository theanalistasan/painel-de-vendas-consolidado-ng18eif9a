// Consolidacao automatica das vendas, encadeada a carga do NetSales.
//
// PROBLEMA QUE RESOLVE (medido em 04/12/2026): a coleta do NetSales grava em
// `netsales` (staging), mas o painel le `vendas`. Sem alguem clicar em
// "Consolidar Vendas Agora", a base consolida fica para tras — naquele dia
// ficou 6h defasada com o staging ja atualizado.
//
// COMO FUNCIONA: o cron do netSales (`netsales_sap_coleta`, 11/15/19 UTC) faz UMA
// fase por execucao e pode nao terminar a gravacao na mesma rodada. Por isso este
// job roda DEPOIS dele e so age quando ha trabalho real:
//   1. se a gravacao do NetSales terminou e `vendas` nao foi consolidada depois
//      -> inicia a consolidacao
//   2. se ja existe consolidacao em andamento -> continua um lote
//   3. caso contrario -> nao faz nada (idempotente, sem custo)
//
// GUARDA ANTI-CORRIDA: usa o mesmo CAS de `vendas_consolidacao_status` do
// consolidar_vendas.js. Se um operador estiver consolidando pela tela, este job
// apenas continua os lotes — nunca inicia uma segunda em paralelo.
//
// HORARIO: 25 11,15,19 UTC = 08:25 / 12:25 / 16:25 BRT, 25 min depois da coleta
// do NetSales comecar. Respeita a regra permanente do Silvio (nada entre 20h e
// 08h BRT) porque 11,15,19 UTC = 08,12,16 BRT.
//
// ESCOPO DO SKIP: tudo dentro do callback. Nenhum helper no topo (o deploy
// rejeita o arquivo com "Hook scoping error").
cronAdd('netsales_consolidar_auto', '25 11,15,19 * * 1-6', () => {
  const startedAt = Date.now()
  const agoraIso = new Date().toISOString()

  const logAction = (action, details) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@consolidacao-auto')
      aRec.set('user_name', 'Consolidacao Automatica')
      aRec.set('action', action)
      aRec.set('details', details)
      $app.save(aRec)
    } catch (logErr) {
      console.warn('[consolidar_auto] audit falhou:', String(logErr))
    }
  }

  // ---- Leitura do estado das duas pontas --------------------------------
  const lerStatus = () => {
    const r = arrayOf(
      new DynamicModel({
        status: '',
        etapa: '',
        lote_atual: 0,
        total_lotes: 0,
        data_carga: '',
        finished_at: '',
        updated_at: '',
      }),
    )
    $app
      .db()
      .newQuery(
        "SELECT COALESCE(status, '') AS status, COALESCE(etapa, '') AS etapa, " +
          'COALESCE(lote_atual, 0) AS lote_atual, COALESCE(total_lotes, 0) AS total_lotes, ' +
          "COALESCE(data_carga, '') AS data_carga, COALESCE(finished_at, '') AS finished_at, " +
          "COALESCE(updated_at, '') AS updated_at FROM vendas_consolidacao_status WHERE id = 1",
      )
      .all(r)
    if (!r.length) {
      return {
        status: 'idle',
        etapa: '',
        lote_atual: 0,
        total_lotes: 0,
        data_carga: '',
        finished_at: '',
        updated_at: '',
      }
    }
    return {
      status: String(r[0].status || 'idle'),
      etapa: String(r[0].etapa || ''),
      lote_atual: parseInt(r[0].lote_atual, 10) || 0,
      total_lotes: parseInt(r[0].total_lotes, 10) || 0,
      data_carga: String(r[0].data_carga || ''),
      finished_at: String(r[0].finished_at || ''),
      updated_at: String(r[0].updated_at || ''),
    }
  }

  // Ultima data_carga do staging: e o "trabalho novo" que justifica consolidar.
  const ultimaCargaStaging = () => {
    const r = arrayOf(new DynamicModel({ d: '' }))
    $app
      .db()
      .newQuery(
        "SELECT data_carga AS d FROM netsales WHERE data_carga IS NOT NULL AND data_carga != '' " +
          'ORDER BY data_carga DESC LIMIT 1',
      )
      .all(r)
    return r.length > 0 ? String(r[0].d || '') : ''
  }

  // Quantos registros o staging tem agora, para a guarda anti-base-vazia.
  const contarStaging = () => {
    try {
      return $app.countRecords('netsales')
    } catch (_) {
      return 0
    }
  }

  const setStatus = (campos) => {
    const sets = []
    const params = {}
    for (const k in campos) {
      sets.push(k + ' = {:' + k + '}')
      params[k] = campos[k]
    }
    sets.push('updated_at = {:upd}')
    params.upd = new Date().toISOString()
    $app
      .db()
      .newQuery('UPDATE vendas_consolidacao_status SET ' + sets.join(', ') + ' WHERE id = 1')
      .bind(params)
      .execute()
  }

  const st = lerStatus()
  const cargaStaging = ultimaCargaStaging()
  const totalStaging = contarStaging()

  // ---- Guarda anti-base-vazia ------------------------------------------
  // Consolidar com staging vazio apaga a base (o consolidador tem a propria
  // guarda, mas nao custa nao chegar la).
  if (totalStaging < 1000) {
    logAction(
      'consolidacao_auto_ignorada',
      'Staging com ' +
        totalStaging +
        ' registro(s) em ' +
        agoraIso +
        '. Consolidacao NAO disparada (guarda anti-base-vazia).',
    )
    return { ok: false, motivo: 'staging_vazio', totalStaging }
  }

  // ---- Caso 1: consolidacao ja em andamento -> continua um lote ---------
  if (st.status === 'in_progress') {
    let r = null
    try {
      r = $http.send({
        url: 'http://127.0.0.1:8090/backend/v1/vendas/consolidar/step',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
        },
        body: JSON.stringify({}),
        timeout: 100,
      })
    } catch (err) {
      return { ok: false, motivo: 'step_erro', detalhe: String(err).slice(0, 200) }
    }
    return {
      ok: true,
      acao: 'step',
      http: r.statusCode,
      lote: st.lote_atual,
      total: st.total_lotes,
      ms: Date.now() - startedAt,
    }
  }

  // ---- Caso 2: ha trabalho novo? ---------------------------------------
  // "Trabalho novo" = staging carregado DEPOIS da ultima consolidacao terminar.
  //
  // ATENCAO ao FORMATO (erro pego em 04/12/2026): os dois lados gravam datas em
  // formatos diferentes — a consolidacao usa ISO com 'T' e 'Z'
  // (2026-12-04T18:48:50.391Z) e o staging do NetSales usa o formato do
  // PocketBase com ESPACO (2026-12-04 18:45:25.769Z). Comparar as strings cruas
  // da 'T' > ' ' e bagunca a ordem: a consolidacao pareceria sempre mais nova
  // (nunca consolidaria de novo) ou sempre mais velha (consolidaria sem parar).
  // Normalizamos os dois para 'AAAA-MM-DD HH:MM:SS.mmm' antes de comparar.
  const normData = (s) =>
    String(s || '')
      .replace('T', ' ')
      .replace('Z', '')
      .trim()
  const marcoConsolidacao = normData(st.finished_at || st.data_carga || '')
  const cargaNorm = normData(cargaStaging)
  const temTrabalhoNovo = !!cargaNorm && (!marcoConsolidacao || cargaNorm > marcoConsolidacao)

  if (!temTrabalhoNovo) {
    return {
      ok: true,
      acao: 'nada_a_fazer',
      carga_staging: cargaStaging,
      consolidado_em: marcoConsolidacao,
      ms: Date.now() - startedAt,
    }
  }

  // ---- Inicia a consolidacao -------------------------------------------
  let resp = null
  try {
    resp = $http.send({
      url: 'http://127.0.0.1:8090/backend/v1/vendas/consolidar',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
      },
      body: JSON.stringify({}),
      timeout: 100,
    })
  } catch (err) {
    logAction(
      'consolidacao_auto_falha',
      'Falha ao iniciar a consolidacao em ' + agoraIso + ': ' + String(err).slice(0, 300),
    )
    return { ok: false, motivo: 'inicio_erro', detalhe: String(err).slice(0, 200) }
  }

  let corpo = null
  try {
    corpo = resp.json
  } catch (_) {
    corpo = null
  }

  // 409 = outra consolidacao venceu a corrida. Nao e erro: apenas seguimos.
  if (resp.statusCode === 409) {
    return { ok: true, acao: 'ja_em_andamento', http: 409, ms: Date.now() - startedAt }
  }

  logAction(
    'consolidacao_auto_iniciada',
    'Consolidacao automatica disparada em ' +
      agoraIso +
      ' (staging ' +
      totalStaging +
      ' registros, carga ' +
      cargaStaging +
      ', anterior ' +
      (marcoConsolidacao || 'nenhuma') +
      '). HTTP ' +
      resp.statusCode,
  )

  return {
    ok: true,
    acao: 'iniciada',
    http: resp.statusCode,
    total_staging: totalStaging,
    carga_staging: cargaStaging,
    consolidado_anterior: marcoConsolidacao,
    total_lotes: corpo && corpo.total_batches ? corpo.total_batches : null,
    ms: Date.now() - startedAt,
  }
})
