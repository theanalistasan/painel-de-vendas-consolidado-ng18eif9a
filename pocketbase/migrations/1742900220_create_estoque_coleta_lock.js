// 1742900220: tabela de TRAVA DA COLETA DE ESTOQUE.
//
// Por que uma tabela propria e nao `manutencao_sap`: aquela tabela alimenta
// GET /backend/v1/manutencao/status, que troca o painel pela tela de aviso para
// TODO mundo. Usa-la como trava de concorrencia faria a coleta (que roda 3x por
// dia, ~90 s cada) bloquear o painel de todos os usuarios sem necessidade — a
// gravacao e' transacional, entao quem le durante a coleta continua vendo a
// carga anterior. A trava e' um detalhe de infraestrutura, nao um aviso ao
// usuario.
//
// Uso: registro unico (id = 1). A rodada que pega a trava grava iniciado_em e
// expira_em; qualquer outra que encontre `ativo = 1` com `expira_em` no futuro
// desiste na hora. O expira_em existe para que uma rodada morta no meio (deploy
// reiniciando o backend, por exemplo) nao bloqueie as seguintes para sempre.
migrate(
  (app) => {
    app
      .db()
      .newQuery(
        'CREATE TABLE IF NOT EXISTS estoque_coleta_lock (' +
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
        'INSERT OR IGNORE INTO estoque_coleta_lock (id, ativo, mensagem, iniciado_em, expira_em, updated_at) ' +
          "VALUES (1, 0, '', '', '', '')",
      )
      .execute()
    console.log('[1742900220] estoque_coleta_lock pronta')
  },
  (app) => {
    try {
      app.db().newQuery('DROP TABLE IF EXISTS estoque_coleta_lock').execute()
    } catch (_) {}
  },
)
