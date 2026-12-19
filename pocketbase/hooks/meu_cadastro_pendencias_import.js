// meu_cadastro_pendencias_import.js — carga de lotes do SAP na
// pendencia_cadastro (Fila de Pendências, Meu Cadastro Roland).
//
//   POST /backend/v1/meu-cadastro/fila-pendencias/import
//   body: {"rows":[{...}], "dryRun":false}
//   resp: {"inseridos":N,"atualizados":N,"ignorados":N,"porArea":{...},"erros":[...]}
//
// CAMPOS ACEITOS por linha (qualquer OUTRO campo é IGNORADO — nunca zera o
// registro):
//   - card_code (obrigatório)
//   - area (obrigatória: ATA | REVENDA | FINANCEIRO)
//   - dados do cliente: nome_cliente | nome_sap, email | sap_email,
//     celular | sap_celular, cnpj
//   - lado SAP: sap_logradouro, sap_numero, sap_bairro, sap_municipio,
//     sap_uf, sap_cep, sap_telefone, sap_celular, sap_email
//   - lado Receita/Correios: rf_razao, rf_fantasia, rf_situacao,
//     rf_natureza, rf_porte, rf_capital, rf_abertura, rf_cnae,
//     rf_logradouro, rf_numero, rf_bairro, rf_municipio, rf_uf, rf_cep,
//     rf_telefone, rf_email
//   - lado Correios: div_cep, div_logradouro, div_bairro, div_municipio,
//     div_uf, div_nome (flags de divergência)
//
// REGRA CRÍTICA (bug corrigido 19/12): um campo SÓ é gravado quando VEM no
// payload E não é vazio (a menos que seja um novo registro). Antes, mandar
// nome_sap/sap_email/sap_celular respondia "atualizados" e APAGAVA nome, e-mail
// e celular do registro — nunca mais: campos ausentes/vazios não são tocados.
// n_divergencias é RECALCULADO do total de div_*='S' e NUNCA vem do payload.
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

    // ---------- whitelist de campos graváveis ----------
    // Um campo só entra no upsert quando vem no payload com valor não vazio;
    // campos fora da lista são descartados (nunca zeram o registro).
    const CAMPOS_TEXTO = [
      'nome_cliente',
      'email',
      'celular',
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
    ]
    // Aliases aceitos no payload (o lote pode vir com os nomes "sap_*" para os
    // dados de contato — mapeiam para os campos canônicos do cadastro).
    const ALIASES = {
      nome_sap: 'nome_cliente',
      sap_email: 'email',
      sap_celular: 'celular',
    }
    // Recalcula n_divergencias do total de flags div_* = 'S' (1/'S'/'true').
    const flagS = (v) => {
      const s = String(v || '')
        .trim()
        .toUpperCase()
      return s === 'S' || s === '1' || s === 'TRUE' || s === 'SIM'
    }

    // Normaliza UMA linha para o mapa campo -> valor (somente não vazios).
    const linhaParaMapa = (item) => {
      const vals = {}
      // card_code/area/cnpj são tratados à parte (obrigatórios/derivados).
      for (let k = 0; k < CAMPOS_TEXTO.length; k++) {
        const campo = CAMPOS_TEXTO[k]
        let v = ''
        if (Object.prototype.hasOwnProperty.call(item, campo)) {
          v = item[campo]
        } else if (ALIASES[campo] && Object.prototype.hasOwnProperty.call(item, ALIASES[campo])) {
          v = item[ALIASES[campo]]
        }
        if (v === undefined || v === null) continue
        const s = String(v).trim()
        if (!s) continue // vazio NUNCA sobrescreve
        // div_*: normaliza para 'S'/'N' a partir de qualquer forma aceita.
        if (campo.indexOf('div_') === 0) {
          vals[campo] = flagS(s) ? 'S' : 'N'
        } else {
          vals[campo] = s
        }
      }
      return vals
    }

    // Total de divergências (conta flags div_* = 'S' — flags vazias contam como N).
    const calcularDivergencias = (vals) => {
      let n = 0
      const flags = [
        'div_cep',
        'div_logradouro',
        'div_bairro',
        'div_municipio',
        'div_uf',
        'div_nome',
      ]
      for (let k = 0; k < flags.length; k++) {
        if (flagS(vals[flags[k]])) n++
      }
      return n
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
    let inalterados = 0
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

      const vals = linhaParaMapa(item)
      if (Object.prototype.hasOwnProperty.call(item, 'cnpj')) {
        const c = cnpjDe(item.cnpj)
        if (c) vals.cnpj = c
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
          // Pendente existente: atualiza SOMENTE o que veio preenchido —
          // campo ausente/vazio NUNCA sobrescreve (bug dos campos apagados).
          const chaves = Object.keys(vals)
          let mudou = false
          for (let k = 0; k < chaves.length; k++) {
            const atual = String(record.get(chaves[k]) || '')
            if (atual !== vals[chaves[k]]) {
              record.set(chaves[k], vals[chaves[k]])
              mudou = true
            }
          }
          if (rankArea(area) > rankArea(existente.area)) {
            record.set('area', area)
            mudou = true
          }
          // n_divergencias: recalculado do ESTADO EFETIVO (flags já gravadas
          // no registro + as que vieram no lote) — um reenvio que omita uma
          // flag não rebaixa a contagem dela.
          const flags = [
            'div_cep',
            'div_logradouro',
            'div_bairro',
            'div_municipio',
            'div_uf',
            'div_nome',
          ]
          const efetivo = {}
          for (let k = 0; k < flags.length; k++) {
            efetivo[flags[k]] =
              vals[flags[k]] !== undefined ? vals[flags[k]] : String(record.get(flags[k]) || '')
          }
          const nDiv = calcularDivergencias(efetivo)
          if (toNum(record.get('n_divergencias')) !== nDiv) {
            record.set('n_divergencias', nDiv)
            mudou = true
          }
          if (String(record.get('status') || '') !== 'pendente') {
            record.set('status', 'pendente')
            mudou = true
          }
          if (toNum(record.get('tentativas')) !== 0) {
            record.set('tentativas', 0)
            mudou = true
          }
          if (String(record.get('canal') || '') !== '') {
            record.set('canal', '')
            mudou = true
          }
          if (String(record.get('ultima_solicitacao') || '') !== '') {
            record.set('ultima_solicitacao', null)
            mudou = true
          }
          // "atualizados" SÓ quando algo realmente mudou (critério c).
          if (mudou) {
            $app.save(record)
            atualizados++
          } else {
            inalterados++
          }
        } else {
          record = new Record(col)
          record.set('card_code', cardCode)
          record.set('area', area)
          record.set('status', 'pendente')
          record.set('tentativas', 0)
          record.set('canal', '')
          record.set('ultima_solicitacao', null)
          const chaves = Object.keys(vals)
          for (let k = 0; k < chaves.length; k++) {
            record.set(chaves[k], vals[chaves[k]])
          }
          record.set('n_divergencias', calcularDivergencias(vals))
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
        ' inalterados=' +
        inalterados +
        ' erros=' +
        erros.length,
    )

    return e.json(200, {
      inseridos: inseridos,
      atualizados: atualizados,
      ignorados: ignorados,
      inalterados: inalterados,
      porArea: porArea,
      erros: erros,
      dryRun: dryRun,
    })
  },
  $apis.requireAuth(),
)
