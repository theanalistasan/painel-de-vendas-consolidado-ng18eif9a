// meu_cadastro_visao_geral.js — Meu Cadastro Roland, Visão geral.
//
// ROTA (autenticada):
//   GET /backend/v1/meu-cadastro/visao-geral/indicadores
//
// Calcula NO SERVIDOR os 5 cartões e as 11 etapas da Visão geral a partir das
// coleções reais:
//   - pendencia_cadastro (fila de pendências — a mesma base do GET
//     /meu-cadastro/fila-pendencias, com o MESMO filtro de CNPJ de 14 dígitos)
//   - tipos_cliente (base SAP: Cliente / Cliente potencial e situação)
//
// POR QUE NO HOOK: a coleção pendencia_cadastro responde 403 no REST para o
// usuário do painel (só o hook lê) — o frontend não consegue contar pela API.
//
// NENHUMA migration: só leitura (SELECT) das duas coleções.
//
// IMPORTANTE (JSVM): callbacks de rota rodam em pool de VM isolado — toda a
// lógica vive DENTRO do corpo do callback (nada de helpers top-level).
// DynamicModel: shape explícito, campos numéricos inicializados como '' e
// convertidos em JS (toNum) — nunca 0/0.0 no shape (int64 no Go).
//
// Semântica de cada indicador (documentada no próprio retorno, em `detalhe`):
//   - Clientes ativos ........ tipos_cliente com status_cadastro Ativo:
//                               tipo_pn 'Cliente' + 'Cliente potencial'
//   - CNPJ irregular ativo .... rf_situacao em BAIXADA / INAPTA / SUSPENSA
//   - Endereço conferido por CEP  div_cep = 'N' (CEP SAP confere com a Receita)
//   - Telefone com DDD ........ sap_telefone com 10 ou 11 dígitos
//   - Celular com DDD ......... campo celular com 10 ou 11 dígitos
// Etapas: cada uma tem um valor medido e um número de pendências; status =
// 'Concluída' quando não há pendência (0) e 'Pendente' quando há.

routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/visao-geral/indicadores',
  (e) => {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    // Milhar com ponto (pt-BR): 10259 -> "10.259".
    const fmt = (n) => {
      const s = String(Math.round(toNum(n)))
      let out = ''
      let c = 0
      for (let i = s.length - 1; i >= 0; i--) {
        if (c > 0 && c % 3 === 0) out = '.' + out
        out = s.charAt(i) + out
        c++
      }
      return out
    }

    // Mesmo filtro de CNPJ da fila (registros sem CNPJ de 14 dígitos ficam
    // fora de TODOS os contadores — regra do GET /fila-pendencias).
    const filtroCnpj =
      "LENGTH(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'-',''),'/',''),' ','')) = 14"

    // Dígitos de um telefone (SQL): tira (), -, espaço e ponto.
    const dig = (col) =>
      'LENGTH(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(' +
      col +
      ",''),'(',''),')',''),'-',''),' ',''),'.',''))"

    let total = 0
    let aata = 0
    let revenda = 0
    let financeiro = 0
    let irregular = 0
    let semRetorno = 0
    let semEmailCelular = 0
    let divNome = 0
    let divCepS = 0
    let divCepN = 0
    let comDivergencia = 0
    let semDivergencia = 0
    let emailOk = 0
    let telDdd = 0
    let celDdd = 0
    let semContatoAlgum = 0

    try {
      const rows = arrayOf(
        new DynamicModel({
          total: '',
          aata: '',
          revenda: '',
          financeiro: '',
          irregular: '',
          sem_retorno: '',
          sem_email_celular: '',
          div_nome: '',
          div_cep_s: '',
          div_cep_n: '',
          com_div: '',
          sem_div: '',
          email_ok: '',
          tel_ddd: '',
          cel_ddd: '',
          sem_contato: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS total, ' +
            "SUM(CASE WHEN COALESCE(area,'') = 'ATA' THEN 1 ELSE 0 END) AS aata, " +
            "SUM(CASE WHEN COALESCE(area,'') = 'REVENDA' THEN 1 ELSE 0 END) AS revenda, " +
            "SUM(CASE WHEN COALESCE(area,'') = 'FINANCEIRO' OR COALESCE(area,'') = '' THEN 1 ELSE 0 END) AS financeiro, " +
            "SUM(CASE WHEN UPPER(TRIM(COALESCE(rf_situacao,''))) IN ('BAIXADA','INAPTA','SUSPENSA') THEN 1 ELSE 0 END) AS irregular, " +
            "SUM(CASE WHEN TRIM(COALESCE(rf_situacao,'')) = '' THEN 1 ELSE 0 END) AS sem_retorno, " +
            "SUM(CASE WHEN TRIM(COALESCE(email,'')) = '' AND TRIM(COALESCE(celular,'')) = '' THEN 1 ELSE 0 END) AS sem_email_celular, " +
            "SUM(CASE WHEN UPPER(TRIM(COALESCE(div_nome,''))) = 'S' THEN 1 ELSE 0 END) AS div_nome, " +
            "SUM(CASE WHEN UPPER(TRIM(COALESCE(div_cep,''))) = 'S' THEN 1 ELSE 0 END) AS div_cep_s, " +
            "SUM(CASE WHEN UPPER(TRIM(COALESCE(div_cep,''))) = 'N' THEN 1 ELSE 0 END) AS div_cep_n, " +
            "SUM(CASE WHEN CAST(COALESCE(NULLIF(TRIM(n_divergencias), ''), '0') AS INTEGER) >= 1 THEN 1 ELSE 0 END) AS com_div, " +
            "SUM(CASE WHEN CAST(COALESCE(NULLIF(TRIM(n_divergencias), ''), '0') AS INTEGER) = 0 THEN 1 ELSE 0 END) AS sem_div, " +
            "SUM(CASE WHEN INSTR(COALESCE(email,''), '@') > 0 AND LENGTH(TRIM(COALESCE(email,''))) > 3 THEN 1 ELSE 0 END) AS email_ok, " +
            'SUM(CASE WHEN ' +
            dig('sap_telefone') +
            ' IN (10, 11) THEN 1 ELSE 0 END) AS tel_ddd, ' +
            'SUM(CASE WHEN ' +
            dig('celular') +
            ' IN (10, 11) THEN 1 ELSE 0 END) AS cel_ddd, ' +
            "SUM(CASE WHEN TRIM(COALESCE(email,'')) = '' AND TRIM(COALESCE(celular,'')) = '' AND TRIM(COALESCE(sap_telefone,'')) = '' AND TRIM(COALESCE(sap_celular,'')) = '' AND TRIM(COALESCE(rf_telefone,'')) = '' THEN 1 ELSE 0 END) AS sem_contato " +
            'FROM pendencia_cadastro WHERE ' +
            filtroCnpj,
        )
        .all(rows)
      if (rows.length > 0) {
        const r = rows[0]
        total = toNum(r.total)
        aata = toNum(r.aata)
        revenda = toNum(r.revenda)
        financeiro = toNum(r.financeiro)
        irregular = toNum(r.irregular)
        semRetorno = toNum(r.sem_retorno)
        semEmailCelular = toNum(r.sem_email_celular)
        divNome = toNum(r.div_nome)
        divCepS = toNum(r.div_cep_s)
        divCepN = toNum(r.div_cep_n)
        comDivergencia = toNum(r.com_div)
        semDivergencia = toNum(r.sem_div)
        emailOk = toNum(r.email_ok)
        telDdd = toNum(r.tel_ddd)
        celDdd = toNum(r.cel_ddd)
        semContatoAlgum = toNum(r.sem_contato)
      }
    } catch (errAgg) {
      console.warn('[meu-cadastro-visao-geral] agregado pendencia_cadastro: ' + String(errAgg))
      return e.json(500, {
        message: 'Falha ao calcular os indicadores: ' + String(errAgg),
      })
    }

    // Base SAP (tipos_cliente): Cliente ativo (cCustomer) e Cliente potencial
    // ativo (cLid) — os mesmos dois números do cartão "Clientes ativos".
    let clientesAtivos = 0
    let potenciaisAtivos = 0
    try {
      const rowsTc = arrayOf(
        new DynamicModel({
          ccustomer: '',
          clid: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT SUM(CASE WHEN UPPER(TRIM(COALESCE(tipo_pn,''))) = 'CLIENTE' THEN 1 ELSE 0 END) AS ccustomer, " +
            "SUM(CASE WHEN UPPER(TRIM(COALESCE(tipo_pn,''))) = 'CLIENTE POTENCIAL' THEN 1 ELSE 0 END) AS clid " +
            "FROM tipos_cliente WHERE UPPER(TRIM(COALESCE(status_cadastro,''))) = 'ATIVO'",
        )
        .all(rowsTc)
      if (rowsTc.length > 0) {
        clientesAtivos = toNum(rowsTc[0].ccustomer)
        potenciaisAtivos = toNum(rowsTc[0].clid)
      }
    } catch (errTc) {
      console.warn('[meu-cadastro-visao-geral] agregado tipos_cliente: ' + String(errTc))
    }

    const calculadoEm = new Date().toISOString()

    const cartoes = [
      {
        chave: 'clientes_ativos',
        label: 'Clientes ativos',
        valor: fmt(clientesAtivos) + ' cCustomer + ' + fmt(potenciaisAtivos) + ' cLid',
        detalhe: 'tipos_cliente — situação Ativo',
      },
      {
        chave: 'cnpj_irregular',
        label: 'CNPJ irregular ativo',
        valor: fmt(irregular),
        detalhe:
          'rf_situacao BAIXADA/INAPTA/SUSPENSA · ' + fmt(semRetorno) + ' sem retorno da Receita',
      },
      {
        chave: 'endereco_cep',
        label: 'Endereço conferido por CEP',
        valor: fmt(divCepN),
        detalhe: 'div_cep = N · ' + fmt(divCepS) + ' com CEP divergente',
      },
      {
        chave: 'telefone_ddd',
        label: 'Telefone com DDD',
        valor: fmt(telDdd),
        detalhe: 'sap_telefone com 10 ou 11 dígitos',
      },
      {
        chave: 'celular_ddd',
        label: 'Celular com DDD',
        valor: fmt(celDdd),
        detalhe: 'celular com 10 ou 11 dígitos',
      },
    ]

    // Etapas do plano: valor medido + pendências; status sai do número de
    // pendências (0 = Concluída, > 0 = Pendente).
    const etapasBrutas = [
      {
        numero: 1,
        nome: 'Ignorar inativos e fornecedores',
        valorMedido: fmt(total) + ' clientes na fila',
        pendencias: 0,
        detalhes: [
          'ATA ' + fmt(aata) + ' · REVENDA ' + fmt(revenda) + ' · FINANCEIRO ' + fmt(financeiro),
        ],
      },
      {
        numero: 2,
        nome: 'Inativar CNPJ não ativo (sem valor aberto)',
        valorMedido: fmt(irregular) + ' com situação irregular',
        pendencias: irregular,
        detalhes: [fmt(semRetorno) + ' sem retorno da Receita'],
      },
      {
        numero: 3,
        nome: 'Normalizar cliente potencial (cLid)',
        valorMedido: fmt(potenciaisAtivos) + ' clientes potenciais ativos',
        pendencias: 0,
        detalhes: ['tipos_cliente — Cliente potencial Ativo'],
      },
      {
        numero: 4,
        nome: 'Normalizar cliente sem nota',
        valorMedido: fmt(semEmailCelular) + ' sem e-mail e sem celular',
        pendencias: semEmailCelular,
        detalhes: [],
      },
      {
        numero: 5,
        nome: 'Normalizar com nota e semelhança >= 0,90',
        valorMedido: fmt(divNome) + ' com nome divergente',
        pendencias: divNome,
        detalhes: ['div_nome = S'],
      },
      {
        numero: 6,
        nome: 'Sinalizar não normalizáveis com pedido aberto',
        valorMedido: fmt(semRetorno) + ' sem retorno da Receita',
        pendencias: semRetorno,
        detalhes: ['rf_situacao vazia'],
      },
      {
        numero: 7,
        nome: 'Sinalizar não normalizáveis / divergentes',
        valorMedido: fmt(comDivergencia) + ' com divergência',
        pendencias: comDivergencia,
        detalhes: ['n_divergencias >= 1'],
      },
      {
        numero: 8,
        nome: 'Normalizar endereço por CEP',
        valorMedido: fmt(divCepN) + ' CEP confere',
        pendencias: divCepS,
        detalhes: [fmt(divCepS) + ' com CEP divergente'],
      },
      {
        numero: 9,
        nome: 'Normalizar e-mail, telefone e celular',
        valorMedido: fmt(emailOk) + ' com e-mail válido',
        pendencias: total - emailOk,
        detalhes: [fmt(telDdd) + ' telefone com DDD · ' + fmt(celDdd) + ' celular com DDD'],
      },
      {
        numero: 10,
        nome: 'Sinalizar contato vazio ou não normalizável',
        valorMedido: fmt(semContatoAlgum) + ' sem contato algum',
        pendencias: semContatoAlgum,
        detalhes: [fmt(semEmailCelular) + ' sem e-mail e sem celular'],
      },
      {
        numero: 11,
        nome: 'Outros',
        valorMedido: fmt(semDivergencia) + ' sem divergência',
        pendencias: semDivergencia,
        detalhes: ['n_divergencias = 0'],
      },
    ]

    const etapas = []
    let concluidas = 0
    let pendentes = 0
    for (let i = 0; i < etapasBrutas.length; i++) {
      const eb = etapasBrutas[i]
      const status = eb.pendencias > 0 ? 'Pendente' : 'Concluída'
      if (status === 'Concluída') concluidas++
      else pendentes++
      etapas.push({
        numero: eb.numero,
        nome: eb.nome,
        status: status,
        valorMedido: eb.valorMedido,
        detalhes: eb.detalhes,
      })
    }

    console.log(
      '[meu-cadastro-visao-geral] indicadores: total=' +
        total +
        ' cnpjIrregular=' +
        irregular +
        ' cepConferido=' +
        divCepN +
        ' telDdd=' +
        telDdd +
        ' celDdd=' +
        celDdd +
        ' etapas=' +
        concluidas +
        'C/' +
        pendentes +
        'P',
    )

    return e.json(200, {
      calculado_em: calculadoEm,
      cartoes: cartoes,
      etapas: etapas,
      totais: { concluidas: concluidas, pendentes: pendentes },
      base: { total: total, porArea: { ATA: aata, REVENDA: revenda, FINANCEIRO: financeiro } },
    })
  },
  $apis.requireAuth(),
)
