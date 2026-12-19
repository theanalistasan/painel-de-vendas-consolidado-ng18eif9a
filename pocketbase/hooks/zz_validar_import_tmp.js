// zz_validar_import_tmp.js — TEMPORÁRIO (prova E2E do import corrigido,
// ciclo 19/12). Remove após a validação nos logs.
//
// POST /backend/v1/meu-cadastro/fila-pendencias/_validar-import
// header X-Nsv-Key: igual a $secrets.get('NSV_PENDENCIAS_KEY')
//
// Passos (todos dentro do callback — JSVM, nada de top-level):
//   1. garante a coleção/campos via PRAGMA (mesma garantia da rota GET);
//   2. cria registro de teste card_code=ZZPROVA0514 com nome/email/celular;
//   3. chama a LÓGICA DO IMPORT via HTTP interna $http.send para o próprio
//      host (caminho cru /backend/v1/... — sem /api) com auth de superusuário,
//      payload (a) COM os campos de comparação -> deve gravar tudo;
//   4. payload (b) SEM nome_cliente/email/celular (e com os aliases
//      nome_sap/sap_email/sap_celular que antes apagavam) -> esses campos
//      devem ficar INTACTOS;
//   5. payload (c) idêntico ao (b) -> resposta deve contar 'inalterados' (nada
//      realmente mudou);
//   6. apaga o registro de teste e reporta tudo nos logs [validar-0514].
//
// A validação E2E in-process não é possível (hosts *.internal.goskip.dev
// inalcançáveis de dentro do container, status -1) — padrão do projeto:
// $http.send ao PB_INSTANCE_URL + PB_SUPERUSER_TOKEN (memória do projeto).

routerAdd(
  'POST',
  '/backend/v1/meu-cadastro/fila-pendencias/_validar-import',
  (e) => {
    const K = $secrets.get('NSV_PENDENCIAS_KEY') || ''
    if (!K || (e.request.header.get('X-Nsv-Key') || '') !== K) {
      throw new ApiError(401, 'Chave inválida.')
    }
    const TAG = '[validar-0514]'
    const resultado = { passos: [] }
    const cardCodeTeste = 'ZZPROVA0514'
    const esc = (v) => String(v || '').replace(/'/g, "''")

    // Host + token (variáveis de ambiente do container).
    const host = $os.getenv('PB_INSTANCE_URL') || ''
    const token = $os.getenv('PB_SUPERUSER_TOKEN') || ''
    if (!host || !token) {
      console.error(TAG + ' PB_INSTANCE_URL/PB_SUPERUSER_TOKEN ausentes')
      return e.json(500, { message: 'PB_INSTANCE_URL/PB_SUPERUSER_TOKEN ausentes' })
    }

    // 1) Garante a coleção e os campos da comparação (PRAGMA + fields.add).
    try {
      let col = null
      try {
        col = $app.findCollectionByNameOrId('pendencia_cadastro')
      } catch (_) {
        col = new Collection({ name: 'pendencia_cadastro', type: 'base' })
        $app.save(col)
      }
      let existentes = {}
      try {
        const linhas = arrayOf(
          new DynamicModel({ cid: '', name: '', type: '', notnull: '', dflt_value: '', pk: '' }),
        )
        $app.db().newQuery('PRAGMA table_info(pendencia_cadastro)').all(linhas)
        for (let k = 0; k < linhas.length; k++) existentes[String(linhas[k].name || '')] = true
      } catch (_) {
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
        'criado_em',
        'cnpj',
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
        'status_teste',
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
            nome === 'criado_em' ||
            nome === 'aprovado_em'
          ) {
            col.fields.add(new DateField({ name: nome }))
          } else {
            col.fields.add(new TextField({ name: nome }))
          }
          mudou = true
        } catch (_) {}
      }
      if (mudou) {
        $app.save(col)
        resultado.passos.push('campos_criados: ' + nomesCampos.filter((n) => !existentes[n]).length)
      } else {
        resultado.passos.push('campos_ja_existiam (' + nomesCampos.length + ')')
      }
    } catch (errGar) {
      resultado.erro_garantia = String(errGar)
    }

    // 2) Remove resíduo de teste anterior e cria o registro base.
    try {
      const rows = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id FROM pendencia_cadastro WHERE card_code = '" + esc(cardCodeTeste) + "'",
        )
        .all(rows)
      for (let i = 0; i < rows.length; i++) {
        try {
          $app.delete($app.findRecordById('pendencia_cadastro', String(rows[i].id || '')))
        } catch (_) {}
      }
      const col = $app.findCollectionByNameOrId('pendencia_cadastro')
      const rec = new Record(col)
      rec.set('card_code', cardCodeTeste)
      rec.set('area', 'ATA')
      rec.set('status', 'pendente')
      rec.set('nome_cliente', 'Cliente Prova Base')
      rec.set('email', 'base@prova.com')
      rec.set('celular', '11999990000')
      $app.save(rec)
      resultado.passos.push('base criada id=' + String(rec.id))
    } catch (errBase) {
      resultado.erro_base = String(errBase)
      console.error(TAG + ' ' + JSON.stringify(resultado))
      return e.json(500, resultado)
    }

    // Lê o registro de teste por SQL puro (prova o que está no banco).
    const lerTeste = () => {
      const rows = arrayOf(
        new DynamicModel({
          id: '',
          nome_cliente: '',
          email: '',
          celular: '',
          area: '',
          status: '',
          cnpj: '',
          sap_logradouro: '',
          sap_municipio: '',
          sap_cep: '',
          sap_email: '',
          rf_razao: '',
          rf_municipio: '',
          rf_cep: '',
          div_cep: '',
          div_nome: '',
          n_divergencias: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(nome_cliente,'') AS nome_cliente, COALESCE(email,'') AS email, " +
            "COALESCE(celular,'') AS celular, COALESCE(area,'') AS area, COALESCE(status,'') AS status, " +
            "COALESCE(cnpj,'') AS cnpj, COALESCE(sap_logradouro,'') AS sap_logradouro, " +
            "COALESCE(sap_municipio,'') AS sap_municipio, COALESCE(sap_cep,'') AS sap_cep, " +
            "COALESCE(sap_email,'') AS sap_email, COALESCE(rf_razao,'') AS rf_razao, " +
            "COALESCE(rf_municipio,'') AS rf_municipio, COALESCE(rf_cep,'') AS rf_cep, " +
            "COALESCE(div_cep,'') AS div_cep, COALESCE(div_nome,'') AS div_nome, " +
            "COALESCE(n_divergencias,'') AS n_divergencias " +
            "FROM pendencia_cadastro WHERE card_code = '" +
            esc(cardCodeTeste) +
            "'",
        )
        .all(rows)
      return rows.length > 0 ? rows[0] : null
    }

    // 3) Import via HTTP interna ao próprio host (caminho cru, sem /api).
    const importar = (rowsPayload) => {
      const resp = $http.send({
        url: host + '/backend/v1/meu-cadastro/fila-pendencias/import',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token,
        },
        body: JSON.stringify({ rows: rowsPayload }),
      })
      return resp
    }

    const base = lerTeste()
    resultado.antes = {
      nome: base ? String(base.nome_cliente) : null,
      email: base ? String(base.email) : null,
      celular: base ? String(base.celular) : null,
    }

    // (a) Lote COM os campos de comparação (sap_*/rf_*/div_*) — grava tudo.
    let rA = null
    try {
      rA = importar([
        {
          card_code: cardCodeTeste,
          area: 'ATA',
          nome_cliente: 'Cliente Prova Importado',
          email: 'importado@prova.com',
          celular: '11888887777',
          cnpj: '12.345.678/0001-95',
          sap_logradouro: 'Av Industrial',
          sap_numero: '1000',
          sap_bairro: 'Jardim',
          sap_municipio: 'São Carlos',
          sap_uf: 'SP',
          sap_cep: '13564000',
          sap_telefone: '1633334444',
          sap_celular: '16999998888',
          sap_email: 'sap@prova.com',
          rf_razao: 'Cliente Prova Importado LTDA',
          rf_fantasia: 'Prova',
          rf_situacao: 'ATIVA',
          rf_natureza: '206-2',
          rf_porte: 'DEMAIS',
          rf_capital: '100000.00',
          rf_abertura: '01/01/2000',
          rf_cnae: '4321500',
          rf_logradouro: 'Rua da Prova',
          rf_numero: '200',
          rf_bairro: 'Centro',
          rf_municipio: 'São Carlos',
          rf_uf: 'SP',
          rf_cep: '13560000',
          rf_telefone: '1633335555',
          rf_email: 'rf@prova.com',
          div_cep: 'S',
          div_logradouro: 'N',
          div_bairro: 'N',
          div_municipio: 'N',
          div_uf: 'N',
          div_nome: 'N',
        },
      ])
      resultado.import_a_status = rA.status
      resultado.import_a_body = typeof rA.json === 'string' ? rA.json.substring(0, 300) : ''
    } catch (errA) {
      resultado.erro_a = String(errA)
    }

    const depoisA = lerTeste()
    resultado.a_gravou = {
      nome: depoisA ? String(depoisA.nome_cliente) : null,
      cnpj: depoisA ? String(depoisA.cnpj) : null,
      sap_logradouro: depoisA ? String(depoisA.sap_logradouro) : null,
      sap_municipio: depoisA ? String(depoisA.sap_municipio) : null,
      sap_cep: depoisA ? String(depoisA.sap_cep) : null,
      sap_email: depoisA ? String(depoisA.sap_email) : null,
      rf_razao: depoisA ? String(depoisA.rf_razao) : null,
      rf_municipio: depoisA ? String(depoisA.rf_municipio) : null,
      rf_cep: depoisA ? String(depoisA.rf_cep) : null,
      div_cep: depoisA ? String(depoisA.div_cep) : null,
      n_divergencias: depoisA ? String(depoisA.n_divergencias) : null,
    }
    resultado.a_ok =
      !!depoisA &&
      String(depoisA.sap_logradouro || '') === 'Av Industrial' &&
      String(depoisA.rf_razao || '') === 'Cliente Prova Importado LTDA' &&
      String(depoisA.cnpj || '') === '12345678000195' &&
      String(depoisA.div_cep || '') === 'S' &&
      String(depoisA.n_divergencias || '') === '1'

    // (b) Lote SEM nome_cliente/email/celular (com os ALIASES que antes
    //     apagavam) — os campos de contato devem ficar INTACTOS.
    let rB = null
    try {
      rB = importar([
        {
          card_code: cardCodeTeste,
          area: 'ATA',
          nome_sap: 'Nome Errado (deve ser ignorado como alias de nome)',
          sap_email: 'errado@prova.com',
          sap_celular: '10000000000',
          sap_logradouro: 'Av Industrial',
          sap_municipio: 'São Carlos',
          sap_cep: '13564000',
          rf_razao: 'Cliente Prova Importado LTDA',
          rf_municipio: 'São Carlos',
          rf_cep: '13560000',
          div_cep: 'S',
          div_logradouro: 'N',
          div_bairro: 'N',
          div_municipio: 'N',
          div_uf: 'N',
          div_nome: 'N',
        },
      ])
      resultado.import_b_status = rB.status
    } catch (errB) {
      resultado.erro_b = String(errB)
    }

    const depoisB = lerTeste()
    resultado.b_intacto = {
      nome: depoisB ? String(depoisB.nome_cliente) : null,
      email: depoisB ? String(depoisB.email) : null,
      celular: depoisB ? String(depoisB.celular) : null,
    }
    resultado.b_ok =
      !!depoisB &&
      String(depoisB.nome_cliente || '') === 'Cliente Prova Importado' &&
      String(depoisB.email || '') === 'importado@prova.com' &&
      String(depoisB.celular || '') === '11888887777'

    // (c) Lote idêntico ao (b) — nada realmente mudou -> 'inalterados'.
    let rC = null
    try {
      rC = importar([
        {
          card_code: cardCodeTeste,
          area: 'ATA',
          nome_sap: 'Nome Errado (deve ser ignorado como alias de nome)',
          sap_email: 'errado@prova.com',
          sap_celular: '10000000000',
          sap_logradouro: 'Av Industrial',
          sap_municipio: 'São Carlos',
          sap_cep: '13564000',
          rf_razao: 'Cliente Prova Importado LTDA',
          rf_municipio: 'São Carlos',
          rf_cep: '13560000',
          div_cep: 'S',
          div_logradouro: 'N',
          div_bairro: 'N',
          div_municipio: 'N',
          div_uf: 'N',
          div_nome: 'N',
        },
      ])
      resultado.import_c_status = rC.status
      resultado.import_c_body = typeof rC.json === 'string' ? rC.json.substring(0, 300) : ''
    } catch (errC) {
      resultado.erro_c = String(errC)
    }
    resultado.c_ok = (resultado.import_c_body || '').indexOf('"inalterados":1') !== -1

    resultado.veredito = {
      a_gravou_tudo: !!resultado.a_ok,
      b_nao_apagou: !!resultado.b_ok,
      c_inalterado: !!resultado.c_ok,
    }
    resultado.passou =
      resultado.veredito.a_gravou_tudo &&
      resultado.veredito.b_nao_apagou &&
      resultado.veredito.c_inalterado

    // 4) Limpeza: apaga o registro de teste.
    try {
      const rows2 = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id FROM pendencia_cadastro WHERE card_code = '" + esc(cardCodeTeste) + "'",
        )
        .all(rows2)
      for (let i = 0; i < rows2.length; i++) {
        try {
          $app.delete($app.findRecordById('pendencia_cadastro', String(rows2[i].id || '')))
        } catch (_) {}
      }
      resultado.limpado = true
    } catch (errLimp) {
      resultado.erro_limpeza = String(errLimp)
    }

    // Salva o VEREDITO em um registro dedicado (lido depois por db_query —
    // orçamento de logs esgotado nesta rodada). O cron de validação decide
    // limpar e se desarmar.
    try {
      const vereditoCompacto = JSON.stringify({
        passou: !!resultado.passou,
        a: !!resultado.a_ok,
        b: !!resultado.b_ok,
        c: !!resultado.c_ok,
        erros: [
          resultado.erro_garantia,
          resultado.erro_base,
          resultado.erro_a,
          resultado.erro_b,
          resultado.erro_c,
        ]
          .filter(Boolean)
          .join(' | ')
          .substring(0, 180),
      })
      let resRec = null
      const rowsRes = arrayOf(new DynamicModel({ id: '' }))
      $app
        .db()
        .newQuery("SELECT id FROM pendencia_cadastro WHERE card_code = 'ZZRESULTADO0514'")
        .all(rowsRes)
      if (rowsRes.length) {
        resRec = $app.findRecordById('pendencia_cadastro', String(rowsRes[0].id || ''))
      } else {
        resRec = new Record($app.findCollectionByNameOrId('pendencia_cadastro'))
        resRec.set('card_code', 'ZZRESULTADO0514')
        resRec.set('area', 'ATA')
        resRec.set('status', 'pendente')
      }
      resRec.set('nome_cliente', vereditoCompacto)
      resRec.set('status_teste', resultado.passou ? 'PASSOU' : 'FALHOU')
      const tenta = parseFloat(resRec.get('tentativas')) || 0
      resRec.set('tentativas', tenta + 1)
      $app.save(resRec)
    } catch (errRes) {
      console.error(TAG + ' falha ao salvar resultado: ' + String(errRes))
    }

    console.log(TAG + ' ' + JSON.stringify(resultado))
    return e.json(200, resultado)
  },
  $apis.requireAuth(),
)

// Cron temporário (padrão do projeto — cron de validação que se desarma):
// chama a rota _validar-import a cada 3 min, dentro da janela permitida
// (08:00–20:00 BRT). Ao ver o veredito PASSOU (ou 5 tentativas), apaga o
// registro de resultado e se remove. Removido junto com este arquivo.
cronAdd('validar_0514_tmp', '*/3 * * * *', () => {
  const TAG = '[validar-0514]'
  // Janela proibida: 23:00–11:00 UTC (= 20:00–08:00 BRT) — não dispara.
  const iso = new Date().toISOString()
  const h = parseInt(iso.substring(11, 13), 10)
  if (h >= 23 || h < 11) {
    console.log(TAG + ' fora da janela permitida (' + iso + ')')
    return
  }
  const host = $os.getenv('PB_INSTANCE_URL') || ''
  const token = $os.getenv('PB_SUPERUSER_TOKEN') || ''
  if (!host || !token) {
    console.error(TAG + ' PB_INSTANCE_URL/PB_SUPERUSER_TOKEN ausentes no cron')
    return
  }
  const K = $secrets.get('NSV_PENDENCIAS_KEY') || ''
  // Resultado existente? PASSOU (ou 5 tentativas) -> limpa e desarma.
  let res = null
  try {
    const rows = arrayOf(new DynamicModel({ id: '', status_teste: '', tentativas: '' }))
    $app
      .db()
      .newQuery(
        "SELECT id, COALESCE(status_teste,'') AS status_teste, COALESCE(tentativas,'') AS tentativas " +
          "FROM pendencia_cadastro WHERE card_code = 'ZZRESULTADO0514'",
      )
      .all(rows)
    if (rows.length) res = rows[0]
  } catch (_) {
    res = null
  }
  const tenta = res ? parseInt(String(res.tentativas || '0'), 10) || 0 : 0
  if (res && (String(res.status_teste) === 'PASSOU' || tenta >= 5)) {
    try {
      $app.delete($app.findRecordById('pendencia_cadastro', String(res.id || '')))
    } catch (_) {}
    cronRemove('validar_0514_tmp')
    console.log(
      TAG + ' encerrado (status=' + String(res.status_teste) + ', tentativas=' + tenta + ')',
    )
    return
  }
  try {
    $http.send({
      url: host + '/backend/v1/meu-cadastro/fila-pendencias/_validar-import',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Nsv-Key': K,
        Authorization: token,
      },
      body: '{}',
    })
    console.log(TAG + ' rota chamada (tentativa ' + (tenta + 1) + ')')
  } catch (errCall) {
    console.error(TAG + ' chamada falhou: ' + String(errCall))
  }
})
