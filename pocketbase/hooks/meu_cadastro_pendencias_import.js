// meu_cadastro_pendencias_import.js — carga de lotes do SAP na
// pendencia_cadastro (Fila de Pendências, Meu Cadastro Roland).
//
//   POST /backend/v1/meu-cadastro/fila-pendencias/import
//   body: {"rows":[{"card_code","nome_cliente","area","email","celular","cnpj"}], "dryRun":false}
//   resp: {"inseridos":N,"atualizados":N,"ignorados":N,"porArea":{...},"erros":[...]}
//
// Regras (verbatim Silvio):
//   - grava status="pendente", tentativas=0, canal vazio, ultima_solicitacao nula;
//   - upsert por card_code: se já existe com status solicitado/atualizado,
//     NÃO sobrescreve (conta em ignorados); se existe como pendente, ATUALIZA
//     os dados (conta em atualizados) sem rebaixar a área (ATA > REVENDA >
//     FINANCEIRO);
//   - area aceita ATA, REVENDA ou FINANCEIRO;
//   - lotes de até 500 linhas; dryRun valida e conta sem gravar;
//   - NÃO usa a lógica do /disparar (aquela força status solicitado e
//     tentativas=1 — não serve para carga).
//
// IMPORTANTE (JSVM): toda a lógica vive DENTRO do corpo do callback (pool de
// VM isolado — nada de helpers top-level cruzando arquivos). DynamicModel:
// campos numéricos inicializados como '' e convertidos em JS (padrão do
// projeto — 0/0.0 no shape vira int64 no Go e quebra com decimais).

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/import',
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

    const dryRun = body.dryRun === true || String(body.dryRun || '') === 'true'
    const rows = Array.isArray(body.rows) ? body.rows : []

    if (rows.length === 0) {
      return e.json(400, { message: 'Nenhuma linha enviada (esperado body.rows)' })
    }
    if (rows.length > 500) {
      return e.json(400, {
        message: 'Lote de ' + rows.length + ' linhas excede o máximo de 500 por requisição',
      })
    }

    // Área válida: ATA, REVENDA ou FINANCEIRO (normalizada).
    const areaValida = (v) => {
      const a = String(v || '')
        .trim()
        .toUpperCase()
      if (a === 'ATA' || a === 'REVENDA' || a === 'FINANCEIRO') return a
      return ''
    }
    // Precedência ATA > REVENDA > FINANCEIRO (nunca rebaixa a área no upsert).
    const rankArea = (a) => (a === 'ATA' ? 3 : a === 'REVENDA' ? 2 : a === 'FINANCEIRO' ? 1 : 0)
    const esc = (v) => String(v || '').replace(/'/g, "''")
    // CNPJ (BPFiscalTaxIDCollection[].TaxId0 do SAP): grava só os DÍGITOS —
    // a exibição formata. Aceita vir formatado ("00.000.000/0001-00") ou cru.
    const soDigitos = (v) => String(v || '').replace(/\D/g, '')
    const cnpjDe = (v) => soDigitos(v).slice(0, 14)

    let col = null
    try {
      col = $app.findCollectionByNameOrId('pendencia_cadastro')
    } catch (errCol) {
      return e.json(500, { message: 'Coleção pendencia_cadastro indisponível: ' + String(errCol) })
    }

    // Índice card_code -> id dos registros existentes (um SELECT só).
    const mapa = {}
    try {
      const rowsIdx = arrayOf(new DynamicModel({ id: '', card_code: '', status: '', area: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(card_code,'') AS card_code, COALESCE(status,'') AS status, COALESCE(area,'') AS area FROM pendencia_cadastro",
        )
        .all(rowsIdx)
      for (let i = 0; i < rowsIdx.length; i++) {
        mapa[String(rowsIdx[i].card_code || '').trim()] = {
          id: String(rowsIdx[i].id || ''),
          status: String(rowsIdx[i].status || ''),
          area: String(rowsIdx[i].area || ''),
        }
      }
    } catch (errIdx) {
      return e.json(500, { message: 'Falha ao indexar pendencia_cadastro: ' + String(errIdx) })
    }

    const agora = new Date().toISOString()
    let inseridos = 0
    let atualizados = 0
    let ignorados = 0
    const porArea = { ATA: 0, REVENDA: 0, FINANCEIRO: 0 }
    const erros = []

    for (let i = 0; i < rows.length; i++) {
      const item = rows[i] || {}
      const cardCode = String(item.card_code || '').trim()
      if (!cardCode) {
        erros.push('Linha ' + (i + 1) + ': card_code vazio')
        continue
      }
      const area = areaValida(item.area)
      if (!area) {
        erros.push(cardCode + ': area inválida (aceita ATA, REVENDA ou FINANCEIRO)')
        continue
      }

      const existente = mapa[cardCode]
      if (existente && (existente.status === 'solicitado' || existente.status === 'atualizado')) {
        // Regra Silvio: NÃO sobrescreve — conta em ignorados.
        ignorados++
        continue
      }

      if (dryRun) {
        if (existente) atualizados++
        else inseridos++
        porArea[area]++
        continue
      }

      try {
        let record = null
        if (existente) {
          try {
            record = $app.findRecordById('pendencia_cadastro', existente.id)
          } catch (_) {
            record = null
          }
        }
        if (record) {
          // Pendente existente: atualiza dados, sem rebaixar a área.
          record.set('nome_cliente', String(item.nome_cliente || '').trim())
          record.set('email', String(item.email || '').trim())
          record.set('celular', String(item.celular || '').trim())
          record.set('cnpj', cnpjDe(item.cnpj))
          if (rankArea(area) > rankArea(existente.area)) record.set('area', area)
          record.set('status', 'pendente')
          record.set('tentativas', 0)
          record.set('canal', '')
          record.set('ultima_solicitacao', null)
          $app.save(record)
          atualizados++
        } else {
          record = new Record(col)
          record.set('card_code', cardCode)
          record.set('nome_cliente', String(item.nome_cliente || '').trim())
          record.set('cnpj', cnpjDe(item.cnpj))
          record.set('area', area)
          record.set('email', String(item.email || '').trim())
          record.set('celular', String(item.celular || '').trim())
          record.set('status', 'pendente')
          record.set('tentativas', 0)
          record.set('canal', '')
          record.set('ultima_solicitacao', null)
          $app.save(record)
          mapa[cardCode] = { id: String(record.id), status: 'pendente', area: area }
          inseridos++
        }
        porArea[area]++
      } catch (errItem) {
        erros.push(cardCode + ': ' + String(errItem))
      }
    }

    console.log(
      '[meu-cadastro-pendencias-import] lote ' +
        rows.length +
        ' linhas (dryRun=' +
        String(dryRun) +
        '): inseridos=' +
        inseridos +
        ' atualizados=' +
        atualizados +
        ' ignorados=' +
        ignorados +
        ' erros=' +
        erros.length,
    )

    return e.json(200, {
      inseridos: inseridos,
      atualizados: atualizados,
      ignorados: ignorados,
      porArea: porArea,
      erros: erros,
      dryRun: dryRun,
    })
  },
  $apis.requireAuth(),
)
