// Cron do coletor NetSales via SAP B1 (Service Layer).
//
// AGENDA: 0 11,15,19 * * 1-6  (UTC)
//   America/Sao_Paulo (UTC-3): 08:00, 12:00 e 16:00 — segunda a sábado.
// REGRA PERMANENTE (Silvio): NENHUM job roda entre 20h e 08h BRT (23h–11h UTC).
//   Os três horários acima estão dentro de 11h–22h59 UTC, então são conformes.
//   NÃO acrescentar rodada às 23:00 UTC (=20:00 BRT): é o limite proibido.
//
// O QUE FAZ, EM DUAS FASES, COM CURSOR RESUMIVEL:
//   1. COLETA do Service Layer para `netsales_staging_cursor`
//      (keyset por DocEntry+LineNum; o gateway corta ~60s, por isso `/step`)
//   2. GRAVA o staging em `netsales` por UPSERT
//      (preserva grupo_cliente, tipo_cliente, tipo_pn, status_cadastro,
//       serial_equipamento, usuario_emissor, mercado — que vieram da planilha)
//
// Cada execução do job faz UMA chamada de coleta e UMA de gravação; se não
// terminar, a próxima execução continua de onde parou. O job só reinicia a
// rodada quando a anterior concluiu E o mês mudou.
//
// Este arquivo registra o job. A execução é feita pelo cron do Skip chamando
// POST /backend/v1/netsales/job/rodar.
cronAdd('netsales_sap_coleta', '0 11,15,19 * * 1-6', () => {
  console.log('[netsales_sap_coleta] disparando rodada')
  try {
    const res = $http.send({
      url: 'http://127.0.0.1:8090/backend/v1/netsales/job/rodar',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
      },
      body: JSON.stringify({ source: 'cron' }),
      timeout: 110,
    })
    console.log('[netsales_sap_coleta] HTTP ' + res.statusCode)
  } catch (err) {
    console.error('[netsales_sap_coleta] falhou: ' + String(err.message || err))
  }
})
