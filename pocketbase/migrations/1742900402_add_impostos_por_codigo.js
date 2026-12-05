/// <reference path="../pb_data/types.d.ts" />
//
// Colunas de imposto POR TRIBUTO no relatorio (pedido do Silvio, 05/12/2026).
//
// CONTEXTO: a INV4 do SAP tem uma linha por tributo por item da nota. O coletor
// sempre somou tudo num unico campo (`impostos` no staging) e o tipo era
// descartado — por isso as colunas icms/pis/cofins/ipi/icms_partilha de `vendas`
// estao zeradas desde a primeira carga.
//
// Decisao do Silvio: no relatorio item por item NAO interessa o somatorio, so o
// valor de cada tributo por item. E como os NOMES dos codigos dependem de um XML
// que ele vai levantar, o titulo da coluna usa o CODIGO ("Imposto 10").
//
// Os 16 codigos abaixo sao os que existem de fato na base em 2026 (medido em
// 05/12/2026 pela rota /backend/v1/netsales/diag_codigos, ano inteiro):
//   10, 13, 16, 19, 21, 24, 25, 26, 27, 28, 29, 30, 39, 40, 41, 42
// Somas de 2026: 10=5.802.969,73 · 13=967.158,62 · 16=1.342.000,63 ·
// 19=753.690,64 · 21=3.471.538,59 · 24=4.851,91 · 25=106.411,25 · 26=0 ·
// 27=312.857,47 · 28=2.149,04 · 29=0 · 30=0 · 39=0 · 40=400.666,55 ·
// 41=44.512,11 · 42=0
//
// Campos criados em `netsales` (staging), `vendas` (base consolidada) e
// `vendas_historico` (arquivo), para nao perder o dado em nenhum caminho.
// Prefixo `imp_` para nao colidir com as colunas antigas de nome conhecido.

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
    const alvos = ['netsales', 'vendas', 'vendas_historico']
    for (let a = 0; a < alvos.length; a++) {
      const col = app.findCollectionByNameOrId(alvos[a])
      for (let i = 0; i < CODIGOS.length; i++) {
        const nome = 'imp_' + CODIGOS[i]
        if (!col.fields.getByName(nome)) {
          col.fields.add(new NumberField({ name: nome, required: false }))
        }
      }
      app.save(col)
    }
  },
  (app) => {
    const alvos = ['netsales', 'vendas', 'vendas_historico']
    for (let a = 0; a < alvos.length; a++) {
      const col = app.findCollectionByNameOrId(alvos[a])
      for (let i = 0; i < CODIGOS.length; i++) {
        if (col.fields.getByName('imp_' + CODIGOS[i])) {
          col.fields.removeByName('imp_' + CODIGOS[i])
        }
      }
      app.save(col)
    }
  },
)
