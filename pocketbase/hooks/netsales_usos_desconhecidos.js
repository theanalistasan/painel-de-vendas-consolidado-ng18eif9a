// GET /backend/v1/netsales/usos_desconhecidos
//
// PEDIDO DO SILVIO (11/12/2026): "considere o 36. E se aparecer outro codigo me
// liste aqui para eu pesquisar".
//
// O QUE ELE RESOLVE: o coletor via Service Layer grava o campo `Usage` da INV1
// como veio do SAP — um CODIGO numerico. Hoje so o 36 tem traducao conhecida
// ("VENDA DE MERCADORIA"). Se o ERP passar a devolver outro codigo (64, 70, ...),
// ele NAO e traduzido de proposito (melhor aparecer o numero na tela do que uma
// descricao inventada) — e esta rota lista exatamente esses valores para que o
// Silvio pesquise o significado e a gente acrescente ao MAPA_USO_SAP do
// consolidar_step.js.
//
// SOMENTE LEITURA: nao grava, nao altera nada.
//
// Resposta:
//   {
//     ok: true,
//     conhecidos: {"36": "VENDA DE MERCADORIA"},
//     desconhecidos: [
//       {codigo:"64", linhas:12, bruto:1234.56, liquido:900.00,
//        primeira_data:"2026-12-05", ultima_data:"2026-12-10", exemplos:["96660"]}
//     ],
//     por_origem: [{origem:"SAP_B1", codigo:"64", linhas:12}]
//   }
routerAdd('GET', '/backend/v1/netsales/usos_desconhecidos', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  // Mesmo mapa do consolidar_step.js. Se um codigo entrar lá, sai daqui.
  const MAPA_USO_SAP = { 36: 'VENDA DE MERCADORIA' }

  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100

  // Todos os valores distintos de `usage` com o peso de cada um. `netsales` e o
  // staging efetivo (o cursor grava ali via netsales_gravar) e e dele que a
  // consolidacao le — por isso a leitura e feita aqui, e nao em vendas (que ja
  // pode ter sido traduzida).
  const linhas = arrayOf(
    new DynamicModel({
      uso: '',
      origem: '',
      qtd: '',
      bruto: '',
      liquido: '',
      primeira: '',
      ultima: '',
    }),
  )
  $app
    .db()
    .newQuery(
      'SELECT TRIM(COALESCE(usage, "")) AS uso, ' +
        'COALESCE(origem, "") AS origem, ' +
        'COUNT(*) AS qtd, ' +
        'COALESCE(SUM(total_nf_novo), 0) AS bruto, ' +
        'COALESCE(SUM(valor_liquido), 0) AS liquido, ' +
        'MIN(docdate) AS primeira, MAX(docdate) AS ultima ' +
        'FROM netsales ' +
        'GROUP BY TRIM(COALESCE(usage, "")), COALESCE(origem, "") ' +
        'ORDER BY COUNT(*) DESC',
    )
    .all(linhas)

  // Agrega por VALOR de uso (somando as origens) e guarda a quebra por origem.
  const porUso = {}
  const porOrigem = []
  for (let i = 0; i < linhas.length; i++) {
    const uso = String(linhas[i].uso || '')
    const origem = String(linhas[i].origem || '')
    const qtd = parseInt(linhas[i].qtd, 10) || 0
    if (!porUso[uso]) {
      porUso[uso] = {
        codigo: uso,
        linhas: 0,
        bruto: 0,
        liquido: 0,
        primeira_data: String(linhas[i].primeira || '').slice(0, 10),
        ultima_data: String(linhas[i].ultima || '').slice(0, 10),
        origens: {},
      }
    }
    const alvo = porUso[uso]
    alvo.linhas += qtd
    alvo.bruto += parseFloat(linhas[i].bruto) || 0
    alvo.liquido += parseFloat(linhas[i].liquido) || 0
    alvo.origens[origem] = (alvo.origens[origem] || 0) + qtd
    const p = String(linhas[i].primeira || '').slice(0, 10)
    const u = String(linhas[i].ultima || '').slice(0, 10)
    if (p && (!alvo.primeira_data || p < alvo.primeira_data)) alvo.primeira_data = p
    if (u && (!alvo.ultima_data || u > alvo.ultima_data)) alvo.ultima_data = u
    porOrigem.push({ origem: origem, codigo: uso, linhas: qtd })
  }

  const desconhecidos = []
  const conhecidos = {}
  const chaves = Object.keys(porUso)
  for (let i = 0; i < chaves.length; i++) {
    const u = chaves[i]
    const item = porUso[u]
    if (Object.prototype.hasOwnProperty.call(MAPA_USO_SAP, u)) {
      conhecidos[u] = MAPA_USO_SAP[u]
      continue
    }
    // "Vazio" nao e codigo a pesquisar — e linha sem uso preenchido.
    if (!u) {
      item.rotulo = '(sem uso preenchido)'
      desconhecidos.push({
        codigo: '',
        rotulo: '(sem uso preenchido)',
        linhas: item.linhas,
        bruto: r2(item.bruto),
        liquido: r2(item.liquido),
        primeira_data: item.primeira_data,
        ultima_data: item.ultima_data,
        origens: item.origens,
        exemplos: [],
      })
      continue
    }

    // Notas de exemplo, para o Silvio abrir no SAP e conferir o significado.
    const notas = arrayOf(new DynamicModel({ ch: '' }))
    $app
      .db()
      .newQuery(
        'SELECT DISTINCT chave_documento AS ch FROM netsales ' +
          'WHERE TRIM(COALESCE(usage, "")) = {:u} ' +
          'ORDER BY chave_documento DESC LIMIT 5',
      )
      .bind({ u: u })
      .all(notas)
    const exemplos = []
    for (let k = 0; k < notas.length; k++) {
      if (notas[k].ch) exemplos.push(String(notas[k].ch))
    }

    // Um valor NUMERICO quase sempre e codigo do SAP a traduzir; texto livre
    // pode ser nome legitimo vindo de planilha. A rota separa os dois para o
    // Silvio saber onde procurar.
    const pareceCodigo = /^\d+$/.test(u)

    desconhecidos.push({
      codigo: u,
      parece_codigo_sap: pareceCodigo,
      linhas: item.linhas,
      bruto: r2(item.bruto),
      liquido: r2(item.liquido),
      primeira_data: item.primeira_data,
      ultima_data: item.ultima_data,
      origens: item.origens,
      exemplos: exemplos,
    })
  }

  // Codigos numericos primeiro (sao os que precisam de traducao), ordenados por
  // volume — o maior impacto no filtro aparece no topo.
  desconhecidos.sort(function (a, b) {
    if (a.parece_codigo_sap !== b.parece_codigo_sap) return a.parece_codigo_sap ? -1 : 1
    return b.linhas - a.linhas
  })

  return e.json(200, {
    ok: true,
    conhecidos: conhecidos,
    desconhecidos: desconhecidos,
    por_origem: porOrigem,
    total_usos_distintos: chaves.length,
    aviso:
      'Codigo numerico desconhecido NAO e traduzido de proposito: aparece na tela como ' +
      'o numero, para nao inventar descricao. Pesquise o significado no SAP e inclua em ' +
      'MAPA_USO_SAP (consolidar_step.js) — depois reconsolide.',
  })
})
