// POST /backend/v1/netsales/backfill_impostos
//
// Preenche imp_10..imp_42 em `netsales` e `vendas` a partir da INV4 do SAP.
//
// De-para provado em 05/12/2026 pelo XML da NF 88238:
//   10=ICMS · 16=IPI · 19=PIS · 21=COFINS · 40=CBS · 41=IBS
//
// CASAMENTO POR ITEM, nao por numero_linha.
// Medido em 05/12: em `netsales`, `numero_linha` das linhas vindas de planilha e
// a OCORRENCIA da linha repetida (vale 1 para todas as linhas da nota), nao o
// INV1.LineNum. Casando por numero_linha, 112 itens eram "atualizados" e so 51
// chegavam na base. Entao: duas consultas por nota (INV1 traz LineNum→ItemCode,
// INV4 traz LineNum→StaType→valor), junta em JS e o UPDATE casa por
// (chave_documento, codigo_item).
//
// SEM JOIN: o INNER JOIN com INV1/OINV trava o Service Layer (60 notas -> 504
// em 120s; ate 3 notas -> 504). Duas consultas simples por nota levam ~3s.
//
// ═══ CAUSA RAIZ DO IMPOSTO FALTANDO (medida em 07/12/2026) ═══
// O Service Layer CORTA TODA RESPOSTA DE SQL EM 20 LINHAS, sem erro e sem
// aviso. Uma nota com 6 itens tem 72 linhas na INV4 (6 itens x ~12 StaType) e
// vinham so as 20 primeiras — sempre na ordem fisica, que comeca pelos tipos
// de valor ZERO (29, 30, 39, 42). Resultado: o ICMS (10) quase nunca chegava e
// a cobertura ficava artificialmente baixa (dez/26: 88 de 182 linhas).
// Prova na NF 96660: sem paginar, R$ 147,08 de tributo; paginando com $skip,
// R$ 1.243,78 — exatamente o SUM por StaType direto no INV4.
// Por isso TODA leitura abaixo pagina com $skip de 20 em 20 ate esgotar.
//
// SEM JOIN: o INNER JOIN com INV1/OINV trava o Service Layer (60 notas -> 504
// em 120s; ate 3 notas -> 504). Duas consultas simples por nota levam ~3s.
//
// NAO toca em valor_liquido (para isso existe a acao 'liquido').
//
// ACOES:
//   (sem acao)          -> backfill dos imp_* que faltam no periodo
//   {"acao":"liquido"} -> refaz valor_liquido = sem_frete - impostos apurados
//                         (em netsales E vendas). Nao toca em linha sem tributo.
//
// Body: {"de":"2026-12-01","ate":"2026-12-31","limite":25}
routerAdd('POST', '/backend/v1/netsales/backfill_impostos', (e) => {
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
  const IMP = [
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

  const anoAtual = new Date().getFullYear()
  const de = String(body.de || anoAtual + '-12-01')
  const ate = String(body.ate || anoAtual + '-12-31')
  const limiteDocs = Math.min(Math.max(parseInt(body.limite, 10) || 25, 1), 40)
  const LIMITE_MS = 92000

  // ── ACAO 'liquido': refazer o valor_liquido a partir dos impostos ja apurados ──
  //
  // O fluxo de backfill abaixo SO preenche imp_10..imp_42. O `valor_liquido`
  // continua o que veio da planilha/base antiga. Quando o tributo apurado e'
  // MAIOR que o que a planilha considerou, o liquido fica ACIMA do correto
  // (medido em dez/26: R$ 4.542,40 a maior).
  //
  // FORMULA (confirmada pelo Silvio em 04/12/2026):
  //   valor_liquido = total_nf_sem_frete - impostos
  //   impostos      = imp_10+13+16+19+21+24+25+26+27+28+29+30+39  (SEM 40/41/42)
  // Os codigos 40 (CBS) e 41 (IBS) e 42 ficam FORA — e' a mesma regra da
  // formula do liquido e do <vTotTrib> do XML.
  //
  // Linha SEM nenhum tributo apurado NAO e' tocada: o liquido da planilha e' o
  // que existe de melhor ali, e gravar sem_frete seria inventar imposto zero.
  if (String(body.acao || '') === 'liquido') {
    const PARC = []
    for (let i = 0; i < IMP.length; i++) {
      const c = IMP[i]
      if (c === '40' || c === '41' || c === '42') continue
      PARC.push('COALESCE(imp_' + c + ',0)')
    }
    const somaImp = '(' + PARC.join(' + ') + ')'
    const alvo =
      'valor_liquido IS NOT NULL AND ABS(valor_liquido - (total_nf_sem_frete - ' +
      somaImp +
      ')) > 0.01'
    const resumo = {}

    try {
      const antes = arrayOf(new DynamicModel({ c: '' }))
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS c FROM netsales WHERE docdate >= {:de} AND docdate <= {:ate} ' +
            'AND ' +
            somaImp +
            ' > 0 AND ' +
            alvo,
        )
        .bind({ de: de, ate: ate + ' 23:59:59' })
        .all(antes)
      resumo.netsales_a_mudar = antes.length ? parseInt(antes[0].c, 10) || 0 : 0

      if (resumo.netsales_a_mudar > 0) {
        $app
          .db()
          .newQuery(
            'UPDATE netsales SET valor_liquido = ROUND(total_nf_sem_frete - ' +
              somaImp +
              ', 2) ' +
              'WHERE docdate >= {:de} AND docdate <= {:ate} AND ' +
              somaImp +
              ' > 0 AND ' +
              alvo,
          )
          .bind({ de: de, ate: ate + ' 23:59:59' })
          .execute()
      }

      const antesV = arrayOf(new DynamicModel({ c: '' }))
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS c FROM vendas WHERE data_lancamento >= {:de} AND data_lancamento <= {:ate} ' +
            'AND ' +
            somaImp +
            ' > 0 AND ' +
            alvo,
        )
        .bind({ de: de, ate: ate + ' 23:59:59' })
        .all(antesV)
      resumo.vendas_a_mudar = antesV.length ? parseInt(antesV[0].c, 10) || 0 : 0

      if (resumo.vendas_a_mudar > 0) {
        $app
          .db()
          .newQuery(
            'UPDATE vendas SET valor_liquido = ROUND(total_nf_sem_frete - ' +
              somaImp +
              ', 2) ' +
              'WHERE data_lancamento >= {:de} AND data_lancamento <= {:ate} AND ' +
              somaImp +
              ' > 0 AND ' +
              alvo,
          )
          .bind({ de: de, ate: ate + ' 23:59:59' })
          .execute()
      }

      // Confere o total do periodo depois da correcao
      const dep = arrayOf(new DynamicModel({ sf: '', liq: '', imp: '' }))
      $app
        .db()
        .newQuery(
          'SELECT COALESCE(SUM(total_nf_sem_frete),0) AS sf, COALESCE(SUM(valor_liquido),0) AS liq, ' +
            'COALESCE(SUM(' +
            somaImp +
            '),0) AS imp FROM vendas ' +
            'WHERE data_lancamento >= {:de} AND data_lancamento <= {:ate}',
        )
        .bind({ de: de, ate: ate + ' 23:59:59' })
        .all(dep)
      if (dep.length) {
        resumo.sem_frete = Math.round((parseFloat(dep[0].sf) || 0) * 100) / 100
        resumo.liquido = Math.round((parseFloat(dep[0].liq) || 0) * 100) / 100
        resumo.impostos = Math.round((parseFloat(dep[0].imp) || 0) * 100) / 100
      }
    } catch (errLiq) {
      return e.json(500, {
        success: false,
        acao: 'liquido',
        erro: String(errLiq && errLiq.message ? errLiq.message : errLiq).slice(0, 300),
        resumo: resumo,
      })
    }

    $app.db().newQuery('DELETE FROM netsales_upsert_cursor').execute()
    return e.json(200, {
      success: true,
      acao: 'liquido',
      periodo: { de: de, ate: ate },
      resumo: resumo,
    })
  }

  const t0 = Date.now()

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

  let sid = ''
  const sl = (method, path, bodyObj, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 30 }
    if (bodyObj !== undefined && bodyObj !== null) opts.body = JSON.stringify(bodyObj)
    const res = $http.send(opts)
    return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
  }
  const slDel = (path, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    const res = $http.send({
      url: SAP_URL + path,
      method: 'DELETE',
      headers: headers,
      timeout: timeout || 20,
    })
    return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
  }
  // cria a consulta rotacionando 6 codigos (orfao -2035 nao bloqueia)
  //
  // 07/12/2026: o laco abaixo TENTAVA APAGAR 6 consultas antes de criar cada
  // uma. Uma consulta orfa no SAP faz o DELETE pendurar ate o timeout (16s),
  // 6 tentativas = 96s antes de qualquer leitura — e a rota inteira morria no
  // 504 de 120s do gateway (medido: 504 ate com limite:3). Agora o DELETE e'
  // uma tentativa so, com timeout curto, e o nome e' UNICO por chamada, entao
  // consulta orfa de rodada anterior nao colide nem precisa ser apagada antes.
  const criarConsulta = (prefixo, sql) => {
    const sufixo = String(Date.now()).slice(-6)
    for (let ci = 1; ci <= 2; ci++) {
      const cand = prefixo + sufixo + ci
      try {
        slDel("/SQLQueries('" + cand + "')", 8)
      } catch (_) {}
      const cr = sl('POST', '/SQLQueries', { SqlCode: cand, SqlName: cand, SqlText: sql }, 35)
      if (cr.status === 201 || cr.status === 200 || cr.status === 204) return cand
    }
    return ''
  }

  try {
    if (!SAP_USER || !SAP_PASS) {
      return e.json(500, { success: false, etapa: 'segredos', erro: 'SAP sem credencial' })
    }

    // ── FILA DE NOTAS (reescrita em 07/12/2026) ──
    //
    // ANTES: WHERE (imp_10 IS NULL OR imp_10 = 0) ORDER BY chave_documento ASC
    // Isso travava a fila: devolucao (chave em ORIN), nota de servico e nota
    // com ICMS zero de verdade NUNCA deixam de casar com o filtro, e como o
    // topo da fila concentrava 12+ dessas, cada chamada reprocessava as mesmas
    // (medido: ok=12 repetido, restantes parado em 2.888).
    //
    // AGORA: (a) dia MAIS ANTIGO primeiro, para a fila nao empacar no topo de
    // um mes grande; (b) exclui o que ja foi marcado `imposto_apurado`.
    const dv = arrayOf(new DynamicModel({ d: '' }))
    $app
      .db()
      .newQuery(
        'SELECT chave_documento AS d FROM netsales ' +
          'WHERE docdate >= {:de} AND docdate <= {:ate} ' +
          'AND (imp_10 IS NULL OR imp_10 = 0) ' +
          'AND COALESCE(imposto_apurado, 0) = 0 ' +
          'GROUP BY chave_documento ' +
          'ORDER BY MIN(docdate) ASC, chave_documento ASC LIMIT {:lim}',
      )
      .bind({ de: de, ate: ate + ' 23:59:59', lim: limiteDocs })
      .all(dv)

    const docs = []
    for (let i = 0; i < dv.length; i++) {
      const d = parseInt(dv[i].d, 10) || 0
      if (d > 0) docs.push(d)
    }
    if (!docs.length) {
      return e.json(200, {
        success: true,
        periodo: { de: de, ate: ate },
        notas_processadas: 0,
        itens_atualizados: 0,
        notas_restantes: 0,
        aviso: 'nada pendente neste periodo',
      })
    }

    const loginRes = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 40,
    })
    if (loginRes.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', http: loginRes.statusCode })
    }
    sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''

    // duas consultas, ambas sem JOIN
    const qTrib = criarConsulta(
      'NSV_BFN',
      'SELECT T4."LineNum" AS "linha", T4."StaType" AS "tipo", SUM(T4."TaxSum") AS "valor" ' +
        'FROM "INV4" T4 WHERE T4."DocEntry" = :pd ' +
        'GROUP BY T4."LineNum", T4."StaType"',
    )
    const qItem = criarConsulta(
      'NSV_BFM',
      'SELECT T1."LineNum" AS "linha", T1."ItemCode" AS "item" ' +
        'FROM "INV1" T1 WHERE T1."DocEntry" = :pd',
    )
    if (!qTrib || !qItem) {
      try {
        sl('POST', '/Logout', null, 12)
      } catch (_) {}
      return e.json(502, {
        success: false,
        etapa: 'criar_consulta',
        tributos: qTrib || 'preso',
        itens: qItem || 'preso',
      })
    }

    let itensAtualizados = 0
    let notasOk = 0
    const erros = []

    // Le TODAS as linhas de uma SQLQuery, paginando de 20 em 20.
    // O Service Layer corta em 20 por resposta (ver o bloco la em cima).
    const lerTudo = (code, doc) => {
      const out = []
      let skip = 0
      for (let p = 0; p < 40; p++) {
        const r = sl(
          'POST',
          "/SQLQueries('" + code + "')/List?$skip=" + skip,
          { ParamList: "pd='" + doc + "'" },
          22,
        )
        if (r.status !== 200) return { ok: false, status: r.status, rows: out }
        let v = []
        try {
          v = JSON.parse(r.raw || '{}').value || []
        } catch (_) {
          v = []
        }
        for (let k = 0; k < v.length; k++) out.push(v[k])
        if (v.length < 20) break
        skip += 20
      }
      return { ok: true, status: 200, rows: out }
    }

    for (let i = 0; i < docs.length; i++) {
      if (Date.now() - t0 > LIMITE_MS) break
      const doc = String(docs[i])

      // 1) LineNum -> ItemCode  (paginado)
      const ri = lerTudo(qItem, doc)
      if (!ri.ok) {
        if (erros.length < 3) erros.push('item ' + doc + ': ' + ri.status)
        continue
      }
      const itens = ri.rows
      const itemDaLinha = {}
      for (let k = 0; k < itens.length; k++) {
        const ln = parseInt(itens[k].linha, 10)
        if (!isNaN(ln)) itemDaLinha[ln] = String(itens[k].item || '')
      }

      // 2) LineNum -> StaType -> valor  (paginado)
      const rt = lerTudo(qTrib, doc)
      if (!rt.ok) {
        if (erros.length < 3) erros.push('trib ' + doc + ': ' + rt.status)
        continue
      }
      const tribs = rt.rows

      // 3) junta por ItemCode (soma as linhas do mesmo item na nota)
      const porItem = {}
      for (let k = 0; k < tribs.length; k++) {
        const ln = parseInt(tribs[k].linha, 10)
        const it = itemDaLinha[ln]
        const tp = String(tribs[k].tipo || '').trim()
        const vl = parseFloat(tribs[k].valor) || 0
        if (!it || IMP.indexOf(tp) < 0) continue
        if (!porItem[it]) porItem[it] = {}
        porItem[it][tp] = Math.round(((porItem[it][tp] || 0) + vl) * 100) / 100
      }

      // 4) grava por (chave, item)
      const chavesItem = Object.keys(porItem)
      for (let a = 0; a < chavesItem.length; a++) {
        const it = chavesItem[a]
        const m = porItem[it]
        const sets = []
        const params = { ch: doc, it: it }
        for (let c = 0; c < IMP.length; c++) {
          const cod = IMP[c]
          if (m[cod] === undefined) continue
          sets.push('imp_' + cod + ' = {:v' + cod + '}')
          params['v' + cod] = m[cod]
        }
        if (!sets.length) continue
        try {
          $app.runInTransaction((tx) => {
            tx.db()
              .newQuery(
                'UPDATE netsales SET ' +
                  sets.join(', ') +
                  ' WHERE chave_documento = {:ch} AND codigo_item = {:it}',
              )
              .bind(params)
              .execute()
            tx.db()
              .newQuery(
                'UPDATE vendas SET ' +
                  sets.join(', ') +
                  ' WHERE numero_sap = {:ch} AND codigo_item = {:it}',
              )
              .bind(params)
              .execute()
          })
          itensAtualizados++
        } catch (_) {}
      }
      notasOk++

      // 6) MARCA A NOTA COMO APURADA (07/12/2026)
      //
      // Sai da fila mesmo quando o SAP nao devolve tributo nenhum. E o que
      // destrava devolucao (chave em ORIN, sem INV4), nota de servico e nota
      // com ICMS zero de verdade. `imp_10` NAO muda: a cobertura do relatorio
      // continua sendo medida por ele.
      try {
        $app
          .db()
          .newQuery('UPDATE netsales SET imposto_apurado = 1 WHERE chave_documento = {:ch}')
          .bind({ ch: doc })
          .execute()
      } catch (_) {}
    }

    try {
      slDel("/SQLQueries('" + qTrib + "')", 15)
      slDel("/SQLQueries('" + qItem + "')", 15)
      sl('POST', '/Logout', null, 12)
    } catch (_) {}

    // Cobertura real (imp_10) e fila pendente sao coisas diferentes desde
    // 07/12/2026: uma nota pode estar APURADA e continuar sem imp_10 > 0.
    const rest = arrayOf(new DynamicModel({ c: '', p: '' }))
    $app
      .db()
      .newQuery(
        'SELECT COUNT(DISTINCT chave_documento) AS c, ' +
          'COALESCE(SUM(CASE WHEN COALESCE(imposto_apurado,0) = 0 THEN 1 ELSE 0 END),0) AS p ' +
          'FROM (SELECT chave_documento, MAX(COALESCE(imposto_apurado,0)) AS imposto_apurado FROM netsales ' +
          'WHERE docdate >= {:de} AND docdate <= {:ate} AND (imp_10 IS NULL OR imp_10 = 0) ' +
          'GROUP BY chave_documento)',
      )
      .bind({ de: de, ate: ate + ' 23:59:59' })
      .all(rest)

    const semTributo = rest.length ? parseInt(rest[0].c, 10) || 0 : 0
    const filaPendente = rest.length ? parseInt(rest[0].p, 10) || 0 : 0

    return e.json(200, {
      success: true,
      periodo: { de: de, ate: ate },
      notas_processadas: docs.length,
      notas_ok: notasOk,
      itens_atualizados: itensAtualizados,
      erros: erros,
      // `notas_restantes` = o que a FILA ainda vai visitar (era o que o log
      // chamava de restantes; agora nao repete nota ja apurada).
      notas_restantes: filaPendente,
      // `notas_sem_tributo` = cobertura: quantas seguem com imp_10 zero, ja
      // apuradas ou nao. E o numero honesto para o relatorio.
      notas_sem_tributo: semTributo,
      ms: Date.now() - t0,
    })
  } catch (err) {
    try {
      sl('POST', '/Logout', null, 12)
    } catch (_) {}
    return e.json(500, {
      success: false,
      etapa: 'excecao',
      erro: String(err && err.message ? err.message : err).slice(0, 400),
    })
  }
})
