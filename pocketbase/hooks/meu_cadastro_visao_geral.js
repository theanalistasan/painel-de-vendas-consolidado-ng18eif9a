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
// RÉGUA DAS ETAPAS (corrigida em 22/12/2026, pedido Silvio/Matrix):
//   status 'Concluída' = etapa JÁ EXECUTADA, com o valor medido do que foi
//   feito (resultado da execução, não condição derivada da fila). As 6
//   executadas são 1, 2, 3, 4, 8 e 9 — os valores abaixo vêm das execuções
//   (17/12 e 22/12/2026). As pendentes (5, 6, 7, 10, 11) continuam medindo a
//   fila atual. Antes o status saía de "pendencias > 0", o que derrubava
//   E2/E3/E4/E8/E9 para Pendente.
//
// Semântica dos cartões (documentada no próprio retorno, em `detalhe`):
//   - Clientes ativos ........ tipos_cliente com status_cadastro Ativo e
//                               tipo_pn 'Cliente' (fornecedor e cliente
//                               potencial ficam de fora)
//   - TODA a base (cartões, etapas e totais) usa só PNs Ativo + tipo Cliente
//     (filtroSapAtivoCliente, ligação por codigo_pn = card_code)
//   - CNPJ irregular ativo .... rf_situacao em BAIXADA / INAPTA / SUSPENSA,
//                               separado por tipo de CardCode:
//                               'C...' = cliente, 'F...' = fornecedor
//   - Endereço conferido por CEP  div_cep = 'N' (CEP SAP confere com a Receita)
//   - Telefone com DDD ........ sap_telefone com 10 ou 11 dígitos
//   - Celular com DDD ......... campo celular com 10 ou 11 dígitos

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

    // MESMA BASE DA FILA (0.0.908, pedido Silvio 22/12/2026): a Visão geral
    // também ignora fornecedor (CardCode começando com F) e pessoa física
    // (U_Pessoa='F' no SAP) — sem apagar linha da coleção. U_Pessoa é campo
    // do BusinessPartner no SAP e não existe em pendencia_cadastro, então a PF
    // entra por lista fixa (PF_CARD_CODES), igual ao GET /fila-pendencias.
    // Para atualizar: no SAP, SELECT "CardCode" FROM OCRD WHERE "U_Pessoa"='F'
    // e ponha aqui os CardCodes que estejam na fila.
    const PF_CARD_CODES = ['C00140']
    const filtroNaoFornecedor = "UPPER(SUBSTR(TRIM(COALESCE(card_code,'')),1,1)) <> 'F'"
    let listaPfSql = ''
    for (let i = 0; i < PF_CARD_CODES.length; i++) {
      if (i > 0) listaPfSql += ','
      listaPfSql += "'" + String(PF_CARD_CODES[i]).replace(/'/g, "''").toUpperCase() + "'"
    }
    const filtroNaoPf = "UPPER(TRIM(COALESCE(card_code,''))) NOT IN (" + listaPfSql + ')'
    // FILTRO SAP (pedido 24/12/2026): só PNs com status_cadastro 'Ativo' E
    // tipo_pn 'Cliente' em tipos_cliente (ligação por codigo_pn = card_code).
    // Fornecedores e Cliente potencial ficam FORA de todos os contadores.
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

    // Qtd de DÍGITOS de um telefone (SQL): conta as ocorrências de 0..9 e
    // ignora qualquer outro caractere (espaço, (), -, ponto, +, /, unicode).
    // Antes só tira (), -, espaço e ponto — 5 celulares com '+' ou '/' entravam
    // com 12 caracteres e ficavam fora da contagem (7.589 em vez de 7.594).
    const dig = (col) => {
      let e = ''
      for (let d = 0; d <= 9; d++) {
        if (d > 0) e += ' + '
        e +=
          '(LENGTH(COALESCE(' +
          col +
          ",'')) - LENGTH(REPLACE(COALESCE(" +
          col +
          ",''),'" +
          d +
          "','')))"
      }
      return '(' + e + ')'
    }
    // Tipo do registro pelo primeiro caractere do CardCode: 'C...' = cliente,
    // 'F...' = fornecedor (base SAP da fila).
    const tipoCard = (letra) => "UPPER(SUBSTR(TRIM(COALESCE(card_code,'')),1,1)) = '" + letra + "'"

    let total = 0
    let aata = 0
    let revenda = 0
    let financeiro = 0
    let clientes = 0
    let fornecedores = 0
    let irregular = 0
    let irregularC = 0
    let irregularF = 0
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
          clientes: '',
          fornecedores: '',
          irregular: '',
          irregular_c: '',
          irregular_f: '',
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
      const irregularSql =
        "UPPER(TRIM(COALESCE(rf_situacao,''))) IN ('BAIXADA','INAPTA','SUSPENSA')"
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS total, ' +
            "SUM(CASE WHEN COALESCE(area,'') = 'ATA' THEN 1 ELSE 0 END) AS aata, " +
            "SUM(CASE WHEN COALESCE(area,'') = 'REVENDA' THEN 1 ELSE 0 END) AS revenda, " +
            "SUM(CASE WHEN COALESCE(area,'') = 'FINANCEIRO' OR COALESCE(area,'') = '' THEN 1 ELSE 0 END) AS financeiro, " +
            'SUM(CASE WHEN ' +
            tipoCard('C') +
            ' THEN 1 ELSE 0 END) AS clientes, ' +
            'SUM(CASE WHEN ' +
            tipoCard('F') +
            ' THEN 1 ELSE 0 END) AS fornecedores, ' +
            'SUM(CASE WHEN ' +
            irregularSql +
            ' THEN 1 ELSE 0 END) AS irregular, ' +
            'SUM(CASE WHEN ' +
            irregularSql +
            ' AND ' +
            tipoCard('C') +
            ' THEN 1 ELSE 0 END) AS irregular_c, ' +
            'SUM(CASE WHEN ' +
            irregularSql +
            ' AND ' +
            tipoCard('F') +
            ' THEN 1 ELSE 0 END) AS irregular_f, ' +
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
            filtroBase,
        )
        .all(rows)
      if (rows.length > 0) {
        const r = rows[0]
        total = toNum(r.total)
        aata = toNum(r.aata)
        revenda = toNum(r.revenda)
        financeiro = toNum(r.financeiro)
        clientes = toNum(r.clientes)
        fornecedores = toNum(r.fornecedores)
        irregular = toNum(r.irregular)
        irregularC = toNum(r.irregular_c)
        irregularF = toNum(r.irregular_f)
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

    // ETAPA 5 — dinâmica (pedido Matrix, 22/12/2026): antes era a lista fixa
    // de 16/12 (1.809). Agora mede a própria fila: registros COM NOTA emitida
    // (existe venda em `vendas` para o CardCode) e semelhança >= 0,90 entre
    // nome_cliente e rf_razao (Jaro-Winkler sobre texto normalizado: maiúsculas,
    // sem acento, sem pontuação). Só quem tem rf_razao (os sem retorno são a
    // etapa 6). Valor = quantos ainda têm divergência (n_divergencias >= 1);
    // detalhe = já normalizados (n_div = 0) e quantos destes têm telefone
    // diferente da Receita.
    let e5Total = 0
    let e5Div = 0
    let e5Limpos = 0
    let e5TelDifLimpos = 0
    try {
      const normTxt = (s) =>
        String(s || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, ' ')
          .trim()
      const soDig = (s) => String(s || '').replace(/\D/g, '')
      const jw = (a, b) => {
        if (a === b) return 1
        const la = a.length
        const lb = b.length
        if (!la || !lb) return 0
        const md = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1)
        const ma = []
        const mb = []
        for (let i = 0; i < la; i++) ma.push(false)
        for (let j = 0; j < lb; j++) mb.push(false)
        let m = 0
        for (let i = 0; i < la; i++) {
          const lo = Math.max(0, i - md)
          const hi = Math.min(i + md + 1, lb)
          for (let j = lo; j < hi; j++) {
            if (!mb[j] && a.charCodeAt(i) === b.charCodeAt(j)) {
              ma[i] = true
              mb[j] = true
              m++
              break
            }
          }
        }
        if (!m) return 0
        let t = 0
        let k = 0
        for (let i = 0; i < la; i++) {
          if (ma[i]) {
            while (!mb[k]) k++
            if (a.charCodeAt(i) !== b.charCodeAt(k)) t++
            k++
          }
        }
        const jaro = (m / la + m / lb + (m - t / 2) / m) / 3
        let p = 0
        const lim = Math.min(4, la, lb)
        for (let i = 0; i < lim; i++) {
          if (a.charCodeAt(i) === b.charCodeAt(i)) p++
          else break
        }
        return jaro + p * 0.1 * (1 - jaro)
      }
      const rowsE5 = arrayOf(
        new DynamicModel({
          card_code: '',
          nome_cliente: '',
          rf_razao: '',
          n_divergencias: '',
          sap_telefone: '',
          rf_telefone: '',
        }),
      )
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(card_code,'') AS card_code, COALESCE(nome_cliente,'') AS nome_cliente, " +
            "COALESCE(rf_razao,'') AS rf_razao, COALESCE(n_divergencias,'') AS n_divergencias, " +
            "COALESCE(sap_telefone,'') AS sap_telefone, COALESCE(rf_telefone,'') AS rf_telefone " +
            'FROM pendencia_cadastro WHERE ' +
            filtroBase +
            " AND TRIM(COALESCE(rf_razao,'')) <> ''" +
            ' AND EXISTS (SELECT 1 FROM vendas v WHERE v.codigo_cliente = pendencia_cadastro.card_code)',
        )
        .all(rowsE5)
      for (let i = 0; i < rowsE5.length; i++) {
        const r = rowsE5[i]
        const a = normTxt(r.nome_cliente)
        const b = normTxt(r.rf_razao)
        if (!a || !b) continue
        if (jw(a, b) < 0.9) continue
        e5Total++
        const nd = toNum(r.n_divergencias)
        if (nd >= 1) {
          e5Div++
        } else {
          e5Limpos++
          const st = soDig(r.sap_telefone)
          const rt = soDig(r.rf_telefone)
          if (st && rt && st !== rt) e5TelDifLimpos++
        }
      }
      console.log(
        '[meu-cadastro-visao-geral] etapa5: total=' +
          e5Total +
          ' div=' +
          e5Div +
          ' limpos=' +
          e5Limpos +
          ' telDifLimpos=' +
          e5TelDifLimpos,
      )
    } catch (errE5) {
      console.warn('[meu-cadastro-visao-geral] etapa 5: ' + String(errE5))
    }

    // Base SAP (tipos_cliente): somente Cliente com status Ativo — o cartão
    // "Clientes ativos". Cliente potencial e fornecedores ficam de fora.
    let clientesAtivos = 0
    try {
      const rowsTc = arrayOf(
        new DynamicModel({
          ccustomer: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT COUNT(*) AS ccustomer FROM tipos_cliente ' +
            "WHERE UPPER(TRIM(COALESCE(status_cadastro,''))) = 'ATIVO' " +
            "AND UPPER(TRIM(COALESCE(tipo_pn,''))) = 'CLIENTE'",
        )
        .all(rowsTc)
      if (rowsTc.length > 0) {
        clientesAtivos = toNum(rowsTc[0].ccustomer)
      }
    } catch (errTc) {
      console.warn('[meu-cadastro-visao-geral] agregado tipos_cliente: ' + String(errTc))
    }

    const calculadoEm = new Date().toISOString()

    const cartoes = [
      {
        chave: 'clientes_ativos',
        label: 'Clientes ativos',
        valor: fmt(clientesAtivos),
        detalhe: 'tipos_cliente — status Ativo e tipo Cliente',
      },
      {
        chave: 'cnpj_irregular',
        label: 'CNPJ irregular ativo',
        valor: fmt(irregular),
        detalhe:
          fmt(irregularC) +
          ' clientes' +
          (irregularF > 0 ? ' + ' + fmt(irregularF) + ' fornecedores' : '') +
          ' · ' +
          fmt(semRetorno) +
          ' sem retorno da Receita',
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

    // Etapas do plano. `executada: true` = etapa JÁ EXECUTADA (status
    // 'Concluída' com o valor medido do que foi feito); `false` = pendente,
    // com o valor medido na fila atual. Nada aqui deriva status de contador.
    const etapasBrutas = [
      {
        numero: 1,
        nome: 'Ignorar inativos e fornecedores',
        executada: true,
        valorMedido: fmt(total) + ' na fila',
        detalhes: [
          'ATA ' + fmt(aata) + ' · REVENDA ' + fmt(revenda) + ' · FINANCEIRO ' + fmt(financeiro),
          fmt(clientes) +
            ' clientes' +
            (fornecedores > 0 ? ' · ' + fmt(fornecedores) + ' fornecedores' : ''),
        ],
      },
      {
        numero: 2,
        nome: 'Inativar CNPJ não ativo (sem valor aberto)',
        executada: true,
        valorMedido: '2.354 inativados de 2.357',
        detalhes: ['2 falhas (PymCode) e 128 excluídos por movimento'],
      },
      {
        numero: 3,
        nome: 'Normalizar cliente potencial (cLid)',
        executada: true,
        valorMedido: '2.131 cadastros normalizados',
        detalhes: ['848 convertidos para cLid'],
      },
      {
        numero: 4,
        nome: 'Normalizar cliente sem nota',
        executada: true,
        valorMedido: '2.131 cadastros normalizados',
        detalhes: ['CEP 1.096, CardName 889, logradouro 269, bairro 202'],
      },
      {
        numero: 5,
        nome: 'Normalizar com nota e semelhança >= 0,90',
        executada: false,
        valorMedido: fmt(e5Div) + ' com divergência',
        detalhes: [
          fmt(e5Total) + ' com nota e semelhança ≥ 0,90',
          fmt(e5Limpos) + ' já normalizados · ' + fmt(e5TelDifLimpos) + ' com telefone diferente',
        ],
      },
      {
        numero: 6,
        nome: 'Sinalizar não normalizáveis com pedido aberto',
        executada: false,
        valorMedido: fmt(semRetorno) + ' sem retorno da Receita',
        detalhes: ['rf_situacao vazia'],
      },
      {
        numero: 7,
        nome: 'Sinalizar não normalizáveis / divergentes',
        executada: false,
        valorMedido: fmt(comDivergencia) + ' com divergência',
        detalhes: ['n_divergencias >= 1'],
      },
      {
        numero: 8,
        nome: 'Normalizar endereço por CEP',
        executada: true,
        valorMedido: '4.501 endereços (17/12) + 2.047 (22/12)',
        detalhes: ['logradouro 1.860, bairro 223, CEP 155, número 25'],
      },
      {
        numero: 9,
        nome: 'Normalizar e-mail, telefone e celular',
        executada: true,
        valorMedido: '10.910 clientes',
        detalhes: ['telefone +DDD 9.786, celular +DDD 4.275'],
      },
      {
        numero: 10,
        nome: 'Sinalizar contato vazio ou não normalizável',
        executada: false,
        valorMedido: fmt(semContatoAlgum) + ' sem contato algum',
        detalhes: [fmt(semEmailCelular) + ' sem e-mail e sem celular'],
      },
      {
        numero: 11,
        nome: 'Outros',
        executada: false,
        valorMedido: fmt(semDivergencia) + ' sem divergência',
        detalhes: ['n_divergencias = 0'],
      },
    ]

    const etapas = []
    let concluidas = 0
    let pendentes = 0
    for (let i = 0; i < etapasBrutas.length; i++) {
      const eb = etapasBrutas[i]
      const status = eb.executada ? 'Concluída' : 'Pendente'
      if (eb.executada) concluidas++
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
      '[meu-cadastro-visao-geral] indicadores: filtro=base-fila+ativo-cliente total=' +
        total +
        ' clientes=' +
        clientes +
        ' fornecedores=' +
        fornecedores +
        ' cnpjIrregular=' +
        irregular +
        ' (' +
        irregularC +
        'C/' +
        irregularF +
        'F) cepConferido=' +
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

    // TOTAL x NORMALIZADO (pedido Silvio): progresso da normalização (cnpj.ws)
    // na MESMA base da fila (Ativo + Cliente). "Normalizado" = registro que JÁ
    // PASSOU pelo processo — tem retorno da Receita (rf_situacao preenchida
    // pelo pipeline cnpj.ws; os rf_* só nascem por lá). "Restam" = ainda sem
    // retorno (rf_situacao vazia, a mesma régua da etapa 6) — é o que o job
    // automático ainda precisa consultar. Normalizados + Restam = Total.
    const normalizadosCount = Math.max(0, total - semRetorno)

    return e.json(200, {
      calculado_em: calculadoEm,
      cartoes: cartoes,
      etapas: etapas,
      totais: { concluidas: concluidas, pendentes: pendentes },
      normalizado: {
        total: total,
        normalizados: normalizadosCount,
        restam: semRetorno,
      },
      base: {
        total: total,
        porArea: { ATA: aata, REVENDA: revenda, FINANCEIRO: financeiro },
        porTipo: { clientes: clientes, fornecedores: fornecedores },
      },
    })
  },
  $apis.requireAuth(),
)
