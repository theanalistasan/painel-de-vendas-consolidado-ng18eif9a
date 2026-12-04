// 1742900200: tabela de marcador da manutenção do SAP.
// A consolidação já tem estado em `vendas_consolidacao_status`; a coleta do SAP
// é síncrona e não guarda estado, então precisa deste marcador (com validade)
// para a tela de aviso saber que há sincronização em andamento.
migrate(
  (app) => {
    app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS manutencao_sap (' +
          'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
          'ativo INTEGER NOT NULL DEFAULT 0, ' +
          'mensagem TEXT, ' +
          'iniciado_em TEXT, ' +
          'expira_em TEXT, ' +
          'updated_at TEXT)',
      )
      .execute()
    app
      .db()
      .newQuery(
        'INSERT OR IGNORE INTO manutencao_sap (id, ativo, mensagem, iniciado_em, expira_em, updated_at) ' +
          "VALUES (1, 0, '', '', '', '')",
      )
      .execute()
    console.log('[1742900200] manutencao_sap pronta')
  },
  (app) => {
    try {
      app.db().newQuery('DROP TABLE IF EXISTS manutencao_sap').execute()
    } catch (_) {}
  },
)
