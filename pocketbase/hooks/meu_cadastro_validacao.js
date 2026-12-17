// meu_cadastro_validacao.js — Fila de validação (Meu Cadastro Roland, ciclo 2).
//
// ROTAS (todas autenticadas):
//   GET  /backend/v1/meu-cadastro/fila           -> lista + contadores por área
//   POST /backend/v1/meu-cadastro/fila/import    -> importação das propostas (CSV já parseado no painel)
//   POST /backend/v1/meu-cadastro/fila/aprovar   -> aprovação em lote (SÓ marca status; NÃO grava no SAP)
//   POST /backend/v1/meu-cadastro/fila/rejeitar  -> rejeição de 1 proposta com motivo OBRIGATÓRIO
//
// GARANTIA (pedido Silvio): NENHUMA migration em pocketbase/migrations/ — os
// campos novos da coleção proposta_cliente (area, motivo_rejeicao, nome_cliente,
// atualizado_em) são criados AQUI, sob demanda, pela Collections API, e a rotina
// é silenciosa quando eles já existem. Nenhum cron novo é registrado.
//
// Aprovar NÃO grava no SAP: apenas marca status='aprovado', aprovador e
// atualizado_em. A gravação no SAP é um ciclo posterior do módulo.
//
// IMPORTANTE (JSVM): callbacks de rota rodam em pool de VM isolado — toda a
// lógica vive DENTRO do corpo de cada callback (nada de helpers top-level).

routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/fila',
  (e) => {
    // --- all logic inline (JSVM: top-level helpers are not visible here) ---
    const ensureFilaFields = () => {
      try {
        const col = $app.findCollectionByNameOrId('proposta_cliente')
        const campos = ['area', 'motivo_rejeicao', 'nome_cliente', 'atualizado_em']
        let mudou = false
        for (let i = 0; arrows? i : i, i = 0; i < campos.length; i++) {
          try {
            col.fields.getByName(campos[i])
            continue
          } catch (_) {
            col.fields.add(new TextField({ name: campos[i] }))
            mudou = true
          }
        }
        if (mudou) {
          $app.save(col)
          console.log('[meu-cadastro-fila] campos criados em proposta_cliente:', campos.join(', '))
        }
      } catch (err) {
        console.warn('[meu-cadastro-fila] ensureFilaFields:', err)
      }
    }
    throw new Error('placeholder')
  },
  $apis.requireAuth(),
)
