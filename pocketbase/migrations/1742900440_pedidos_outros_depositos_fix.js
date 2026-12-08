// 1742900440 — Pedidos em Aberto: colunas de "outros depósitos" (08/12/2026)
//
// ── POR QUE ESTA MIGRATION FOI REESCRITA ────────────────────────────────────
// A 1742900430 tentou a mesma coisa com a API ERRADA e falhou EM SILÊNCIO:
//   col.schema.addField(new Field({ name: ..., type: ... }))   <-- não existe mais
// O bloco tinha try/catch em volta de cada campo, então o erro foi engolido, a
// migration foi marcada como `applied` e as colunas nunca existiram. Resultado:
// o hook `pedidos_abertos_endpoints.js` passou a pedir `em_estoque_outros` e a
// tela de Pedidos em Aberto deu 500 ("no such column") por alguns minutos.
//
// A API correta no PocketBase v0.36 (Skip Cloud) é:
//   col.fields.add(new TextField({ name: 'x' }))       / new NumberField(...)
// e `col.fields` substitui o antigo `col.schema`. Ver o guia de migrations §
// "col.fields.add(...) (existing)" — construtores tipados, propriedades planas.
//
// LIÇÃO: catch em volta de DDL de migration engole erro e deixa o banco meio
// migrado. Aqui NÃO há try/catch envolvendo a criação do campo — se falhar,
// tem de falhar alto.

migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('pedidos_abertos')
    if (!col) throw new Error('[1742900440] colecao pedidos_abertos nao encontrada')

    // Números: quantidade nos depósitos vendáveis que não são o da linha do
    // pedido. Alimentam o nó "Aberta (zero e outros depósitos)".
    if (!col.fields.getByName('em_estoque_outros')) {
      col.fields.add(new NumberField({ name: 'em_estoque_outros' }))
    }
    if (!col.fields.getByName('em_transito_outros')) {
      col.fields.add(new NumberField({ name: 'em_transito_outros' }))
    }
    // Texto: código do depósito com maior saldo (badge "30 · Terceiros: 12 un").
    if (!col.fields.getByName('deposito_outros')) {
      col.fields.add(new TextField({ name: 'deposito_outros' }))
    }
    if (!col.fields.getByName('deposito_outros_qtd')) {
      col.fields.add(new NumberField({ name: 'deposito_outros_qtd' }))
    }

    app.save(col)
  },
  (app) => {
    const col = app.findCollectionByNameOrId('pedidos_abertos')
    if (!col) return
    const nomes = [
      'em_estoque_outros',
      'em_transito_outros',
      'deposito_outros',
      'deposito_outros_qtd',
    ]
    for (let i = 0; i < nomes.length; i++) {
      const f = col.fields.getByName(nomes[i])
      if (f) col.fields.removeById(f.id)
    }
    app.save(col)
  },
)
