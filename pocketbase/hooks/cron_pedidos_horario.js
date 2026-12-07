// CRON DE PEDIDOS EM ABERTO — de hora em hora, janela comercial (pedido do
// Silvio, 07/12/2026).
//
// REGRA: segunda a sexta, das 08:00 às 17:00 BRT, uma coleta por hora.
// O cron do PocketBase roda em UTC. BRT = UTC-3, então:
//   08:00 BRT = 11:00 UTC   ...   17:00 BRT = 20:00 UTC
// Logo: '0 11-20 * * 1-5' = 10 execuções por dia (08h, 09h … 17h).
//
// POR QUE UM CRON PRÓPRIO E NAO O PIPELINE
// O pipeline diário (sap_pipeline_diario, 08:15 BRT) roda a cadeia inteira
// (NetSales -> consolidação -> estoque -> pedidos -> tipos). Pedidos muda
// durante o dia — pedido novo entra, pedido é faturado e sai da carteira — e
// não precisa esperar 24h para refletir. Por isso a coleta horária, mais leve
// (medida em 07/12/2026: 27,6 s), sem tocar na consolidação.
//
// COMO CHAMA: pela URL interna e com a chave de serviço (X-Sap-Sync-Key), o
// mesmo caminho que o pipeline usa. O loopback 127.0.0.1 NÃO responde de
// dentro do hook — já custou um cron inteiro sem rodar (ver sap_pipeline_diario).
//
// REGRA DE ESCOPO DO SKIP (PocketBase JSVM): nada no topo do arquivo além do
// cronAdd; todo helper vive dentro do callback.
cronAdd('sap_coleta_pedidos_abertos_horario', '0 11-20 * * 1-5', () => {
  const INICIO = new Date().toISOString()
  const chave = $secrets.get('SAP_SYNC_KEY') || ''

  let statusCode = 0
  let corpo = null
  try {
    const res = $http.send({
      url: 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1/admin/pedidos-abertos/coletar-sap',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sap-Sync-Key': chave },
      body: JSON.stringify({}),
      // A coleta levou 27,6 s em 07/12/2026. 110 s dá folga larga e fica
      // abaixo do corte de 120 s do corredor HTTP interno.
      timeout: 110,
    })
    statusCode = Number(res.statusCode) || 0
    try {
      corpo = res.json
    } catch (_) {
      corpo = null
    }
  } catch (err) {
    // Transporte estourou: registra e sai. NÃO relança — um tick perdido é
    // melhor que um cron marcado como falho que assusta sem motivo.
    const msg = String((err && err.message) || err).slice(0, 200)
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@pedidos-horario')
      aRec.set('user_name', 'Coleta Horaria de Pedidos')
      aRec.set('action', 'pedidos_horario_sem_resposta')
      aRec.set('details', 'Cron as ' + INICIO + ': ' + msg)
      $app.save(aRec)
    } catch (_) {}
    return
  }

  if (statusCode !== 200) {
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@pedidos-horario')
      aRec.set('user_name', 'Coleta Horaria de Pedidos')
      aRec.set('action', 'pedidos_horario_falhou')
      aRec.set(
        'details',
        'Cron as ' +
          INICIO +
          ': HTTP ' +
          statusCode +
          (corpo && corpo.error ? ' - ' + String(corpo.error).slice(0, 160) : ''),
      )
      $app.save(aRec)
    } catch (_) {}
    throw new Error('coleta de pedidos em aberto recusada: HTTP ' + statusCode)
  }

  // Rastro legível do que entrou na carteira.
  try {
    const aCol = $app.findCollectionByNameOrId('audit_logs')
    const aRec = new Record(aCol)
    aRec.set('user_email', 'sistema@pedidos-horario')
    aRec.set('user_name', 'Coleta Horaria de Pedidos')
    aRec.set('action', 'pedidos_horario_ok')
    aRec.set(
      'details',
      'Cron as ' +
        INICIO +
        ': ' +
        ((corpo && corpo.pedidos) || 0) +
        ' pedidos / ' +
        ((corpo && corpo.linhas) || 0) +
        ' linhas. R$ ' +
        ((corpo && corpo.valorEmAberto) || 0) +
        ' em aberto.',
    )
    $app.save(aRec)
  } catch (_) {}
})
