// 1742900230: HISTORICO DAS COLETAS DE ESTOQUE (validacao incremental).
//
// POR QUE EXISTE: a coleta substitui a base inteira (`DELETE` + recarga). Isso
// torna impossivel saber, olhando so a tabela, se uma rodada trouxe o mesmo
// que a anterior ou se veio truncada. A guarda MIN_LINHAS pega o caso extremo
// (retorno vazio), mas nao pega um caso real e silencioso: a rodada traz 5.400
// linhas em vez de 5.596 porque uma pagina do keyset caiu no meio — passa da
// guarda e a base fica menor sem ninguem notar.
//
// Com o historico, cada rodada grava seus agregados e a variacao contra a
// rodada anterior. E' o que permite validar a atualizacao incremental sem
// abrir o painel e conferir na mao.
//
// A primeira linha e' o BASELINE, calculado a partir do que esta em
// `estoque_sap` no momento da migracao — o estado da carga vigente. Sem ele,
// a primeira comparacao seria contra nada (variacao = 100%).
//
// Criada por SQL, e nao como colecao do PocketBase: e' registro tecnico de
// infraestrutura, nao dado de aplicacao — mesmo padrao de estoque_coleta_lock.
migrate(
  (app) => {
    app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS estoque_coleta_historico (' +
          'id TEXT PRIMARY KEY, ' +
          'origem TEXT, ' +
          'resultado TEXT, ' +
          'linhas INTEGER, ' +
          'itens INTEGER, ' +
          'depositos INTEGER, ' +
          'soma_estoque REAL, ' +
          'soma_transito REAL, ' +
          'soma_confirmado REAL, ' +
          'soma_saldo REAL, ' +
          'sem_saldo INTEGER, ' +
          'paginas INTEGER, ' +
          'duracao_ms INTEGER, ' +
          'variacao_linhas INTEGER, ' +
          'variacao_saldo REAL, ' +
          'observacao TEXT, ' +
          'data_carga TEXT, ' +
          'inserido_em TEXT)',
      )
      .execute()

    app
      .db()
      .newQuery(
        'CREATE INDEX IF NOT EXISTS idx_estoque_coleta_hist_ins ON estoque_coleta_historico (inserido_em)',
      )
      .execute()

    // ---- BASELINE: agregados do que esta na base agora ----
    let contaHist = 0
    try {
      const rows = arrayOf(new DynamicModel({ n: 0 }))
      app.db().newQuery('SELECT COUNT(*) AS n FROM estoque_coleta_historico').all(rows)
      contaHist = rows.length > 0 ? Number(rows[0].n) : 0
    } catch (_) {
      contaHist = 0
    }

    if (contaHist > 0) {
      console.log('[1742900230] historico ja existia — baseline nao recalculada')
      return
    }

    const agg = arrayOf(
      new DynamicModel({
        linhas: 0,
        itens: 0,
        depositos: 0,
        soma_estoque: 0,
        soma_transito: 0,
        soma_confirmado: 0,
        soma_saldo: 0,
        sem_saldo: 0,
        data_carga: '',
      }),
    )
    app
      .db()
      .newQuery(
        'SELECT COUNT(*) AS linhas, ' +
          'COUNT(DISTINCT codigo_item) AS itens, ' +
          'COUNT(DISTINCT deposito) AS depositos, ' +
          'COALESCE(SUM(COALESCE(quantidade_estoque,0)),0) AS soma_estoque, ' +
          'COALESCE(SUM(COALESCE(em_transito,0)),0) AS soma_transito, ' +
          'COALESCE(SUM(COALESCE(pedido_venda,0)),0) AS soma_confirmado, ' +
          'COALESCE(SUM(COALESCE(estoque_liquido,0)),0) AS soma_saldo, ' +
          'SUM(CASE WHEN estoque_liquido IS NULL THEN 1 ELSE 0 END) AS sem_saldo, ' +
          "COALESCE(MAX(data_carga),'') AS data_carga " +
          'FROM estoque_sap',
      )
      .all(agg)

    const b = agg.length > 0 ? agg[0] : null
    if (!b || Number(b.linhas) === 0) {
      console.log('[1742900230] sem base para baseline (estoque_sap vazia) — historico vazio')
      return
    }

    const agora = new Date().toISOString()
    app
      .db()
      .newQuery(
        'INSERT INTO estoque_coleta_historico (id, origem, resultado, linhas, itens, depositos, ' +
          'soma_estoque, soma_transito, soma_confirmado, soma_saldo, sem_saldo, paginas, duracao_ms, ' +
          'variacao_linhas, variacao_saldo, observacao, data_carga, inserido_em) ' +
          'VALUES ({:id}, {:origem}, {:resultado}, {:linhas}, {:itens}, {:depositos}, ' +
          '{:se}, {:st}, {:sc}, {:ss}, {:sem}, 0, 0, 0, 0, {:obs}, {:dc}, {:ie})',
      )
      .bind({
        id: 'baseline-' + agora,
        origem: 'baseline',
        resultado: 'ok',
        linhas: Number(b.linhas),
        itens: Number(b.itens),
        depositos: Number(b.depositos),
        se: Number(b.soma_estoque),
        st: Number(b.soma_transito),
        sc: Number(b.soma_confirmado),
        ss: Number(b.soma_saldo),
        sem: Number(b.sem_saldo),
        obs: 'Snapshot da carga vigente quando o historico foi criado',
        dc: String(b.data_carga || ''),
        ie: agora,
      })
      .execute()

    console.log(
      '[1742900230] baseline gravada: ' +
        b.linhas +
        ' linhas, ' +
        b.itens +
        ' itens, saldo ' +
        b.soma_saldo,
    )
  },
  (app) => {
    try {
      app.db().newQuery('DROP TABLE IF EXISTS estoque_coleta_historico').execute()
    } catch (_) {}
  },
)
