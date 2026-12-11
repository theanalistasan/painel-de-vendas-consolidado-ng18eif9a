// AQUECIMENTO DE CACHE DO DASHBOARD — gatilhos automáticos (pedido do Silvio,
// 05/12/2026).
//
// PROBLEMA QUE RESOLVE
// O `dashboard/stats` guarda a resposta em memoria por 5 min (com periodo) ou
// 30 min (sem periodo). Toda vez que o processo do backend reinicia — o que
// acontece a CADA PUBLICAÇÃO — esse cache em memoria some. A primeira pessoa
// que abre o painel depois disso paga a carga inteira:
//   - sem periodo: 7,9 s a frio contra 0,03 s quente
//   - mes corrente: 10,1 s a frio
// O cliente aborta em 45 s (services/sales.ts) e a tela cai no "A consulta
// demorou demais".
//
// Os dois eventos que esvaziam o cache:
//   1. PUBLICAÇÃO (o deploy reinicia o processo)
//   2. CARGA DE DADOS (consolidação/importação limpam __skipDashboardCache
//      de propósito, para não servir número velho)
//
// GATILHOS
//   a) cron `cache_aquecer_painel` — a cada 10 min, 24h por dia, 7 dias por
//      semana (pedido do Silvio, 07/12/2026: "o painel é usado por gestores a
//      qualquer hora do dia"). Cobre publicação feita por qualquer pessoa (eu,
//      o time do Skip, rollback) e o cache expirado fora do expediente. Custa
//      quase nada quando o cache já está quente: a SONDA abaixo responde em
//      ~50 ms.
//   b) `consolidar_step.js` — dispara ao CONCLUIR a consolidação, ponto em que
//      o dado do NetSales fica visível. Fire-and-forget.
//   c) `import_netsales_v4.js` — dispara ao concluir a importação de planilha.
//   d) `sap_pipeline_diario.js` — já aquece ao fim do pipeline (intocado).
//
// COMO SEI SE ESTÁ QUENTE SEM FAZER O TRABALHO? (a SONDA)
// Chamo o alvo mais provável (mês corrente completo) e meço o tempo:
//   - < 400 ms  => cache quente, nada a fazer (1 chamada)
//   - >= 400 ms => cache frio, aqueço os demais alvos
// Medido em 05/12/2026: quente 0,03–0,74 s; frio 7,9–10,2 s.
//
// POR QUE 400 ms E NÃO 2500 (corrigido em 11/12/2026): com o padrão novo de
// Utilização (6 VENDA ligadas) a sonda passou a medir ~2,3–2,5 s, logo ABAIXO
// do limiar antigo de 2500 ms — a rota respondia `ja_quente:true` sem aquecer
// nada e o painel ficava com os outros 7 alvos frios. Cache quente de verdade
// mede 4–30 ms, e o frio mais leve mede ~600 ms: 400 ms separa os dois com
// folga de mais de uma ordem de grandeza dos dois lados.
//
// POR QUE A LISTA É EXATAMENTE ESTA
// Cada tela pede uma combinação diferente de `filters` (a chave do cache inclui
// o objeto INTEIRO) e de `parts`:
//   - DashboardCanais  -> sem `parts` (ALL) e depois 'charts'
//   - DashboardGeral   -> 'core' e depois 'charts'
//   - FiltrosGlobais   -> ALL com includeVendedorCliente (lista de 81,8 KB)
// Aquecer só 'all' deixava 'core' e a montagem do Setup frios.
//
// REGRA DE ESCOPO DO SKIP (PocketBase JSVM): nenhum helper no topo do arquivo —
// tudo vive DENTRO de cada callback. O deploy rejeita o arquivo se houver
// helper compartilhado.

// ─── A ROTA: aquece o cache do dashboard ──────────────────────────────────
routerAdd('POST', '/backend/v1/cache/aquecer', (e) => {
  // Autorização: admin|servico logado OU a chave de serviço (cron e hooks).
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      const papel = String(e.auth.getString('role') || '').toLowerCase()
      if (papel === 'admin' || papel === 'servico') autorizado = true
    } catch (_) {}
  }
  const chaveServico = $secrets.get('SAP_SYNC_KEY') || ''
  const chaveRecebida = e.request.header.get('X-Sap-Sync-Key') || ''
  if (!autorizado && chaveServico && chaveRecebida === chaveServico) autorizado = true
  if (!autorizado) {
    throw new ApiError(401, 'Acesso restrito: admin do painel ou X-Sap-Sync-Key.')
  }

  let corpo = {}
  try {
    corpo = e.requestInfo().body || {}
  } catch (_) {}
  const origem = String(corpo.origem || 'manual').slice(0, 40)
  const BASE = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1'
  const inicio = Date.now()

  // ── GUARDA: nunca aquecer durante a consolidação ────────────────────────
  // Aquecer no meio do swap serviria a tabela em troca e ainda disputaria o
  // lock de leitura do SQLite com o consolidador. O chamador recebe 409 e
  // simplesmente tenta de novo depois (o cron dos 10 min garante isso).
  try {
    const stRows = arrayOf(new DynamicModel({ status: '' }))
    $app
      .db()
      .newQuery("SELECT COALESCE(status,'') AS status FROM vendas_consolidacao_status WHERE id = 1")
      .all(stRows)
    if (stRows.length > 0 && String(stRows[0].status) === 'in_progress') {
      return e.json(409, { ok: false, motivo: 'consolidacao em andamento', etapa: 'aguardar' })
    }
  } catch (_) {
    // Sem a tabela de status, segue: a sonda abaixo já mostra se dá para ler.
  }

  // Uma chamada a rota local. NUNCA lança: um alvo que falha não impede os
  // outros, e o chamador precisa da resposta rápida.
  const chamar = (metodo, caminho, corpoChamada, timeout) => {
    try {
      const res = $http.send({
        url: BASE + caminho,
        method: metodo,
        headers: { 'Content-Type': 'application/json', 'X-Sap-Sync-Key': chaveServico },
        body:
          corpoChamada === null || corpoChamada === undefined
            ? undefined
            : JSON.stringify(corpoChamada),
        timeout: timeout || 100,
      })
      return { status: Number(res.statusCode) || 0 }
    } catch (err) {
      return { status: -1, erro: String((err && err.message) || err).slice(0, 200) }
    }
  }

  // ── Os filtros exatamente como o front os envia ─────────────────────────
  // DEFAULT_FILTERS (src/lib/filter-persistence.ts) + as utilizações que a
  // tela seleciona por padrão (todas as que começam com "VENDA").
  let utilVenda = []
  try {
    const uRows = arrayOf(new DynamicModel({ u: '' }))
    $app
      .db()
      .newQuery(
        "SELECT DISTINCT utilizacao AS u FROM vendas WHERE utilizacao LIKE 'VENDA%' AND utilizacao != ''",
      )
      .all(uRows)
    for (let i = 0; i < uRows.length; i++) {
      if (uRows[i].u) utilVenda.push(String(uRows[i].u))
    }
  } catch (_) {
    utilVenda = []
  }
  if (utilVenda.length === 0) {
    utilVenda = [
      'VENDA CONSUMO',
      'VENDA DE MERCADORIA',
      'VENDA ENTREGA FUTURA',
      'VENDA LEASING',
      'VENDA NAO CONTRIBUIN',
      'VENDA P/ INDUSTRIAL.',
    ]
  }

  // ===== CHAVE REAL DA TELA (correcao de 05/12/2026) =====
  // A Visao Canais le os filtros da SESSAO (paineis_vendas_filters). Ate 09/12 a
  // sessao salva trazia `utilizacao: []` e o aquecimento tinha de usar o vazio
  // para bater a chave (medido em 05/12: [] = 15,2 s a frio; as 6 VENDA = 2,9 s).
  //
  // MUDOU EM 11/12/2026: o padrao dos Filtros Globais passou a ser as 6 VENDA
  // ligadas (pedido do Silvio). O primeiro acesso de cada usuario agora grava
  // `utilizacao` com as 6 na sessao, e TODO consumidor de dashboard/stats pede
  // com elas. Aquecer `[]` voltaria a gravar uma chave que ninguem le — o mesmo
  // bug de 05/12 ao contrario. Por isso utilSeed passa a ser utilVenda.
  const utilSeed = utilVenda

  const fs = (ano, mes) => ({
    dataDe: '',
    dataAte: '',
    vendedorCliente: [],
    vendedor: [],
    grupoItem: [],
    estado: [],
    utilizacao: utilSeed,
    tipoDocumento: ['NF'],
    canal: [],
    canalClientes: [],
    deploy: [],
    inside: [],
    tipoCliente: [],
    search: '',
    ano: ano,
    mes: mes,
    dia: [],
  })

  const hoje = new Date()
  const anoAtual = hoje.getFullYear()
  // A tela escolhe ano/mês pelo relógio do NAVEGADOR. Na virada do mês em BRT
  // isso difere de UTC, então aqueço as duas leituras quando diferem.
  const mesLocal = hoje.getMonth() + 1
  const mesUtc = hoje.getUTCMonth() + 1
  const meses = mesLocal === mesUtc ? [mesLocal] : [mesLocal, mesUtc]

  // 1º alvo = a SONDA: é a combinação que a DashboardCanais pede ao abrir
  // (sem `parts`, mês corrente). É também a carga mais cara quando fria.
  //
  // ENXUGADO 08/12/2026 (itens 4 e 5 da otimização da Visão Canais). As telas
  // deixaram de pedir 'all': a Visão Canais agora pede 'core' + 'charts' e a
  // Visão Geral já pedia. Aquecer 'all' era pagar o dobro por uma entrada que
  // nenhum consumidor lê. Também saiu 'sem-periodo:all', a carga mais cara
  // (17 s a frio).
  //
  // ORDEM IMPORTA: alvos[0] é a SONDA (ver abaixo). Ela precisa ser o alvo que
  // SEPARA quente de frio com folga — 'charts', que a frio mede 1,7–2,1 s e a
  // quente 0,03 s. 'core' a frio é 0,48 s: perto demais do limiar para servir
  // de sonda.
  const alvos = []
  for (let m = 0; m < meses.length; m++) {
    alvos.push({
      rotulo: 'mes-atual:charts:' + meses[m],
      filtros: fs([String(anoAtual)], [String(meses[m])]),
      parts: 'charts',
      vc: false,
    })
    alvos.push({
      rotulo: 'mes-atual:core:' + meses[m],
      filtros: fs([String(anoAtual)], [String(meses[m])]),
      parts: 'core',
      vc: false,
    })
  }
  // Ano corrente: o recorte mais usado depois do mês.
  alvos.push({
    rotulo: 'ano-atual:core',
    filtros: fs([String(anoAtual)], []),
    parts: 'core',
    vc: false,
  })
  alvos.push({
    rotulo: 'ano-atual:charts',
    filtros: fs([String(anoAtual)], []),
    parts: 'charts',
    vc: false,
  })
  // Ano anterior: comparativo Mês x Mês.
  alvos.push({
    rotulo: 'ano-anterior:all',
    filtros: fs([String(anoAtual - 1)], []),
    parts: null,
    vc: false,
  })
  // Sem período: abertura de quem não escolheu recorte (Visão Geral).
  alvos.push({ rotulo: 'sem-periodo:core', filtros: fs([], []), parts: 'core', vc: false })
  alvos.push({ rotulo: 'sem-periodo:charts', filtros: fs([], []), parts: 'charts', vc: false })
  // Setup (Filtros Globais): pede ALL COM a lista vendedor>cliente.
  //
  // CORRIGIDO 09/12/2026: este e o alvo mais caro (36,6 s a frio) e o unico
  // que alimenta o alerta "Nao foi possivel carregar as opcoes dinamicas dos
  // filtros". Ele gravava com `skipHistoricos=true`, mas `FiltrosGlobais.tsx`
  // chama `fetchDashboardStats(filters, { includeVendedorCliente: true })`
  // SEM skipHistoricos — e o flag entra na chave ('sh:'), entao o aquecimento
  // gravava `v5:vc:sh:...` e a tela lia `v5:vc:...`: cache quente que ninguem
  // achava. Por isso `sh: false` aqui.
  alvos.push({
    rotulo: 'setup:all+vc',
    filtros: fs([], []),
    parts: null,
    vc: true,
    sh: false,
  })

  const montaCorpo = (alvo) => {
    const body = { filters: alvo.filtros }
    if (alvo.parts) body.parts = alvo.parts
    if (alvo.vc) body.includeVendedorCliente = true
    // skipHistoricos: as três séries de 2015+ foram para Dados Históricos em
    // 08/12 e nenhuma tela as pede no dashboard. Sem esta flag o aquecimento
    // gravaria a chave v4/sem-'sh' (o cacheKey v5 inclui 'sh:'), pagando ~0,3 s
    // por alvo para aquecer uma entrada que ninguém lê.
    //
    // 09/12/2026: virou condicional. As telas de dashboard (Geral, Canais)
    // mandam skipHistoricos=true e continuam assim; o Filtros Globais NAO
    // manda, e por isso o alvo dele usa `sh: false` para gravar a mesma chave.
    body.skipHistoricos = alvo.sh !== false
    return body
  }

  // ── SONDA: o primeiro alvo, cronometrado ────────────────────────────────
  const sonda = alvos[0]
  const tSonda = Date.now()
  const rSonda = chamar('POST', '/dashboard/stats', montaCorpo(sonda), 100)
  const msSonda = Date.now() - tSonda

  // Cache quente: a sonda respondeu rápido. Não há o que aquecer.
  // (Ela própria já gravou a entrada dela, então a tela do mês fica pronta.)
  if (rSonda.status === 200 && msSonda < 400) {
    return e.json(200, {
      ok: true,
      ja_quente: true,
      origem: origem,
      ms_sonda: msSonda,
      aquecidos: 0,
      total: alvos.length,
      ms: Date.now() - inicio,
    })
  }

  // ── FRIO: aquece todos os alvos restantes ───────────────────────────────
  let aquecidos = rSonda.status === 200 ? 1 : 0
  let falhas = rSonda.status === 200 ? 0 : 1
  let ultimoErro =
    rSonda.status === 200
      ? ''
      : sonda.rotulo + ' -> HTTP ' + rSonda.status + (rSonda.erro ? ' ' + rSonda.erro : '')

  for (let i = 1; i < alvos.length; i++) {
    const alvo = alvos[i]
    // 100 s por chamada: o corredor HTTP interno corta em 120 s e a carga mais
    // cara medida (sem período) levou 9,5 s.
    const r = chamar('POST', '/dashboard/stats', montaCorpo(alvo), 100)
    if (r.status === 200) {
      aquecidos++
    } else {
      falhas++
      if (!ultimoErro) {
        ultimoErro = alvo.rotulo + ' -> HTTP ' + r.status + (r.erro ? ' ' + r.erro : '')
      }
    }
  }

  const duracao = Date.now() - inicio
  // Rastro no audit: sem isso não dá para saber depois se o aquecimento rodou
  // e quanto custou. Só grava quando realmente aqueceu (o caso "já quente"
  // sairia ~66x por dia no log e afogaria o que importa).
  try {
    const aCol = $app.findCollectionByNameOrId('audit_logs')
    const aRec = new Record(aCol)
    aRec.set('user_email', 'sistema@cache-aquecer')
    aRec.set('user_name', 'Aquecimento de Cache')
    aRec.set('action', falhas === 0 ? 'cache_aquecido' : 'cache_aquecido_parcial')
    aRec.set(
      'details',
      'Aquecimento (' +
        origem +
        '): ' +
        aquecidos +
        '/' +
        alvos.length +
        ' alvos em ' +
        duracao +
        ' ms (sonda ' +
        msSonda +
        ' ms).' +
        (falhas ? ' ' + falhas + ' falha(s): ' + ultimoErro : ''),
    )
    $app.save(aRec)
  } catch (logErr) {
    console.warn('[cache_aquecer] audit falhou: ' + String(logErr))
  }

  return e.json(200, {
    ok: falhas === 0,
    ja_quente: false,
    origem: origem,
    ms_sonda: msSonda,
    aquecidos: aquecidos,
    total: alvos.length,
    falhas: falhas,
    erro: ultimoErro || undefined,
    ms: duracao,
  })
})

// ─── O CRON: cobre a publicação feita por qualquer um ─────────────────────
//
// Por que a cada 10 min: o cache em memória some quando o processo reinicia,
// e o deploy reinicia. Não existe gancho de "acabou de publicar" disponível
// para um hook (onBootstrap não pode fazer rede — trava o boot), então quem
// detecta é este job: chama a rota, que SONDA primeiro. Se o cache está
// quente, custa uma chamada de ~50 ms; se o processo acabou de subir, aquece.
//
// JANELA: 24h, 7 dias (pedido do Silvio, 07/12/2026).
//
// ANTES era 11h–21h UTC = 08:00–18:00 BRT, seg–sáb, com a ideia de que fora do
// expediente o painel não era usado. Errado: os gestores abrem o painel a
// qualquer hora, e fora da janela o cache ficava 30 min sem renovar e caía
// para frio — e frio aqui custa 17,3 s contra um teto de 25 s no backend.
//
// O custo por tick é assimétrico e barato: com o cache quente a SONDA responde
// em ~50 ms e a rota encerra sem aquecer nada. Só paga os ~57 s quando o
// processo reiniciou (deploy) ou o cache expirou. 144 ticks/dia, quase todos de
// 50 ms, é mais barato do que uma única tela travada.
//
// DE 10 PARA 20 MIN (item 5, 08/12/2026) — por que dá para espaçar:
//   - O TTL do cache é 30 min (dashboard_stats.js). Com 10 min eu renovava de
//     madrugada um cache que ninguém estava lendo; com 20 min ainda são dois
//     ticks dentro do TTL, e o cache não chega a expirar no uso normal.
//   - Metade dos ticks = metade do custo. O pior caso após um deploy vira até
//     20 min de painel frio em vez de 10 — mas todo deploy vem acompanhado do
//     aquecimento do pipeline/consolidação, então na prática reaquece na hora.
//   - O cron roda no MESMO processo que atende as requisições. Um tick frio
//     custa 42–51 s (medido em 08/12; o alvo 'sem-periodo:all' de 17 s era o
//     maior vilão e saiu da lista). Menos ticks, menos disputa de CPU com quem
//     está usando o painel — foi o que motivou esta mudança.
cronAdd('cache_aquecer_painel', '*/20 * * * *', () => {
  const INICIO = new Date().toISOString()
  let statusCode = 0
  let jaQuente = false
  let corpo = null

  try {
    const res = $http.send({
      url: 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1/cache/aquecer',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sap-Sync-Key': $secrets.get('SAP_SYNC_KEY') || '',
      },
      body: JSON.stringify({ origem: 'cron' }),
      // 120 s: a rota é síncrona e a carga completa medida levou ~57 s.
      timeout: 120,
    })
    statusCode = Number(res.statusCode) || 0
    try {
      corpo = res.json
    } catch (_) {
      corpo = null
    }
    jaQuente = !!(corpo && corpo.ja_quente)
  } catch (err) {
    // Timeout/transporte: a rota pode estar aquecendo. Não é falha do job —
    // o resultado real fica no audit_logs (cache_aquecido).
    const msg = String((err && err.message) || err)
    console.log('[cache_aquecer] cron sem resposta conclusiva: ' + msg.slice(0, 200))
    return
  }

  if (statusCode === 409) {
    // Consolidação em andamento: esperado. O próximo tick pega.
    return
  }
  if (statusCode !== 200) {
    // Falha de verdade: deixa rastro e marca o job como falho.
    try {
      const aCol = $app.findCollectionByNameOrId('audit_logs')
      const aRec = new Record(aCol)
      aRec.set('user_email', 'sistema@cache-aquecer')
      aRec.set('user_name', 'Aquecimento de Cache')
      aRec.set('action', 'cache_aquecer_falhou')
      aRec.set('details', 'Cron as ' + INICIO + ': HTTP ' + statusCode)
      $app.save(aRec)
    } catch (_) {}
    throw new Error('aquecimento de cache recusado: HTTP ' + statusCode)
  }

  // 200 com ja_quente=true é o caminho comum: nada a registrar.
  if (!jaQuente) {
    console.log(
      '[cache_aquecer] cron: ' +
        ((corpo && corpo.aquecidos) || 0) +
        '/' +
        ((corpo && corpo.total) || 0) +
        ' alvos aquecidos',
    )
  }
})
