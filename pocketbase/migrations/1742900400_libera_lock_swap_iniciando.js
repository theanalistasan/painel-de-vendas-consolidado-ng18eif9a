// 1742900400: libera o lock de consolidação preso no estágio swap_iniciando.
//
// INCIDENTE (04/12/2026, 20:32 UTC — 2ª ocorrência, a 1ª foi 03/12 03:32):
// a consolidação ficou presa em etapa=swap_iniciando (99%) com
// status=in_progress por 20+ minutos, mantendo a tela "Sistema em atualização"
// para todos os usuários.
//
// ANÁLISE PELOS LOGS DE PRODUÇÃO (antes desta limpeza):
//   - 20:32:32  consolidação iniciada, lotes 1..72 gravados até 20:33:37
//   - 20:34:02  1º swap: "vendas trocada por RENAME em 24730ms (143168 linhas)"
//   - 20:47:58  2º swap: trava do swap assumida do dono anterior (10 min de
//               expiração) — "vendas trocada por RENAME em 48458ms (143168 linhas)"
//   - 20:48:31  "indices recriados: 16/16" — ÚLTIMO log do consolidar_step
//               (a linha "resumo do ano ... reconstruido" NUNCA apareceu)
// Nenhum log do consolidar_step depois de 20:48:31 e crons parados: a
// consolidação NÃO estava mais ativamente executando — o handler morreu
// entre a recriação dos índices e o setStatus final (o swap e os índices
// SUCEDERAM; nenhuma ação de recuperação além do reset do status é necessária;
// a reconstrução do resumo do ano corrente é refeita aqui por garantia).
//
// ESTA MIGRAÇÃO (completa, seguindo o precedente 1742900110):
//   1. vendas_consolidacao_status id=1 -> idle (limpa etapa, contadores, msg)
//   2. consolidacao_swap_lock id=1     -> DELETE (nada mais é dono do swap)
//   3. vendas_staging                  -> DELETE (linhas parciais; o início da
//      próxima consolidação também a zera)
//   4. resumo_vendas_mensal do ano corrente -> DELETE + reconstrução com a
//      MESMA regra do consolidar_step (o handler morreu antes de fazê-lo)
//   5. logs de verificação de integridade (contagens pós-limpeza)
// NÃO toca em vendas, netsales, produtos, canais_*, estoque, pedidos, users.
migrate(
  (app) => {
    const log = (tag, v) => console.log('[libera-lock-0400] ' + tag + ' ' + String(v))

    // 1) Reset completo do registro de status da consolidação
    try {
      app
        .db()
        .newQuery(
          "UPDATE vendas_consolidacao_status SET status = 'idle', etapa = '', " +
            'lote_atual = 0, total_lotes = 0, registros_processados = 0, total_registros = 0, ' +
            "mensagem = '', erro = '', data_carga = '', started_at = '', " +
            "updated_at = {:now}, finished_at = '' WHERE id = 1",
        )
        .bind({ now: new Date().toISOString() })
        .execute()
      log('STATUS = reset para idle (completo)')
    } catch (e1) {
      log('ERRO STATUS =', String(e1))
    }

    // 2) Libera a trava do swap
    try {
      app.db().newQuery('DELETE FROM consolidacao_swap_lock WHERE id = 1').execute()
      log('SWAP_LOCK = liberado (DELETE id=1)')
    } catch (e2) {
      log('ERRO SWAP_LOCK =', String(e2))
    }

    // 3) Zera o staging (linhas parciais da consolidação interrompida)
    try {
      app.db().newQuery('DELETE FROM vendas_staging').execute()
      log('STAGING = zerado')
    } catch (e3) {
      log('ERRO STAGING =', String(e3))
    }

    // 4) Reconstrói o resumo do ano corrente (o handler morreu antes)
    try {
      const anoAtual = new Date().getFullYear()
      app
        .db()
        .newQuery('DELETE FROM resumo_vendas_mensal WHERE ano = {:ano}')
        .bind({ ano: anoAtual })
        .execute()
      app
        .db()
        .newQuery(
          'INSERT INTO resumo_vendas_mensal (' +
            'ano_mes, ano, mes, tem_netsales, grupo_item, estado, ' +
            'nome_vendedor, vendedor_cliente, codigo_cliente, nome_cliente, ' +
            'tipo_documento, utilizacao, total_linha, valor_liquido, ' +
            'quantidade, total_devolucao, qtd_documentos, qtd_itens, created, updated) ' +
            'SELECT substr(data_lancamento,1,7), ' +
            'CAST(substr(data_lancamento,1,4) AS INTEGER), ' +
            'CAST(substr(data_lancamento,6,2) AS INTEGER), ' +
            '(CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END), ' +
            "COALESCE(NULLIF(grupo_item,''),'Sem informação'), " +
            "COALESCE(NULLIF(estado,''),'Sem informação'), " +
            "COALESCE(NULLIF(nome_vendedor,''),'Sem informação'), " +
            "COALESCE(NULLIF(vendedor_cliente,''),'Sem informação'), " +
            'COALESCE(NULLIF(codigo_cliente,\'\'),"") , ' +
            "COALESCE(NULLIF(nome_cliente,''),'Sem informação'), " +
            "COALESCE(NULLIF(tipo_documento,''),'Sem informação'), " +
            "COALESCE(NULLIF(utilizacao,''),'Sem informação'), " +
            'COALESCE(SUM(total_linha),0), COALESCE(SUM(valor_liquido),0), ' +
            'COALESCE(SUM(quantidade),0), ' +
            "COALESCE(SUM(CASE WHEN tipo_documento IN ('Dev. Entrega','Dev. NF','DEVNF') THEN total_linha ELSE 0 END),0), " +
            'COUNT(DISTINCT numero_nfe), COUNT(*), {:now}, {:now} ' +
            'FROM vendas ' +
            "WHERE data_lancamento IS NOT NULL AND data_lancamento != '' " +
            'AND CAST(substr(data_lancamento,1,4) AS INTEGER) = {:ano} ' +
            "AND UPPER(TRIM(COALESCE(codigo_item,''))) != 'SERVICOS' " +
            'GROUP BY substr(data_lancamento,1,7), ' +
            'CAST(substr(data_lancamento,1,4) AS INTEGER), ' +
            'CAST(substr(data_lancamento,6,2) AS INTEGER), ' +
            '(CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END), ' +
            "COALESCE(NULLIF(grupo_item,''),'Sem informação'), " +
            "COALESCE(NULLIF(estado,''),'Sem informação'), " +
            "COALESCE(NULLIF(nome_vendedor,''),'Sem informação'), " +
            "COALESCE(NULLIF(vendedor_cliente,''),'Sem informação'), " +
            'COALESCE(NULLIF(codigo_cliente,\'\'),""), ' +
            "COALESCE(NULLIF(nome_cliente,''),'Sem informação'), " +
            "COALESCE(NULLIF(tipo_documento,''),'Sem informação'), " +
            "COALESCE(NULLIF(utilizacao,''),'Sem informação')",
        )
        .bind({ now: new Date().toISOString(), ano: anoAtual })
        .execute()

      const r = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM resumo_vendas_mensal').all(r)
      log(
        'RESUMO ano ' +
          anoAtual +
          ' = reconstruido (' +
          String(r.length > 0 ? r[0].c : '?') +
          ' linhas)',
      )
    } catch (e4) {
      log('ERRO RESUMO =', String(e4))
    }

    // 5) Integridade pós-limpeza: contagens das bases
    try {
      const v = arrayOf(new DynamicModel({ c: '', ult: '' }))
      app
        .db()
        .newQuery("SELECT COUNT(*) AS c, COALESCE(MAX(data_lancamento), '') AS ult FROM vendas")
        .all(v)
      log(
        'INTEGRIDADE vendas =',
        'count=' +
          String(v.length > 0 ? v[0].c : '?') +
          ' ultima=' +
          String(v.length > 0 ? v[0].ult : '?'),
      )
    } catch (e5) {
      log('ERRO vendas =', String(e5))
    }
    try {
      const n = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM netsales').all(n)
      log('INTEGRIDADE netsales =', n.length > 0 ? String(n[0].c) : '?')
    } catch (e6) {
      log('ERRO netsales =', String(e6))
    }
    try {
      const p = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM produtos').all(p)
      log('INTEGRIDADE produtos =', p.length > 0 ? String(p[0].c) : '?')
    } catch (e7) {
      log('ERRO produtos =', String(e7))
    }
    try {
      const rs = arrayOf(new DynamicModel({ c: '' }))
      app.db().newQuery('SELECT COUNT(*) AS c FROM resumo_vendas_mensal').all(rs)
      log('INTEGRIDADE resumo_vendas_mensal =', rs.length > 0 ? String(rs[0].c) : '?')
    } catch (e8) {
      log('ERRO resumo =', String(e8))
    }

    log('FIM =', 'lock liberado')
  },
  (app) => {},
)
