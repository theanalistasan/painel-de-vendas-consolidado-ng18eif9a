// Grava o staging do coletor NetSales em `netsales` por UPSERT — NUNCA por
// "apaga o periodo e regrava".
//
// POR QUE UPSERT: o painel guarda 7 colunas que NAO existem no SAP — vieram da
// planilha: grupo_cliente, tipo_cliente, tipo_pn, status_cadastro,
// serial_equipamento, usuario_emissor, mercado. Um "DELETE do periodo + insert"
// devolve o mes com essas colunas VAZIAS. Aqui elas nunca sao tocadas.
//
// FORMULA DO VALOR LIQUIDO (confirmada pelo Silvio em 04/12/2026 e medida):
//   total_nf_sem_frete = LineTotal + VatSum + DistribSum + StckDstSum
//   valor_liquido      = total_nf_sem_frete - impostos
//   impostos           = SUM(INV4.TaxSum) excluindo staType 40/41/42
// Exemplo real: 1510,89 - 105,76 = 1405,13.
//
// ARMADILHA MEDIDA: em 131 de 1.698 linhas de nov/2026 a busca do INV4 nao
// retorna imposto (fica 0). Sem guarda, o liquido sairia IGUAL ao sem_frete e o
// mes fecharia +R$ 141 mil acima. Por isso o liquido vindo do SAP so e gravado
// quando ha imposto real; caso contrario mantem o valor da planilha.
//
// CHAVE DE CASAMENTO: (chave_documento, codigo_item).
// NAO usar numero_linha: na planilha ele e a OCORRENCIA da linha repetida
// (vale 1 para todas as linhas da nota), nao o INV1.LineNum do SAP.
//
// POST /backend/v1/netsales/gravar
//   {"acao":"preview"} | {"acao":"gravar"} | {"acao":"status"}
routerAdd('POST', '/backend/v1/netsales/gravar', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    if (k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}
  const acao = String(body.acao || 'preview')
  const LIMITE_MS = 40000
  const t0 = Date.now()
  const ORIGEM = 'SAP_B1'

  // Os 16 codigos de imposto por item (migration 1742900402). O staging ja traz
  // imp_<codigo> por linha; aqui eles sobem para `netsales` junto com o resto.
  const IMP_CAMPOS = [
    'imp_10',
    'imp_13',
    'imp_16',
    'imp_19',
    'imp_21',
    'imp_24',
    'imp_25',
    'imp_26',
    'imp_27',
    'imp_28',
    'imp_29',
    'imp_30',
    'imp_39',
    'imp_40',
    'imp_41',
    'imp_42',
  ]
  $app
    .db()
    .newQuery(
      'CREATE TABLE IF NOT EXISTS netsales_upsert_cursor (' +
        'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
        "status TEXT NOT NULL DEFAULT 'idle', " +
        'ultimo_doc INTEGER NOT NULL DEFAULT -1, ultimo_linha INTEGER NOT NULL DEFAULT -1, ' +
        'inseridos INTEGER NOT NULL DEFAULT 0, atualizados INTEGER NOT NULL DEFAULT 0, ' +
        'pulados INTEGER NOT NULL DEFAULT 0, ' +
        "atualizado_em TEXT NOT NULL DEFAULT '', erro TEXT NOT NULL DEFAULT '')",
    )
    .execute()
  $app
    .db()
    .newQuery("INSERT OR IGNORE INTO netsales_upsert_cursor (id, status) VALUES (1, 'idle')")
    .execute()

  const ler = () => {
    const r = arrayOf(
      new DynamicModel({
        status: '',
        ultimo_doc: '',
        ultimo_linha: '',
        inseridos: '',
        atualizados: '',
        pulados: '',
        erro: '',
      }),
    )
    $app
      .db()
      .newQuery(
        'SELECT status, ultimo_doc, ultimo_linha, inseridos, atualizados, pulados, erro ' +
          'FROM netsales_upsert_cursor WHERE id = 1',
      )
      .all(r)
    if (!r.length) return { status: 'idle', inseridos: 0, atualizados: 0, pulados: 0 }
    return {
      status: String(r[0].status || 'idle'),
      ultimo_doc: parseInt(r[0].ultimo_doc, 10) || -1,
      ultimo_linha: parseInt(r[0].ultimo_linha, 10) || -1,
      inseridos: parseInt(r[0].inseridos, 10) || 0,
      atualizados: parseInt(r[0].atualizados, 10) || 0,
      pulados: parseInt(r[0].pulados, 10) || 0,
      erro: String(r[0].erro || ''),
    }
  }

  if (acao === 'status') {
    return e.json(200, { success: true, cursor: ler() })
  }

  if (acao === 'preview') {
    const tot = arrayOf(new DynamicModel({ c: '', m: '', dmin: '', dmax: '', semimp: '' }))
    $app
      .db()
      .newQuery(
        'SELECT COUNT(*) AS c, COALESCE(SUM(mercadoria),0) AS m, ' +
          'MIN(docdate) AS dmin, MAX(docdate) AS dmax, ' +
          'SUM(CASE WHEN impostos <= 0 THEN 1 ELSE 0 END) AS semimp ' +
          'FROM netsales_staging_cursor',
      )
      .all(tot)
    const T = tot.length ? tot[0] : null

    const ex = arrayOf(new DynamicModel({ c: '' }))
    $app
      .db()
      .newQuery(
        'SELECT COUNT(*) AS c FROM netsales_staging_cursor s WHERE EXISTS (' +
          'SELECT 1 FROM netsales n WHERE n.chave_documento = CAST(s.chave AS TEXT) ' +
          'AND n.codigo_item = s.item)',
      )
      .all(ex)
    const jaExiste = ex.length ? parseInt(ex[0].c, 10) || 0 : 0
    const totalStg = T ? parseInt(T.c, 10) || 0 : 0

    const enr = arrayOf(
      new DynamicModel({ gc: '', sc: '', se: '', tc: '', ue: '', me: '', total: '' }),
    )
    $app
      .db()
      .newQuery(
        'SELECT COUNT(*) AS total, ' +
          "SUM(CASE WHEN grupo_cliente != '' THEN 1 ELSE 0 END) AS gc, " +
          "SUM(CASE WHEN status_cadastro != '' THEN 1 ELSE 0 END) AS sc, " +
          "SUM(CASE WHEN serial_equipamento != '' THEN 1 ELSE 0 END) AS se, " +
          "SUM(CASE WHEN tipo_cliente != '' THEN 1 ELSE 0 END) AS tc, " +
          "SUM(CASE WHEN usuario_emissor != '' THEN 1 ELSE 0 END) AS ue, " +
          "SUM(CASE WHEN mercado != '' THEN 1 ELSE 0 END) AS me " +
          'FROM netsales WHERE docdate >= ' +
          '  (SELECT MIN(docdate) FROM netsales_staging_cursor) ' +
          '  AND docdate <= ' +
          "  (SELECT MAX(docdate) || ' 23:59:59' FROM netsales_staging_cursor)",
      )
      .all(enr)
    const E = enr.length ? enr[0] : null

    return e.json(200, {
      success: true,
      staging: {
        linhas: totalStg,
        mercadoria: T ? Math.round((parseFloat(T.m) || 0) * 100) / 100 : 0,
        data_min: T ? T.dmin : null,
        data_max: T ? T.dmax : null,
        sem_imposto: T ? parseInt(T.semimp, 10) || 0 : 0,
      },
      vao_inserir: totalStg - jaExiste,
      vao_atualizar: jaExiste,
      enriquecimento_no_periodo: E
        ? {
            registros: parseInt(E.total, 10) || 0,
            grupo_cliente: parseInt(E.gc, 10) || 0,
            status_cadastro: parseInt(E.sc, 10) || 0,
            serial_equipamento: parseInt(E.se, 10) || 0,
            tipo_cliente: parseInt(E.tc, 10) || 0,
            usuario_emissor: parseInt(E.ue, 10) || 0,
            mercado: parseInt(E.me, 10) || 0,
            aviso: 'estas colunas NUNCA sao tocadas pelo UPSERT',
          }
        : null,
    })
  }

  if (acao !== 'gravar') {
    return e.json(400, { success: false, error: 'acao invalida: preview | gravar | status' })
  }

  let cur = ler()
  if (cur.status !== 'andamento') {
    $app
      .db()
      .newQuery(
        "UPDATE netsales_upsert_cursor SET status = 'andamento', ultimo_doc = -1, " +
          "ultimo_linha = -1, inseridos = 0, atualizados = 0, pulados = 0, erro = '' WHERE id = 1",
      )
      .execute()
    cur = {
      status: 'andamento',
      ultimo_doc: -1,
      ultimo_linha: -1,
      inseridos: 0,
      atualizados: 0,
      pulados: 0,
    }
  }

  const col = $app.findCollectionByNameOrId('netsales')
  let doc = cur.ultimo_doc
  let linha = cur.ultimo_linha
  let ins = cur.inseridos
  let atu = cur.atualizados
  let pul = cur.pulados
  let erro = ''
  let processados = 0
  let acabou = false
  let semImposto = 0

  while (Date.now() - t0 < LIMITE_MS) {
    const lote = arrayOf(
      new DynamicModel({
        chave: '',
        linha: '',
        numero: '',
        docdate: '',
        cliente: '',
        nome_cliente: '',
        serial: '',
        revenda: '',
        vendedor_revenda: '',
        item: '',
        qtd: '',
        openqty: '',
        preco: '',
        mercadoria: '',
        vat: '',
        distrib: '',
        stckdst: '',
        custo: '',
        usage: '',
        cfop: '',
        grupo_item: '',
        municipio: '',
        estado: '',
        impostos: '',
        imp_10: '',
        imp_13: '',
        imp_16: '',
        imp_19: '',
        imp_21: '',
        imp_24: '',
        imp_25: '',
        imp_26: '',
        imp_27: '',
        imp_28: '',
        imp_29: '',
        imp_30: '',
        imp_39: '',
        imp_40: '',
        imp_41: '',
        imp_42: '',
      }),
    )
    $app
      .db()
      .newQuery(
        'SELECT chave, linha, numero, docdate, cliente, nome_cliente, serial, revenda, ' +
          'vendedor_revenda, item, qtd, openqty, preco, mercadoria, vat, distrib, stckdst, ' +
          'custo, usage, cfop, grupo_item, municipio, estado, impostos, ' +
          'imp_10, imp_13, imp_16, imp_19, imp_21, imp_24, imp_25, imp_26, ' +
          'imp_27, imp_28, imp_29, imp_30, imp_39, imp_40, imp_41, imp_42 ' +
          'FROM netsales_staging_cursor ' +
          'WHERE (chave > {:d} OR (chave = {:d} AND linha > {:l})) ' +
          'ORDER BY chave, linha LIMIT 60',
      )
      .bind({ d: doc, l: linha })
      .all(lote)

    if (!lote.length) {
      acabou = true
      break
    }

    for (let i = 0; i < lote.length; i++) {
      const r = lote[i]
      const chv = String(r.chave || '')
      const lin = parseInt(r.linha, 10) || 0
      const itm = String(r.item || '')

      const merc = parseFloat(r.mercadoria) || 0
      const vat = parseFloat(r.vat) || 0
      const dist = parseFloat(r.distrib) || 0
      const stck = parseFloat(r.stckdst) || 0
      const impRaw = parseFloat(r.impostos) || 0
      const temImposto = impRaw > 0
      const imp = temImposto ? impRaw : 0

      // Imposto POR CODIGO: sobe exatamente o que o staging recebeu por tributo.
      // `impostos` continua com a soma que entra na formula do liquido (todos
      // menos 40/41/42). De-para provado pelo XML de 05/12: 10=ICMS, 16=IPI,
      // 19=PIS, 21=COFINS, 40=CBS, 41=IBS.
      const impPorCodigo = {}
      for (let ic = 0; ic < IMP_CAMPOS.length; ic++) {
        const campo = IMP_CAMPOS[ic]
        const valorImp = parseFloat(r[campo])
        impPorCodigo[campo] = isNaN(valorImp) ? 0 : valorImp
      }

      const semFrete = merc + vat + dist + stck
      const liq = semFrete - imp
      if (!temImposto) semImposto++

      const dados = {
        tipo: 'NF',
        codigo_cliente: String(r.cliente || ''),
        nome_cliente: String(r.nome_cliente || ''),
        chave_documento: chv,
        itms_grp_nam: String(r.grupo_item || ''),
        codigo_item: itm,
        numero_documento: String(r.numero || ''),
        quantidade: parseFloat(r.qtd) || 0,
        preco_unitario: parseFloat(r.preco) || 0,
        valor_mercadoria: merc,
        total_nf_sem_frete: Math.round(semFrete * 100) / 100,
        total_nf_novo: Math.round(semFrete * 100) / 100,
        valor_liquido: Math.round(liq * 100) / 100,
        serial: String(r.serial || ''),
        custo_total: parseFloat(r.custo) || 0,
        usage: String(r.usage || ''),
        classificacao: String(r.grupo_item || ''),
        revenda: String(r.revenda || ''),
        vendedor_revenda: String(r.vendedor_revenda || ''),
        municipio: String(r.municipio || ''),
        estado: String(r.estado || ''),
        origem: ORIGEM,
        data_carga: new Date().toISOString(),
        numero_linha: lin,
      }

      let existente = null
      try {
        existente = $app.findFirstRecordByFilter(
          'netsales',
          'chave_documento = {:ch} && codigo_item = {:ci}',
          { ch: chv, ci: itm },
        )
      } catch (_) {
        existente = null
      }

      try {
        if (existente) {
          existente.set('tipo', dados.tipo)
          existente.set('nome_cliente', dados.nome_cliente)
          existente.set('quantidade', dados.quantidade)
          existente.set('preco_unitario', dados.preco_unitario)
          existente.set('valor_mercadoria', dados.valor_mercadoria)
          existente.set('total_nf_sem_frete', dados.total_nf_sem_frete)
          existente.set('total_nf_novo', dados.total_nf_novo)
          // Liquido: so sobrescreve quando o imposto foi realmente apurado.
          if (temImposto) existente.set('valor_liquido', dados.valor_liquido)
          existente.set('custo_total', dados.custo_total)
          existente.set('usage', dados.usage)
          existente.set('revenda', dados.revenda)
          existente.set('vendedor_revenda', dados.vendedor_revenda)
          existente.set('municipio', dados.municipio)
          existente.set('estado', dados.estado)
          existente.set('numero_documento', dados.numero_documento)
          existente.set('itms_grp_nam', dados.itms_grp_nam)
          existente.set('data_carga', dados.data_carga)
          for (let ic2 = 0; ic2 < IMP_CAMPOS.length; ic2++) {
            existente.set(IMP_CAMPOS[ic2], impPorCodigo[IMP_CAMPOS[ic2]])
          }
          if (!existente.getString('docdate')) existente.set('docdate', String(r.docdate || ''))
          $app.save(existente)
          atu++
        } else {
          // Linha NOVA sem imposto apurado: NAO gravar valor_liquido. Gravar
          // liq = sem_frete seria inventar (liquido nunca e maior que a
          // mercadoria). Deixar vazio e o sinal honesto de "falta apurar".
          // Medido em 04/12: 5 linhas de dez/2026 (nota 96743) entraram assim.
          const novo = new Record(col)
          for (const k in dados) {
            if (k === 'valor_liquido' && !temImposto) continue
            novo.set(k, dados[k])
          }
          novo.set('docdate', String(r.docdate || ''))
          for (let ic3 = 0; ic3 < IMP_CAMPOS.length; ic3++) {
            novo.set(IMP_CAMPOS[ic3], impPorCodigo[IMP_CAMPOS[ic3]])
          }
          $app.save(novo)
          ins++
        }
      } catch (saveErr) {
        pul++
        if (!erro) {
          erro =
            'chave ' + chv + '/' + lin + ': ' + String(saveErr.message || saveErr).slice(0, 160)
        }
      }

      doc = parseInt(r.chave, 10) || doc
      linha = lin
      processados++
    }

    $app
      .db()
      .newQuery(
        'UPDATE netsales_upsert_cursor SET ultimo_doc = {:d}, ultimo_linha = {:l}, ' +
          'inseridos = {:i}, atualizados = {:a}, pulados = {:p}, atualizado_em = {:ag} WHERE id = 1',
      )
      .bind({ d: doc, l: linha, i: ins, a: atu, p: pul, ag: new Date().toISOString() })
      .execute()
  }

  if (acabou) {
    $app
      .db()
      .newQuery(
        "UPDATE netsales_upsert_cursor SET status = 'concluido', erro = {:e}, " +
          'atualizado_em = {:ag} WHERE id = 1',
      )
      .bind({ e: erro, ag: new Date().toISOString() })
      .execute()
    console.log(
      '[netsales_gravar] concluido: +' +
        ins +
        ' ~' +
        atu +
        ' pul=' +
        pul +
        ' sem_imposto=' +
        semImposto,
    )
  }

  return e.json(200, {
    success: !erro,
    concluido: acabou,
    inseridos: ins,
    atualizados: atu,
    pulados: pul,
    sem_imposto: semImposto,
    processados_nesta_chamada: processados,
    erro: erro || undefined,
    ms: Date.now() - t0,
    cursor: ler(),
  })
})
