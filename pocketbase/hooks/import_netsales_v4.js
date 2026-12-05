// Importador NetSales_v4 — BASE ÚNICA DE VENDAS (decisão Silvio)
// Substitui definitivamente os importadores RacNew e NetSales antigos.
// Endpoint: POST /backend/v1/import/netsales_v4
// - Cabeçalhos comparados de forma tolerante (trim + case/acento-insensitive).
// - Números BR (1.642,96) e datas DD/MM/AAAA (13/04/2021) convertidos.
// - Roteamento pela janela dinâmica de 3 anos: dentro -> netsales (staging da
//   consolidação); antes da janela -> vendas_historico. Modo 'historico' manda
//   TUDO direto ao histórico.
// - DEDUPLICAÇÃO POR CHAVE: chave = chave_documento + serial + docdate +
//   codigo_cliente + codigo_item (em vendas_historico: numero_sap + numero_nfe +
//   data_lancamento + codigo_cliente + codigo_item). Se a chave já existe na base,
//   o registro é SUBSTITUÍDO (nunca acrescentado): recarregar o mesmo arquivo não
//   duplica. Linhas repetidas DENTRO do próprio arquivo também colapsam, porque a
//   anterior já foi gravada quando a seguinte é processada.
// - origem = 'NetSales_v4'.
//
// 0.0.509: exige autenticação + perfil (servico/admin), rate limit por IP e
// audit com origem (ip + user_agent) — ver route_guards.js.
routerAdd(
  'POST',
  '/backend/v1/import/netsales_v4',
  (e) => {
    // Guardas de segurança (0.0.509): 401 sem token, 403 sem perfil, 429 em excesso.
    // Goja: escopo de arquivo não cruza — guardas via globalThis (route_guards.js).
    var __rg = globalThis.__ROUTE_GUARDS__ || {}
    const guardErr =
      __rg.requireAuthRoute(e) ||
      __rg.requireRoleRoute(e, 'servico') ||
      __rg.checkWriteRateLimit(e, 'import')
    if (guardErr) return guardErr

    const body = e.requestInfo().body || {}
    const rows = Array.isArray(body.rows) ? body.rows : Array.isArray(body) ? body : []

    // Helper da janela dinâmica inline.
    // JANELA AMPLIADA PARA 7 ANOS (decisão do Silvio, 2026-11-19): carga das
    // bases de 2019 a 2022 na base ATIVA, para aparecerem nos dashboards. Antes
    // eram 4 anos (2023+) e tudo anterior caía em `vendas_historico`, que nenhuma
    // tela lê — a carga "dava sucesso" e era invisível.
    // ATENÇÃO: este corte TEM de ser idêntico ao de consolidar_vendas.js e ao da
    // migração 1742900010; se divergirem, o importador manda o ano para o
    // histórico e o consolidador o traz de volta (ou o contrário).
    const ANO_INICIAL_FIXO = 2019
    const JANELA_ANOS = 7
    const getJanelaDinamica = () => {
      const anoFim = new Date().getFullYear()
      const anoInicio = Math.min(ANO_INICIAL_FIXO, anoFim - JANELA_ANOS + 1)
      return {
        anoInicio,
        anoFim,
        inicioISO: `${anoInicio}-01-01`,
        fimISO: `${anoFim}-12-31`,
      }
    }

    const isForaDaJanela = (dataLancamento) => {
      if (!dataLancamento || typeof dataLancamento !== 'string') return false
      const d = dataLancamento.trim().slice(0, 10)
      if (d.length < 10) return false
      const { inicioISO } = getJanelaDinamica()
      return d < inicioISO
    }

    // Normaliza cabeçalhos: trim, minúsculas, sem acentos, não-alfanumérico -> "_"
    const normKey = (s) => {
      return (s === undefined || s === null ? '' : s.toString())
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
    }

    // Constrói um mapa de chaves normalizadas -> valor (primeira ocorrência vence)
    const buildRowMap = (row) => {
      const m = {}
      for (const k in row) {
        if (!Object.prototype.hasOwnProperty.call(row, k)) continue
        const nk = normKey(k)
        if (!nk) continue
        if (!(nk in m) && row[k] !== undefined && row[k] !== null && row[k] !== '') {
          m[nk] = row[k]
        }
      }
      return m
    }

    // Busca tolerante: tenta todos os apelidos normalizados em ordem
    const pick = (m, names) => {
      for (let i = 0; i < names.length; i++) {
        const nk = normKey(names[i])
        if (nk in m) return m[nk]
      }
      return ''
    }

    const modo = (body.modo || 'atual').toString().trim()
    const modoHistorico = modo === 'historico'
    const janela = getJanelaDinamica()

    if (rows.length === 0) {
      return e.json(400, {
        message: 'Nenhum registro enviado',
        importados: 0,
        ignorados: 0,
        erros: ['Nenhum dado encontrado no payload'],
      })
    }

    const netsalesCol = $app.findCollectionByNameOrId('netsales')
    const historicoCol = $app.findCollectionByNameOrId('vendas_historico')
    const nowIso = new Date().toISOString()

    // Enriquecimento Tipos de Cliente (cruzamento com Código do PN)
    const tiposClienteMap = {}
    try {
      const tcRows = arrayOf(
        new DynamicModel({
          codigo_pn: '',
          status_cadastro: '',
          tipo_pn: '',
          tipo_cliente: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT codigo_pn, status_cadastro, tipo_pn, tipo_cliente FROM tipos_cliente WHERE codigo_pn IS NOT NULL AND codigo_pn != ""',
        )
        .all(tcRows)
      for (let k = 0; k < tcRows.length; k++) {
        const cPn = (tcRows[k].codigo_pn || '').trim().toUpperCase()
        if (cPn) {
          tiposClienteMap[cPn] = {
            status_cadastro: (tcRows[k].status_cadastro || '').trim(),
            tipo_pn: (tcRows[k].tipo_pn || '').trim(),
            tipo_cliente: (tcRows[k].tipo_cliente || '').trim(),
          }
        }
      }
    } catch (tcErr) {
      console.warn('netsales_v4: aviso ao carregar tipos_cliente:', tcErr)
    }

    // Helper de dedupe: ids dos registros já gravados com a mesma chave (mais recente primeiro)
    //
    // BUG CORRIGIDO (2026-11-18, caso AGIS out/2026): a chave não incluía a
    // OCORRÊNCIA da linha, então duas linhas legítimas do mesmo item na mesma
    // nota colidiam. A 2ª era tratada como "já existe" e sobrescrevia a 1ª,
    // perdendo faturamento em silêncio (7 linhas da planilha viravam 5 no
    // painel = R$ 107.758,96 brutos a menos). Agora `numero_linha` (contador de
    // ocorrência da chave, calculado no frontend sobre o arquivo inteiro) faz
    // parte da chave. Registros antigos, gravados antes desta correção, têm
    // numero_linha nulo/0 e continuam casando entre si (COALESCE).
    const buscarIdsPorChave = (tabela, k) => {
      const hist = tabela === 'vendas_historico'
      const colDoc = hist ? 'numero_sap' : 'chave_documento'
      const colSer = hist ? 'numero_nfe' : 'serial'
      const colDt = hist ? 'data_lancamento' : 'docdate'
      const colLin = hist ? 'numero_linha' : 'numero_linha'
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          `SELECT id FROM ${tabela} WHERE ${colDoc} = {:cd} AND ${colSer} = {:sr} AND ${colDt} = {:dt} AND codigo_cliente = {:cc} AND codigo_item = {:ci} AND COALESCE(${colLin}, 0) = {:ln} ORDER BY data_carga DESC, id DESC`,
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

    // Endurecimento do dedupe (2026-12-02): caso a busca EXATA (com docdate e
    // numero_linha) não encontre nada, procura de novo ignorando docdate. Isso
    // cobre o reenvio idêntico cuja 1ª gravação ficou com docdate = '' (bug do
    // parse de DOCDATE): em vez de criar uma 2ª linha, a existente é ATUALIZADA
    // com a data corrigida. numero_linha continua na chave para não colapsar
    // repetições legítimas do mesmo item na mesma nota.
    const buscarIdsPorChaveTolerante = (tabela, k) => {
      const exatos = buscarIdsPorChave(tabela, k)
      if (exatos.length > 0) return exatos
      const hist = tabela === 'vendas_historico'
      const colDoc = hist ? 'numero_sap' : 'chave_documento'
      const colSer = hist ? 'numero_nfe' : 'serial'
      const colDt = hist ? 'data_lancamento' : 'docdate'
      const colLin = hist ? 'numero_linha' : 'numero_linha'
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          `SELECT id FROM ${tabela} WHERE ${colDoc} = {:cd} AND ${colSer} = {:sr} AND COALESCE(${colDt}, '') = '' AND codigo_cliente = {:cc} AND codigo_item = {:ci} AND COALESCE(${colLin}, 0) = {:ln} ORDER BY data_carga DESC, id DESC`,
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
    // Índices de dedupe (idempotentes)
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_netsales_dedupe_key ON netsales (chave_documento, serial, docdate, codigo_cliente, codigo_item);',
        )
        .execute()
    } catch (_) {}
    try {
      $app
        .db()
        .newQuery(
          'CREATE INDEX IF NOT EXISTS idx_vh_dedupe_key ON vendas_historico (numero_sap, numero_nfe, data_lancamento, codigo_cliente, codigo_item);',
        )
        .execute()
    } catch (_) {}

    let substituidos = 0
    let importados = 0
    let ignorados = 0
    let roteadosHistorico = 0
    let historicoImportados = 0
    const erros = []
    const avisos = []

    // PARSE BR de números: remove pontos de milhar, vírgula decimal -> ponto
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

    // Datas DD/MM/AAAA (e tolerante a ISO) -> 'AAAA-MM-DD 00:00:00.000Z'
    const parseDateStr = (val) => {
      if (!val) return ''
      const s = val.toString().trim()

      if (s.includes('/')) {
        const parts = s.split('/')
        if (parts.length === 3) {
          let p1 = parseInt(parts[0], 10)
          let p2 = parseInt(parts[1], 10)
          let y = parseInt(parts[2], 10)
          if (y < 100) y += 2000

          let d = p1
          let m = p2

          // Se p1 > 12 e p2 <= 12, p1 só pode ser dia (ex: 13/04/2021)
          // Se p2 > 12 e p1 <= 12, p2 só pode ser dia (formato invertido)
          if (p2 > 12 && p1 <= 12) {
            m = p1
            d = p2
          }

          const mm = String(m).padStart(2, '0')
          const dd = String(d).padStart(2, '0')
          return `${y}-${mm}-${dd} 00:00:00.000Z`
        }
      }

      // YYYYMMDD compacto ("20261201") — export direto do SAP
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

      if (s.includes('-')) {
        const parts = s.split('-')
        if (parts.length >= 3 && parts[0].length === 4) {
          const y = parts[0]
          const mm = parts[1].padStart(2, '0')
          const dd = parts[2].slice(0, 2).padStart(2, '0')
          return `${y}-${mm}-${dd} 00:00:00.000Z`
        }
        if (s.length === 10) return `${s} 00:00:00.000Z`
        return s
      }
      return s
    }

    for (let i = 0; i < rows.length; i++) {
      const lineNum = i + 1
      const m = buildRowMap(rows[i])

      const chaveDocumento = pick(m, ['chave_documento', 'numero_sap', 'chave_documento_fiscal'])
        .toString()
        .trim()
      // ATENÇÃO: `serial` aqui é o número da NF (chave de dedupe junto com
      // chave_documento). NÃO confundir com o serial do equipamento, que entra
      // separado em `serial_equipamento` logo abaixo.
      const serial = pick(m, ['serial', 'n_nfe', 'no_nfe', 'numero_nfe', 'nfe']).toString().trim()

      // Serial do equipamento (uma linha da nota = uma máquina).
      //
      // ATENÇÃO (bug de 2026-11-24): o export "Net Sales v4 - EQUIPAMENTOS" do
      // SAP traz a coluna como **"Nr. de Serie do Item"**, que o normKey
      // transforma em `nr_de_serie_do_item`. Esse nome NÃO estava na lista de
      // aliases, então reimportar o arquivo gravava o serial VAZIO — foi assim
      // que a recarga de 2026 apagou 358 seriais que já estavam na base, e a
      // consulta passou a responder "não encontrado" para máquinas reais.
      // `serie_do_item`/`nr_serie_item`/`n_serie_do_item` cobrem variações de
      // exportação. NÃO usar 'serial' aqui: neste arquivo 'serial' é a NF.
      // Além da lista fixa, procura por PADRÃO: o cabeçalho do SAP muda de forma
      // com o idioma/versão do Excel — "Nr. de Serie do Item" vira
      // `nr_de_serie_do_item`, mas "Nº de Serie do Item" (com ordinal masculino)
      // vira `n_de_serie_do_item` e escaparia de uma lista fixa. Qualquer chave
      // que contenha "serie" e "item" serve, com "serial_equipamento" na frente.
      // IMPORTANTE: não casar 'serial' sozinho — neste export 'serial' é a NF.
      let serialEquipamento = pick(m, [
        'serial_equipamento',
        'nr_de_serie_do_item',
        'numero_de_serie',
        'numero_serie',
        'num_serie',
        'no_serie',
        'n_serie',
        'serial_number',
      ])
        .toString()
        .trim()
        .toUpperCase()

      if (!serialEquipamento) {
        for (const k in m) {
          if (k === 'serial') continue
          if (k.indexOf('serie') === -1) continue
          // "serie do item" / "nr de serie do item" / "serie_item" / "n_serie_do_item"
          if (k.indexOf('item') === -1) continue
          const v = m[k]
          if (v !== undefined && v !== null && String(v).trim() !== '') {
            serialEquipamento = String(v).trim().toUpperCase()
            break
          }
        }
      }
      const docDate = parseDateStr(
        pick(m, ['docdate', 'data_de_lancamento', 'data_lancamento', 'data']).toString().trim(),
      )
      const codigoCliente = pick(m, [
        'cod_cliente',
        'codigo_cliente',
        'cod_do_cliente',
        'codigo_do_cliente',
        'cliente_codigo',
      ])
        .toString()
        .trim()
      const codigoItem = pick(m, [
        'codigo_do_item',
        'codigo_item',
        'cod_do_item',
        'cod_item',
        'item_codigo',
      ])
        .toString()
        .trim()

      // Chave Documento e Serial continuam obrigatórios: sem qualquer um dos
      // dois, o registro é silenciosamente pulado. Cliente e item são opcionais.
      if (!chaveDocumento || !serial) {
        ignorados++
        continue
      }

      // Roteamento pela janela dinâmica (nunca data fixa no código)
      const foraDaJanela = !modoHistorico && isForaDaJanela(docDate)
      const targetName = modoHistorico || foraDaJanela ? 'vendas_historico' : 'netsales'
      const targetCol = targetName === 'vendas_historico' ? historicoCol : netsalesCol
      if (targetName === 'vendas_historico') roteadosHistorico++

      try {
        // Dedupe: chave já existe na base -> SUBSTITUI o registro (e remove
        // eventuais cópias extras da mesma chave). Senão, cria novo.
        // Ocorrência da linha (1ª, 2ª, 3ª...) dentro do grupo da chave. Vem do
        // frontend, calculada sobre o arquivo inteiro. Sem ela, duas linhas
        // iguais do mesmo item na mesma nota seriam fundidas em uma só.
        const numeroLinhaOcorrencia = (() => {
          const v = pick(m, ['numero_linha', 'linha', 'n_linha', 'num_linha'])
          const n = parseInt(String(v), 10)
          return isNaN(n) || n < 0 ? 0 : n
        })()

        const idsExistentes = buscarIdsPorChaveTolerante(targetName, {
          cd: chaveDocumento,
          sr: serial,
          dt: docDate || '',
          cc: codigoCliente,
          ci: codigoItem,
          ln: numeroLinhaOcorrencia,
        })
        let record
        if (idsExistentes.length > 0) {
          record = $app.findRecordById(targetName, idsExistentes[0])
          for (let x = 1; x < idsExistentes.length; x++) {
            $app.delete($app.findRecordById(targetName, idsExistentes[x]))
          }
          substituidos++
        } else {
          record = new Record(targetCol)
        }

        // Campos comuns às duas coleções (nomes distintos quando necessário)
        const texto = (v) => (v === undefined || v === null ? '' : v.toString().trim())
        const nomeCliente = texto(pick(m, ['nome_do_cliente', 'nome_cliente', 'cliente']))
        const grupoCliente = texto(
          pick(m, ['grupo_do_cliente', 'grupo_cliente', 'grupo_de_cliente']),
        )
        const mercado = texto(pick(m, ['mercado']))
        const usuarioEmissor = texto(
          pick(m, ['usuario_emitente_do_pedido', 'usuario_emissor', 'usuario_emissor_pedido']),
        )
        const descrip = texto(pick(m, ['descrip', 'descricao', 'descricao_do_item']))
        const itmsGrpNam = texto(pick(m, ['itmsgrpnam', 'itms_grp_nam', 'itms_grp_nam2']))
        const numeroDocumento = texto(
          pick(m, ['n_do_documento', 'numero_do_documento', 'numero_documento', 'docnum']),
        )
        const quantidade = parseNum(pick(m, ['quantidade', 'qtd', 'qtde']))
        const precoUnitario = parseNum(pick(m, ['preco_unitario', 'preco_unit']))
        const valorMercadoria = parseNum(
          pick(m, ['valor_mercadoria', 'total_da_linha', 'total_linha', 'valor_da_mercadoria']),
        )
        const totalNfSemFrete = parseNum(pick(m, ['total_nf_sem_frete', 'total_nf_sem_frete2']))
        const totalNfNovo = parseNum(pick(m, ['total_nf_novo', 'total_nf_novo2']))
        const valorLiquido = parseNum(pick(m, ['valor_liquido', 'valor_liquidо', 'valor_liq']))
        const custoTotal = parseNum(pick(m, ['custo_total']))
        const usage = texto(pick(m, ['usage', 'utilizacao']))
        const classificacao = texto(pick(m, ['classificacao']))
        const revenda = texto(pick(m, ['revenda']))
        const vendedorRevenda = texto(pick(m, ['vendedor_revenda', 'vendedor_da_revenda']))
        const municipio = texto(pick(m, ['municipio', 'cidade']))
        const estado = texto(pick(m, ['estado', 'uf']))
        const tipo = texto(pick(m, ['tipo'])) || 'NF'

        if (targetName === 'vendas_historico') {
          record.set('tipo_documento', tipo)
          record.set('codigo_cliente', codigoCliente)
          record.set('nome_cliente', nomeCliente)
          record.set('grupo_cliente', grupoCliente)
          record.set('mercado', mercado)
          record.set('usuario_emissor_pedido', usuarioEmissor)
          record.set('data_lancamento', docDate || '')
          record.set('numero_documento_netsales', chaveDocumento)
          record.set('numero_nfe', serial)
          record.set('numero_sap', chaveDocumento)
          record.set('descricao_item', descrip)
          record.set('itms_grp_nam', itmsGrpNam)
          record.set('codigo_item', codigoItem)
          // Serial do equipamento — FALTAVA neste ramo até 2026-11-24. A coluna
          // não existia em `vendas_historico` (criada na migration 1742900040)
          // e o campo nunca era gravado: importar um ano antigo pelo modo
          // histórico descartava o serial sem erro nem aviso.
          record.set('serial_equipamento', serialEquipamento)
          record.set('quantidade', quantidade)
          record.set('preco_unitario', precoUnitario)
          record.set('total_linha', valorMercadoria)
          record.set('total_nf_sem_frete', totalNfSemFrete)
          record.set('total_nf_novo', totalNfNovo)
          record.set('valor_liquido', valorLiquido)
          record.set('custo_total', custoTotal)
          record.set('utilizacao', usage)
          record.set('classificacao', classificacao)
          record.set('vendedor_revenda', vendedorRevenda)
          record.set('cidade', municipio)
          record.set('estado', estado)
          record.set('origem', 'NetSales_v4')
          record.set('data_carga', nowIso)
          record.set('tem_racnew', false)
          record.set('tem_netsales', true)
          record.set('numero_linha', numeroLinhaOcorrencia)
        } else {
          // Base ativa: coleção netsales (staging da consolidação)
          record.set('tipo', tipo)
          record.set('codigo_cliente', codigoCliente)
          record.set('nome_cliente', nomeCliente)
          record.set('grupo_cliente', grupoCliente)
          record.set('mercado', mercado)
          record.set('usuario_emissor', usuarioEmissor)
          record.set('docdate', docDate || '')
          record.set('chave_documento', chaveDocumento)
          record.set('descrip', descrip)
          record.set('itms_grp_nam', itmsGrpNam)
          record.set('codigo_item', codigoItem)
          record.set('numero_documento', numeroDocumento)
          record.set('serial_equipamento', serialEquipamento)
          record.set('quantidade', quantidade)
          record.set('preco_unitario', precoUnitario)
          record.set('valor_mercadoria', valorMercadoria)
          record.set('total_nf_sem_frete', totalNfSemFrete)
          record.set('total_nf_novo', totalNfNovo)
          record.set('valor_liquido', valorLiquido)
          record.set('serial', serial)
          record.set('custo_total', custoTotal)
          record.set('usage', usage)
          record.set('classificacao', classificacao)
          record.set('revenda', revenda)
          record.set('vendedor_revenda', vendedorRevenda)
          record.set('municipio', municipio)
          record.set('estado', estado)
          record.set('origem', 'NetSales_v4')
          record.set('data_carga', nowIso)
          record.set('numero_linha', numeroLinhaOcorrencia)
        }

        // Enriquecimento de Tipo de Cliente por codigoCliente
        const normCodCli = (codigoCliente || '').trim().toUpperCase()
        const tcInfo = normCodCli ? tiposClienteMap[normCodCli] : null
        record.set('status_cadastro', tcInfo ? tcInfo.status_cadastro : '')
        record.set('tipo_pn', tcInfo ? tcInfo.tipo_pn : '')
        record.set('tipo_cliente', tcInfo ? tcInfo.tipo_cliente : '')

        $app.save(record)
        // Sem upsert: toda gravação é INSERT — contador só de importados
        if (targetName === 'vendas_historico') {
          historicoImportados++
        } else {
          importados++
        }
      } catch (err) {
        ignorados++
        erros.push(
          `Linha ${lineNum} (${chaveDocumento}/${serial}): erro ao salvar: ${err.message || String(err)}`,
        )
      }
    }

    if (roteadosHistorico > 0) {
      avisos.push(
        `${roteadosHistorico} registro(s) anterior(es) a ${janela.anoInicio} enviado(s) ao histórico (vendas_historico).`,
      )
    }

    // ---------- GUARDA DO SERIAL (2026-11-24) ----------
    // Reimportar o arquivo SEM a coluna de serial apaga o que já estava na base:
    // foi assim que a carga de 2026 de 23/11 zerou 358 seriais, sem nenhum erro
    // aparente (a carga "deu sucesso"). Aqui a carga passa a AVISAR em vez de
    // engolir o problema. Não bloqueia — o import de vendas é legítimo sem serial
    // — mas fica registrado no resultado da importação.
    try {
      // Quantas linhas da carga trouxeram serial (o próprio parser preencheu)?
      let linhasComSerialNoArquivo = 0
      // Recontamos a partir das linhas cruas recebidas no corpo.
      for (let i = 0; i < rows.length; i++) {
        const bruto = rows[i] || {}
        let achou = false
        for (const k in bruto) {
          const nk = normKey(k)
          if (nk === 'serial' || nk.indexOf('item') === -1) continue
          if (nk.indexOf('serie') === -1) continue
          if (String(bruto[k] == null ? '' : bruto[k]).trim() !== '') {
            achou = true
            break
          }
        }
        if (achou) linhasComSerialNoArquivo++
      }

      if (linhasComSerialNoArquivo === 0 && importados > 0) {
        // Nenhuma linha da carga tinha serial. Se a base JÁ tem seriais nas
        // linhas do mesmo período, a carga vai destruí-los.
        const anos = {}
        for (let i = 0; i < rows.length && i < 5000; i++) {
          const bruto = rows[i] || {}
          const dt = parseDateStr(
            pick(bruto, ['docdate', 'data_de_lancamento', 'data_lancamento', 'data'])
              .toString()
              .trim(),
          )
          const ano = String(dt || '').slice(0, 4)
          if (ano) anos[ano] = true
        }
        let seriaisNaBaseNoPeriodo = 0
        for (const ano in anos) {
          try {
            const cnt = arrayOf(new DynamicModel({ c: '' }))
            $app
              .db()
              .newQuery(
                "SELECT COUNT(*) AS c FROM netsales WHERE SUBSTR(TRIM(COALESCE(docdate, '')), 1, 4) = {:ano} " +
                  "AND TRIM(COALESCE(serial_equipamento, '')) != ''",
              )
              .bind({ ano: ano })
              .all(cnt)
            if (cnt.length > 0) seriaisNaBaseNoPeriodo += parseInt(cnt[0].c, 10) || 0
          } catch (_) {}
        }
        if (seriaisNaBaseNoPeriodo > 0) {
          avisos.push(
            'ATENÇÃO: o arquivo importado NÃO tem a coluna de número de série do item, ' +
              'mas a base tem ' +
              seriaisNaBaseNoPeriodo +
              ' linha(s) com serial no período (' +
              Object.keys(anos).join(', ') +
              '). Reimportar assim APAGA esses seriais. Confira o export do SAP ' +
              '(coluna "Nr. de Serie do Item") antes de considerar a carga concluída.',
          )
          console.warn(
            '[import_netsales_v4] carga sem serial em período que tinha ' +
              seriaisNaBaseNoPeriodo +
              ' seriais — dados podem ter sido zerados',
          )
        }
      }
    } catch (guardaErr) {
      // A guarda é informativa: uma falha aqui nunca deve derrubar a importação.
      console.warn('[import_netsales_v4] guarda do serial falhou:', guardaErr)
    }

    // Carga concluída: invalida o cache de opções dinâmicas dos filtros (30 min)
    // e o cache do dashboard (5 min).
    try {
      if (typeof globalThis !== 'undefined' && globalThis.__skipFilterOptionsCache) {
        globalThis.__skipFilterOptionsCache = new Map()
        console.log('import_netsales_v4: __skipFilterOptionsCache invalidado (carga concluída)')
      }
    } catch (cacheErr) {
      console.warn('import_netsales_v4: falha ao invalidar cache de opções:', cacheErr)
    }
    try {
      if (typeof globalThis !== 'undefined' && globalThis.__skipDashboardCache) {
        globalThis.__skipDashboardCache.clear()
        console.log('import_netsales_v4: __skipDashboardCache invalidado (carga concluída)')
      }
    } catch (dashCacheErr) {
      console.warn('import_netsales_v4: falha ao invalidar cache do dashboard:', dashCacheErr)
    }

    // ── AQUECIMENTO DE CACHE (pedido do Silvio, 05/12/2026) ────────────────
    // Mesmo motivo da consolidacao: o clear() acima deixa as visoes frias e a
    // proxima pessoa paga 7,9-10,2 s. Aqui a carga de planilha acabou de
    // mudar o dado, entao aquece em seguida.
    //
    // FIRE-AND-FORGET: dispara e desiste em 3 s. Aquecer leva ~57 s e esperar
    // atrasaria a resposta da importacao sem nada em troca. Se morrer no meio,
    // o cron `cache_aquecer_painel` pega no tick seguinte.
    try {
      $http.send({
        url: 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1/cache/aquecer',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
        },
        body: JSON.stringify({ origem: 'importacao' }),
        timeout: 3,
      })
    } catch (_) {
      // Timeout de 3 s e' o caminho esperado (a rota segue em background).
    }

    // Audit com origem (0.0.509): action 'import_netsales_v4' com ip + user_agent.
    ;(globalThis.__ROUTE_GUARDS__ || {}).auditComOrigem(
      $app,
      'import_netsales_v4',
      e.auth,
      'Carga NetSales_v4: modo=' +
        (modoHistorico ? 'historico' : 'atual') +
        ', importados=' +
        importados +
        ', substituidos=' +
        substituidos +
        ', ignorados=' +
        ignorados +
        ', historico=' +
        historicoImportados,
      e,
    )

    return e.json(200, {
      success: true,
      fonte: 'NetSales_v4',
      modo: modoHistorico ? 'historico' : 'atual',
      importados,
      ignorados,
      roteados_historico: roteadosHistorico,
      substituidos,
      historico_importados: historicoImportados,
      janela: janela,
      erros,
      avisos,
      data_carga: nowIso,
    })
  },
  $apis.requireAuth(),
)
