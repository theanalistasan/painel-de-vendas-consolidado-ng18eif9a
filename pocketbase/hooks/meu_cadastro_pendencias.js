// meu_cadastro_pendencias.js — Fila de Pendências (Meu Cadastro Roland).
//
// ROTAS (todas autenticadas):
//   GET  /backend/v1/meu-cadastro/fila-pendencias            -> lista PAGINADA + contadores (GROUP BY)
//   POST /backend/v1/meu-cadastro/fila-pendencias/disparar    -> registra 1 disparo (intenção)
//   POST /backend/v1/meu-cadastro/fila-pendencias/disparar-em-massa -> N disparos, 1 a 1
//
// A carga de lotes do SAP (POST /import) vive em
// pocketbase/hooks/meu_cadastro_pendencias_import.js — separado só para manter
// os arquivos pequenos; não há dependência entre os dois.
//
// PAGINAÇÃO (GET): com 13.023 linhas reais a lista é server-side (page/perPage,
// teto de 500 por página, COUNT + LIMIT/OFFSET no SQLite) — o cliente nunca
// carrega a coleção inteira. Filtro por área: ATA e REVENDA são igualdade;
// FINANCEIRO agrupa area='FINANCEIRO' OU vazia (precedência ATA > REVENDA >
// FINANCEIRO/OUTROS).
//
// REGRA DE NEGÓCIO (pedido Silvio): o disparo NESTA rodada só REGISTRA a
// intenção — incrementa tentativas, grava ultima_solicitacao, status='solicitado'
// e o canal escolhido ('email' | 'whatsapp'). NÃO envia e-mail nem WhatsApp de
// verdade (integração de ciclo posterior; a UI avisa isso ao usuário).
//
// NENHUMA migration: a coleção pendencia_cadastro (12 campos) já existe e é
// mantida pela Collections API dentro deste arquivo — silencioso quando nada
// falta. (Padrão provado: o JSVM cria coleção com ZERO campos via
// new Collection({fields:[...]}); a criação é minimalista e completa com
// fields.add + PRAGMA table_info.)
//
// IMPORTANTE (JSVM): callbacks de rota rodam em pool de VM isolado — toda a
// lógica vive DENTRO do corpo de cada callback (nada de helpers top-level).
// DynamicModel: shape explícito, campos numéricos inicializados como '' e
// convertidos em JS (toNum) — nunca 0/0.0 no shape (int64 no Go).

routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/fila-pendencias',
  (e) => {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    // Normaliza CNPJ para a busca textual: só os dígitos (procura por CNPJ
    // com ou sem pontuação — a busca compara contra os dígitos gravados).
    const soDigitos = (v) => String(v || '').replace(/\D/g, '')

    // Garante a coleção pendencia_cadastro (12 campos) via Collections API.
    // Roda de novo dentro da rota como redundância — é silencioso quando a
    // coleção e os campos já existem.
    const garantirColecao = () => {
      try {
        let col = null
        try {
          col = $app.findCollectionByNameOrId('pendencia_cadastro')
        } catch (_) {
          col = null
        }
        if (!col) {
          // Criação MINIMALISTA (o JSVM cria com ZERO campos passando fields)
          // e completa logo em seguida com fields.add.
          col = new Collection({
            name: 'pendencia_cadastro',
            type: 'base',
            // Regra = string (não middleware): só usuários autenticados listam.
            listRule: '@request.auth.id != ""',
            viewRule: '@request.auth.id != ""',
          })
          $app.save(col)
          console.log('[meu-cadastro-pendencias] coleção criada (minimalista)')
        }
        // Campos via SQL real (PRAGMA) — nomes de FieldsList no PB v0.36 vêm
        // com prefixo de tipo ("text_abc"), então getByName('campo') não é
        // confiável; a PRAGMA dá os nomes reais das colunas.
        let existentes = {}
        try {
          const linhas = arrayOf(
            new DynamicModel({ cid: '', name: '', type: '', notnull: '', dflt_value: '', pk: '' }),
          )
          $app.db().newQuery('PRAGMA table_info(pendencia_cadastro)').all(linhas)
          for (let k = 0; k < linhas.length; k++) {
            existentes[String(linhas[k].name || '')] = true
          }
        } catch (errPragma) {
          console.warn('[meu-cadastro-pendencias] pragma: ' + String(errPragma))
          existentes = {}
        }
        const nomesCampos = [
          'card_code',
          'nome_cliente',
          'area',
          'email',
          'celular',
          'status',
          'canal',
          'tentativas',
          'ultima_solicitacao',
          'token',
          'token_expira_em',
          'criado_em',
          'cnpj',
          // Campos da comparação SAP x Receita/Correios (olho da lista).
          'sap_logradouro',
          'sap_numero',
          'sap_bairro',
          'sap_municipio',
          'sap_uf',
          'sap_cep',
          'sap_telefone',
          'sap_celular',
          'sap_email',
          'rf_razao',
          'rf_fantasia',
          'rf_situacao',
          'rf_natureza',
          'rf_porte',
          'rf_capital',
          'rf_abertura',
          'rf_cnae',
          'rf_logradouro',
          'rf_numero',
          'rf_bairro',
          'rf_municipio',
          'rf_uf',
          'rf_cep',
          'rf_telefone',
          'rf_email',
          'div_cep',
          'div_logradouro',
          'div_bairro',
          'div_municipio',
          'div_uf',
          'div_nome',
          'n_divergencias',
          'aprovado_por',
          'aprovado_em',
        ]
        let mudou = false
        for (let i = 0; i < nomesCampos.length; i++) {
          const nome = nomesCampos[i]
          if (existentes[nome]) continue
          try {
            if (nome === 'tentativas') {
              col.fields.add(new NumberField({ name: nome, onlyInt: true, min: 0 }))
            } else if (
              nome === 'ultima_solicitacao' ||
              nome === 'token_expira_em' ||
              nome === 'criado_em'
            ) {
              col.fields.add(new DateField({ name: nome }))
            } else {
              col.fields.add(new TextField({ name: nome }))
            }
            mudou = true
          } catch (errCampo) {
            console.warn('[meu-cadastro-pendencias] campo ' + nome + ': ' + String(errCampo))
          }
        }
        if (mudou) {
          $app.save(col)
          console.log('[meu-cadastro-pendencias] campos garantidos em pendencia_cadastro')
        }
      } catch (err) {
        console.warn('[meu-cadastro-pendencias] garantirColecao: ' + String(err))
      }
    }
    garantirColecao()

    // ---------- filtros opcionais (area/status/canal) + paginação ----------
    let areaFiltro = ''
    let statusFiltro = ''
    let canalFiltro = ''
    let page = 1
    let perPage = 50
    try {
      const q = e.requestInfo().query || {}
      areaFiltro = String(q.area || '')
        .trim()
        .toUpperCase()
      statusFiltro = String(q.status || '').trim()
      canalFiltro = String(q.canal || '').trim()
      page = parseInt(String(q.page || '1'), 10)
      perPage = parseInt(String(q.perPage || '50'), 10)
      if (isNaN(page) || page < 1) page = 1
      if (isNaN(perPage) || perPage < 1) perPage = 50
      if (perPage > 500) perPage = 500
    } catch (_) {}
    const offset = (page - 1) * perPage

    // Ordenação: padrão = última solicitação (mais recente primeiro); opção
    // 'divergencias' = n_divergencias DESC (mais divergências primeiro).
    let ordenacao = 'recentes'
    try {
      const qOrd = e.requestInfo().query || {}
      ordenacao = String(qOrd.ordenacao || 'recentes').trim()
    } catch (_) {}
    const orderBySql =
      ordenacao === 'divergencias'
        ? ' ORDER BY COALESCE(n_divergencias, 0) DESC, COALESCE(ultima_solicitacao, criado_em) DESC, id'
        : ' ORDER BY COALESCE(ultima_solicitacao, criado_em) DESC, id'

    const esc = (v) => String(v || '').replace(/'/g, "''")
    const where = []
    if (areaFiltro) {
      if (areaFiltro === 'FINANCEIRO') {
        // Aba FINANCEIRO/OUTROS: área gravada como FINANCEIRO ou sem área.
        where.push("(area = 'FINANCEIRO' OR area = '' OR area IS NULL)")
      } else {
        where.push("area = '" + esc(areaFiltro) + "'")
      }
    }
    if (statusFiltro) where.push("COALESCE(status,'') = '" + esc(statusFiltro) + "'")
    if (canalFiltro) where.push("COALESCE(canal,'') = '" + esc(canalFiltro) + "'")
    // Busca textual opcional (busca): casa CardCode, nome e CNPJ. O CNPJ é
    // comparado pelos DÍGITOS gravados: buscar com ou sem pontuação acha; os
    // demais campos casam pelo termo cru (nome/card_code não têm pontuação a
    // ignorar e o usuário pode buscar por nome parcial).
    let busca = ''
    let buscaDigitos = ''
    try {
      const q2 = e.requestInfo().query || {}
      const termo = String(q2.busca || q2.q || '').trim()
      busca = termo
      buscaDigitos = soDigitos(termo)
    } catch (_) {}
    if (busca) {
      const escBusca = busca.replace(/'/g, "''")
      let cond =
        "(COALESCE(card_code,'') LIKE '%" +
        escBusca +
        "%'" +
        " OR COALESCE(nome_cliente,'') LIKE '%" +
        escBusca +
        "%')"
      if (buscaDigitos) {
        const escDig = buscaDigitos.replace(/'/g, "''")
        cond += " OR COALESCE(cnpj,'') LIKE '%" + escDig + "%'"
      }
      where.push('(' + cond + ')')
    }
    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : ''

    // ---------- lista paginada ----------
    let total = 0
    try {
      const rowsTotal = arrayOf(new DynamicModel({ total: '' }))
      $app
        .db()
        .newQuery('SELECT COUNT(*) AS total FROM pendencia_cadastro' + whereSql)
        .all(rowsTotal)
      if (rowsTotal.length > 0) total = toNum(rowsTotal[0].total)
    } catch (errTotal) {
      console.warn('[meu-cadastro-pendencias] total: ' + String(errTotal))
    }

    const registros = []
    try {
      const rows = arrayOf(
        new DynamicModel({
          id: '',
          card_code: '',
          nome_cliente: '',
          area: '',
          email: '',
          celular: '',
          status: '',
          canal: '',
          tentativas: '',
          ultima_solicitacao: '',
          token: '',
          token_expira_em: '',
          criado_em: '',
          cnpj: '',
          sap_logradouro: '',
          sap_numero: '',
          sap_bairro: '',
          sap_municipio: '',
          sap_uf: '',
          sap_cep: '',
          sap_telefone: '',
          sap_celular: '',
          sap_email: '',
          rf_razao: '',
          rf_fantasia: '',
          rf_situacao: '',
          rf_natureza: '',
          rf_porte: '',
          rf_capital: '',
          rf_abertura: '',
          rf_cnae: '',
          rf_logradouro: '',
          rf_numero: '',
          rf_bairro: '',
          rf_municipio: '',
          rf_uf: '',
          rf_cep: '',
          rf_telefone: '',
          rf_email: '',
          div_cep: '',
          div_logradouro: '',
          div_bairro: '',
          div_municipio: '',
          div_uf: '',
          div_nome: '',
          n_divergencias: '',
          aprovado_por: '',
          aprovado_em: '',
        }),
      )
      // SELECT completo: as colunas da comparação (sap_*/rf_*/div_* etc.) viajam
      // junto — o drawer do olho usa EXATAMENTE a linha já carregada (sem
      // segunda consulta por registro).
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(card_code,'') AS card_code, COALESCE(nome_cliente,'') AS nome_cliente, " +
            "COALESCE(area,'') AS area, COALESCE(email,'') AS email, COALESCE(celular,'') AS celular, " +
            "COALESCE(status,'') AS status, COALESCE(canal,'') AS canal, " +
            "COALESCE(tentativas, '') AS tentativas, " +
            "COALESCE(ultima_solicitacao, '') AS ultima_solicitacao, " +
            "COALESCE(token, '') AS token, COALESCE(token_expira_em, '') AS token_expira_em, " +
            "COALESCE(criado_em, '') AS criado_em, " +
            "COALESCE(cnpj, '') AS cnpj, " +
            "COALESCE(sap_logradouro,'') AS sap_logradouro, COALESCE(sap_numero,'') AS sap_numero, " +
            "COALESCE(sap_bairro,'') AS sap_bairro, COALESCE(sap_municipio,'') AS sap_municipio, " +
            "COALESCE(sap_uf,'') AS sap_uf, COALESCE(sap_cep,'') AS sap_cep, " +
            "COALESCE(sap_telefone,'') AS sap_telefone, COALESCE(sap_celular,'') AS sap_celular, " +
            "COALESCE(sap_email,'') AS sap_email, " +
            "COALESCE(rf_razao,'') AS rf_razao, COALESCE(rf_fantasia,'') AS rf_fantasia, " +
            "COALESCE(rf_situacao,'') AS rf_situacao, COALESCE(rf_natureza,'') AS rf_natureza, " +
            "COALESCE(rf_porte,'') AS rf_porte, COALESCE(rf_capital,'') AS rf_capital, " +
            "COALESCE(rf_abertura,'') AS rf_abertura, COALESCE(rf_cnae,'') AS rf_cnae, " +
            "COALESCE(rf_logradouro,'') AS rf_logradouro, COALESCE(rf_numero,'') AS rf_numero, " +
            "COALESCE(rf_bairro,'') AS rf_bairro, COALESCE(rf_municipio,'') AS rf_municipio, " +
            "COALESCE(rf_uf,'') AS rf_uf, COALESCE(rf_cep,'') AS rf_cep, " +
            "COALESCE(rf_telefone,'') AS rf_telefone, COALESCE(rf_email,'') AS rf_email, " +
            "COALESCE(div_cep,'') AS div_cep, COALESCE(div_logradouro,'') AS div_logradouro, " +
            "COALESCE(div_bairro,'') AS div_bairro, COALESCE(div_municipio,'') AS div_municipio, " +
            "COALESCE(div_uf,'') AS div_uf, COALESCE(div_nome,'') AS div_nome, " +
            "COALESCE(n_divergencias, '') AS n_divergencias, " +
            "COALESCE(aprovado_por, '') AS aprovado_por, COALESCE(aprovado_em, '') AS aprovado_em " +
            'FROM pendencia_cadastro' +
            whereSql +
            orderBySql +
            ' LIMIT ' +
            perPage +
            ' OFFSET ' +
            offset,
        )
        .all(rows)
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        registros.push({
          id: String(r.id || ''),
          card_code: String(r.card_code || ''),
          nome_cliente: String(r.nome_cliente || ''),
          area: String(r.area || ''),
          email: String(r.email || ''),
          celular: String(r.celular || ''),
          status: String(r.status || '') || 'pendente',
          canal: String(r.canal || ''),
          tentativas: toNum(r.tentativas),
          ultima_solicitacao: String(r.ultima_solicitacao || ''),
          token: String(r.token || ''),
          token_expira_em: String(r.token_expira_em || ''),
          criado_em: String(r.criado_em || ''),
          cnpj: String(r.cnpj || ''),
          sap_logradouro: String(r.sap_logradouro || ''),
          sap_numero: String(r.sap_numero || ''),
          sap_bairro: String(r.sap_bairro || ''),
          sap_municipio: String(r.sap_municipio || ''),
          sap_uf: String(r.sap_uf || ''),
          sap_cep: String(r.sap_cep || ''),
          sap_telefone: String(r.sap_telefone || ''),
          sap_celular: String(r.sap_celular || ''),
          sap_email: String(r.sap_email || ''),
          rf_razao: String(r.rf_razao || ''),
          rf_fantasia: String(r.rf_fantasia || ''),
          rf_situacao: String(r.rf_situacao || ''),
          rf_natureza: String(r.rf_natureza || ''),
          rf_porte: String(r.rf_porte || ''),
          rf_capital: String(r.rf_capital || ''),
          rf_abertura: String(r.rf_abertura || ''),
          rf_cnae: String(r.rf_cnae || ''),
          rf_logradouro: String(r.rf_logradouro || ''),
          rf_numero: String(r.rf_numero || ''),
          rf_bairro: String(r.rf_bairro || ''),
          rf_municipio: String(r.rf_municipio || ''),
          rf_uf: String(r.rf_uf || ''),
          rf_cep: String(r.rf_cep || ''),
          rf_telefone: String(r.rf_telefone || ''),
          rf_email: String(r.rf_email || ''),
          div_cep: String(r.div_cep || ''),
          div_logradouro: String(r.div_logradouro || ''),
          div_bairro: String(r.div_bairro || ''),
          div_municipio: String(r.div_municipio || ''),
          div_uf: String(r.div_uf || ''),
          div_nome: String(r.div_nome || ''),
          n_divergencias: toNum(r.n_divergencias),
          aprovado_por: String(r.aprovado_por || ''),
          aprovado_em: String(r.aprovado_em || ''),
        })
      }
    } catch (errLista) {
      console.warn('[meu-cadastro-pendencias] lista: ' + String(errLista))
    }

    // ---------- contadores dinâmicos (GROUP BY, servidor) ----------
    const contadores = { porArea: {}, porStatus: {}, porCanal: {}, porStatusPorArea: {} }
    try {
      const rowsArea = arrayOf(new DynamicModel({ area: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(area, '') AS area, COUNT(*) AS total FROM pendencia_cadastro GROUP BY area",
        )
        .all(rowsArea)
      for (let i = 0; i < rowsArea.length; i++) {
        contadores.porArea[String(rowsArea[i].area || '')] = toNum(rowsArea[i].total)
      }
    } catch (errArea) {
      console.warn('[meu-cadastro-pendencias] contadores por área: ' + String(errArea))
    }
    try {
      const rowsStatus = arrayOf(new DynamicModel({ status: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(status, '') AS status, COUNT(*) AS total FROM pendencia_cadastro GROUP BY status",
        )
        .all(rowsStatus)
      for (let i = 0; i < rowsStatus.length; i++) {
        contadores.porStatus[String(rowsStatus[i].status || '')] = toNum(rowsStatus[i].total)
      }
    } catch (errStatus) {
      console.warn('[meu-cadastro-pendencias] contadores por status: ' + String(errStatus))
    }
    try {
      const rowsCanal = arrayOf(new DynamicModel({ canal: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(canal, '') AS canal, COUNT(*) AS total FROM pendencia_cadastro GROUP BY canal",
        )
        .all(rowsCanal)
      for (let i = 0; i < rowsCanal.length; i++) {
        contadores.porCanal[String(rowsCanal[i].canal || '')] = toNum(rowsCanal[i].total)
      }
    } catch (errCanal) {
      console.warn('[meu-cadastro-pendencias] contadores por canal: ' + String(errCanal))
    }
    // porStatusPorArea: alimenta os cartões pendentes/solicitados/atualizados
    // da aba ativa, contando a coleção no servidor (sem carregar 13 mil linhas).
    try {
      const rowsCross = arrayOf(new DynamicModel({ area: '', status: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(area,'') AS area, COALESCE(status,'') AS status, COUNT(*) AS total " +
            'FROM pendencia_cadastro GROUP BY area, status',
        )
        .all(rowsCross)
      for (let i = 0; i < rowsCross.length; i++) {
        const a = String(rowsCross[i].area || '')
        const s = String(rowsCross[i].status || '') || 'pendente'
        if (!contadores.porStatusPorArea[a]) contadores.porStatusPorArea[a] = {}
        contadores.porStatusPorArea[a][s] = toNum(rowsCross[i].total)
      }
    } catch (errCross) {
      console.warn('[meu-cadastro-pendencias] contadores por área/status: ' + String(errCross))
    }

    return e.json(200, {
      registros: registros,
      contadores: contadores,
      total: total,
      page: page,
      perPage: perPage,
    })
  },
  $apis.requireAuth(),
)

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/disparar',
  (e) => {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }

    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    const cardCode = String(body.card_code || '').trim()
    const canal = String(body.canal || '')
      .trim()
      .toLowerCase()
    if (!cardCode) {
      return e.json(400, { message: 'card_code é obrigatório (esperado body.card_code)' })
    }
    if (canal !== 'email' && canal !== 'whatsapp') {
      return e.json(400, { message: "canal deve ser 'email' ou 'whatsapp' (esperado body.canal)" })
    }

    // Solicitante: e-mail do usuário autenticado (fallback para id).
    let solicitante = ''
    try {
      if (e.auth) solicitante = String(e.auth.getString('email') || e.auth.id || '')
    } catch (_) {
      solicitante = e.auth ? String(e.auth.id || '') : ''
    }
    if (!solicitante) solicitante = 'desconhecido'

    const col = $app.findCollectionByNameOrId('pendencia_cadastro')
    const agora = new Date().toISOString()

    // Só um registro por card_code (a fila é 1 cliente = 1 pendência).
    // Upsert: atualiza o existente, cria se não houver.
    let record = null
    try {
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id FROM pendencia_cadastro WHERE card_code = '" +
            cardCode.replace(/'/g, "''") +
            "' ORDER BY created DESC LIMIT 1",
        )
        .all(rows)
      if (rows.length > 0) {
        record = $app.findRecordById('pendencia_cadastro', String(rows[0].id || ''))
      }
    } catch (_) {
      record = null
    }

    // Campos opcionais (enriquecem o registro quando o cliente os envia).
    const nomeCliente = String(body.nome_cliente || '').trim()
    const email = String(body.email || '').trim()
    const celular = String(body.celular || '').trim()
    const area = String(body.area || '').trim()

    const resultado = { atualizado: false, criado: false, tentativas: 0 }
    if (record) {
      record.set('status', 'solicitado')
      record.set('canal', canal)
      record.set('tentativas', toNum(record.get('tentativas')) + 1)
      record.set('ultima_solicitacao', agora)
      if (nomeCliente && !String(record.get('nome_cliente') || ''))
        record.set('nome_cliente', nomeCliente)
      if (email && !String(record.get('email') || '')) record.set('email', email)
      if (celular && !String(record.get('celular') || '')) record.set('celular', celular)
      if (area && !String(record.get('area') || '')) record.set('area', area)
      $app.save(record)
      resultado.atualizado = true
    } else {
      record = new Record(col)
      record.set('card_code', cardCode)
      record.set('status', 'solicitado')
      record.set('canal', canal)
      record.set('tentativas', 1)
      record.set('ultima_solicitacao', agora)
      if (nomeCliente) record.set('nome_cliente', nomeCliente)
      if (email) record.set('email', email)
      if (celular) record.set('celular', celular)
      if (area) record.set('area', area)
      $app.save(record)
      resultado.criado = true
    }

    console.log(
      '[meu-cadastro-pendencias] disparo registrado (intenção, sem envio real): ' +
        cardCode +
        ' / ' +
        canal +
        ' — tentativas=' +
        String(record.get('tentativas')) +
        ' — por ' +
        solicitante,
    )

    resultado.tentativas = toNum(record.get('tentativas'))
    resultado.status = 'solicitado'
    resultado.canal = canal
    resultado.ultima_solicitacao = agora
    return e.json(200, resultado)
  },
  $apis.requireAuth(),
)

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/disparar-em-massa',
  (e) => {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }

    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    const itens = Array.isArray(body.itens) ? body.itens : []
    if (itens.length === 0) {
      return e.json(400, { message: 'Nenhum item enviado (esperado body.itens)' })
    }

    let solicitante = ''
    try {
      if (e.auth) solicitante = String(e.auth.getString('email') || e.auth.id || '')
    } catch (_) {
      solicitante = e.auth ? String(e.auth.id || '') : ''
    }
    if (!solicitante) solicitante = 'desconhecido'

    const col = $app.findCollectionByNameOrId('pendencia_cadastro')
    const agora = new Date().toISOString()

    // Índice dos registros existentes por card_code (1 registro por cliente).
    const mapa = {}
    try {
      const rows = arrayOf(new DynamicModel({ id: '', card_code: '' }))
      $app.db().newQuery('SELECT id, card_code FROM pendencia_cadastro').all(rows)
      for (let i = 0; i < rows.length; i++) {
        mapa[String(rows[i].card_code || '').trim()] = String(rows[i].id || '')
      }
    } catch (_) {}

    let criados = 0
    let atualizados = 0
    const falhas = []
    for (let i = 0; i < itens.length; i++) {
      const item = itens[i] || {}
      const cardCode = String(item.card_code || '').trim()
      const canal = String(item.canal || '')
        .trim()
        .toLowerCase()
      if (!cardCode) {
        falhas.push('Item ' + (i + 1) + ': card_code vazio')
        continue
      }
      if (canal !== 'email' && canal !== 'whatsapp') {
        falhas.push(cardCode + ": canal deve ser 'email' ou 'whatsapp'")
        continue
      }
      try {
        const existenteId = mapa[cardCode]
        let record = null
        if (existenteId) {
          try {
            record = $app.findRecordById('pendencia_cadastro', existenteId)
          } catch (_) {
            record = null
          }
        }
        if (record) {
          record.set('status', 'solicitado')
          record.set('canal', canal)
          record.set('tentativas', toNum(record.get('tentativas')) + 1)
          record.set('ultima_solicitacao', agora)
          $app.save(record)
          atualizados++
        } else {
          record = new Record(col)
          record.set('card_code', cardCode)
          record.set('status', 'solicitado')
          record.set('canal', canal)
          record.set('tentativas', 1)
          record.set('ultima_solicitacao', agora)
          $app.save(record)
          mapa[cardCode] = String(record.id)
          criados++
        }
      } catch (errItem) {
        falhas.push((cardCode || '?') + ': ' + String(errItem))
      }
    }

    console.log(
      '[meu-cadastro-pendencias] disparo em massa (intenção, sem envio real): ' +
        criados +
        ' criado(s), ' +
        atualizados +
        ' atualizado(s), ' +
        falhas.length +
        ' falha(s) — por ' +
        solicitante,
    )

    return e.json(200, {
      criados: criados,
      atualizados: atualizados,
      falhas: falhas,
      contadores: {},
    })
  },
  $apis.requireAuth(),
)

// Aprovar e gravar no SAP (botão do drawer do olho). NESTA RODADA ele marca a
// pendência como atualizado + aprovador/data — a gravação real na Service Layer
// é um ciclo posterior (o código NÃO finge PATCH no SAP).
routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/aprovar-sap',
  (e) => {
    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    const cardCode = String(body.card_code || '').trim()
    if (!cardCode) {
      return e.json(400, { message: 'card_code é obrigatório (esperado body.card_code)' })
    }

    let aprovador = ''
    try {
      if (e.auth) aprovador = String(e.auth.getString('email') || e.auth.id || '')
    } catch (_) {
      aprovador = e.auth ? String(e.auth.id || '') : ''
    }
    if (!aprovador) aprovador = 'desconhecido'

    const agora = new Date().toISOString()
    try {
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id FROM pendencia_cadastro WHERE card_code = '" +
            cardCode.replace(/'/g, "''") +
            "' ORDER BY created DESC LIMIT 1",
        )
        .all(rows)
      if (rows.length === 0) {
        return e.json(404, { message: 'Pendência não encontrada para o card_code informado' })
      }
      const record = $app.findRecordById('pendencia_cadastro', String(rows[0].id || ''))
      record.set('status', 'atualizado')
      record.set('aprovado_por', aprovador)
      record.set('aprovado_em', agora)
      $app.save(record)
      console.log(
        '[meu-cadastro-pendencias] aprovar-sap (marcação local, sem PATCH na Service Layer): ' +
          cardCode +
          ' — por ' +
          aprovador,
      )
      return e.json(200, {
        ok: true,
        card_code: cardCode,
        status: 'atualizado',
        aprovado_por: aprovador,
        aprovado_em: agora,
        aviso:
          'Pendência marcada como atualizada. A gravação real no SAP (Service Layer) é integração de ciclo posterior.',
      })
    } catch (errAprov) {
      return e.json(500, { message: 'Falha ao aprovar: ' + String(errAprov) })
    }
  },
  $apis.requireAuth(),
)
