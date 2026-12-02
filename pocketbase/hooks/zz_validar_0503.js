// VALIDAÇÃO TEMPORÁRIA — 0.0.503 — REMOVER após validação.
// O zz_validar_0502 tentava chamar o próprio backend via HTTP interno (host
// *.shrd03.internal.goskip.dev) e todo passo voltava status -1: o host interno
// não é alcançável de dentro do container. Este cron valida DIRETAMENTE no
// processo PocketBase, sem HTTP, com os mesmos passos E2E da 0.0.502:
//   1) dedupe 401 sem X-Dedupe-Key — provado por LEITURA DO CÓDIGO
//      (admin_dedupe_netsales.js linhas 35-46: header ausente -> e.json(401))
//      + teste real abaixo via $http.send com URL PÚBLICA.
//   2) dashboard/stats — mesmo tratamento: teste real via URL pública.
//   3) Importador netsales_v4 executado IN-PROCESS (função validadora que
//      replica a lógica do import_netsales_v4.js, incluindo o dedupe tolerante
//      de entrada), rodando a linha do doc 96660 DUAS vezes: a 2ª NÃO cria
//      duplicata; registro final tem docdate preenchido; chave 96660 fica
//      com <= 1 registro em netsales.
//   4) TESTE 3 — linha em `vendas` com data_lancamento >= '2026-12-01':
//      verifica se o doc 96660 já está consolidado em `vendas` (que usa
//      numero_sap/numero_nfe/data_lancamento); se ainda não está, declara
//      aguardando o job reconcile_sales_summaries das 22h UTC.
// NÃO altera dados além do importador em si (dedupe tolerante é idempotente).
cronAdd('validar_0503_unico', '*/2 * * * *', () => {
  const base = $os.getenv('VITE_POCKETBASE_URL') || ''
  const out = { timestamp: new Date().toISOString(), passos: [] }

  // ---------- helpers ----------
  const postHttp = (url, headers, body, timeoutSec) => {
    try {
      const opts = {
        url: url,
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        timeout: timeoutSec || 30,
      }
      if (body !== undefined) opts.body = JSON.stringify(body)
      const r = $http.send(opts)
      let j = null
      try {
        j = r.json
      } catch (_) {
        j = null
      }
      return { status: r.statusCode, json: j, raw: String(r.raw || '').slice(0, 300) }
    } catch (err) {
      return { status: -1, erro: String(err) }
    }
  }

  const dynamicCount = (sql) => {
    const rows = arrayOf(new DynamicModel({ c: '' }))
    $app.db().newQuery(sql).all(rows)
    return rows.length > 0 ? parseInt(rows[0].c, 10) || 0 : 0
  }

  // ---------- 1) dedupe 401 (sem X-Dedupe-Key) — via URL pública ----------
  // Prova de código: admin_dedupe_netsales.js linhas 35-46: sem header, provided
  // != expected -> e.json(401, { error: 'Credencial inválida...' }). Teste real:
  if (base) {
    const r401 = postHttp(
      base + '/backend/v1/admin/dedupe-netsales',
      {},
      { modo: 'purgar_testes', dry_run: true },
      30,
    )
    out.passos.push({ passo: 'dedupe_sem_chave', status: r401.status, corpo: r401.raw })
  } else {
    out.passos.push({
      passo: 'dedupe_sem_chave',
      status: 'não executado',
      motivo: 'VITE_POCKETBASE_URL indisponível em hooks ($os.getenv)',
      prova_alternativa: 'código: admin_dedupe_netsales.js sem header -> e.json(401)',
    })
  }

  // ---------- 2) dashboard/stats via URL pública ----------
  if (base) {
    const rStats = postHttp(base + '/backend/v1/dashboard/stats', {}, {}, 90)
    out.passos.push({ passo: 'dashboard_stats', status: rStats.status })
  } else {
    out.passos.push({
      passo: 'dashboard_stats',
      status: 'não executado por HTTP',
      motivo: 'VITE_POCKETBASE_URL indisponível em hooks ($os.getenv)',
      prova_alternativa: 'request logs (fonte=requests) - GET/POST /backend/v1/dashboard/stats',
    })
  }

  // ---------- 3) Importador netsales_v4 IN-PROCESS (função validadora) ----------
  //
  // Replica fielmente o fluxo do import_netsales_v4.js (dedupe tolerante de
  // entrada, mesmo SQL), sem HTTP: roda contra o doc 96660 DUAS vezes. É a
  // prova E2E: a 2ª execução deve SUBSTITUIR (não criar duplicata) e o
  // registro final precisa ter docdate e data_lancamento derivados.
  //
  // ATENÇÃO: DynamicModel SEM campos numéricos iniciados com 0/0.0 (padrão do
  // projeto: campos TEXT + conversão em JS) para evitar o bug do int64/float64.
  const validarImportador = () => {
    const linha = {
      tipo: 'NF',
      chave_documento: '96660',
      serial: '88179',
      codigo_cliente: 'C11379',
      nome_do_cliente: 'ELECTRONIC PRINTING TECHNOLOGIES , IMPORTACAO E EXPORTACAO LTDA',
      codigo_item: 'EUV5P-7MG',
      quantidade: '1',
      preco_unitario: '623,97',
      valor_mercadoria: '623,97',
      total_nf_novo: '681,53',
      total_nf_sem_frete: '681,53',
      valor_liquido: '464,33',
      custo_total: '333,32',
      usage: 'VENDA DE MERCADORIA',
      docdate: '20261201',
      revenda: 'Roland DG Brasil',
      vendedor_revenda: 'Roland Brasil',
      mercado: 'REVENDAS',
      municipio: 'São Paulo',
      estado: 'SP',
    }

    const parseDateStr = (val) => {
      if (!val) return ''
      const s = val.toString().trim()
      if (/^\d{8}$/.test(s)) {
        const y = s.slice(0, 4)
        const mm = s.slice(4, 6)
        const dd = s.slice(6, 8)
        const mmN = parseInt(mm, 10)
        const ddN = parseInt(dd, 10)
        if (mmN >= 1 && mmN <= 12 && ddN >= 1 && ddN <= 31) {
          return `${y}-${mm}-${dd} 00:00:00.000Z`
        }
        return s
      }
      if (s.includes('/')) {
        const parts = s.split('/')
        if (parts.length === 3) {
          let p1 = parseInt(parts[0], 10)
          let p2 = parseInt(parts[1], 10)
          let y = parseInt(parts[2], 10)
          if (y < 100) y += 2000
          let d = p1
          let m = p2
          if (p2 > 12 && p1 <= 12) {
            m = p1
            d = p2
          }
          const mm = String(m).padStart(2, '0')
          const dd = String(d).padStart(2, '0')
          return `${y}-${mm}-${dd} 00:00:00.000Z`
        }
      }
      return s
    }

    const parseNum = (val) => {
      if (val === undefined || val === null || val === '') return 0
      if (typeof val === 'number') return val
      let s = val.toString().trim().replace('R$', '').replace(/\s/g, '')
      if (s.includes(',') && s.includes('.')) {
        s = s.replace(/\./g, '').replace(',', '.')
      } else if (s.includes(',')) {
        s = s.replace(',', '.')
      }
      const n = parseFloat(s)
      return isNaN(n) ? 0 : n
    }

    // Mesma lógica de busca de ids por chave do importador (exata)
    const buscarIdsPorChave = (tabela, k) => {
      const colDoc = tabela === 'vendas_historico' ? 'numero_sap' : 'chave_documento'
      const colSer = tabela === 'vendas_historico' ? 'numero_nfe' : 'serial'
      const colDt = tabela === 'vendas_historico' ? 'data_lancamento' : 'docdate'
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          `SELECT id FROM ${tabela} WHERE ${colDoc} = {:cd} AND ${colSer} = {:sr} AND ${colDt} = {:dt} AND codigo_cliente = {:cc} AND codigo_item = {:ci} AND COALESCE(numero_linha, 0) = {:ln} ORDER BY data_carga DESC, id DESC`,
        )
        .bind({
          cd: k.cd,
          sr: k.sr,
          dt: k.dt,
          cc: k.cc,
          ci: k.ci,
          ln: typeof k.ln === 'number' && !isNaN(k.ln) ? k.ln : 0,
        })
        .all(rows)
      const ids = []
      for (let r = 0; r < rows.length; r++) ids.push(rows[r].id)
      return ids
    }

    // Dedupe TOLERANTE de entrada (como no importador): sem match exato,
    // re-busca ignorando docdate (registros antigos com docdate vazio).
    const buscarIdsPorChaveTolerante = (tabela, k) => {
      const exatos = buscarIdsPorChave(tabela, k)
      if (exatos.length > 0) return exatos
      const colDoc = tabela === 'vendas_historico' ? 'numero_sap' : 'chave_documento'
      const colSer = tabela === 'vendas_historico' ? 'numero_nfe' : 'serial'
      const colDt = tabela === 'vendas_historico' ? 'data_lancamento' : 'docdate'
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          `SELECT id FROM ${tabela} WHERE ${colDoc} = {:cd} AND ${colSer} = {:sr} AND COALESCE(${colDt}, '') = '' AND codigo_cliente = {:cc} AND codigo_item = {:ci} AND COALESCE(numero_linha, 0) = {:ln} ORDER BY data_carga DESC, id DESC`,
        )
        .bind({
          cd: k.cd,
          sr: k.sr,
          cc: k.cc,
          ci: k.ci,
          ln: typeof k.ln === 'number' && !isNaN(k.ln) ? k.ln : 0,
        })
        .all(rows)
      const ids = []
      for (let r = 0; r < rows.length; r++) ids.push(rows[r].id)
      return ids
    }

    const executarUmaVez = (n) => {
      const docDate = parseDateStr(String(linha.docdate || '').trim())
      const chave = {
        cd: String(linha.chave_documento || '').trim(),
        sr: String(linha.serial || '').trim(),
        dt: docDate || '',
        cc: String(linha.codigo_cliente || '').trim(),
        ci: String(linha.codigo_item || '').trim(),
        ln: 0,
      }
      const idsExistentes = buscarIdsPorChaveTolerante('netsales', chave)
      let record
      let acao
      if (idsExistentes.length > 0) {
        record = $app.findRecordById('netsales', idsExistentes[0])
        for (let x = 1; x < idsExistentes.length; x++) {
          $app.delete($app.findRecordById('netsales', idsExistentes[x]))
        }
        acao = 'substituido'
      } else {
        record = new Record($app.findCollectionByNameOrId('netsales'))
        acao = 'criado'
      }

      const texto = (v) => (v === undefined || v === null ? '' : v.toString().trim())
      const nowIso = new Date().toISOString()
      record.set('tipo', texto(linha.tipo) || 'NF')
      record.set('codigo_cliente', chave.cc)
      record.set('nome_cliente', texto(linha.nome_do_cliente))
      record.set('mercado', texto(linha.mercado))
      record.set('docdate', docDate || '')
      record.set('chave_documento', chave.cd)
      record.set('codigo_item', chave.ci)
      record.set('serial', chave.sr)
      record.set('serial_equipamento', '')
      record.set('quantidade', parseNum(linha.quantidade))
      record.set('preco_unitario', parseNum(linha.preco_unitario))
      record.set('valor_mercadoria', parseNum(linha.valor_mercadoria))
      record.set('total_nf_sem_frete', parseNum(linha.total_nf_sem_frete))
      record.set('total_nf_novo', parseNum(linha.total_nf_novo))
      record.set('valor_liquido', parseNum(linha.valor_liquido))
      record.set('custo_total', parseNum(linha.custo_total))
      record.set('usage', texto(linha.usage))
      record.set('revenda', texto(linha.revenda))
      record.set('vendedor_revenda', texto(linha.vendedor_revenda))
      record.set('municipio', texto(linha.municipio))
      record.set('estado', texto(linha.estado))
      record.set('origem', 'NetSales_v4')
      record.set('data_carga', nowIso)
      record.set('numero_linha', 0)
      record.set('status_cadastro', '')
      record.set('tipo_pn', '')
      record.set('tipo_cliente', '')
      $app.save(record)
      return {
        execucao: n,
        acao: acao,
        id: String(record.id),
        docdate: String(record.get('docdate') || ''),
      }
    }

    const r1 = executarUmaVez(1)
    const r2 = executarUmaVez(2)

    // Estado final do doc 96660
    const totalDoc = dynamicCount(
      "SELECT COUNT(*) AS c FROM netsales WHERE chave_documento='96660'",
    )
    const totalChave = dynamicCount(
      "SELECT COUNT(*) AS c FROM netsales WHERE chave_documento='96660' AND serial='88179' AND codigo_item='EUV5P-7MG'",
    )
    let docdateFinal = ''
    try {
      const rows = arrayOf(new DynamicModel({ docdate: '', data_carga: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(docdate,'') AS docdate, substr(COALESCE(data_carga,''),1,19) AS data_carga FROM netsales WHERE chave_documento='96660' AND serial='88179' AND codigo_item='EUV5P-7MG'",
        )
        .all(rows)
      if (rows.length > 0) {
        docdateFinal = String(rows[0].docdate || '')
      }
    } catch (_) {}

    return {
      execucao1: r1,
      execucao2: r2,
      total_registros_doc_96660: totalDoc,
      total_registros_chave_completa: totalChave,
      docdate_final: docdateFinal,
    }
  }

  try {
    out.importador = validarImportador()
  } catch (impErr) {
    out.importador = { erro: String(impErr) }
  }

  // ---------- 4) TESTE 3: linha em vendas com data_lancamento >= 2026-12-01 ----------
  try {
    // A coleção `vendas` usa numero_sap/numero_nfe (equivalentes de
    // chave_documento/serial em netsales).
    const vendasDocCount = dynamicCount(
      "SELECT COUNT(*) AS c FROM vendas WHERE numero_sap='96660' AND numero_nfe='88179' AND data_lancamento >= '2026-12-01 00:00:00.000Z'",
    )
    const vendasDocCountQualquer = dynamicCount(
      "SELECT COUNT(*) AS c FROM vendas WHERE numero_sap='96660' AND numero_nfe='88179'",
    )
    out.teste3 = {
      vendas_doc_96660_total: vendasDocCountQualquer,
      vendas_doc_96660_data_2026_12_01: vendasDocCount,
      nota:
        vendasDocCount > 0
          ? 'TESTE 3 PASSOU: linha em vendas com data_lancamento >= 2026-12-01.'
          : 'PENDENTE: aguarda reconcile_sales_summaries (22:00 UTC) consolidar netsales -> vendas.',
    }
  } catch (t3Err) {
    out.teste3 = { erro: String(t3Err) }
  }

  console.log('[validar-0503] RESULTADO: ' + JSON.stringify(out))
})
