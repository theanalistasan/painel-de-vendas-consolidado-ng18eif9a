// TRABALHO BACKEND — sem rotas. Arquivo só de documentação e de marcação.
//
// ─────────────────────────────────────────────────────────────────────────────
// JANELA DE COMUNICAÇÃO COM A SERVICE LAYER DO SAP B1
// Regra do Silvio, 13/12/2026:
//
//   "todas as atividades que envolvam conversar com a Service Layer devem
//    acontecer apenas de segunda a sábado, das 8:00 às 20:00 no horário de
//    Brasília. As demais atividades pode manter 24/7."
//
// ─────────────────────────────────────────────────────────────────────────────
//
// COMO A REGRA ESTÁ APLICADA
//
// 1) Nos CRONS (é o que garante o comportamento sozinho):
//
//    sap_coleta_pedidos_abertos_horario   '0 11-22 * * 1-6'
//        -> pedidos + estoque, de hora em hora, 08:00–19:00 BRT, seg–sáb
//
//    sap_pipeline_diario                  '15 11 * * 1-6'
//        -> pipeline completo (pedidos, estoque, tipos de cliente, netsales,
//           consolidação) às 08:15 BRT, seg–sáb
//
//    Job 'sap_coleta_estoque_real' (45 11,15,19 * * 1-6, do arquivo
//    sap_coleta_estoque.js) NÃO está no working tree — só existia como hook
//    antigo. Se algum dia voltar, já nasce dentro da janela.
//
// 2) Nas ROTAS MANUAIS (coletar-sap de pedidos, estoque e tipos de cliente):
//    cada uma tem, no início do callback, a checagem `janelaSapBloqueio()`.
//    Fora da janela ela responde HTTP 409 com o motivo e NÃO toca o SAP.
//    Isso inclui chamadas feitas pelo pipeline e pelo cron, então nem um
//    disparo manual de madrugada abre sessão no SAP.
//
// O QUE FICA 24/7 (de propósito, porque NÃO fala com o SAP):
//   - cache_aquecer_painel        (só lê o banco do painel)
//   - reconcile_sales_summaries   (só reconstrói tabelas de resumo internas)
//   - todas as telas e endpoints de leitura do painel
//
// IMPORTANTE — a consolidação também fica 24/7: ela não conversa com o SAP,
// apenas reorganiza a base local. Mas quando roda DENTRO do pipeline diário
// (08:15 BRT) já está dentro da janela.
//
// ─────────────────────────────────────────────────────────────────────────────
// FUSO HORÁRIO
//
// BRT = UTC-3 e o Brasil não tem mais horário de verão desde 2019, então a
// conversão é fixa. O cron do PocketBase roda em UTC:
//
//   08:00 BRT = 11:00 UTC
//   20:00 BRT = 23:00 UTC
//
// O último tick agendado é às 22:00 UTC = 19:00 BRT: uma coleta que começa às
// 19:00 termina com folga antes de a janela fechar às 20:00 (a mais longa
// medida é o estoque, ~88 s).
//
// ─────────────────────────────────────────────────────────────────────────────
// POR QUE A CHECAGEM É POR CÓDIGO E NÃO SÓ PELO CRON
//
// O cron sozinho não bastaria: o pipeline diário dispara as coletas por HTTP
// interno, e o botão "Coletar agora" da tela também. Se a regra vivesse só no
// cron, qualquer disparo manual fora do horário abriria sessão no SAP — que é
// exatamente o que o dono pediu para não acontecer.
