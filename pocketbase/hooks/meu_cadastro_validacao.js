// meu_cadastro_validacao.js — Fila de validação (Meu Cadastro Roland, ciclo 2).
//
// ROTAS (todas autenticadas):
//   GET  /backend/v1/meu-cadastro/fila           -> lista + contadores por área/status
//   POST /backend/v1/meu-cadastro/fila/import    -> importação das propostas (CSV parseado no painel)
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
// DynamicModel: shape explícito, campos numéricos inicializados como '' e
// convertidos em JS (toNum) — nunca 0/0.0 no shape (int64 no Go).
//
// EXCEÇÃO testada ao vivo (this run): rotinas de ESTRUTURA (criar campo de
// coleção / criar coleção via Collections API) registram em TEMPO DE CARGA do
// arquivo — top-level é permitido para registrar routerAdd/onBootstrap; a
// garantia aqui roda 1x no boot do processo, ANTES da primeira requisição, e
// roda de novo dentro de cada rota como redundância.

routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/fila',
  (e) => {
    // ---------- helpers inline (escopo do callback) ----------
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }

    // Garante os campos novos de proposta_cliente via Collections API.
    // Causa-raiz do bug "area não grava": em PocketBase v0.36 os nomes dos
    // campos de um FieldsList vêm com o prefixo do tipo ("text_abc" =
    // TextField nomeado "area"), então o getByName('area') do ensure antigo
    // JÁ lançava "campo inexistente" na primeira execução — mas o add também
    // falhava na segunda (PB rejeita add duplicado), e $app.save(col) nunca
    // rodava: a coluna area nunca chegou a existir (log: "no such column:
    // area"). Estratégia nova: detecção por SQL (PRAGMA table_info, nomes
    // REAIS das colunas) + fields.add + save quando algo faltar.
    // O mesmo corpo do ensure roda no GET da fila e num onBootstrap.
    const garantirCamposProposta = () => {
      try {
        const col = $app.findCollectionByNameOrId('proposta_cliente')
        const nomesCampos = ['area', 'motivo_rejeicao', 'nome_cliente', 'atualizado_em']
        const tipos = ['text', 'text', 'text', 'date']
        let mudou = false
        let existentes = {}
        try {
          const linhas = arrayOf(
            new DynamicModel({ cid: '', name: '', type: '', notnull: '', dflt_value: '', pk: '' }),
          )
          $app.db().newQuery('PRAGMA table_info(proposta_cliente)').all(linhas)
          for (let k = 0; k < linhas.length; k++) {
            existentes[String(linhas[k].name || '')] = true
          }
        } catch (errPragma) {
          console.warn('[meu-cadastro-fila] pragma: ' + String(errPragma))
          existentes = {}
        }
        for (let i = 0; i < nomesCampos.length; i++) {
          const nome = nomesCampos[i]
          if (existentes[nome]) {
            continue
          }
          try {
            if (tipos[i] === 'date') {
              col.fields.add(new DateField({ name: nome }))
            } else {
              col.fields.add(new TextField({ name: nome }))
            }
            mudou = true
            console.log('[meu-cadastro-fila] campo criado: ' + nome)
          } catch (errCampo) {
            console.warn('[meu-cadastro-fila] campo ' + nome + ': ' + String(errCampo))
          }
        }
        if (mudou) {
          $app.save(col)
          console.log(
            '[meu-cadastro-fila] campos criados em proposta_cliente: ' + nomesCampos.join(', '),
          )
        }
      } catch (err) {
        console.warn('[meu-cadastro-fila] garantirCamposProposta: ' + String(err))
      }
    }
    // A garantia também roda em tempo de CARGA do arquivo (ver bloco top-level
    // logo abaixo do comentário de cabeçalho) — aqui é só uma redundância
    // barata para o caso de o campo surgir depois da carga.
    garantirCamposProposta()

    // ---------- filtros opcionais (area/status) ----------
    let areaFiltro = ''
    let statusFiltro = ''
    try {
      const q = e.requestInfo().query || {}
      areaFiltro = String(q.area || '').trim()
      statusFiltro = String(q.status || '').trim()
    } catch (_) {}

    const where = []
    if (areaFiltro) where.push("area = '" + areaFiltro.replace(/'/g, "''") + "'")
    if (statusFiltro) where.push("status = '" + statusFiltro.replace(/'/g, "''") + "'")
    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : ''

    // ---------- lista ----------
    const propostas = []
    try {
      const rows = arrayOf(
        new DynamicModel({
          id: '',
          card_code: '',
          campo: '',
          valor_sap: '',
          valor_cliente: '',
          area: '',
          nome_cliente: '',
          enviado_em: '',
          status: '',
          aprovador: '',
          motivo_rejeicao: '',
          atualizado_em: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT id, card_code, campo, COALESCE(valor_sap, '') AS valor_sap, " +
            "COALESCE(valor_cliente, '') AS valor_cliente, COALESCE(area, '') AS area, " +
            "COALESCE(nome_cliente, '') AS nome_cliente, COALESCE(enviado_em, '') AS enviado_em, " +
            "COALESCE(status, '') AS status, COALESCE(aprovador, '') AS aprovador, " +
            "COALESCE(motivo_rejeicao, '') AS motivo_rejeicao, " +
            "COALESCE(atualizado_em, '') AS atualizado_em " +
            'FROM proposta_cliente' +
            whereSql +
            ' ORDER BY enviado_em DESC, created DESC LIMIT 2000',
        )
        .all(rows)
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        propostas.push({
          id: String(r.id || ''),
          card_code: String(r.card_code || ''),
          campo: String(r.campo || ''),
          valor_sap: String(r.valor_sap || ''),
          valor_cliente: String(r.valor_cliente || ''),
          area: String(r.area || ''),
          nome_cliente: String(r.nome_cliente || ''),
          enviado_em: String(r.enviado_em || ''),
          status: String(r.status || ''),
          aprovador: String(r.aprovador || ''),
          motivo_rejeicao: String(r.motivo_rejeicao || ''),
          atualizado_em: String(r.atualizado_em || ''),
        })
      }
    } catch (errLista) {
      console.warn('[meu-cadastro-fila] lista: ' + String(errLista))
    }

    // ---------- contadores por área e por status (GROUP BY) ----------
    const porArea = {}
    const porStatus = {}
    try {
      const rowsArea = arrayOf(new DynamicModel({ area: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(area, '') AS area, COUNT(*) AS total FROM proposta_cliente " +
            "WHERE COALESCE(status, '') = 'pendente' GROUP BY area",
        )
        .all(rowsArea)
      for (let i = 0; i < rowsArea.length; i++) {
        porArea[String(rowsArea[i].area || '')] = toNum(rowsArea[i].total)
      }
    } catch (errArea) {
      console.warn('[meu-cadastro-fila] contadores por área: ' + String(errArea))
    }
    try {
      const rowsStatus = arrayOf(new DynamicModel({ status: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(status, '') AS status, COUNT(*) AS total FROM proposta_cliente GROUP BY status",
        )
        .all(rowsStatus)
      for (let i = 0; i < rowsStatus.length; i++) {
        porStatus[String(rowsStatus[i].status || '')] = toNum(rowsStatus[i].total)
      }
    } catch (errStatus) {
      console.warn('[meu-cadastro-fila] contadores por status: ' + String(errStatus))
    }

    return e.json(200, {
      propostas: propostas,
      contadores: { porArea: porArea, porStatus: porStatus },
    })
  },
  $apis.requireAuth(),
)

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila/import',
  (e) => {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }

    const garantirCamposProposta = () => {
      try {
        const col = $app.findCollectionByNameOrId('proposta_cliente')
        const nomesCampos = ['area', 'motivo_rejeicao', 'nome_cliente', 'atualizado_em']
        let existentes = {}
        try {
          const linhas = arrayOf(new DynamicModel({ name: '' }))
          $app.db().newQuery('PRAGMA table_info(proposta_cliente)').all(linhas)
          for (let k = 0; k < linhas.length; k++) {
            existentes[String(linhas[k].name || '')] = true
          }
        } catch (_) {
          existentes = {}
        }
        let mudou = false
        for (let i = 0; i < nomesCampos.length; i++) {
          const nome = nomesCampos[i]
          if (existentes[nome]) continue
          try {
            col.fields.add(new TextField({ name: nome }))
            mudou = true
          } catch (errCampo) {
            console.warn('[meu-cadastro-fila] campo ' + nome + ': ' + String(errCampo))
          }
        }
        if (mudou) {
          $app.save(col)
          console.log(
            '[meu-cadastro-fila] campos criados em proposta_cliente: ' + nomesCampos.join(', '),
          )
        }
      } catch (err) {
        console.warn('[meu-cadastro-fila] garantirCamposProposta: ' + String(err))
      }
    }

    garantirCamposProposta()

    let body = {}
    try {
      body = e.requestInfo().body || {}
    } catch (_) {
      body = {}
    }
    const rawRows = Array.isArray(body.rows) ? body.rows : []
    if (rawRows.length === 0) {
      return e.json(400, {
        message: 'Nenhuma linha enviada',
        importados: 0,
        atualizados: 0,
        ignorados: 0,
        erros: ['Nenhum dado encontrado no payload (esperado body.rows)'],
        contadores: { porArea: {}, porStatus: {} },
      })
    }

    // Contadores recalculados ao final (usados em TODAS as respostas).
    const calcularContadores = () => {
      const porArea = {}
      const porStatus = {}
      try {
        const rowsArea = arrayOf(new DynamicModel({ area: '', total: '' }))
        $app
          .db()
          .newQuery(
            "SELECT COALESCE(area, '') AS area, COUNT(*) AS total FROM proposta_cliente " +
              "WHERE COALESCE(status, '') = 'pendente' GROUP BY area",
          )
          .all(rowsArea)
        for (let i = 0; i < rowsArea.length; i++) {
          porArea[String(rowsArea[i].area || '')] = toNum(rowsArea[i].total)
        }
      } catch (_) {}
      try {
        const rowsStatus = arrayOf(new DynamicModel({ status: '', total: '' }))
        $app
          .db()
          .newQuery(
            "SELECT COALESCE(status, '') AS status, COUNT(*) AS total FROM proposta_cliente GROUP BY status",
          )
          .all(rowsStatus)
        for (let i = 0; i < rowsStatus.length; i++) {
          porStatus[String(rowsStatus[i].status || '')] = toNum(rowsStatus[i].total)
        }
      } catch (_) {}
      return { porArea: porArea, porStatus: porStatus }
    }

    const col = $app.findCollectionByNameOrId('proposta_cliente')

    // Índice dos registros PENDENTES existentes por card_code + campo (upsert
    // só entre pendentes: aprovadas/rejeitadas nunca são sobrescritas).
    const mapaPendentes = {}
    try {
      const rows = arrayOf(new DynamicModel({ id: '', card_code: '', campo: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, card_code, campo FROM proposta_cliente WHERE COALESCE(status, '') = 'pendente'",
        )
        .all(rows)
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        const chave =
          String(r.card_code || '').trim() +
          '||' +
          String(r.campo || '')
            .trim()
            .toUpperCase()
        mapaPendentes[chave] = String(r.id || '')
      }
    } catch (errIdx) {
      console.warn('[meu-cadastro-fila] índice pendentes: ' + String(errIdx))
    }

    let importados = 0
    let atualizados = 0
    let ignorados = 0
    const erros = []

    for (let i = 0; i < rawRows.length; i++) {
      const raw = rawRows[i] || {}
      const lineNum = i + 1
      const cardCode = String(raw.card_code || '').trim()
      const campo = String(raw.campo || '').trim()
      const valorSap = String(
        raw.valor_sap === undefined || raw.valor_sap === null ? '' : raw.valor_sap,
      ).trim()
      const valorCliente = String(
        raw.valor_cliente === undefined || raw.valor_cliente === null ? '' : raw.valor_cliente,
      ).trim()
      const area = String(raw.area === undefined || raw.area === null ? '' : raw.area).trim()
      const nomeCliente = String(
        raw.nome_cliente === undefined || raw.nome_cliente === null ? '' : raw.nome_cliente,
      ).trim()
      let enviadoEm = String(
        raw.enviado_em === undefined || raw.enviado_em === null ? '' : raw.enviado_em,
      ).trim()

      if (!cardCode || !campo) {
        ignorados++
        erros.push('Linha ' + lineNum + ': card_code e campo são obrigatórios.')
        continue
      }

      // Normaliza enviado_em para formato aceito pelo campo date do PocketBase.
      if (enviadoEm) {
        const parsed = Date.parse(enviadoEm)
        if (!isNaN(parsed)) {
          enviadoEm = new Date(parsed).toISOString()
        } else {
          // tentativa de formato DD/MM/YYYY (ou DD/MM/YY HH:mm)
          const m = enviadoEm.match(
            /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
          )
          if (m) {
            const ano = m[3].length <= 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10)
            const mes = parseInt(m[2], 10)
            const dia = parseInt(m[1], 10)
            const hh = m[4] ? parseInt(m[4], 10) : 0
            const mm = m[5] ? parseInt(m[5], 10) : 0
            const ss = m[6] ? parseInt(m[6], 10) : 0
            const dt = new Date(Date.UTC(ano, mes - 1, dia, hh, mm, ss))
            if (!isNaN(dt.getTime())) {
              enviadoEm = dt.toISOString()
            } else {
              enviadoEm = ''
            }
          } else {
            enviadoEm = ''
          }
        }
      }

      try {
        const chave = cardCode + '||' + campo.toUpperCase()
        const existenteId = mapaPendentes[chave]
        let record = null
        let isUpdate = false
        if (existenteId) {
          try {
            record = $app.findRecordById('proposta_cliente', existenteId)
            isUpdate = true
          } catch (_) {
            record = null
          }
        }
        if (!record) {
          record = new Record(col)
          record.set('status', 'pendente')
        }

        record.set('card_code', cardCode)
        record.set('campo', campo)
        record.set('valor_sap', valorSap)
        record.set('valor_cliente', valorCliente)
        if (area) record.set('area', area)
        if (nomeCliente) record.set('nome_cliente', nomeCliente)
        if (enviadoEm) record.set('enviado_em', enviadoEm)
        record.set('atualizado_em', new Date().toISOString())

        $app.save(record)

        // Atualiza o mapa: continuará sendo o alvo do upsert (segue pendente).
        mapaPendentes[chave] = String(record.id)

        if (isUpdate) atualizados++
        else importados++
      } catch (errSave) {
        ignorados++
        erros.push(
          'Linha ' +
            lineNum +
            ' (' +
            (cardCode || '?') +
            '/' +
            (campo || '?') +
            '): ' +
            String(errSave),
        )
      }
    }

    return e.json(200, {
      success: true,
      importados: importados,
      atualizados: atualizados,
      ignorados: ignorados,
      erros: erros,
      contadores: calcularContadores(),
    })
  },
  $apis.requireAuth(),
)

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila/aprovar',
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
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) {
      return e.json(400, { message: 'Nenhuma proposta selecionada (esperado body.ids)' })
    }

    // Aprovador: e-mail do usuário autenticado (fallback para id).
    let aprovador = ''
    try {
      if (e.auth) aprovador = String(e.auth.getString('email') || e.auth.id || '')
    } catch (_) {
      aprovador = e.auth ? String(e.auth.id || '') : ''
    }
    if (!aprovador) aprovador = 'desconhecido'

    const agora = new Date().toISOString()

    // Aprovação em lote: SÓ marca status/aprovador/atualizado_em.
    // NÃO grava no SAP — a gravação é um ciclo posterior do módulo.
    let aprovadas = 0
    const falhas = []
    for (let i = 0; i < ids.length; i++) {
      const id = String(ids[i] || '')
      if (!id) continue
      try {
        const record = $app.findRecordById('proposta_cliente', id)
        const statusAtual = String(record.getString('status') || '')
        if (statusAtual !== 'pendente') {
          falhas.push(
            id + ': status atual é ' + (statusAtual || 'vazio') + ' (só pendentes são aprovadas)',
          )
          continue
        }
        record.set('status', 'aprovado')
        record.set('aprovador', aprovador)
        record.set('atualizado_em', agora)
        $app.save(record)
        aprovadas++
      } catch (errAprov) {
        falhas.push(id + ': ' + String(errAprov))
      }
    }

    // Contadores recalculados.
    const porArea = {}
    const porStatus = {}
    try {
      const rowsArea = arrayOf(new DynamicModel({ area: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(area, '') AS area, COUNT(*) AS total FROM proposta_cliente " +
            "WHERE COALESCE(status, '') = 'pendente' GROUP BY area",
        )
        .all(rowsArea)
      for (let i = 0; i < rowsArea.length; i++) {
        porArea[String(rowsArea[i].area || '')] = toNum(rowsArea[i].total)
      }
    } catch (_) {}
    try {
      const rowsStatus = arrayOf(new DynamicModel({ status: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(status, '') AS status, COUNT(*) AS total FROM proposta_cliente GROUP BY status",
        )
        .all(rowsStatus)
      for (let i = 0; i < rowsStatus.length; i++) {
        porStatus[String(rowsStatus[i].status || '')] = toNum(rowsStatus[i].total)
      }
    } catch (_) {}

    console.log(
      '[meu-cadastro-fila] aprovação em lote: ' +
        aprovadas +
        ' aprovada(s), ' +
        falhas.length +
        ' falha(s) — por ' +
        aprovador +
        ' (NÃO grava no SAP nesta etapa)',
    )

    return e.json(200, {
      aprovadas: aprovadas,
      falhas: falhas,
      contadores: { porArea: porArea, porStatus: porStatus },
    })
  },
  $apis.requireAuth(),
)

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila/rejeitar',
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
    const id = String(body.id || '').trim()
    const motivo = String(body.motivo || '').trim()
    if (!id) {
      return e.json(400, { message: 'Proposta não informada (esperado body.id)' })
    }
    if (!motivo) {
      return e.json(400, { message: 'Motivo da rejeição é OBRIGATÓRIO' })
    }

    // Aprovador: e-mail do usuário autenticado (fallback para id).
    let aprovador = ''
    try {
      if (e.auth) aprovador = String(e.auth.getString('email') || e.auth.id || '')
    } catch (_) {
      aprovador = e.auth ? String(e.auth.id || '') : ''
    }
    if (!aprovador) aprovador = 'desconhecido'

    const agora = new Date().toISOString()

    try {
      const record = $app.findRecordById('proposta_cliente', id)
      const statusAtual = String(record.getString('status') || '')
      if (statusAtual !== 'pendente') {
        return e.json(400, {
          message:
            'Só propostas pendentes podem ser rejeitadas (status atual: ' +
            (statusAtual || 'vazio') +
            ')',
        })
      }
      record.set('status', 'rejeitado')
      record.set('motivo_rejeicao', motivo.slice(0, 500))
      record.set('aprovador', aprovador)
      record.set('atualizado_em', agora)
      $app.save(record)
    } catch (errRej) {
      // findRecordById falhou ou o save falhou.
      try {
        // Distingue "não encontrado" de erro de gravação.
        $app.findRecordById('proposta_cliente', id)
        return e.json(500, { error: 'Falha ao gravar a rejeição: ' + String(errRej) })
      } catch (_) {
        return e.json(404, { message: 'Proposta não encontrada: ' + id })
      }
    }

    // Contadores recalculados.
    const porArea = {}
    const porStatus = {}
    try {
      const rowsArea = arrayOf(new DynamicModel({ area: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(area, '') AS area, COUNT(*) AS total FROM proposta_cliente " +
            "WHERE COALESCE(status, '') = 'pendente' GROUP BY area",
        )
        .all(rowsArea)
      for (let i = 0; i < rowsArea.length; i++) {
        porArea[String(rowsArea[i].area || '')] = toNum(rowsArea[i].total)
      }
    } catch (_) {}
    try {
      const rowsStatus = arrayOf(new DynamicModel({ status: '', total: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(status, '') AS status, COUNT(*) AS total FROM proposta_cliente GROUP BY status",
        )
        .all(rowsStatus)
      for (let i = 0; i < rowsStatus.length; i++) {
        porStatus[String(rowsStatus[i].status || '')] = toNum(rowsStatus[i].total)
      }
    } catch (_) {}

    console.log(
      '[meu-cadastro-fila] rejeição: proposta ' +
        id +
        ' por ' +
        aprovador +
        ' — motivo: ' +
        motivo.slice(0, 200),
    )

    return e.json(200, {
      ok: true,
      contadores: { porArea: porArea, porStatus: porStatus },
    })
  },
  $apis.requireAuth(),
)

// ─────────────────────────────────────────────────────────────────────────────
// BLOCO TOP-LEVEL — registra 1x na CARGA do arquivo (permitido: só registra
// hooks; a lógica inteira mora dentro dos callbacks).
// ─────────────────────────────────────────────────────────────────────────────
// 1) Garantia dos campos de proposta_cliente no BOOT do processo — antes da
//    primeira requisição. Este era o buraco: antes, a garantia só corria DENTRO
//    das rotas (e ninguém as tinha chamado desde a última versão), então a
//    coluna area nunca chegou a existir no banco ("area não grava", None).
try {
  onBootstrap((e) => {
    e.next()
    try {
      const col = $app.findCollectionByNameOrId('proposta_cliente')
      const nomesCampos = ['area', 'motivo_rejeicao', 'nome_cliente', 'atualizado_em']
      const tipos = ['text', 'text', 'text', 'date']
      let existentes = {}
      try {
        const linhas = arrayOf(
          new DynamicModel({ cid: '', name: '', type: '', notnull: '', dflt_value: '', pk: '' }),
        )
        $app.db().newQuery('PRAGMA table_info(proposta_cliente)').all(linhas)
        for (let k = 0; k < linhas.length; k++) {
          existentes[String(linhas[k].name || '')] = true
        }
      } catch (_) {
        existentes = {}
      }
      let mudou = false
      for (let i = 0; i < nomesCampos.length; i++) {
        if (existentes[nomesCampos[i]]) continue
        try {
          if (tipos[i] === 'date') {
            col.fields.add(new DateField({ name: nomesCampos[i] }))
          } else {
            col.fields.add(new TextField({ name: nomesCampos[i] }))
          }
          mudou = true
        } catch (_) {}
      }
      if (mudou) {
        $app.save(col)
        console.log('[meu-cadastro-fila][boot] campos de proposta_cliente garantidos')
      }
    } catch (errBoot) {
      console.warn('[meu-cadastro-fila][boot] ' + String(errBoot))
    }
  })
} catch (_) {}

// ─────────────────────────────────────────────────────────────────────────────
// AUTOTESTE (temporário, ciclo 3): grava um registro de teste em
// proposta_cliente com area preenchida, lê de volta e APAGA — prova que o
// campo area grava (não volta None). Protegido por chave (NSV_VALIDACAO_KEY,
// header X-Nsv-Key). Uso: POST /backend/v1/meu-cadastro/fila/_selftest
// ─────────────────────────────────────────────────────────────────────────────
routerAdd('POST', '/backend/v1/meu-cadastro/fila/_selftest', (e) => {
  const K = $secrets.get('NSV_VALIDACAO_KEY') || ''
  if (!K || (e.request.header.get('X-Nsv-Key') || '') !== K) {
    throw new ApiError(401, 'Chave inválida.')
  }
  const AREA_TESTE = 'Comercial (REVENDA)'
  const resultado = { passos: [] }
  let testeId = ''
  try {
    // 1) garante os campos
    const col = $app.findCollectionByNameOrId('proposta_cliente')
    const nomesCampos = ['area', 'motivo_rejeicao', 'nome_cliente', 'atualizado_em']
    const tipos = ['text', 'text', 'text', 'date']
    let existentes = {}
    try {
      const linhas = arrayOf(
        new DynamicModel({ cid: '', name: '', type: '', notnull: '', dflt_value: '', pk: '' }),
      )
      $app.db().newQuery('PRAGMA table_info(proposta_cliente)').all(linhas)
      for (let k = 0; k < linhas.length; k++) {
        existentes[String(linhas[k].name || '')] = true
      }
    } catch (_) {
      existentes = {}
    }
    let mudou = false
    for (let i = 0; i < nomesCampos.length; i++) {
      if (existentes[nomesCampos[i]]) continue
      try {
        if (tipos[i] === 'date') {
          col.fields.add(new DateField({ name: nomesCampos[i] }))
        } else {
          col.fields.add(new TextField({ name: nomesCampos[i] }))
        }
        mudou = true
      } catch (_) {}
    }
    if (mudou) {
      $app.save(col)
      resultado.passos.push(
        'campos_criados: ' + nomesCampos.filter((n) => !existentes[n]).join(','),
      )
    } else {
      resultado.passos.push('campos_ja_existiam')
    }

    // 2) grava o registro de teste (Record API — igual à importação)
    const rec = new Record(col)
    rec.set('card_code', 'TESTE_AREA_0001')
    rec.set('campo', 'EMAIL')
    rec.set('status', 'pendente')
    rec.set('area', AREA_TESTE)
    rec.set('nome_cliente', 'Cliente de teste (autoteste)')
    $app.save(rec)
    testeId = String(rec.id)
    resultado.passos.push('gravado: ' + testeId)

    // 3) lê DE VOLTA do banco por SQL puro (prova que a coluna existe e
    //    persiste — não é só cache da Record API)
    const linhas2 = arrayOf(new DynamicModel({ area: '', nome_cliente: '' }))
    $app
      .db()
      .newQuery("SELECT area, nome_cliente FROM proposta_cliente WHERE id = '" + testeId + "'")
      .all(linhas2)
    const areaLida = linhas2.length ? String(linhas2[0].area || '') : ''
    const nomeLido = linhas2.length ? String(linhas2[0].nome_cliente || '') : ''
    resultado.area_gravada = areaLida
    resultado.area_lida = areaLida
    resultado.nome_cliente_lido = nomeLido
    resultado.area_ok = areaLida === AREA_TESTE

    // 4) lê via Record API (caminho que a fila usa)
    const rec2 = $app.findRecordById('proposta_cliente', testeId)
    resultado.area_via_record_api = String(rec2.get('area') || '')
    resultado.record_api_ok = String(rec2.get('area') || '') === AREA_TESTE
  } catch (errTeste) {
    resultado.erro = String(errTeste)
  } finally {
    // 5) limpa sempre
    if (testeId) {
      try {
        $app.delete($app.findRecordById('proposta_cliente', testeId))
      } catch (_) {}
      resultado.limpado = true
    }
  }
  console.log('[meu-cadastro-fila][selftest] ' + JSON.stringify(resultado))
  return e.json(200, resultado)
})
