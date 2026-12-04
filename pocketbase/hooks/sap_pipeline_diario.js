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
//   5. Tipos de Cliente       ~114s
//   total medido em 04/12/2026: 432s (7min12s), dentro do teto de 30min do cron.
//
// POR QUE ESSA ORDEM: a consolidacao grava muito e roda sozinha no inicio; as
// coletas leves (estoque e pedidos) ficam no meio e a mais pesada (tipos, 114s)
// fecha a fila, para nada disputar escrita com ela.
//
// HORARIO: 08:15 BRT fica fora da janela proibida do Silvio (nada entre 20h e
// 08h BRT). Uma rodada por dia, de proposito: cada coleta ja SUBSTITUI a base
// inteira, entao rodada extra so gera carga de escrita sem dado novo.
//
// DUAS PORTAS PARA A MESMA LOGICA (sem duplicar):
//   - POST /backend/v1/admin/pipeline/rodar  -> disparo manual (admin ou a
//     chave X-Sap-Sync-Key). Serve para diagnostico e para o botao futuro.
//   - cron 'sap_pipeline_diario'             -> chama essa MESMA rota por
//     127.0.0.1 as 08:15 BRT.
// A logica vive UMA vez, na rota. O cron so dispara.
//
// PRE-REQUISITO MEDIDO (04/12/2026): um cron ALCANCA as rotas por 127.0.0.1 —
// o cron antigo do NetSales escreveu no cursor as 19:01 com disparo das 19:00.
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
  // ENDERECO DAS CHAMADAS INTERNAS — medido em 04/12/2026: '127.0.0.1:8090'
  // NAO responde a partir deste hook ('dial tcp 127.0.0.1:8090: i/o timeout' em
  // 30s, todas as etapas falhando). O endereco que funciona e o interno da
  // propria instancia (o mesmo que o backend usa para si). Fica dentro da rede
  // da plataforma, sem passar pela internet.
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

    // A coleta e por lotes: uma chamada por lote, ate concluir.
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

    // Cada /step processa um lote. O teto de lote e folgado; o teto de tempo
    // e o que manda: se passar de 13 min, paramos e o proximo /step retoma.
    for (let i = 0; i < 400; i++) {
      if (semTempo()) {
        return { ok: false, etapa: 'lotes', erro: 'teto de tempo', lotes_totais: lotes }
      }
      const s = chamar('POST', '/vendas/consolidar/step', {}, 100)
      if (s.status !== 200) {
        return { ok: false, etapa: 'lotes', http: s.status, erro: s.erro || null }
      }
      const st = (s.json && s.json.status) || {}
      if (s.json && s.json.done) {
        return { ok: true, lotes: lotes, registros: st.registros_processados }
      }
      if (st.status === 'completed') {
        return { ok: true, lotes: lotes, registros: st.registros_processados }
      }
      if (st.status === 'error') {
        return { ok: false, etapa: 'lotes', erro: String(st.erro || '').slice(0, 300) }
      }
    }
    return { ok: false, etapa: 'lotes', erro: 'nao concluiu em 400 lotes' }
  }

  // ── ETAPAS 3 a 5: as tres rotas admin de coleta (uma chamada cada) ───────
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
            : j.linhasSap !== undefined
              ? j.linhasSap + ' linhas SAP'
              : '',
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

  // A ordem importa: consolidacao sozinha no inicio, a etapa mais pesada no fim.
  //
  // TIMEOUTS (medidos em 04/12/2026 — nao apertar sem medir de novo):
  //   Pedidos       32s  -> 300s de folga
  //   Estoque       62s  -> 300s
  //   Tipos Cliente 114s -> 300s (com 110s esta etapa falhava SEMPRE: 114 > 110.
  //   Era o defeito mais caro, porque e a base do filtro de Tipo de Cliente.)
  // O teto real e o TETO_MS acima; o timeout por chamada so precisa ser maior
  // que a etapa mais lenta vista.
  cronometrar('netsales', etapaNetsales)
  cronometrar('consolidacao', etapaConsolidacao)
  cronometrar('estoque', () => etapaRota('/admin/estoque/coletar-sap', 300))
  cronometrar('pedidos', () => etapaRota('/admin/pedidos-abertos/coletar-sap', 300))
  cronometrar('tipos_cliente', () => etapaRota('/admin/tipos-cliente/coletar-sap', 300))

  const total = Date.now() - startedAt
  const falhas = etapas.filter((x) => !x.ok).length

  let resumo = ''
  for (let i = 0; i < etapas.length; i++) {
    resumo += (i ? ' | ' : '') + etapas[i].etapa + '=' + (etapas[i].ok ? 'ok' : 'FALHA')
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
      (falhas ? falhas + ' etapa(s) com falha.' : 'Todas as etapas concluidas.') +
      (viaChave ? ' (via chave de servico)' : ' (manual)'),
  )

  return e.json(200, { ok: falhas === 0, total_ms: total, etapas: etapas })
})

// ─── O CRON: so dispara a rota acima, as 08:15 BRT (11:15 UTC), seg-sab ───
cronAdd('sap_pipeline_diario', '15 11 * * 1-6', () => {
  try {
    const res = $http.send({
      url: 'http://127.0.0.1:8090/backend/v1/admin/pipeline/rodar',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
      },
      body: JSON.stringify({ source: 'cron' }),
      // O pipeline inteiro leva ~7min hoje; 25 min de teto cobre com folga e
      // fica abaixo do limite de 30 min que o Skip segura a instancia.
      timeout: 1500,
    })
    console.log('[sap_pipeline_diario] HTTP ' + res.statusCode)
  } catch (err) {
    console.error('[sap_pipeline_diario] falhou: ' + String(err.message || err))
  }
})
