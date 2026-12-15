// CRON NET SALES 18:00 — segunda rodada do dia, com a de 08:15 como rede.
//
// PEDIDO DO SILVIO (15/12/2026): "Eu quero uma condicao. Se nao conseguir
// atualizar o NetSales as 18:00, rodar as 08:15."
//
// O QUE JA EXISTIA: o NetSales so subia uma vez por dia, dentro do
// `sap_pipeline_diario` (11:15 UTC = 08:15 BRT, seg-sab). A tela Importar
// mostra "Ultima importacao: <data>, <hora>" lendo o maior `data_carga` da
// colecao `netsales` (stats_counts.js) — e' esse carimbo que este cron move.
//
// O QUE ESTE ARQUIVO FAZ: roda a cadeia INTEIRA do NetSales as 18:00 BRT e
// SO REGISTRA SUCESSO SE O DADO CHEGOU NA BASE. Nao e' um "disparei e torci":
// cada passo devolve o proprio resultado e o cron so termina bem quando
// `gravar.concluido === true` e a consolidacao fecha.
//
// POR QUE ELE MESMO FAZ OS PASSOS (e nao dispara /admin/pipeline/rodar):
// o pipeline roda em background e o cliente HTTP e' cortado em 120 s — um
// disparo nao tem como saber se a carga funcionou. Aqui cada passo e' uma
// chamada curta e o cron SABE o resultado. Isso e' exatamente o que a
// "condicao" do Silvio exige: sem saber se falhou, nao existe fallback.
//
// A REDE DE SEGURANCA (a parte "rodar as 08:15"): o `sap_pipeline_diario`
// RODA TODO DIA, independente deste cron ter dado certo ou nao. Se as 18:00
// falharem, as 08:15 do dia seguinte coletam, gravam e consolidam de novo.
// Como a gravacao e' UPSERT por (chave_documento, codigo_item), rodar duas
// vezes no mesmo dia NAO duplica linha — so reescreve o que ja existe.
//
// LIMITE CONHECIDO: o pipeline das 08:15 roda seg-sab. Se a rodada de sabado
// 18:00 falhar, a proxima tentativa e' segunda 08:15 (a Service Layer nao e'
// acionada fora da janela seg-sab 08:00-20:00 BRT, regra de 13/12/2026).
//
// CONSOLIDACAO ENTRA AQUI: sem ela a tela nao muda. O `/netsales/gravar` so
// atualiza a colecao `netsales` (staging); quem transporta para `vendas` — a
// base que todo painel le — e' a consolidacao. As 18:00 o expediente ja
// fechou (17:30), entao o swap de tabela nao pega ninguem trabalhando.
//
// JANELA: 18:00 BRT = 21:00 UTC, dentro da janela SAP seg-sab 08:00-20:00.
// '5 21 * * 1-6' = uma execucao por dia, segunda a sabado, as 18:05 BRT.
//
// POR QUE 18:05 E NAO 18:00 EXATOS: o cron horario de Pedidos em Aberto e
// Estoque (`cron_pedidos_horario.js`, '0 11-22 * * 1-6') dispara as 21:00 UTC
// — o MESMO minuto. Ele leva de 40 a 142 s (medido em 14/12) escrevendo em
// `estoque_sap` e `pedidos_abertos`; a consolidacao daqui faz o swap da
// `vendas`, que e' o trabalho mais pesado de banco do sistema. Os dois juntos
// no mesmo minuto e' exatamente o cenario que derrubou a coleta em 07/12
// (SQLite tem um escritor por vez). 5 minutos de folga resolvem sem mudar
// nada do que foi pedido: o dado do NetSales do dia ja esta' la as 18:05.
//
// REGRA DE ESCOPO DO SKIP (PocketBase JSVM): nada no topo alem do cronAdd;
// todo helper vive DENTRO do callback, ou o deploy rejeita o arquivo.
cronAdd('netsales_18h', '5 21 * * 1-6', () => {
  const INICIO = new Date().toISOString()
  const BASE = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1'
  const CHAVE = $secrets.get('SAP_SYNC_KEY') || ''
  const t0 = Date.now()

  // Teto proprio: o cron do Skip segura a instancia por ate 30 min. Paramos
  // em 20 min para nunca ser morto no meio de uma gravacao.
  const TETO_MS = 20 * 60 * 1000
  const semTempo = () => Date.now() - t0 > TETO_MS

  // Rastro no audit_logs. NUNCA lanca: falhar o log nao pode derrubar a carga.
  const registrar = (action, details) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@netsales-18h')
      aRec.set('user_name', 'NetSales 18h')
      aRec.set('action', action)
      aRec.set('details', details)
      $app.save(aRec)
    } catch (_) {}
  }

  // Uma chamada POST ao backend local. NUNCA lanca: devolve o status.
  // status -1 = transporte estourou (o trabalho pode ter concluido no
  // servidor) — quem chama decide se repete o passo.
  const post = (caminho, corpo, timeout) => {
    try {
      const res = $http.send({
        url: BASE + caminho,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sap-Sync-Key': CHAVE },
        body: JSON.stringify(corpo || {}),
        timeout: timeout || 110,
      })
      let j = null
      try {
        j = res.json
      } catch (_) {
        j = null
      }
      return { status: Number(res.statusCode) || 0, json: j, erro: '' }
    } catch (err) {
      return { status: -1, json: null, erro: String(err.message || err).slice(0, 200) }
    }
  }

  // Fecha a rodada como FALHA: registra o motivo e LANCA, para o Skip marcar
  // o cron como `failed` (sem o throw, uma falha apareceria como `ok`).
  const falhar = (etapa, detalhe) => {
    registrar(
      'netsales_18h_falhou',
      'Cron as ' +
        INICIO +
        ': etapa ' +
        etapa +
        ' -> ' +
        detalhe +
        '. Nada foi perdido; o pipeline das 08:15 BRT roda de novo e recupera.',
    )
    throw new Error('netsales_18h falhou em ' + etapa + ': ' + detalhe)
  }

  // ── 1) COLETA (cursor resumivel: iniciar + step ate concluir) ──────────
  const agora = new Date()
  const ano = agora.getFullYear()
  const mes = agora.getMonth() + 1

  const ini = (() => {
    // ANTES DE INICIAR: `acao:iniciar` faz DELETE no staging SEM devolver 409
    // e SEM perguntar. Se outra coleta estiver rodando (pipeline das 08:15 ou
    // um clique manual), iniciar aqui apagaria o staging dela no meio. Por
    // isso o status e' consultado primeiro.
    const st = post('/netsales/cursor', { acao: 'status' }, 60)
    const est = (st.json && st.json.estado) || null
    if (est && String(est.status || '') === 'coletando') {
      // Coleta em andamento. So e' problema se for ANTIGA (lock preso); uma
      // recente vai terminar sozinha e gravar o dado.
      let idadeMin = 0
      try {
        const u = String(est.atualizado_em || est.iniciado_em || '')
        if (u) idadeMin = (Date.now() - new Date(u).getTime()) / 60000
      } catch (_) {
        idadeMin = 0
      }
      if (idadeMin < 25) {
        return {
          status: 409,
          json: null,
          erro: 'coleta em andamento ha ' + Math.round(idadeMin) + ' min',
        }
      }
      // Lock abandonado: segue e inicia uma rodada nova.
    }
    return post('/netsales/cursor', { acao: 'iniciar', ano: ano, mes: mes }, 60)
  })()
  if (ini.status === 409) {
    // Outra coleta em andamento (pipeline ou manual). Nao e' falha nossa:
    // o dado vai entrar por ela. Registra e encerra sem erro.
    registrar(
      'netsales_18h_ignorado',
      'Cron as ' +
        INICIO +
        ': coleta do NetSales ja em andamento (' +
        (ini.erro || 'HTTP 409') +
        '). Nada a fazer.',
    )
    return
  }
  if (ini.status !== 200) {
    falhar('cursor/iniciar', 'HTTP ' + ini.status + (ini.erro ? ' ' + ini.erro : ''))
  }

  let linhasLidas = null
  let concluiuColeta = false
  for (let i = 0; i < 200; i++) {
    if (semTempo()) falhar('cursor/step', 'teto de tempo de 20 min na coleta')
    const s = post('/netsales/cursor', { acao: 'step' }, 110)

    // Timeout de transporte nao significa falha: o step e' resumivel por
    // (chave, linha) e o trabalho foi gravado. Repete.
    if (s.status === -1) continue
    if (s.status !== 200) {
      falhar('cursor/step', 'HTTP ' + s.status + (s.erro ? ' ' + s.erro : ''))
    }

    const estado = (s.json && s.json.estado) || null
    if (estado && estado.linhas_lidas !== undefined) linhasLidas = estado.linhas_lidas
    if (estado && estado.status === 'erro') {
      falhar('cursor/step', 'coletor em erro: ' + String(estado.erro || '').slice(0, 200))
    }
    if (s.json && s.json.concluido) {
      concluiuColeta = true
      break
    }
  }
  if (!concluiuColeta) falhar('cursor/step', 'a coleta nao concluiu em 200 passos')

  // ── 2) GRAVACAO (upsert em `netsales`, nunca apaga o periodo) ──────────
  let inseridos = 0
  let atualizados = 0
  let concluiuGravar = false
  for (let i = 0; i < 60; i++) {
    if (semTempo()) falhar('gravar', 'teto de tempo de 20 min na gravacao')
    const g = post('/netsales/gravar', { acao: 'gravar' }, 110)

    if (g.status === -1) continue
    if (g.status !== 200) {
      falhar('gravar', 'HTTP ' + g.status + (g.erro ? ' ' + g.erro : ''))
    }
    const j = g.json || {}
    if (j.inseridos !== undefined) inseridos = j.inseridos
    if (j.atualizados !== undefined) atualizados = j.atualizados
    if (j.concluido === true) {
      concluiuGravar = true
      break
    }
  }
  // ESTA E' A CONDICAO DE VERDADE: sem `concluido`, o dado nao chegou na base
  // e o carimbo "Ultima importacao" nao avancou — entao e' falha.
  if (!concluiuGravar) falhar('gravar', 'a gravacao nao concluiu')

  // SEGUNDA CONDICAO — staging VAZIO tambem "conclui": com zero linhas o lote
  // volta vazio, o laco sai por `acabou = true` e a resposta diz
  // `concluido: true, inseridos: 0, atualizados: 0`. Isso NAO move o carimbo
  // `data_carga` de nenhuma linha, ou seja: a tela continuaria mostrando a
  // importacao anterior. Sucesso tem de significar ao menos uma linha tocada.
  if (inseridos + atualizados === 0) {
    falhar(
      'gravar',
      'nenhuma linha gravada (staging vazio: 0 inseridas, 0 atualizadas) — o carimbo nao avancou',
    )
  }

  // ── 3) CONSOLIDACAO (transporta `netsales` -> `vendas`) ────────────────
  const cons = post('/vendas/consolidar', {}, 100)
  if (cons.status !== 409 && cons.status !== 200) {
    falhar('consolidar/iniciar', 'HTTP ' + cons.status + (cons.erro ? ' ' + cons.erro : ''))
  }

  // 409 = ja havia consolidacao rodando; ela mesma transporta o que acabamos
  // de gravar. Segue sem iniciar outra.
  let consolidou = cons.status === 409
  if (cons.status === 200) {
    let timeoutsSeguidos = 0
    for (let i = 0; i < 500; i++) {
      if (semTempo()) falhar('consolidar/step', 'teto de tempo de 20 min na consolidacao')
      const s = post('/vendas/consolidar/step', {}, 100)

      if (s.status === -1) {
        // Lote pesado estourou o corredor de 100 s: o /step e' idempotente e
        // retoma de onde parou. Tolera ate 3 seguidos, como o pipeline diario.
        timeoutsSeguidos++
        if (timeoutsSeguidos >= 3) falhar('consolidar/step', '3 timeouts seguidos')
        continue
      }
      timeoutsSeguidos = 0
      if (s.status !== 200) {
        falhar('consolidar/step', 'HTTP ' + s.status + (s.erro ? ' ' + s.erro : ''))
      }
      const st = (s.json && s.json.status) || {}
      if (s.json && s.json.done) {
        consolidou = true
        break
      }
      if (st.status === 'completed' || st.status === 'idle') {
        consolidou = true
        break
      }
      if (st.status === 'error') {
        falhar('consolidar/step', 'status error: ' + String(st.erro || '').slice(0, 160))
      }
    }
  }
  if (!consolidou) falhar('consolidar/step', 'a consolidacao nao concluiu')

  // ── SUCESSO ────────────────────────────────────────────────────────────
  // So chega aqui quando a base foi gravada E consolidada.
  registrar(
    'netsales_18h_ok',
    'Cron as ' +
      INICIO +
      ': NetSales do mes ' +
      mes +
      '/' +
      ano +
      ' atualizado. ' +
      linhasLidas +
      ' linhas lidas, +' +
      inseridos +
      ' inseridas, ' +
      atualizados +
      ' atualizadas. Consolidacao concluida. Duracao ' +
      (Date.now() - t0) +
      'ms.',
  )
  console.log(
    '[netsales_18h] ok: ' +
      linhasLidas +
      ' lidas, +' +
      inseridos +
      ' ~' +
      atualizados +
      ' em ' +
      (Date.now() - t0) +
      'ms',
  )
})
