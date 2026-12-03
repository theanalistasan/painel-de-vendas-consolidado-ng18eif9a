// 0023: adiciona campo user_agent à coleção audit_logs
// (recomendação do Maestro — 0.0.509: audit com origem).
// rollback: nenhum conteúdo é perdido; apenas devolve o schema anterior.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('audit_logs')
    let fields = col.fields
    let jaExiste = false
    for (let i = 0; i < fields.length; i++) {
      if (fields[i].name === 'user_agent') jaExiste = true
    }
    if (jaExiste) return
    fields.add(
      new Field({
        type: 'text',
        name: 'user_agent',
      }),
    )
    col.set(fields)
    app.save(col)
  },
  (app) => {
    const col = app.findCollectionByNameOrId('audit_logs')
    const fields = col.fields
    for (let i = fields.length - 1; i >= 0; i--) {
      if (fields[i].name === 'user_agent') fields.remove(i)
    }
    col.set(fields)
    app.save(col)
  },
)
