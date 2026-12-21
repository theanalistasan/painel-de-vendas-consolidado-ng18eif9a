// zz_validar_fila_tmp.js — PROVA ENCERRADA em 21/12/2026.
// (limpeza de hooks temporários pedida pelo Silvio)
//
// A prova E2E da busca/ordenação da fila de pendências JÁ PASSOU às 13:40 BRT
// de 21/12 (veredito PASSOU gravado pelo próprio validador). Este arquivo fica
// apenas como stub desarmado: sem routerAdd e sem cronAdd, a rota
// GET /backend/v1/meu-cadastro/fila-pendencias/_validar-fila deixa de existir
// (404) e o cron `validar_fila_tmp` não é registrado no boot.
//
// O CRON QUE ISTO CONSERTA: ele era cronAdd('validar_fila_tmp', '* * * * *') —
// de MINUTO em minuto, 24 h, sem janela de dia nem hora: 1.440 execuções/dia
// teóricas. Ele se auto-removia ao ver o PASSOU, mas o `cronAdd` continuava no
// arquivo publicado: QUALQUER redeploy rearmava o cron de 1 minuto. Foi por
// isso que o arquivo deixou de ter cronAdd.
//
// O QUE A PROVA COBRIU (aceite do usuário, agora verificado em produção):
//  1) q=32278422000110 acha o C07622 (CNPJ sem pontuação)
//  2) q=32.278.422/0001-10 acha o mesmo (CNPJ com pontuação)
//  3) q=C0762 lista os card_code C0762*
//  4) ordenar_por=cnpj&ordem=asc responde 200 com a 1ª linha da página
//  5) q combinado com area=ATA reflete nos contadores/total
//  6) sem os parâmetros novos, o comportamento antigo se mantém
//
// Ele NÃO falava com o SAP: batia só na rota interna do próprio painel, e a
// rota tinha guarda de janela seg–sáb 08:00–20:00 BRT por código.
