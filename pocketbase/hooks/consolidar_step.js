var __consolidarStepHandler = (e) => {
  const requireAuthRoute = (e) => {
    if (!e.auth) {
      throw new ApiError(401, 'Autenticacao obrigatoria.')
    }
    return null
  }

  const requireRoleRoute = (e, role) => {
    const authErr = requireAuthRoute(e)
    if (authErr) return authErr
    const userRole = String(e.auth.get('role') || '')
    if (role === 'admin') {
      if (userRole !== 'admin' && userRole !== 'servico') {
        throw new ApiError(403, 'Somente administradores podem executar esta operação.')
      }
    } else if (role === 'servico') {
      if (userRole !== 'servico' && userRole !== 'admin') {
        throw new ApiError(403, 'Perfil insuficiente para esta operação.')
      }
    }
    return null
  }

  // MAPA DO USO DO SAP (Silvio, 11/12/2026: "considere o 36"). O coletor grava o
  // CODIGO da INV1 (Usage = 36 = VENDA DE MERCADORIA); o filtro padrao casa por
  // TEXTO e nao reconhecia. Codigo fora do mapa fica como veio e aparece em
  // GET /backend/v1/netsales/usos_desconhecidos para pesquisa.
  const MAPA_USO_SAP = { 36: 'VENDA DE MERCADORIA' }

  const casoUsoSql = Object.keys(MAPA_USO_SAP)
    .map(function (cod) {
      return "WHEN '" + cod + "' THEN '" + String(MAPA_USO_SAP[cod]).replace(/'/g, "''") + "' "
    })
    .join('')

  const getClientIp = (e) => {
    try {
      const h = e.request.header
      const fwd = h.get('X-Forwarded-For')
      if (fwd) {
        const parts = String(fwd).split(',')
        const first = String(parts[0] || '').trim()
        if (first) return first
      }
      const real = h.get('X-Real-IP')
      if (real) return String(real).trim()
      return String(e.request.remoteAddr() || '').trim()
    } catch (_) {
      return ''
    }
  }

  const getUserAgent = (e) => {
    try {
      return String(e.request.header.get('User-Agent') || '')
        .trim()
        .slice(0, 300)
    } catch (_) {
      return ''
    }
  }

  const auditComOrigem = (app, action, authRecord, details, evt) => {
    try {
      const logsCol = app.findCollectionByNameOrId('audit_logs')
      const record = new Record(logsCol)
      record.set('action', action)
      if (authRecord) {
        try {
          record.set('user_id', authRecord.get('id'))
          record.set('user_email', authRecord.get('email') || '')
          record.set('user_name', authRecord.get('name') || '')
        } catch (_) {}
      }
      record.set('details', details || '')
      try {
        record.set('ip', getClientIp(evt))
      } catch (_) {}
      try {
        record.set('user_agent', getUserAgent(evt))
      } catch (_) {}
      app.save(record)
      return true
    } catch (errAudit) {
      console.warn('[consolidar_vendas] auditoria falhou:', errAudit)
      return false
    }
  }

  const consolidarGuard = (e, modo) => {
    // 04/12/2026 — SERVICO INTERNO DO PIPELINE: o cron das 08:15 chama esta rota
    // de dentro do pod sem sessao de usuario; a credencial dele e a chave
    // X-Sap-Sync-Key. Sem esta brecha o /step da consolidacao automatica levava
    // 401. Usuario logado continua entrando pelo role; sem credencial -> 401.
    const chaveCron = $secrets.get('SAP_SYNC_KEY') || ''
    const chaveRecebida = e.request.header.get('X-Sap-Sync-Key') || ''
    const ehChaveServico = !!chaveCron && chaveRecebida === chaveCron
    if (!ehChaveServico) {
      if (modo === 'admin') requireRoleRoute(e, 'admin')
      else requireAuthRoute(e)
    }
    try {
      auditComOrigem(
        $app,
        'consolidar_' + modo,
        ehChaveServico ? null : e.auth,
        'consolidar/' +
          modo +
          ' autorizado (' +
          (ehChaveServico
            ? 'chave de servico do pipeline'
            : 'usuario ' + String((e.auth && e.auth.get('email')) || '')) +
          ')',
        e,
      )
    } catch (_) {}
    return null
  }

  const consolidarLockRelease = (statusFinal) => {
    $app
      .db()
      .newQuery(
        'UPDATE vendas_consolidacao_status SET status = {:st}, updated_at = {:now} ' +
          "WHERE id = 1 AND status = 'in_progress'",
      )
      .bind({ st: statusFinal || 'completed', now: new Date().toISOString() })
      .execute()
  }

  consolidarGuard(e, 'admin')

  const BATCH_SIZE = 2000
  const stepStartMs = Date.now()
  const STEP_MAX_WINDOW_MS = 1500

  const ANO_INICIAL_FIXO = 2019
  const JANELA_ANOS = 7
  const getJanelaDinamica = () => {
    const anoFim = new Date().getFullYear()
    const anoInicio = Math.min(ANO_INICIAL_FIXO, anoFim - JANELA_ANOS + 1)
    return {
      anoInicio,
      anoFim,
      inicioISO: `${anoInicio}-01-01`,
      fimISO: `${anoFim}-12-31`,
    }
  }

  const isForaDaJanela = (dataLancamento) => {
    if (!dataLancamento || typeof dataLancamento !== 'string') return false
    const d = dataLancamento.trim().slice(0, 10)
    if (d.length < 10) return false
    const { inicioISO } = getJanelaDinamica()
    return d < inicioISO
  }

  const toInt = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseInt(v, 10)
    return isNaN(n) ? 0 : n
  }

  const toNum = (v) => {
    if (v === undefined || v === null || v === '') return 0
    const n = parseFloat(v)
    return isNaN(n) ? 0 : n
  }

  const deleteEmBlocos = (tabela) => {
    const CHUNK = 20000
    const existe = arrayOf(new DynamicModel({ r: '' }))
    for (;;) {
      $app
        .db()
        .newQuery(
          'DELETE FROM ' +
            tabela +
            ' WHERE rowid IN (SELECT rowid FROM ' +
            tabela +
            ' LIMIT {:lim});',
        )
        .bind({ lim: CHUNK })
        .execute()
      existe.length = 0
      $app
        .db()
        .newQuery('SELECT rowid AS r FROM ' + tabela + ' LIMIT 1')
        .all(existe)
      if (existe.length === 0) break
    }
  }

  const setStatus = (fields) => {
    const sets = []
    const params = { now: new Date().toISOString() }
    for (const k in fields) {
      if (Object.prototype.hasOwnProperty.call(fields, k)) {
        sets.push(k + ' = {:' + k + '}')
        params[k] = fields[k] === null || fields[k] === undefined ? '' : fields[k]
      }
    }
    sets.push('updated_at = {:now}')
    $app
      .db()
      .newQuery('UPDATE vendas_consolidacao_status SET ' + sets.join(', ') + ' WHERE id = 1')
      .bind(params)
      .execute()
  }

  const getStatus = () => {
    const rows = arrayOf(
      new DynamicModel({
        status: '',
        etapa: '',
        lote_atual: '',
        total_lotes: '',
        registros_processados: '',
        total_registros: '',
        mensagem: '',
        erro: '',
        data_carga: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }),
    )
    $app
      .db()
      .newQuery(
        `SELECT
          COALESCE(status, '') AS status,
          COALESCE(etapa, '') AS etapa,
          COALESCE(lote_atual, 0) AS lote_atual,
          COALESCE(total_lotes, 0) AS total_lotes,
          COALESCE(registros_processados, 0) AS registros_processados,
          COALESCE(total_registros, 0) AS total_registros,
          COALESCE(mensagem, '') AS mensagem,
          COALESCE(erro, '') AS erro,
          COALESCE(data_carga, '') AS data_carga,
          COALESCE(started_at, '') AS started_at,
          COALESCE(updated_at, '') AS updated_at,
          COALESCE(finished_at, '') AS finished_at
        FROM vendas_consolidacao_status WHERE id = 1`,
      )
      .all(rows)
    if (rows.length === 0) {
      return {
        status: 'idle',
        etapa: 'pronto',
        lote_atual: 0,
        total_lotes: 0,
        registros_processados: 0,
        total_registros: 0,
        mensagem: '',
        erro: '',
        data_carga: '',
        started_at: '',
        updated_at: '',
        finished_at: '',
      }
    }
    const r = rows[0]
    return {
      status: String(r.status || 'idle'),
      etapa: String(r.etapa || ''),
      lote_atual: toInt(r.lote_atual),
      total_lotes: toInt(r.total_lotes),
      registros_processados: toInt(r.registros_processados),
      total_registros: toInt(r.total_registros),
      mensagem: String(r.mensagem || ''),
      erro: String(r.erro || ''),
      data_carga: String(r.data_carga || ''),
      started_at: String(r.started_at || ''),
      updated_at: String(r.updated_at || ''),
      finished_at: String(r.finished_at || ''),
    }
  }

  try {
    const current = getStatus()

    if (current.status !== 'in_progress') {
      return e.json(200, {
        success: true,
        already_finished: true,
        status: current,
      })
    }

    const batchIdx = current.lote_atual
    const totalBatches = current.total_lotes
    const totalRegistros = current.total_registros
    const nowIso = current.data_carga || new Date().toISOString()

    if (batchIdx >= totalBatches) {
      const cntStaging = arrayOf(new DynamicModel({ c: '' }))
      $app.db().newQuery('SELECT COUNT(*) AS c FROM vendas_staging').all(cntStaging)
      const stagingCount = cntStaging.length > 0 ? toInt(cntStaging[0].c) : 0

      if (stagingCount === 0) {
        throw new Error(
          'Escrita bloqueada: vendas_staging esta vazia. Nada foi apagado da base vendas.',
        )
      }

      const totalSwapSteps = 1
      let swapStep = 0

      const meuToken = nowIso + '-' + String(Math.random()).slice(2, 10) + '-' + Date.now()
      const agoraIso = () => new Date().toISOString()
      let souDonoDoSwap = false
      let motivoBusy = ''
      try {
        $app
          .db()
          .newQuery(
            'INSERT OR IGNORE INTO consolidacao_swap_lock (id, token, taken_at) VALUES (1, {:tk}, {:now})',
          )
          .bind({ tk: meuToken, now: agoraIso() })
          .execute()
        const dono = arrayOf(new DynamicModel({ token: '', taken_at: '' }))
        $app
          .db()
          .newQuery(
            "SELECT COALESCE(token, '') AS token, COALESCE(taken_at, '') AS taken_at " +
              'FROM consolidacao_swap_lock WHERE id = 1',
          )
          .all(dono)
        const tokenLido = dono.length > 0 ? String(dono[0].token || '') : ''
        const takenLido = dono.length > 0 ? String(dono[0].taken_at || '') : ''
        const expirado = Date.now() - (Date.parse(takenLido) || 0) > 10 * 60 * 1000
        if (tokenLido === meuToken) {
          souDonoDoSwap = true
          $app
            .db()
            .newQuery(
              'UPDATE consolidacao_swap_lock SET taken_at = {:now} WHERE id = 1 AND token = {:tk}',
            )
            .bind({ tk: meuToken, now: agoraIso() })
            .execute()
        } else if (!tokenLido || expirado) {
          $app
            .db()
            .newQuery(
              'UPDATE consolidacao_swap_lock SET token = {:tk}, taken_at = {:now} ' +
                'WHERE id = 1 AND COALESCE(token, {:vazio}) = {:lido}',
            )
            .bind({ tk: meuToken, now: agoraIso(), vazio: '', lido: tokenLido })
            .execute()
          const conf = arrayOf(new DynamicModel({ token: '' }))
          $app
            .db()
            .newQuery(
              "SELECT COALESCE(token, '') AS token FROM consolidacao_swap_lock WHERE id = 1",
            )
            .all(conf)
          if (conf.length > 0 && String(conf[0].token || '') === meuToken) {
            souDonoDoSwap = true
            console.log(
              '[consolidar_step] swap: trava assumida (dono anterior: ' +
                (tokenLido || 'vazio') +
                ')',
            )
          } else {
            motivoBusy = 'outra execucao tomou a trava primeiro'
          }
        } else {
          motivoBusy = 'outra execucao esta no swap agora'
        }
      } catch (swapLockErr) {
        console.warn('[consolidar_step] swap lock indisponivel: ' + String(swapLockErr))
        souDonoDoSwap = true
      }

      if (!souDonoDoSwap) {
        console.log(
          '[consolidar_step] swap ocupado (' + motivoBusy + ') - devolvendo sem tocar em vendas',
        )
        return e.json(200, {
          success: true,
          done: false,
          swap_busy: true,
          message: 'Swap em andamento em outra execucao. Aguarde e chame /step novamente.',
          status: getStatus(),
        })
      }

      const liberaTravaSwap = () => {
        try {
          $app
            .db()
            .newQuery('DELETE FROM consolidacao_swap_lock WHERE id = 1 AND token = {:tk}')
            .bind({ tk: meuToken })
            .execute()
        } catch (liberaErr) {
          console.warn('[consolidar_step] swap lock release: ' + String(liberaErr))
        }
      }

      try {
        const fresh = getStatus()
        const etapaFresh = String(fresh.etapa || '')
        swapStep = etapaFresh.indexOf('swap_bloco_') === 0 ? toInt(etapaFresh.split('_')[2]) : 0

        const jaNoSwap = swapStep > 0

        if (swapStep === 0 && !jaNoSwap) {
          setStatus({
            etapa: 'swap_iniciando',
            mensagem: 'Iniciando troca segura da base de vendas...',
          })
          const t0SwapRename = Date.now()
          let linhasTrocadas = 0
          // 0.0.560 — RENAME em vez de DELETE (swap 22min -> 66s medido em prod).
          // A tabela nova nasce do schema de `vendas` e o INSERT nomeia as
          // colunas: a ordem difere (PocketBase pos tem_racnew/serial_equipamento
          // no fim). Nada de SELECT *.
          // Imposto POR CODIGO (migration 1742900402): as 16 colunas imp_*.
          // Lista literal (e nao derivada) para o SQL continuar legivel.
          const IMPOSTOS_COLS =
            'imp_10, imp_13, imp_16, imp_19, imp_21, imp_24, imp_25, imp_26, ' +
            'imp_27, imp_28, imp_29, imp_30, imp_39, imp_40, imp_41, imp_42'
          const COLS_SQL =
            'id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, ' +
            'data_lancamento, ultima_data_vencimento, docto_origem_destino, ' +
            'data_origem_destino, condicao_pagamento, codigo_cliente, ' +
            'nome_cliente, numero_linha, codigo_item, descricao_item, ' +
            'quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis, ' +
            'cofins, ipi, icms_partilha, total_linha, utilizacao, ' +
            'nome_vendedor, custo_item, nome_filial, conta, estado, cidade, ' +
            'grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, ' +
            'numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete, ' +
            'total_nf_novo, valor_liquido, custo_total, classificacao, ' +
            'vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
            'tem_netsales, status_cadastro, tipo_pn, tipo_cliente, data_carga, created, updated' +
            (IMPOSTOS_COLS ? ', ' + IMPOSTOS_COLS : '')
          $app.runInTransaction((txApp) => {
            const db = txApp.db()
            const rac = arrayOf(new DynamicModel({ c: '' }))
            db.newQuery(
              "SELECT COUNT(*) AS c FROM pragma_table_info('vendas') WHERE name = 'tem_racnew'",
            ).all(rac)
            const temRac = rac.length > 0 && toInt(rac[0].c) > 0

            db.newQuery('DROP TABLE IF EXISTS vendas_swap_new').execute()
            db.newQuery('CREATE TABLE vendas_swap_new AS SELECT * FROM vendas LIMIT 0').execute()

            db.newQuery(
              'INSERT INTO vendas_swap_new (' +
                COLS_SQL +
                (temRac ? ', tem_racnew' : '') +
                ') SELECT ' +
                COLS_SQL +
                (temRac ? ', 0' : '') +
                " FROM vendas_staging WHERE SUBSTR(TRIM(COALESCE(data_lancamento, '')), 1, 10) >= {:inicio}",
            )
              .bind({ inicio: getJanelaDinamica().inicioISO })
              .execute()

            const cnt = arrayOf(new DynamicModel({ c: '' }))
            db.newQuery('SELECT COUNT(*) AS c FROM vendas_swap_new').all(cnt)
            linhasTrocadas = cnt.length > 0 ? toInt(cnt[0].c) : 0
            if (linhasTrocadas === 0) {
              throw new Error('Troca bloqueada: tabela nova vazia. Base preservada.')
            }

            db.newQuery('DROP TABLE IF EXISTS vendas_swap_old').execute()
            db.newQuery('ALTER TABLE vendas RENAME TO vendas_swap_old').execute()
            db.newQuery('ALTER TABLE vendas_swap_new RENAME TO vendas').execute()
          })
          console.log(
            '[consolidar_step] vendas trocada por RENAME em ' +
              (Date.now() - t0SwapRename) +
              'ms (' +
              linhasTrocadas +
              ' linhas)',
          )

          try {
            const idx = arrayOf(new DynamicModel({ sql: '' }))
            $app
              .db()
              .newQuery(
                "SELECT COALESCE(sql, '') AS sql FROM sqlite_master " +
                  "WHERE type = 'index' AND tbl_name = 'vendas_swap_old' AND sql IS NOT NULL",
              )
              .all(idx)
            let recriados = 0
            for (let ii = 0; ii < idx.length; ii++) {
              let sql = String(idx[ii].sql || '')
              if (!sql) continue
              const nome = sql
                .replace(/^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?/i, '')
                .split(/[\s(]/)[0]
                .replace(/[`"\[\]]/g, '')
              sql = sql.split('vendas_swap_old').join('vendas')
              try {
                $app
                  .db()
                  .newQuery('DROP INDEX IF EXISTS "' + nome + '"')
                  .execute()
              } catch (_) {}
              try {
                $app.db().newQuery(sql).execute()
                recriados += 1
              } catch (e2) {
                console.warn('[consolidar_step] indice ' + nome + ': ' + String(e2))
              }
            }
            console.log('[consolidar_step] indices recriados: ' + recriados + '/' + idx.length)
            $app.db().newQuery('DROP TABLE IF EXISTS vendas_swap_old').execute()
          } catch (idxErr) {
            console.warn('[consolidar_step] indices do swap: ' + String(idxErr))
          }

          swapStep = totalSwapSteps
        }

        deleteEmBlocos('vendas_staging')

        // 04/12/2026 — RECONSTRUIR OS RESUMOS AO CONCLUIR A CONSOLIDACAO.
        //
        // O que acontecia: a Visao Geral e a Visao de Canais nao leem os KPIs de
        // valor direto de `vendas` — sem busca/dia elas leem a tabela de resumo
        // (`resumo_vendas_mensal`). A consolidacao trocava `vendas` e NAO mexia
        // no resumo, que so era reconstruido pelo cron `reconcile_sales_summaries`
        // das 22:00 UTC. Resultado medido hoje: consolidacao das 19:59, resumo
        // reconstruido as 11:39 do mesmo dia -> o NET de 2026 aparecia 381.122,87
        // MENOR na tela do que a soma real em `vendas` (que e o que o JP-Class
        // usa). Era exatamente a divergencia que o Silvio viu.
        try {
          const anoAtual = new Date().getFullYear()
          $app
            .db()
            .newQuery('DELETE FROM resumo_vendas_mensal WHERE ano = {:ano}')
            .bind({ ano: anoAtual })
            .execute()
          $app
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
                "COALESCE(NULLIF(codigo_cliente,''),''), " +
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
                'GROUP BY substr(data_lancamento,1,7), ' +
                'CAST(substr(data_lancamento,1,4) AS INTEGER), ' +
                'CAST(substr(data_lancamento,6,2) AS INTEGER), ' +
                '(CASE WHEN tem_netsales = 1 THEN 1 ELSE 0 END), ' +
                "COALESCE(NULLIF(grupo_item,''),'Sem informação'), " +
                "COALESCE(NULLIF(estado,''),'Sem informação'), " +
                "COALESCE(NULLIF(nome_vendedor,''),'Sem informação'), " +
                "COALESCE(NULLIF(vendedor_cliente,''),'Sem informação'), " +
                "COALESCE(NULLIF(codigo_cliente,''),''), " +
                "COALESCE(NULLIF(nome_cliente,''),'Sem informação'), " +
                "COALESCE(NULLIF(tipo_documento,''),'Sem informação'), " +
                "COALESCE(NULLIF(utilizacao,''),'Sem informação')",
            )
            .bind({ now: new Date().toISOString(), ano: anoAtual })
            .execute()
          console.log('[consolidar_step] resumo do ano ' + anoAtual + ' reconstruido')
        } catch (resumoErr) {
          console.warn('[consolidar_step] resumo pos-consolidacao: ' + String(resumoErr))
        }

        try {
          if (typeof globalThis !== 'undefined' && globalThis.__skipFilterOptionsCache) {
            globalThis.__skipFilterOptionsCache = new Map()
          }
        } catch (_) {}
        try {
          if (typeof globalThis !== 'undefined' && globalThis.__skipDashboardCache) {
            globalThis.__skipDashboardCache.clear()
          }
        } catch (_) {}

        // ── AQUECIMENTO DE CACHE (pedido do Silvio, 05/12/2026) ────────────
        // O clear() acima deixa TODAS as visoes frias: a proxima pessoa paga
        // 7,9-10,2 s (medido em 05/12) e o cliente aborta em 45 s. Aqui e' o
        // ponto exato em que o dado do NetSales fica visivel, entao aquece
        // em seguida.
        //
        // FIRE-AND-FORGET de proposito: a chamada dispara a rota e desiste.
        // Aquecer leva ~57 s a frio e este handler esta no fim do ultimo lote;
        // esperar a resposta atrasaria a consolidacao sem nada em troca. Se a
        // rota morrer no meio, o cron `cache_aquecer_painel` (10 em 10 min)
        // pega no tick seguinte.
        try {
          $http.send({
            url: 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1/cache/aquecer',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
            },
            body: JSON.stringify({ origem: 'consolidacao' }),
            timeout: 3,
          })
        } catch (_) {
          // Timeout de 3 s e' o caminho esperado (a rota segue em background).
        }

        setStatus({
          status: 'completed',
          etapa: 'concluido',
          lote_atual: totalBatches,
          registros_processados: stagingCount,
          total_registros: stagingCount,
          mensagem:
            'Consolidacao de vendas concluida com sucesso (' + stagingCount + ' registros).',
          finished_at: new Date().toISOString(),
        })
        consolidarLockRelease('completed')

        return e.json(200, {
          success: true,
          done: true,
          status: getStatus(),
        })
      } finally {
        liberaTravaSwap()
      }
    }

    const offset = batchIdx * BATCH_SIZE
    const etapa = 'gravar_lote_' + (batchIdx + 1) + ' de ' + totalBatches

    setStatus({
      status: 'in_progress',
      etapa: etapa,
      lote_atual: batchIdx,
      mensagem: 'Processando lote ' + (batchIdx + 1) + ' de ' + totalBatches + '...',
    })

    const batchSelectSql =
      'SELECT ' +
      "  ('r' || substr(hex(randomblob(7)), 1, 14)) AS id, " +
      "  COALESCE(NULLIF(TRIM(n.tipo), ''), 'NF') AS tipo_documento, " +
      "  '' AS nf_entrega_futura, " +
      '  n.chave_documento AS numero_sap, n.serial AS numero_nfe, ' +
      '  n.docdate AS data_lancamento, ' +
      "  '' AS ultima_data_vencimento, '' AS docto_origem_destino, '' AS data_origem_destino, " +
      "  '' AS condicao_pagamento, n.codigo_cliente, n.nome_cliente, " +
      "  COALESCE(n.numero_linha, 0) AS numero_linha, n.codigo_item, COALESCE(n.descrip, '') AS descricao_item, " +
      '  COALESCE(n.quantidade, 0.0) AS quantidade, 0.0 AS qty_kg_lt, 0.0 AS preco_item, ' +
      '  0.0 AS desconto_linha, 0.0 AS icms, 0.0 AS pis, ' +
      '  0.0 AS cofins, 0.0 AS ipi, 0.0 AS icms_partilha, ' +
      '  COALESCE(n.valor_mercadoria, 0.0) AS total_linha, ' +
      "CASE COALESCE(TRIM(n.usage), '') WHEN '' THEN 'Sem uso' " +
      casoUsoSql +
      'ELSE TRIM(n.usage) END AS utilizacao, ' +
      "  COALESCE(NULLIF(TRIM(n.revenda), ''), n.nome_cliente) AS nome_vendedor, " +
      '  0.0 AS custo_item, ' +
      "  '' AS nome_filial, '' AS conta, " +
      "  COALESCE(n.estado, '') AS estado, COALESCE(n.municipio, '') AS cidade, " +
      "  COALESCE(n.grupo_cliente, '') AS grupo_cliente, COALESCE(n.mercado, '') AS mercado, " +
      "  COALESCE(n.usuario_emissor, '') AS usuario_emissor_pedido, COALESCE(n.itms_grp_nam, '') AS itms_grp_nam, " +
      "  COALESCE(n.numero_documento, '') AS numero_documento_netsales, " +
      "  COALESCE(n.serial_equipamento, '') AS serial_equipamento, COALESCE(n.preco_unitario, 0.0) AS preco_unitario, " +
      '  COALESCE(n.total_nf_sem_frete, 0.0) AS total_nf_sem_frete, COALESCE(n.total_nf_novo, 0.0) AS total_nf_novo, ' +
      '  COALESCE(n.valor_liquido, 0.0) AS valor_liquido, COALESCE(n.custo_total, 0.0) AS custo_total, ' +
      '  COALESCE(n.imp_10,0) AS imp_10, COALESCE(n.imp_13,0) AS imp_13, ' +
      '  COALESCE(n.imp_16,0) AS imp_16, COALESCE(n.imp_19,0) AS imp_19, ' +
      '  COALESCE(n.imp_21,0) AS imp_21, COALESCE(n.imp_24,0) AS imp_24, ' +
      '  COALESCE(n.imp_25,0) AS imp_25, COALESCE(n.imp_26,0) AS imp_26, ' +
      '  COALESCE(n.imp_27,0) AS imp_27, COALESCE(n.imp_28,0) AS imp_28, ' +
      '  COALESCE(n.imp_29,0) AS imp_29, COALESCE(n.imp_30,0) AS imp_30, ' +
      '  COALESCE(n.imp_39,0) AS imp_39, COALESCE(n.imp_40,0) AS imp_40, ' +
      '  COALESCE(n.imp_41,0) AS imp_41, COALESCE(n.imp_42,0) AS imp_42, ' +
      "  COALESCE(n.classificacao, '') AS classificacao, COALESCE(n.vendedor_revenda, '') AS vendedor_revenda, " +
      "  COALESCE(NULLIF(p.grupo_item, ''), NULLIF(n.itms_grp_nam, ''), 'Não Categorizado') AS grupo_item, " +
      "  (COALESCE(NULLIF(TRIM(n.revenda), ''), n.nome_cliente) || ' > ' || n.nome_cliente) AS vendedor_cliente, " +
      "  'Consolidado' AS origem, " +
      '  1 AS tem_netsales, ' +
      "  COALESCE(NULLIF(tc.status_cadastro, ''), NULLIF(n.status_cadastro, ''), '') AS status_cadastro, " +
      "  COALESCE(NULLIF(tc.tipo_pn, ''), NULLIF(n.tipo_pn, ''), '') AS tipo_pn, " +
      "  COALESCE(NULLIF(tc.tipo_cliente, ''), NULLIF(n.tipo_cliente, ''), '') AS tipo_cliente " +
      'FROM (' +
      '  SELECT * FROM netsales ' +
      "  WHERE UPPER(TRIM(COALESCE(codigo_item, ''))) != 'SERVICOS' " +
      '  ORDER BY id ASC ' +
      '  LIMIT {:limit} OFFSET {:offset}' +
      ') n ' +
      'LEFT JOIN produtos p ' +
      '  ON p.codigo_item = n.codigo_item ' +
      'LEFT JOIN tipos_cliente tc ' +
      '  ON UPPER(TRIM(tc.codigo_pn)) = UPPER(TRIM(n.codigo_cliente))'

    const selectStartMs = Date.now()
    try {
      const calculatedRows = arrayOf(
        new DynamicModel({
          id: '',
          tipo_documento: '',
          nf_entrega_futura: '',
          numero_sap: '',
          numero_nfe: '',
          data_lancamento: '',
          ultima_data_vencimento: '',
          docto_origem_destino: '',
          data_origem_destino: '',
          condicao_pagamento: '',
          codigo_cliente: '',
          nome_cliente: '',
          numero_linha: '',
          codigo_item: '',
          descricao_item: '',
          quantidade: '',
          qty_kg_lt: '',
          preco_item: '',
          desconto_linha: '',
          icms: '',
          pis: '',
          cofins: '',
          ipi: '',
          icms_partilha: '',
          total_linha: '',
          utilizacao: '',
          nome_vendedor: '',
          custo_item: '',
          nome_filial: '',
          conta: '',
          estado: '',
          cidade: '',
          grupo_cliente: '',
          mercado: '',
          usuario_emissor_pedido: '',
          itms_grp_nam: '',
          numero_documento_netsales: '',
          serial_equipamento: '',
          preco_unitario: '',
          total_nf_sem_frete: '',
          total_nf_novo: '',
          valor_liquido: '',
          custo_total: '',
          classificacao: '',
          vendedor_revenda: '',
          grupo_item: '',
          vendedor_cliente: '',
          origem: '',
          tem_netsales: '',
          status_cadastro: '',
          tipo_pn: '',
          tipo_cliente: '',
          imp_10: '',
          imp_13: '',
          imp_16: '',
          imp_19: '',
          imp_21: '',
          imp_24: '',
          imp_25: '',
          imp_26: '',
          imp_27: '',
          imp_28: '',
          imp_29: '',
          imp_30: '',
          imp_39: '',
          imp_40: '',
          imp_41: '',
          imp_42: '',
        }),
      )
      $app
        .db()
        .newQuery(batchSelectSql)
        .bind({ limit: BATCH_SIZE, offset: offset })
        .all(calculatedRows)

      const selectMs = Date.now() - selectStartMs
      if (selectMs > STEP_MAX_WINDOW_MS * 0.5) {
        console.warn(
          '[consolidar_step] SELECT do lote ' + (batchIdx + 1) + ' levou ' + selectMs + 'ms',
        )
      }

      if (!calculatedRows || calculatedRows.length === 0) {
        const processedNowEmpty = Math.min((batchIdx + 1) * BATCH_SIZE, totalRegistros)
        setStatus({
          lote_atual: batchIdx + 1,
          registros_processados: processedNowEmpty,
          mensagem:
            'Lote ' +
            (batchIdx + 1) +
            ' de ' +
            totalBatches +
            ' concluído (~' +
            processedNowEmpty +
            ' registros).',
        })
        return e.json(200, {
          success: true,
          done: false,
          batch_processed: batchIdx + 1,
          total_batches: totalBatches,
          registros_processados: processedNowEmpty,
          total_registros: totalRegistros,
          status: getStatus(),
        })
      }

      let historicoCol = null
      try {
        historicoCol = $app.findCollectionByNameOrId('vendas_historico')
      } catch (_) {}

      $app.runInTransaction((txApp) => {
        for (let i = 0; i < calculatedRows.length; i++) {
          const row = calculatedRows[i]
          const dataLanc = (row.data_lancamento || '').toString().trim()
          const foraDaJanela = isForaDaJanela(dataLanc)

          if (foraDaJanela) {
            const numeroSap = (row.numero_sap || '').toString().trim()
            const numeroNfe = (row.numero_nfe || '').toString().trim()
            const codigoItem = (row.codigo_item || '').toString().trim()
            const codigoCliente = (row.codigo_cliente || '').toString().trim()
            const filter =
              "numero_sap = '" +
              numeroSap +
              "' && numero_nfe = '" +
              numeroNfe +
              "' && codigo_item = '" +
              codigoItem +
              "' && codigo_cliente = '" +
              codigoCliente +
              "'"
            let found = []
            try {
              found = $app.findRecordsByFilter('vendas_historico', filter, '', 1, 0) || []
            } catch (fErr) {
              found = []
            }
            let record
            if (found && found.length > 0) {
              record = found[0]
            } else {
              record = new Record(historicoCol)
            }
            record.set('tipo_documento', (row.tipo_documento || '').toString().trim())
            record.set('nf_entrega_futura', (row.nf_entrega_futura || '').toString().trim())
            record.set('numero_sap', numeroSap)
            record.set('numero_nfe', numeroNfe)
            record.set('data_lancamento', dataLanc)
            record.set('codigo_cliente', codigoCliente)
            record.set('nome_cliente', (row.nome_cliente || '').toString().trim())
            record.set('numero_linha', toNum(row.numero_linha))
            record.set('codigo_item', codigoItem)
            record.set('descricao_item', (row.descricao_item || '').toString().trim())
            record.set('quantidade', toNum(row.quantidade))
            record.set('total_linha', toNum(row.total_linha))
            record.set('utilizacao', (row.utilizacao || '').toString().trim())
            record.set('nome_vendedor', (row.nome_vendedor || '').toString().trim())
            record.set('estado', (row.estado || '').toString().trim())
            record.set('cidade', (row.cidade || '').toString().trim())
            record.set('grupo_cliente', (row.grupo_cliente || '').toString().trim())
            record.set('mercado', (row.mercado || '').toString().trim())
            record.set(
              'usuario_emissor_pedido',
              (row.usuario_emissor_pedido || '').toString().trim(),
            )
            record.set('itms_grp_nam', (row.itms_grp_nam || '').toString().trim())
            record.set(
              'numero_documento_netsales',
              (row.numero_documento_netsales || '').toString().trim(),
            )
            record.set('serial_equipamento', (row.serial_equipamento || '').toString().trim())
            record.set('preco_unitario', toNum(row.preco_unitario))
            record.set('total_nf_sem_frete', toNum(row.total_nf_sem_frete))
            record.set('total_nf_novo', toNum(row.total_nf_novo))
            record.set('valor_liquido', toNum(row.valor_liquido))
            record.set('custo_total', toNum(row.custo_total))
            record.set('classificacao', (row.classificacao || '').toString().trim())
            record.set('vendedor_revenda', (row.vendedor_revenda || '').toString().trim())
            record.set('grupo_item', (row.grupo_item || '').toString().trim())
            record.set('vendedor_cliente', (row.vendedor_cliente || '').toString().trim())
            record.set('origem', 'Consolidado')
            record.set('data_carga', nowIso)
            record.set('tem_netsales', toInt(row.tem_netsales) === 1)
            record.set('status_cadastro', (row.status_cadastro || '').toString().trim())
            record.set('tipo_pn', (row.tipo_pn || '').toString().trim())
            record.set('tipo_cliente', (row.tipo_cliente || '').toString().trim())
            txApp.save(record)
          } else {
            txApp
              .db()
              .newQuery(
                'INSERT INTO vendas_staging (' +
                  '  id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, ' +
                  '  data_lancamento, ultima_data_vencimento, docto_origem_destino, ' +
                  '  data_origem_destino, condicao_pagamento, codigo_cliente, ' +
                  '  nome_cliente, numero_linha, codigo_item, descricao_item, ' +
                  '  quantidade, qty_kg_lt, preco_item, desconto_linha, icms, pis, ' +
                  '  cofins, ipi, icms_partilha, total_linha, utilizacao, ' +
                  '  nome_vendedor, custo_item, nome_filial, conta, estado, cidade, ' +
                  '  grupo_cliente, mercado, usuario_emissor_pedido, itms_grp_nam, ' +
                  '  numero_documento_netsales, serial_equipamento, preco_unitario, total_nf_sem_frete, ' +
                  '  total_nf_novo, valor_liquido, custo_total, classificacao, ' +
                  '  vendedor_revenda, grupo_item, vendedor_cliente, origem, ' +
                  '  tem_netsales, ' +
                  '  status_cadastro, tipo_pn, tipo_cliente, ' +
                  '  imp_10, imp_13, imp_16, imp_19, imp_21, imp_24, imp_25, imp_26, ' +
                  '  imp_27, imp_28, imp_29, imp_30, imp_39, imp_40, imp_41, imp_42, ' +
                  '  data_carga, created, updated' +
                  ') VALUES (' +
                  '  {:id}, {:tipo_documento}, {:nf_entrega_futura}, {:numero_sap}, {:numero_nfe}, ' +
                  '  {:data_lancamento}, {:ultima_data_vencimento}, {:docto_origem_destino}, ' +
                  '  {:data_origem_destino}, {:condicao_pagamento}, {:codigo_cliente}, ' +
                  '  {:nome_cliente}, {:numero_linha}, {:codigo_item}, {:descricao_item}, ' +
                  '  {:quantidade}, {:qty_kg_lt}, {:preco_item}, {:desconto_linha}, {:icms}, {:pis}, ' +
                  '  {:cofins}, {:ipi}, {:icms_partilha}, {:total_linha}, {:utilizacao}, ' +
                  '  {:nome_vendedor}, {:custo_item}, {:nome_filial}, {:conta}, {:estado}, {:cidade}, ' +
                  '  {:grupo_cliente}, {:mercado}, {:usuario_emissor_pedido}, {:itms_grp_nam}, ' +
                  '  {:numero_documento_netsales}, {:serial_equipamento}, {:preco_unitario}, {:total_nf_sem_frete}, ' +
                  '  {:total_nf_novo}, {:valor_liquido}, {:custo_total}, {:classificacao}, ' +
                  '  {:vendedor_revenda}, {:grupo_item}, {:vendedor_cliente}, {:origem}, ' +
                  '  {:tem_netsales}, ' +
                  '  {:status_cadastro}, {:tipo_pn}, {:tipo_cliente}, ' +
                  '  {:imp_10}, {:imp_13}, {:imp_16}, {:imp_19}, {:imp_21}, {:imp_24}, ' +
                  '  {:imp_25}, {:imp_26}, {:imp_27}, {:imp_28}, {:imp_29}, {:imp_30}, ' +
                  '  {:imp_39}, {:imp_40}, {:imp_41}, {:imp_42}, ' +
                  '  {:now}, {:now}, {:now}' +
                  ')',
              )
              .bind({
                id: row.id,
                tipo_documento: row.tipo_documento || '',
                nf_entrega_futura: row.nf_entrega_futura || '',
                numero_sap: row.numero_sap || '',
                numero_nfe: row.numero_nfe || '',
                data_lancamento: dataLanc,
                ultima_data_vencimento: row.ultima_data_vencimento || '',
                docto_origem_destino: row.docto_origem_destino || '',
                data_origem_destino: row.data_origem_destino || '',
                condicao_pagamento: row.condicao_pagamento || '',
                codigo_cliente: row.codigo_cliente || '',
                nome_cliente: row.nome_cliente || '',
                numero_linha: toNum(row.numero_linha),
                codigo_item: row.codigo_item || '',
                descricao_item: row.descricao_item || '',
                quantidade: toNum(row.quantidade),
                qty_kg_lt: toNum(row.qty_kg_lt),
                preco_item: toNum(row.preco_item),
                desconto_linha: toNum(row.desconto_linha),
                icms: toNum(row.icms),
                pis: toNum(row.pis),
                cofins: toNum(row.cofins),
                ipi: toNum(row.ipi),
                icms_partilha: toNum(row.icms_partilha),
                total_linha: toNum(row.total_linha),
                utilizacao: row.utilizacao || '',
                nome_vendedor: row.nome_vendedor || '',
                custo_item: toNum(row.custo_item),
                nome_filial: row.nome_filial || '',
                conta: row.conta || '',
                estado: row.estado || '',
                cidade: row.cidade || '',
                grupo_cliente: row.grupo_cliente || '',
                mercado: row.mercado || '',
                usuario_emissor_pedido: row.usuario_emissor_pedido || '',
                itms_grp_nam: row.itms_grp_nam || '',
                numero_documento_netsales: row.numero_documento_netsales || '',
                serial_equipamento: row.serial_equipamento || '',
                preco_unitario: toNum(row.preco_unitario),
                total_nf_sem_frete: toNum(row.total_nf_sem_frete),
                total_nf_novo: toNum(row.total_nf_novo),
                valor_liquido: toNum(row.valor_liquido),
                custo_total: toNum(row.custo_total),
                classificacao: row.classificacao || '',
                vendedor_revenda: row.vendedor_revenda || '',
                grupo_item: row.grupo_item || 'Não Categorizado',
                vendedor_cliente: row.vendedor_cliente || '',
                origem: 'Consolidado',
                tem_netsales: toInt(row.tem_netsales),
                status_cadastro: row.status_cadastro || '',
                tipo_pn: row.tipo_pn || '',
                tipo_cliente: row.tipo_cliente || '',
                imp_10: toNum(row.imp_10),
                imp_13: toNum(row.imp_13),
                imp_16: toNum(row.imp_16),
                imp_19: toNum(row.imp_19),
                imp_21: toNum(row.imp_21),
                imp_24: toNum(row.imp_24),
                imp_25: toNum(row.imp_25),
                imp_26: toNum(row.imp_26),
                imp_27: toNum(row.imp_27),
                imp_28: toNum(row.imp_28),
                imp_29: toNum(row.imp_29),
                imp_30: toNum(row.imp_30),
                imp_39: toNum(row.imp_39),
                imp_40: toNum(row.imp_40),
                imp_41: toNum(row.imp_41),
                imp_42: toNum(row.imp_42),
                now: nowIso,
              })
              .execute()
          }
        }
      })

      console.log(
        '[consolidar_step] lote ' +
          (batchIdx + 1) +
          '/' +
          totalBatches +
          ' gravado em ' +
          (Date.now() - stepStartMs) +
          'ms (' +
          calculatedRows.length +
          ' linhas)',
      )
    } catch (insertErr) {
      const dbErrMsg = String(insertErr && insertErr.message ? insertErr.message : insertErr)
      if (dbErrMsg.indexOf('no rows in result set') >= 0) {
        const processedNowNoRows = Math.min((batchIdx + 1) * BATCH_SIZE, totalRegistros)
        setStatus({
          lote_atual: batchIdx + 1,
          registros_processados: processedNowNoRows,
          mensagem:
            'Lote ' +
            (batchIdx + 1) +
            ' de ' +
            totalBatches +
            ' concluído (~' +
            processedNowNoRows +
            ' registros).',
        })
        return e.json(200, {
          success: true,
          done: false,
          batch_processed: batchIdx + 1,
          total_batches: totalBatches,
          registros_processados: processedNowNoRows,
          total_registros: totalRegistros,
          status: getStatus(),
        })
      }
      console.error(
        '[consolidar_step] Erro ao gravar lote ' +
          (batchIdx + 1) +
          ' (offset ' +
          offset +
          '): ' +
          dbErrMsg,
      )
      throw new Error(
        'Falha ao gravar lote ' +
          (batchIdx + 1) +
          ' no staging (offset ' +
          offset +
          '): ' +
          dbErrMsg,
      )
    }

    const processedNow = Math.min((batchIdx + 1) * BATCH_SIZE, totalRegistros)
    setStatus({
      lote_atual: batchIdx + 1,
      registros_processados: processedNow,
      mensagem:
        'Lote ' +
        (batchIdx + 1) +
        ' de ' +
        totalBatches +
        ' concluído (~' +
        processedNow +
        ' registros).',
    })

    return e.json(200, {
      success: true,
      done: false,
      batch_processed: batchIdx + 1,
      total_batches: totalBatches,
      registros_processados: processedNow,
      total_registros: totalRegistros,
      status: getStatus(),
    })
  } catch (err) {
    const errorMsg = String(err && err.message ? err.message : err)
    console.error('[consolidar_step] Exceção capturada:', errorMsg)
    try {
      consolidarLockRelease('error')
    } catch (_) {}
    let cur
    try {
      cur = getStatus()
    } catch (_) {
      cur = {
        status: 'error',
        etapa: 'desconhecida',
        lote_atual: 0,
        total_lotes: 0,
        registros_processados: 0,
        total_registros: 0,
        mensagem: '',
        erro: '',
      }
    }
    const curEtapa = cur.etapa || 'processamento'
    const curLote = (cur.lote_atual || 0) + 1
    const detailedError = 'Falha na etapa [' + curEtapa + '] (Lote ' + curLote + '): ' + errorMsg
    try {
      setStatus({ status: 'error', erro: detailedError, mensagem: detailedError })
    } catch (saveErr) {
      console.error('[consolidar_step] Não foi possível salvar status de erro:', saveErr)
    }
    let finalStatus
    try {
      finalStatus = getStatus()
    } catch (_) {
      finalStatus = cur
    }
    return e.json(500, {
      success: false,
      error: detailedError,
      message: detailedError,
      stage: curEtapa,
      lote: curLote,
      status: finalStatus,
    })
  }
}

globalThis.__consolidarStepHandler = __consolidarStepHandler

routerAdd('POST', '/backend/v1/vendas/consolidar/step', __consolidarStepHandler)
