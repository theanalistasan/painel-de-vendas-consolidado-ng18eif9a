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
    // Filtro de CONTATO (pedido Matrix, 22/12/2026): ?contato=diferente traz
    // quem tem telefone diferente da Receita (ou e-mail, quando houver).
    let contatoFiltro = ''
    let incluirFornecedor = false
    let incluirPf = false
    let page = 1
    let perPage = 50
    try {
      const q = e.requestInfo().query || {}
      areaFiltro = String(q.area || '')
        .trim()
        .toUpperCase()
      statusFiltro = String(q.status || '').trim()
      canalFiltro = String(q.canal || '').trim()
      contatoFiltro = String(q.contato || '')
        .trim()
        .toLowerCase()
      const flagVerdadeira = (v) => {
        const s = String(v || '')
          .trim()
          .toLowerCase()
        return s === '1' || s === 'true' || s === 'sim' || s === 's'
      }
      incluirFornecedor = flagVerdadeira(q.incluir_fornecedor)
      incluirPf = flagVerdadeira(q.incluir_pf)
      page = parseInt(String(q.page || '1'), 10)
      perPage = parseInt(String(q.perPage || '50'), 10)
      if (isNaN(page) || page < 1) page = 1
      if (isNaN(perPage) || perPage < 1) perPage = 50
      if (perPage > 500) perPage = 500
    } catch (_) {}
    const offset = (page - 1) * perPage

    // Ordenação:
    //  - 'ordenacao' (seletor da UI): 'recentes' = última solicitação (mais
    //    recente primeiro); 'divergencias' = n_divergencias DESC.
    //  - 'ordenar_por'/'ordem' (cabeçalhos clicáveis): coluna whitelist +
    //    asc/desc; 3º clique na UI = sem ordenar_por -> volta ao padrão
    //    'recentes'. NULL/'' vai para o fim (COALESCE com fallback mínimo).
    let ordenacao = 'recentes'
    let ordenarPor = ''
    let ordem = ''
    try {
      const qOrd = e.requestInfo().query || {}
      ordenacao = String(qOrd.ordenacao || 'recentes').trim()
      ordenarPor = String(qOrd.ordenar_por || '')
        .trim()
        .toLowerCase()
      ordem = String(qOrd.ordem || '')
        .trim()
        .toLowerCase()
    } catch (_) {}
    // Whitelist de colunas clicáveis (CardCode, CNPJ, Cliente, E-mail,
    // Celular, Status, Tentativas, Última solicitação).
    const COLUNAS_ORDENAVEIS = {
      card_code: "COALESCE(card_code, '')",
      cnpj: "COALESCE(cnpj, '')",
      cliente: "COALESCE(nome_cliente, '')",
      email: "COALESCE(email, '')",
      celular: "COALESCE(celular, '')",
      status: "COALESCE(status, '')",
      tentativas: 'COALESCE(tentativas, 0)',
      ultima_solicitacao: 'COALESCE(ultima_solicitacao, criado_em)',
    }
    const exprColuna = COLUNAS_ORDENAVEIS[ordenarPor]
    const direcao = ordem === 'desc' ? 'DESC' : 'ASC'
    let orderBySql = ''
    if (exprColuna) {
      if (ordem === 'desc') {
        // DESC: nulos/vazios por último — colunas texto ('' < não-vazio no
        // ASC) ficam no fim com CASE; numérica usa NULLS fallback.
        orderBySql =
          ' ORDER BY CASE WHEN ' +
          exprColuna +
          ' IS NULL OR ' +
          exprColuna +
          " = '' THEN 1 ELSE 0 END, " +
          exprColuna +
          ' ' +
          direcao +
          ' , id'
      } else {
        orderBySql = ' ORDER BY ' + exprColuna + ' ' + direcao + ' , id'
      }
    } else if (ordenacao === 'divergencias') {
      orderBySql =
        ' ORDER BY COALESCE(n_divergencias, 0) DESC, COALESCE(ultima_solicitacao, criado_em) DESC, id'
    } else {
      orderBySql = ' ORDER BY COALESCE(ultima_solicitacao, criado_em) DESC, id'
    }

    // REGRA DE NEGÓCIO (pedidos 0.0.8xx encerrados em 21/12/2026): registros SEM
    // CNPJ de 14 dígitos ficam FORA de TODAS as abas e de TODOS os contadores —
    // sem apagar nada (a carga continua podendo tocá-los; o /import continua
    // gravando o CNPJ quando a carga o traz). Entram de novo sozinhos quando o
    // CNPJ de 14 dígitos chegar pela carga.
    const filtroCnpj =
      "LENGTH(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'-',''),'/',''),' ','')) = 14"

    // REGRA DE NEGÓCIO (pedido Silvio, 22/12/2026): a fila IGNORA fornecedor
    // (CardCode começando com F) e pessoa física (U_Pessoa='F' no SAP) —
    // ficam FORA da listagem e de TODOS os contadores, sem apagar a linha da
    // coleção. Medição de 22/12/2026: 7.819 C + 2.440 F = 10.259; a única PF
    // da fila é C00140 (aba FINANCEIRO), marcada U_Pessoa='F' no SAP.
    //
    // U_Pessoa é campo do BusinessPartner no SAP e NÃO existe na coleção
    // pendencia_cadastro — por isso a PF entra por lista fixa (PF_CARD_CODES).
    // Para atualizar: no SAP, SELECT "CardCode" FROM OCRD WHERE "U_Pessoa"='F'
    // e ponha aqui os CardCodes que apareçam na fila.
    //
    // Parâmetros (padrão = excluir): ?incluir_fornecedor=1 inclui os F;
    // ?incluir_pf=1 inclui a(s) pessoa(s) física(s). ?incluir_fornecedor=1
    // sozinho devolve os F mas continua sem a PF.
    const PF_CARD_CODES = ['C00140']
    const filtroNaoFornecedor = "UPPER(SUBSTR(TRIM(COALESCE(card_code,'')),1,1)) <> 'F'"
    let listaPfSql = ''
    for (let i = 0; i < PF_CARD_CODES.length; i++) {
      if (i > 0) listaPfSql += ','
      listaPfSql += "'" + String(PF_CARD_CODES[i]).replace(/'/g, "''").toUpperCase() + "'"
    }
    const filtroNaoPf = "UPPER(TRIM(COALESCE(card_code,''))) NOT IN (" + listaPfSql + ')'
    // FILTRO SAP (pedido 24/12/2026, mesmo critério da Visão Geral): só PNs com
    // status_cadastro 'Ativo' E tipo_pn 'Cliente' em tipos_cliente (ligação por
    // codigo_pn = card_code). Inativos, Cliente Potencial, Fornecedores e PN sem
    // registro em tipos_cliente ficam FORA de lista e contadores — sem apagar nada.
    const filtroSapAtivoCliente =
      "UPPER(TRIM(COALESCE(card_code,''))) IN (SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente " +
      "WHERE UPPER(TRIM(COALESCE(status_cadastro,''))) = 'ATIVO' AND UPPER(TRIM(COALESCE(tipo_pn,''))) = 'CLIENTE')"
    const filtrosBase = [filtroCnpj, filtroSapAtivoCliente]
    if (!incluirFornecedor) filtrosBase.push(filtroNaoFornecedor)
    if (!incluirPf) filtrosBase.push(filtroNaoPf)
    const filtroBaseSql = filtrosBase.join(' AND ')

    const esc = (v) => String(v || '').replace(/'/g, "''")
    // Só DÍGITOS de um telefone (SQL): tira () - espaço . / + (os únicos
    // separadores presentes em pendencia_cadastro) para comparar SAP x Receita.
    const digSql = (col) =>
      'TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(' +
      col +
      ",''),'(',''),')',''),'-',''),' ',''),'.',''),'/',''),'+',''))"
    // Telefone DIFERENTE: os dois lados têm telefone e os dígitos diferem.
    // E-mail DIFERENTE: a Receita tem e-mail e difere do SAP (rf_email está
    // vazio em toda a base hoje, então o telefone é o que decide na prática).
    const condTelDiferente =
      digSql('sap_telefone') +
      " <> '' AND " +
      digSql('rf_telefone') +
      " <> '' AND " +
      digSql('sap_telefone') +
      ' <> ' +
      digSql('rf_telefone')
    const condEmailDiferente =
      "TRIM(COALESCE(rf_email,'')) <> '' AND UPPER(TRIM(COALESCE(sap_email,''))) <> UPPER(TRIM(COALESCE(rf_email,'')))"
    const condContatoDiferente = '(' + condTelDiferente + ' OR ' + condEmailDiferente + ')'
    const condTelIgual =
      digSql('sap_telefone') +
      " <> '' AND " +
      digSql('rf_telefone') +
      " <> '' AND " +
      digSql('sap_telefone') +
      ' = ' +
      digSql('rf_telefone')
    // Condições MARCADAS por dimensão — os contadores (por área/status/canal)
    // reutilizam a lista excluindo a própria dimensão, para refletir o resto
    // dos filtros (busca incluída) sem colapsar no valor escolhido.
    const conds = []
    if (areaFiltro) {
      if (areaFiltro === 'FINANCEIRO') {
        // Aba FINANCEIRO/OUTROS: área gravada como FINANCEIRO ou sem área.
        conds.push({ dim: 'area', sql: "(area = 'FINANCEIRO' OR area = '' OR area IS NULL)" })
      } else {
        conds.push({ dim: 'area', sql: "area = '" + esc(areaFiltro) + "'" })
      }
    }
    if (statusFiltro)
      conds.push({ dim: 'status', sql: "COALESCE(status,'') = '" + esc(statusFiltro) + "'" })
    if (canalFiltro)
      conds.push({ dim: 'canal', sql: "COALESCE(canal,'') = '" + esc(canalFiltro) + "'" })
    if (contatoFiltro === 'diferente') {
      conds.push({ dim: 'contato', sql: condContatoDiferente })
    } else if (contatoFiltro === 'igual') {
      conds.push({ dim: 'contato', sql: condTelIgual })
    } else if (contatoFiltro === 'sem_receita') {
      conds.push({
        dim: 'contato',
        sql: "TRIM(COALESCE(rf_telefone,'')) = '' AND TRIM(COALESCE(sap_telefone,'')) <> ''",
      })
    }
    // Busca textual opcional (q | busca): casa CardCode (case-insensitive, um
    // trecho — UPPER + LIKE) e CNPJ com ou sem pontuação. Quando o termo tem
    // LETRA (ex. "C0762"), vale SÓ CardCode/nome — comparar contra os dígitos
    // do CNPJ poluiria a lista (063-07622-0001/43 casaria com "C0762").
    // Quando o termo é SÓ de dígitos/pontuação (um CNPJ), compara contra a
    // versão só-dígitos da coluna (REPLACE encadeado) + o termo cru contra
    // nome (nome nunca tem pontuação; dígitos de CNPJ em nome é raro e
    // inofensivo — o CNPJ domina).
    let busca = ''
    let buscaDigitos = ''
    let termoTemLetra = false
    try {
      const q2 = e.requestInfo().query || {}
      const termo = String(q2.busca || q2.q || '').trim()
      busca = termo
      buscaDigitos = soDigitos(termo)
      termoTemLetra = /[A-ZÀ-Ÿ]/i.test(termo)
    } catch (_) {}
    if (busca) {
      const escBusca = busca.replace(/'/g, "''").toUpperCase()
      let cond =
        "(UPPER(COALESCE(card_code,'')) LIKE '%" +
        escBusca +
        "%'" +
        " OR UPPER(COALESCE(nome_cliente,'')) LIKE '%" +
        escBusca +
        "%')"
      if (buscaDigitos && !termoTemLetra) {
        const escDig = buscaDigitos.replace(/'/g, "''")
        // cnpj gravado pode vir com ou sem pontuação: compara contra a versão
        // só-dígitos da coluna (REPLACE encadeado) — acha igual nos dois modos.
        // (A busca de CNPJ só casa com registros DE 14 DÍGITOS — o filtroCnpj
        // já os exclui de todas as abas, inclusive do resultado da busca.)
        cond +=
          " OR REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'-',''),'/',''),' ','') LIKE '%" +
          escDig +
          "%'"
      }
      conds.push({ dim: 'busca', sql: '(' + cond + ')' })
    }
    const whereCom = (dimExcluida) => {
      const partes = [filtroBaseSql]
      for (let i = 0; i < conds.length; i++) {
        if (dimExcluida && conds[i].dim === dimExcluida) continue
        partes.push(conds[i].sql)
      }
      return partes.length > 0 ? ' WHERE ' + partes.join(' AND ') : ''
    }
    const whereSql = whereCom('')

    // ---------- lista paginada ----------
    let total = 0
    try {
      const rowsTotal = arrayOf(new DynamicModel({ total: '' }))
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS total FROM pendencia_cadastro WHERE ' +
            filtroBaseSql +
            (conds.length > 0 ? ' AND ' + conds.map((c) => c.sql).join(' AND ') : ''),
        )
        .all(rowsTotal)
      if (rowsTotal.length > 0) total = toNum(rowsTotal[0].total)
    } catch (errTotal) {
      console.warn('[meu-cadastro-pendencias] total: ' + String(errTotal))
    }

    // A lista usa whereSql (filtroCnpj + filtros da dimensão pedida); os
    // CONTADORES usam whereCom(dim) — o filtroCnpj está nos DOIS caminhos, de
    // modo que registros sem CNPJ nunca entram em aba nem em contador.
    const registros = []
    // `rows` fica no escopo do handler: o `const` de dentro do try NAO existe
    // depois do catch — e o bloco de normalizacao por CEP usa `rows` mais
    // abaixo, o que dava ReferenceError (400 em toda chamada do GET).
    let rows = []
    try {
      rows = arrayOf(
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
    // CONTADORES REFLETEM OS FILTROS: cada grupo usa o WHERE do filtro
    // EXCETO a própria dimensão (a área continua contando mesmo com q=...).
    const contadores = { porArea: {}, porStatus: {}, porCanal: {}, porStatusPorArea: {} }
    try {
      const rowsArea = arrayOf(new DynamicModel({ area: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(area, '') AS area, COUNT(*) AS total FROM pendencia_cadastro" +
            whereCom('area') +
            ' GROUP BY area',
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
          "SELECT COALESCE(status, '') AS status, COUNT(*) AS total FROM pendencia_cadastro" +
            whereCom('status') +
            ' GROUP BY status',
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
          "SELECT COALESCE(canal, '') AS canal, COUNT(*) AS total FROM pendencia_cadastro" +
            whereCom('canal') +
            ' GROUP BY canal',
        )
        .all(rowsCanal)
      for (let i = 0; i < rowsCanal.length; i++) {
        contadores.porCanal[String(rowsCanal[i].canal || '')] = toNum(rowsCanal[i].total)
      }
    } catch (errCanal) {
      console.warn('[meu-cadastro-pendencias] contadores por canal: ' + String(errCanal))
    }
    // porContato: contador do filtro de contato (respeita os demais filtros,
    // ignora a própria dimensão `contato`). Números de 22/12/2026 na base
    // filtrada (7.818): telefone diferente 3.837 · igual 2.022 · Receita sem
    // telefone 1.776 · SAP sem telefone 113.
    try {
      const rowsContato = arrayOf(
        new DynamicModel({
          tel_dif: '',
          tel_igual: '',
          rf_sem_tel: '',
          sap_sem_tel: '',
          email_dif: '',
          com_contato_dif: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT ' +
            'SUM(CASE WHEN ' +
            condTelDiferente +
            ' THEN 1 ELSE 0 END) AS tel_dif, ' +
            'SUM(CASE WHEN ' +
            condTelIgual +
            ' THEN 1 ELSE 0 END) AS tel_igual, ' +
            "SUM(CASE WHEN TRIM(COALESCE(rf_telefone,'')) = '' AND TRIM(COALESCE(sap_telefone,'')) <> '' THEN 1 ELSE 0 END) AS rf_sem_tel, " +
            "SUM(CASE WHEN TRIM(COALESCE(sap_telefone,'')) = '' AND TRIM(COALESCE(rf_telefone,'')) <> '' THEN 1 ELSE 0 END) AS sap_sem_tel, " +
            'SUM(CASE WHEN ' +
            condEmailDiferente +
            ' THEN 1 ELSE 0 END) AS email_dif, ' +
            'SUM(CASE WHEN ' +
            condContatoDiferente +
            ' THEN 1 ELSE 0 END) AS com_contato_dif ' +
            'FROM pendencia_cadastro' +
            whereCom('contato'),
        )
        .all(rowsContato)
      if (rowsContato.length > 0) {
        contadores.porContato = {
          telefoneDiferente: toNum(rowsContato[0].tel_dif),
          telefoneIgual: toNum(rowsContato[0].tel_igual),
          receitaSemTelefone: toNum(rowsContato[0].rf_sem_tel),
          sapSemTelefone: toNum(rowsContato[0].sap_sem_tel),
          emailDiferente: toNum(rowsContato[0].email_dif),
          contatoDiferente: toNum(rowsContato[0].com_contato_dif),
        }
      }
    } catch (errContato) {
      console.warn('[meu-cadastro-pendencias] contador de contato: ' + String(errContato))
    }
    // porStatusPorArea: alimenta os cartões pendentes/solicitados/atualizados
    // da aba ativa, contando a coleção no servidor (sem carregar 13 mil linhas).
    try {
      const rowsCross = arrayOf(new DynamicModel({ area: '', status: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(area,'') AS area, COALESCE(status,'') AS status, COUNT(*) AS total " +
            'FROM pendencia_cadastro' +
            whereCom('status') +
            ' GROUP BY area, status',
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

    // ---------- normalização rf_* pelo CEP (ViaCEP -> BrasilAPI) ----------
    // rf_logradouro/rf_bairro/rf_municipio/rf_uf que vieram VAZIOS da carga
    // (a Receita não devolve endereço para todos) são preenchidos consultando
    // o CEP do próprio registro (rf_cep; sem ele, o CEP do endereço de SAP,
    // que é a referência de endereço que a carga trouxe). Só API pública de
    // CEP: ViaCEP e, em falha, BrasilAPI. Se NÃO resolver, fica vazio como
    // estava — NUNCA inventar dado. O que resolve é GRAVADO no registro
    // (a próxima leitura já vem pronta e o custo da API é pago uma vez).
    let normalizadosCep = 0
    try {
      const cepLimpo = (v) => {
        const d = String(v || '').replace(/\D/g, '')
        return d.length === 8 ? d : ''
      }
      // Padroniza em Nome Próprio ('RUA DA FELICIDADE' -> 'Rua Da Felicidade').
      const capitalizar = (s) =>
        String(s || '')
          .toLowerCase()
          .replace(/(^|[\s\-\/(])([a-zà-ÿ])/g, (m, p1, p2) => p1 + p2.toUpperCase())
      const buscarCep = (cep) => {
        let r = null
        try {
          r = $http.send({
            url: 'https://viacep.com.br/ws/' + cep + '/json/',
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeout: 8,
          })
        } catch (_) {
          r = null
        }
        if (r && r.statusCode === 200 && r.json && !r.json.erro) {
          return {
            logradouro: String(r.json.logradouro || '').trim(),
            bairro: String(r.json.bairro || '').trim(),
            municipio: String(r.json.localidade || '').trim(),
            uf: String(r.json.uf || '')
              .trim()
              .toUpperCase(),
          }
        }
        try {
          r = $http.send({
            url: 'https://brasilapi.com.br/api/cep/v2/' + cep,
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeout: 8,
          })
        } catch (_) {
          r = null
        }
        if (r && r.statusCode === 200 && r.json) {
          return {
            logradouro: String(r.json.street || '').trim(),
            bairro: String(r.json.neighborhood || '').trim(),
            municipio: String(r.json.city || '').trim(),
            uf: String(r.json.state || '')
              .trim()
              .toUpperCase(),
          }
        }
        return null
      }
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (
          String(row.rf_logradouro || '').trim() &&
          String(row.rf_bairro || '').trim() &&
          String(row.rf_municipio || '').trim() &&
          String(row.rf_uf || '').trim()
        )
          continue // completo — nada a normalizar
        const cep = cepLimpo(row.rf_cep) || cepLimpo(row.sap_cep)
        if (!cep) continue // sem CEP não há como resolver: fica vazio
        const end = buscarCep(cep)
        if (!end || (!end.logradouro && !end.bairro && !end.municipio && !end.uf)) continue
        try {
          const rec = $app.findRecordById('pendencia_cadastro', String(row.id || ''))
          let gravou = false
          if (!String(row.rf_logradouro || '').trim() && end.logradouro) {
            rec.set('rf_logradouro', capitalizar(end.logradouro))
            gravou = true
          }
          if (!String(row.rf_bairro || '').trim() && end.bairro) {
            rec.set('rf_bairro', capitalizar(end.bairro))
            gravou = true
          }
          if (!String(row.rf_municipio || '').trim() && end.municipio) {
            rec.set('rf_municipio', capitalizar(end.municipio))
            gravou = true
          }
          if (!String(row.rf_uf || '').trim() && end.uf) {
            rec.set('rf_uf', end.uf)
            gravou = true
          }
          if (gravou) {
            $app.save(rec)
            normalizadosCep++
            // Reflete NO MESMO response (o usuário não precisa recarregar).
            for (let j = 0; j < registros.length; j++) {
              if (registros[j].id === String(row.id || '')) {
                if (!registros[j].rf_logradouro && end.logradouro)
                  registros[j].rf_logradouro = capitalizar(end.logradouro)
                if (!registros[j].rf_bairro && end.bairro)
                  registros[j].rf_bairro = capitalizar(end.bairro)
                if (!registros[j].rf_municipio && end.municipio)
                  registros[j].rf_municipio = capitalizar(end.municipio)
                if (!registros[j].rf_uf && end.uf) registros[j].rf_uf = end.uf
                break
              }
            }
          }
        } catch (errRec) {
          console.warn(
            '[meu-cadastro-pendencias] normalização CEP ' +
              String(row.id || '') +
              ': ' +
              String(errRec),
          )
        }
      }
      if (normalizadosCep > 0)
        console.log(
          '[meu-cadastro-pendencias] normalização por CEP: ' +
            String(normalizadosCep) +
            ' registro(s) preenchido(s) (ViaCEP/BrasilAPI, só o que estava vazio)',
        )
    } catch (errCep) {
      console.warn('[meu-cadastro-pendencias] normalização por CEP: ' + String(errCep))
    }

    // PROVA DE DEPLOY no backend em execução (o log do hook é o veredito):
    console.log(
      '[validar-fila] RESULTADO area=' +
        (areaFiltro || 'TODAS') +
        ' total=' +
        String(total) +
        ' pagina=' +
        String(registros.length) +
        ' cepNormalizados=' +
        String(normalizadosCep) +
        ' fornecedor=' +
        (incluirFornecedor ? 'incluido' : 'excluido') +
        ' contato=' +
        (contatoFiltro || 'todos') +
        ' pf=' +
        (incluirPf ? 'incluida' : 'excluida') +
        ' (filtroCnpj+fornecedor+pf ativos nesta build)',
    )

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
            "' ORDER BY criado_em DESC LIMIT 1",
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

// Aprovar e gravar no SAP (botão do drawer do olho) mudou de arquivo: vive em
// pocketbase/hooks/meu_cadastro_pendencias_aprovar_sap.js — faz PATCH REAL na
// Service Layer (Opção B, Silvio) e mantém os arquivos pequenos.
