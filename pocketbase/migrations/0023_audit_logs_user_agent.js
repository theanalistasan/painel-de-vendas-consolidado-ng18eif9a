// 0023: adiciona campo user_agent à coleção audit_logs
// (recomendação do Maestro — 0.0.509: audit com origem).
// Idempotente: só adiciona o campo se ele ainda não existir.
// rollback: remove o campo (nenhum conteúdo é perdido além dele).
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('audit_logs')
    if (col.fields.getByName('user_agent')) return
    col.fields.add(
      new TextField({
        name: 'user_agent',
        required: false,
      }),
    )
    app.save(col)
  },
  (app) => {
    try {
      const col = app.findCollectionByNameOrId('audit_logs')
      col.fields.removeByName('user_agent')
      app.save(col)
    } catch (_) {}
  },
)
