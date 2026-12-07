/// <reference path="../pb_data/types.d.ts" />
//
// 1742900410: acrescenta as colunas imp_* e serial_equipamento a `vendas_staging`.
//
// POR QUE ESTA MIGRATION EXISTE
// `vendas_staging` é a área de troca da consolidação e é criada por SQL CRU
// dentro de `consolidar_vendas.js` — fora das migrations do PocketBase. Por
// isso ela nunca recebeu:
//   - as 16 colunas imp_* criadas pela 1742900402 (netsales, vendas e
//     vendas_historico), e
//   - o serial_equipamento, que a 1742900020 já adicionava via ALTER, mas quem
//     recria a tabela do zero (banco novo, tabela dropada) não tinha.
//
// SINTOMA EM PRODUÇÃO (07/12/2026):
//   [consolidar_step] Erro ao gravar lote 1 (offset 0):
//   SQL logic error: table vendas_staging has no column named imp_10 (1)
// → a consolidação inteira fica em `error` e a base não é trocada.
//
// O DDL em consolidar_vendas.js já foi corrigido, mas `CREATE TABLE IF NOT
// EXISTS` NÃO altera tabela existente: em um banco que já tem a tabela, é
// preciso este ALTER. Os dois caminhos juntos cobrem banco novo e banco atual.
//
// Cada ALTER é idempotente na prática: se a coluna já existir, o SQLite lança
// e o catch segue — o mesmo padrão da 1742900020.

const CODIGOS = [
  '10',
  '13',
  '16',
  '19',
  '21',
  '24',
  '25',
  '26',
  '27',
  '28',
  '29',
  '30',
  '39',
  '40',
  '41',
  '42',
]

migrate(
  (app) => {
    // Garante que a tabela exista antes de alterar (mesmo DDL mínimo do hook).
    try {
      app
        .db()
        .newQuery(
          'CREATE TABLE IF NOT EXISTS vendas_staging (id TEXT PRIMARY KEY, data_carga TEXT)',
        )
        .execute()
    } catch (_) {}

    const db = app.db()
    const adicionar = function (tabela, coluna, tipo) {
      try {
        db.newQuery('ALTER TABLE ' + tabela + ' ADD COLUMN ' + coluna + ' ' + tipo).execute()
        return true
      } catch (_) {
        // Coluna já existe: nada a fazer.
        return false
      }
    }

    let criadas = 0
    for (let i = 0; i < CODIGOS.length; i++) {
      if (adicionar('vendas_staging', 'imp_' + CODIGOS[i], 'REAL')) criadas++
    }
    if (adicionar('vendas_staging', 'serial_equipamento', 'TEXT')) criadas++

    console.log(
      '[1742900410] vendas_staging: ' + criadas + ' coluna(s) criada(s) de ' + (CODIGOS.length + 1),
    )

    // Confere o resultado para o log dizer o que o consolidador vai encontrar.
    try {
      const cols = arrayOf(new DynamicModel({ name: '' }))
      db.newQuery("SELECT name FROM pragma_table_info('vendas_staging')").all(cols)
      let imp = 0
      let serial = false
      for (let i = 0; i < cols.length; i++) {
        const n = String(cols[i].name)
        if (n.indexOf('imp_') === 0) imp++
        if (n === 'serial_equipamento') serial = true
      }
      console.log('[1742900410] vendas_staging agora tem ' + imp + '/16 imp_* e serial=' + serial)
    } catch (chkErr) {
      console.warn('[1742900410] conferencia falhou:', chkErr)
    }
  },
  (app) => {
    // Down: remove apenas as colunas criadas aqui.
    const db = app.db()
    const remover = function (coluna) {
      try {
        db.newQuery('ALTER TABLE vendas_staging DROP COLUMN ' + coluna).execute()
      } catch (_) {}
    }
    for (let i = 0; i < CODIGOS.length; i++) remover('imp_' + CODIGOS[i])
    remover('serial_equipamento')
  },
)
