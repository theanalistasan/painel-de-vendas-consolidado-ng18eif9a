// CRON HORÁRIO — PEDIDOS EM ABERTO + ESTOQUE — janela comercial.
//
// PEDIDOS (pedido do Silvio, 07/12/2026): segunda a sexta, 08h às 17h BRT,
// uma coleta por hora.
// ESTOQUE (pedido do Silvio, 11/12/2026): passou a rodar no MESMO horário,
// logo depois dos pedidos. Antes ele vivia só dentro do pipeline diário
// (08:15), então o saldo ficava congelado 24h enquanto a carteira mudava de
// hora em hora — e o botão "Com Estoque" comparava pedido das 14h com
// estoque das 08h.
//
// POR QUE ACOPLADO E NÃO UM CRON PRÓPRIO: os dois são coletas leves de SAP
// (pedidos 32–44 s, estoque ~62 s) e a tela de Pedidos em Aberto CRUZA os
// dois pelo código do item. Rodando no mesmo tick, o cruzamento é sempre
// entre dados da mesma hora. Um cron separado defasado exigiria escolher
// uma defasagem arbitrária e ainda correria o risco de as duas escritas
// caírem juntas no SQLite.
//
// A ORDEM IMPORTA: estoque PRIMEIRO, pedidos depois. Assim, quando o
// endpoint de pedidos monta `em_estoque`/`tem_estoque_1_30`, o saldo
// recém-gravado já está na `estoque_sap`. Na ordem inversa a tela leria o
// saldo da hora anterior.
//
// O cron do PocketBase roda em UTC. BRT = UTC-3, então:
//   08:00 BRT = 11:00 UTC   ...   17:00 BRT = 20:00 UTC
// Logo: '0 11-20 * * 1-5' = 10 execuções por dia.
//
// JANELA ATUALIZADA (13/12/2026, regra do Silvio): toda atividade que fala com
// a Service Layer roda SOMENTE de segunda a sábado, das 08:00 às 20:00 BRT.
//   08:00 BRT = 11:00 UTC   ...   20:00 BRT = 23:00 UTC  -> horas 11..22
// Logo: '0 11-22 * * 1-6' = 13 execuções por dia (a última às 19:00 BRT;
// o tick das 20:00 BRT exatos cai na hora 23 UTC e foi deixado fora para
// nenhuma coleta começar quando a janela fecha).
//
// ORÇAMENTO DE TEMPO: o callback do cron do Skip segura a instância, mas o
// corredor HTTP interno corta cada chamada em 120 s. Por isso cada coleta é
// uma chamada própria com timeout folgado abaixo disso: estoque 110 s
// (medido 62 s) e pedidos 110 s (medido 32–44 s). Somadas, cabem nos 13 min
// de teto do pipeline.
//
// COMO CHAMA: pela URL interna e com a chave de serviço (X-Sap-Sync-Key), o
// mesmo caminho que o pipeline usa. O loopback 127.0.0.1 NÃO responde de
// dentro do hook — já custou um cron inteiro sem rodar (ver sap_pipeline_diario).
//
// A coleta de estoque tem trava própria (`estoque_coleta_lock`) e devolve
// 409 quando já há uma rodando. Isso é esperado e NÃO é falha: registra como
// ignorada e segue para os pedidos.
//
// REGRA DE ESCOPO DO SKIP (PocketBase JSVM): nada no topo do arquivo além do
// cronAdd; todo helper vive dentro do callback.
cronAdd('sap_coleta_pedidos_abertos_horario', '0 11-22 * * 1-6', () => {
  const INICIO = new Date().toISOString()
  const chave = $secrets.get('SAP_SYNC_KEY') || ''
  const BASE = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1'

  // Registra um rastro no audit_logs. NUNCA lança: falhar o log não pode
  // derrubar a coleta.
  const registrar = (action, texto) => {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@pedidos-horario')
      aRec.set('user_name', 'Coleta Horaria de Pedidos e Estoque')
      aRec.set('action', action)
      aRec.set('details', texto)
      $app.save(aRec)
    } catch (_) {}
  }

  // Uma chamada ao caminho local. Nunca lança: devolve { status, json }.
  const chamar = (caminho, timeout) => {
    try {
      const res = $http.send({
        url: BASE + caminho,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sap-Sync-Key': chave },
        body: JSON.stringify({}),
        timeout: timeout,
      })
      let json = null
      try {
        json = res.json
      } catch (_) {
        json = null
      }
      return { status: Number(res.statusCode) || 0, json: json, erro: null }
    } catch (err) {
      const msg = String((err && err.message) || err).slice(0, 200)
      // Timeout de transporte aqui significa que o trabalho continua/terminou
      // no servidor — não é recusa. Sinaliza como "sem resposta".
      return { status: 0, json: null, erro: msg }
    }
  }

  // ── 1) ESTOQUE (primeiro: o saldo tem de estar pronto para os pedidos) ──
  let estoqueOk = false
  const rEst = chamar('/admin/estoque/coletar-sap', 110)
  if (rEst.status === 200) {
    estoqueOk = true
    registrar(
      'estoque_horario_ok',
      'Cron as ' + INICIO + ': ' + ((rEst.json && rEst.json.gravados) || 0) + ' linhas gravadas.',
    )
  } else if (rEst.status === 409) {
    // Coleta já em andamento (pipeline ou manual). Não é falha.
    registrar(
      'estoque_horario_ignorado',
      'Cron as ' + INICIO + ': coleta de estoque ja em andamento.',
    )
  } else if (rEst.status === 0) {
    // Transporte estourou: a coleta pode ter concluído no servidor.
    registrar('estoque_horario_sem_resposta', 'Cron as ' + INICIO + ': ' + (rEst.erro || ''))
  } else {
    registrar('estoque_horario_falhou', 'Cron as ' + INICIO + ': HTTP ' + rEst.status)
  }

  // ── 2) PEDIDOS ─────────────────────────────────────────────────────────
  const rPed = chamar('/admin/pedidos-abertos/coletar-sap', 110)

  if (rPed.status === 0) {
    registrar('pedidos_horario_sem_resposta', 'Cron as ' + INICIO + ': ' + (rPed.erro || ''))
  } else if (rPed.status !== 200) {
    registrar(
      'pedidos_horario_falhou',
      'Cron as ' +
        INICIO +
        ': HTTP ' +
        rPed.status +
        (rPed.json && rPed.json.error ? ' - ' + String(rPed.json.error).slice(0, 160) : ''),
    )
    throw new Error('coleta de pedidos em aberto recusada: HTTP ' + rPed.status)
  } else {
    const j = rPed.json || {}
    registrar(
      'pedidos_horario_ok',
      'Cron as ' +
        INICIO +
        ': ' +
        (j.pedidos || 0) +
        ' pedidos / ' +
        (j.linhas || 0) +
        ' linhas. R$ ' +
        (j.valorEmAberto || 0) +
        ' em aberto.' +
        (estoqueOk ? ' Estoque: atualizado.' : ' Estoque: nao atualizado nesta rodada.'),
    )
  }
})
