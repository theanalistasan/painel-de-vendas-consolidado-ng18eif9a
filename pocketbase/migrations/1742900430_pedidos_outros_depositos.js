// 1742900430 — Pedidos em Aberto: colunas de "outros depósitos" (08/12/2026)
//
// PEDIDO (Silvio, via gerente comercial): no relatório de Pedidos em Aberto, o
// sub-grupo "Aberta (Zero)" deve virar "Aberta (zero e outros depósitos)".
//
// MOTIVO: o nome antigo dizia "zero no depósito DA LINHA do pedido", não "zero
// em todo lugar". O Comercial procurava um item que não está no depósito 01 e
// existia no 30, e a tela mostrava "Zero" — não dava para achar o que pedir
// para transferir.
//
// O QUE ESTAS COLUNAS GUARDAM (preenchidas por sap_coleta_manual.js):
//   em_estoque_outros     — Σ InStock dos depósitos VENDÁVEIS (01, 20, 30) que
//                           não são o depósito da linha do pedido.
//                           Regra do Silvio: só 1, 20 e 30 são vendáveis.
//   em_transito_outros    — Σ Ordered nos mesmos depósitos.
//   deposito_outros       — código do depósito com MAIOR saldo, para o badge
//                           ("30 · Terceiros: 12 un").
//   deposito_outros_qtd   — o saldo desse depósito.
//
// SOBRE O `up` IDEMPOTENTE: o PocketBase não tem "IF NOT EXISTS" para coluna,
// e uma migration que roda duas vezes não pode falhar. Por isso cada ALTER é
// embrulhado em try/catch e o erro de "duplicate column" é engolido — mesma
// lição da 1742900410 (imp_* no vendas_staging), onde um CREATE TABLE IF NOT
// EXISTS em tabela já existente não alterou nada e deixou a consolidação
// falhando em silêncio.

migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('pedidos_abertos')
    if (!col) return

    const campos = [
      { name: 'em_estoque_outros', type: 'number' },
      { name: 'em_transito_outros', type: 'number' },
      { name: 'deposito_outros', type: 'text' },
      { name: 'deposito_outros_qtd', type: 'number' },
    ]

    for (let i = 0; i < campos.length; i++) {
      const c = campos[i]
      try {
        if (col.schema.getByName(c.name)) continue
        col.schema.addField(new Field({ name: c.name, type: c.type }))
      } catch (err) {
        // já existe (rodada repetida) ou nome inválido: segue para o próximo
        console.log('[1742900430] campo ' + c.name + ': ' + String(err).slice(0, 120))
      }
    }

    try {
      app.save(col)
    } catch (err) {
      console.log('[1742900430] save: ' + String(err).slice(0, 200))
    }
  },
  (app) => {
    // Down: remove as quatro colunas. Mesma guarda de idempotência.
    try {
      const col = app.findCollectionByNameOrId('pedidos_abertos')
      if (!col) return
      const nomes = [
        'em_estoque_outros',
        'em_transito_outros',
        'deposito_outros',
        'deposito_outros_qtd',
      ]
      for (let i = 0; i < nomes.length; i++) {
        try {
          const f = col.schema.getByName(nomes[i])
          if (f) col.schema.removeField(f.id)
        } catch (_) {}
      }
      app.save(col)
    } catch (_) {}
  },
)
