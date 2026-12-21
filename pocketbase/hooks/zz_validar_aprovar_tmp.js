// zz_validar_aprovar_tmp.js — PROVA ENCERRADA em 21/12/2026.
// (limpeza de hooks temporários pedida pelo Silvio)
//
// A prova E2E da rota aprovar-sap JÁ PASSOU. Este arquivo fica apenas como
// stub desarmado: sem routerAdd e sem cronAdd, a rota
// POST /backend/v1/meu-cadastro/fila-pendencias/_validar-aprovar deixa de
// existir (404) e o cron `validar_aprovar_tmp` não é mais registrado no boot.
//
// POR QUE NÃO APAGAR O ARQUIVO: apagar não desregistra a rota instalada — o
// deploy só substitui um hook quando encontra arquivo no lugar. E se o arquivo
// voltasse com `cronAdd` no topo, o cron seria rearmado a cada deploy.
//
// HISTÓRICO DA PROVA (o que ela validou, para não precisar repetir):
//  - Criava um BusinessPartner de teste ZZAPRTESTE01 na Service Layer, chamava
//    a rota real de aprovação com 3 campos rf_* e relia o BP: os valores tinham
//    de aparecer tanto no cabeçalho quanto em BPAddresses('Faturamento'), o
//    status local virar 'atualizado' e o log de reversão gravar 'gravado'.
//  - Ao terminar gravava o veredito em pendencia_cadastro (ZZRESULTADOAPR) e
//    apagava o BP de teste. PASSOU -> desarmava.
//  - Defeito histórico que ela expôs: o cron rodava `*/3 * * * *` (24 h,
//    inclusive domingo) e a guarda checava só a HORA, nunca o dia. Corrigido em
//    20/12/2026 (0.0.875) para `*/3 11-22 * * 1-6` + getUTCDay().
//
// Se um dia precisar repetir a prova, recriar o hook temporário com a janela
// seg–sáb 08:00–20:00 BRT (ver JANELA_SAP_LEIA-ME.js) — e lembrar que a rota
// de aprovação faz PATCH REAL em BusinessPartner.
