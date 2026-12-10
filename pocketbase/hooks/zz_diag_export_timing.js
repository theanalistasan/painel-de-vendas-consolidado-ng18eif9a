// DIAGNÓSTICO TEMPORÁRIO — mede o custo real do export de 2024–2026.
// (pedido do Silvio, 10/12/2026). ARQUIVO A SER REMOVIDO depois da medição.
//
// POR QUE ESTE ARQUIVO EXISTE
// O export do relatório de vendas (vendas_export.js) aborta em TIMEOUT_EXCEEDED
// quando o recorte é 2024+2025+2026 (~59,5 mil linhas de ~70 colunas). Eu mudei
// os filtros de LIKE para faixa de datas supondo que a varredura de tabela era a
// causa — mas 143 mil linhas num SQLite não custam 35 s. Preciso medir, não supor.
//
// O que separa as três hipóteses:
//   A) filtro por ano: LIKE vs faixa (varredura de tabela?)
//   B) materialização das linhas no JSVM (goja converte cada campo de cada linha)
//   C) serialização JSON do resultado (~59 mil objetos de ~70 campos)
//
// A e B são medidos aqui; C só pode ser medido na rota, que exige login.
//
// SEGURANÇA: tudo dentro de try/catch, com LIMIT nas consultas pesadas, e
// e.next() chamado ANTES de qualquer trabalho — o boot não pode travar.
onBootstrap((e) => {
  e.next()
  try {
    const FILTRO = "data_lancamento IS NOT NULL AND data_lancamento != ''"

    // ── A1) COUNT com a predicação NOVA (faixa por ano, usa índice) ──────
    let msFaixa = -1
    let nFaixa = -1
    try {
      const t0 = Date.now()
      const rows = arrayOf(new DynamicModel({ n: 0 }))
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS n FROM vendas WHERE ' +
            FILTRO +
            " AND ((data_lancamento >= '2024-01-01' AND data_lancamento < '2025-01-01')" +
            " OR (data_lancamento >= '2025-01-01' AND data_lancamento < '2026-01-01')" +
            " OR (data_lancamento >= '2026-01-01' AND data_lancamento < '2027-01-01'))",
        )
        .all(rows)
      msFaixa = Date.now() - t0
      nFaixa = rows.length > 0 ? Number(rows[0].n) || 0 : 0
    } catch (err) {
      console.error('[diag_export] A1 falhou: ' + String(err))
    }

    // ── A2) COUNT com a predicação ANTIGA (LIKE, o que estava em produção) ─
    let msLike = -1
    let nLike = -1
    try {
      const t0 = Date.now()
      const rows = arrayOf(new DynamicModel({ n: 0 }))
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS n FROM vendas WHERE ' +
            FILTRO +
            " AND (data_lancamento LIKE '2024-%' OR data_lancamento LIKE '2025-%' OR data_lancamento LIKE '2026-%')",
        )
        .all(rows)
      msLike = Date.now() - t0
      nLike = rows.length > 0 ? Number(rows[0].n) || 0 : 0
    } catch (err) {
      console.error('[diag_export] A2 falhou: ' + String(err))
    }

    // ── B) materialização no JSVM, exatamente as colunas do export ───────
    // Mede em duas fatias para eu ver se o custo é LINEAR (se for, extrapolo
    // para o total com segurança; se não, o gargalo está em outro lugar).
    const COLUNAS =
      'id, tipo_documento, nf_entrega_futura, numero_sap, numero_nfe, data_lancamento, ' +
      'ultima_data_vencimento, docto_origem_destino, data_origem_destino, condicao_pagamento, ' +
      'codigo_cliente, nome_cliente, numero_linha, codigo_item, descricao_item, quantidade, ' +
      'qty_kg_lt, preco_item, desconto_linha, icms, pis, cofins, ipi, icms_partilha, ' +
      'imp_10, imp_13, imp_16, imp_19, imp_21, imp_24, imp_25, imp_26, imp_27, imp_28, ' +
      'imp_29, imp_30, imp_39, imp_40, imp_41, imp_42, total_linha, utilizacao, ' +
      'nome_vendedor, custo_item, nome_filial, conta, estado, cidade, grupo_cliente, ' +
      'mercado, usuario_emissor_pedido, itms_grp_nam, numero_documento_netsales, ' +
      'serial_equipamento, preco_unitario, total_nf_sem_frete, total_nf_novo, ' +
      'valor_liquido, custo_total, classificacao, vendedor_revenda, grupo_item, ' +
      'vendedor_cliente, status_cadastro, tipo_pn, tipo_cliente, origem, tem_racnew, ' +
      'tem_netsales, data_carga, created, updated'

    const WHERE_24_26 =
      FILTRO +
      " AND ((data_lancamento >= '2024-01-01' AND data_lancamento < '2025-01-01')" +
      " OR (data_lancamento >= '2025-01-01' AND data_lancamento < '2026-01-01')" +
      " OR (data_lancamento >= '2026-01-01' AND data_lancamento < '2027-01-01'))"

    const modelo = new DynamicModel({
      id: '',
      tipo_documento: '',
      nf_entrega_futura: '',
      numero_sap: '',
      numero_nfe: '',
      data_lancamento: '',
      ultima_data_vencimento: '',
      docto_origem_destino: '',
      data_origem_destino: '',
      condicao_pagamento: '',
      codigo_cliente: '',
      nome_cliente: '',
      numero_linha: 0,
      codigo_item: '',
      descricao_item: '',
      quantidade: 0,
      qty_kg_lt: 0,
      preco_item: 0,
      desconto_linha: 0,
      icms: 0,
      pis: 0,
      cofins: 0,
      ipi: 0,
      icms_partilha: 0,
      imp_10: 0,
      imp_13: 0,
      imp_16: 0,
      imp_19: 0,
      imp_21: 0,
      imp_24: 0,
      imp_25: 0,
      imp_26: 0,
      imp_27: 0,
      imp_28: 0,
      imp_29: 0,
      imp_30: 0,
      imp_39: 0,
      imp_40: 0,
      imp_41: 0,
      imp_42: 0,
      total_linha: 0,
      utilizacao: '',
      nome_vendedor: '',
      custo_item: 0,
      nome_filial: '',
      conta: '',
      estado: '',
      cidade: '',
      grupo_cliente: '',
      mercado: '',
      usuario_emissor_pedido: '',
      itms_grp_nam: '',
      numero_documento_netsales: '',
      serial_equipamento: '',
      preco_unitario: 0,
      total_nf_sem_frete: 0,
      total_nf_novo: 0,
      valor_liquido: 0,
      custo_total: 0,
      classificacao: '',
      vendedor_revenda: '',
      grupo_item: '',
      vendedor_cliente: '',
      status_cadastro: '',
      tipo_pn: '',
      tipo_cliente: '',
      origem: '',
      tem_racnew: 0,
      tem_netsales: 0,
      data_carga: '',
      created: '',
      updated: '',
    })

    const medirMaterializacao = (limite) => {
      try {
        const t0 = Date.now()
        const rows = arrayOf(new DynamicModel(modelo))
        $app
          .db()
          .newQuery(
            'SELECT ' +
              COLUNAS +
              ' FROM vendas WHERE ' +
              WHERE_24_26 +
              ' ORDER BY data_lancamento DESC LIMIT ' +
              limite,
          )
          .all(rows)
        return { ms: Date.now() - t0, linhas: rows.length }
      } catch (err) {
        console.error('[diag_export] B' + limite + ' falhou: ' + String(err))
        return { ms: -1, linhas: -1 }
      }
    }

    const b5k = medirMaterializacao(5000)
    const b20k = medirMaterializacao(20000)

    console.log(
      '[diag_export] recorte 2024-2026 | A1 faixa: ' +
        nFaixa +
        ' linhas em ' +
        msFaixa +
        ' ms | A2 LIKE: ' +
        nLike +
        ' linhas em ' +
        msLike +
        ' ms | B5k: ' +
        b5k.linhas +
        ' linhas em ' +
        b5k.ms +
        ' ms | B20k: ' +
        b20k.linhas +
        ' linhas em ' +
        b20k.ms +
        ' ms',
    )
  } catch (err) {
    console.error('[diag_export] falhou: ' + String(err))
  }
})
