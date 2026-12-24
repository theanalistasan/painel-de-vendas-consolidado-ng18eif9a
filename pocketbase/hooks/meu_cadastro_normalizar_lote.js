// meu_cadastro_normalizar_lote.js — Normalizar EM LOTE a partir da Visão geral
// (Meu Cadastro Roland), etapas 7 e 11 do bloco "Pendentes - Clientes Ativos".
//
//   POST /backend/v1/meu-cadastro/visao-geral/normalizar-lote
//   body: {"etapa": 7 | 11}
//   resp: {"total":N,"normalizados":N,"sem_dados":N,"falhas":N,"erros":[...]}
//
// REUSA o processo de normalização JÁ EXISTENTE do projeto (o mesmo do GET
// /meu-cadastro/fila-pendencias, hook meu_cadastro_pendencias.js): preencher
// rf_logradouro/rf_bairro/rf_municipio/rf_uf VAZIOS consultando o CEP do
// registro (rf_cep; sem ele, sap_cep) nas APIs públicas ViaCEP -> BrasilAPI,
// padronizando em Nome Próprio. Só API pública de CEP; se NÃO resolver, fica
// vazio como estava — NUNCA inventar dado. Não toca em SAP, em status, em
// n_divergencias nem em qualquer outro campo.
//
// FILTRO DA ETAPA (mesma base da Visão geral — pedido 24/12/2026, Ativo +
// Cliente por tipos_cliente ligando codigo_pn = card_code, CNPJ de 14 dígitos,
// sem fornecedor F e sem a PF C00140):
//   etapa 7  -> n_divergencias >= 1  ("Sinalizar não normalizáveis / divergentes")
//   etapa 11 -> n_divergencias = 0   ("Outros")
//
// IMPORTANTE: ação que altera muitos registros — roda SOMENTE sob clique do
// usuário (a rota é chamada apenas pelo botão "Normalizar" da Visão geral;
// nada de cron/automático).
//
// IMPORTANTE (JSVM): toda a lógica vive DENTRO do corpo do callback (pool de
// VM isolado — nada de helpers top-level cruzando arquivos). DynamicModel:
// campos numéricos inicializados como '' e convertidos em JS (padrão do
// projeto — 0/0.0 no shape vira int64 no Go e quebra com decimais).

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/visao-geral/normalizar-lote',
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
    const etapa = parseInt(String(body.etapa || ''), 10)
    if (etapa !== 7 && etapa !== 11) {
      return e.json(400, { message: 'etapa deve ser 7 ou 11 (esperado body.etapa)' })
    }

    // Mesma base da Visão geral (meu_cadastro_visao_geral.js).
    const filtroCnpj =
      "LENGTH(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'-',''),'/',''),' ','')) = 14"
    const PF_CARD_CODES = ['C00140']
    const filtroNaoFornecedor = "UPPER(SUBSTR(TRIM(COALESCE(card_code,'')),1,1)) <> 'F'"
    let listaPfSql = ''
    for (let i = 0; i < PF_CARD_CODES.length; i++) {
      if (i > 0) listaPfSql += ','
      listaPfSql += "'" + String(PF_CARD_CODES[i]).replace(/'/g, "''").toUpperCase() + "'"
    }
    const filtroNaoPf = "UPPER(TRIM(COALESCE(card_code,''))) NOT IN (" + listaPfSql + ')'
    const filtroSapAtivoCliente =
      "UPPER(TRIM(COALESCE(card_code,''))) IN (SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente " +
      "WHERE UPPER(TRIM(COALESCE(status_cadastro,''))) = 'ATIVO' AND UPPER(TRIM(COALESCE(tipo_pn,''))) = 'CLIENTE')"
    const filtroBase =
      filtroCnpj +
      ' AND ' +
      filtroNaoFornecedor +
      ' AND ' +
      filtroNaoPf +
      ' AND ' +
      filtroSapAtivoCliente

    const filtroEtapa =
      etapa === 7
        ? "CAST(COALESCE(NULLIF(TRIM(n_divergencias), ''), '0') AS INTEGER) >= 1"
        : "CAST(COALESCE(NULLIF(TRIM(n_divergencias), ''), '0') AS INTEGER) = 0"

    // Consulta os registros da etapa com os campos que a normalização usa.
    let rows = []
    try {
      rows = arrayOf(
        new DynamicModel({
          id: '',
          rf_logradouro: '',
          rf_bairro: '',
          rf_municipio: '',
          rf_uf: '',
          rf_cep: '',
          sap_cep: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(rf_logradouro,'') AS rf_logradouro, COALESCE(rf_bairro,'') AS rf_bairro, " +
            "COALESCE(rf_municipio,'') AS rf_municipio, COALESCE(rf_uf,'') AS rf_uf, " +
            "COALESCE(rf_cep,'') AS rf_cep, COALESCE(sap_cep,'') AS sap_cep " +
            'FROM pendencia_cadastro WHERE ' +
            filtroBase +
            ' AND ' +
            filtroEtapa,
        )
        .all(rows)
    } catch (errSel) {
      console.warn('[normalizar-lote] select etapa ' + etapa + ': ' + String(errSel))
      return e.json(500, { message: 'Falha ao consultar a fila: ' + String(errSel) })
    }

    // Normalização por CEP — MESMO processo do GET /fila-pendencias
    // (ViaCEP -> BrasilAPI; capitalização em Nome Próprio).
    const cepLimpo = (v) => {
      const d = String(v || '').replace(/\D/g, '')
      return d.length === 8 ? d : ''
    }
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

    let normalizados = 0
    let semDados = 0
    let falhas = 0
    const erros = []

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      if (
        String(row.rf_logradouro || '').trim() &&
        String(row.rf_bairro || '').trim() &&
        String(row.rf_municipio || '').trim() &&
        String(row.rf_uf || '').trim()
      ) {
        semDados++ // endereço da Receita já completo — nada a normalizar
        continue
      }
      const cep = cepLimpo(row.rf_cep) || cepLimpo(row.sap_cep)
      if (!cep) {
        semDados++ // sem CEP não há como resolver: fica vazio como está
        continue
      }
      const end = buscarCep(cep)
      if (!end || (!end.logradouro && !end.bairro && !end.municipio && !end.uf)) {
        semDados++ // API não resolveu: NUNCA inventar dado
        continue
      }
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
          normalizados++
        } else {
          semDados++
        }
      } catch (errRec) {
        falhas++
        erros.push(String(row.id || '') + ': ' + String(errRec))
        if (erros.length > 50) erros.push('...')
      }
    }

    // Log exigido pelo projeto: total processado por etapa.
    console.log(
      '[normalizar-lote] etapa=' +
        etapa +
        ' total=' +
        rows.length +
        ' ok=' +
        normalizados +
        ' falha=' +
        falhas +
        ' semDados=' +
        semDados,
    )

    return e.json(200, {
      etapa: etapa,
      total: rows.length,
      normalizados: normalizados,
      sem_dados: semDados,
      falhas: falhas,
      erros: erros,
    })
  },
  $apis.requireAuth(),
)
