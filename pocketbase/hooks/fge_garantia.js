// Registro de Garantia — leitura AO VIVO do Formulario de Garantia de Equipamento
// (projeto Skip 55122, FGE).
//
// DECISAO DO SILVIO (04/12/2026): nada de copia local. O Painel de Vendas le do
// FGE na hora em que a tela abre, entao "atualizou la, atualiza aqui" e literal:
// nao existe defasagem porque nao existe copia.
//
// ACESSO: sem cadeado proprio. A rota e protegida por $apis.requireAuth() (o
// login normal do Painel de Vendas), que e middleware de registro e por isso
// funciona no JSVM do Skip — ao contrario de helper no topo do arquivo.
//
// CREDENCIAL: a chave de integracao vive em $secrets do 50843
// (FGE_FEED_KEY) e NUNCA chega ao navegador. O hook e o unico que a usa.
//
// REGRA DE ESCOPO DO SKIP: cada callback roda em VM separada. Nada de helper no
// topo deste arquivo — tudo o que a rota usa esta dentro do proprio callback.
routerAdd(
  'GET',
  '/backend/v1/registro-garantia/registros',
  (e) => {
    const URL_FGE = String(
      $secrets.get('FGE_URL') ||
        'https://formulario-de-garantia-de-equipamento-a5ebd.shrd03.internal.goskip.dev',
    ).replace(/\/+$/, '')
    const CHAVE = String($secrets.get('FGE_FEED_KEY') || '')

    if (!CHAVE) {
      // Configuracao ausente nao e erro de dados: a tela mostra o aviso certo.
      return e.json(503, {
        ok: false,
        codigo: 'sem_chave',
        message: 'Integracao com o Formulario de Garantia ainda nao configurada (FGE_FEED_KEY).',
      })
    }

    // ---- Le TODAS as paginas do feed do FGE --------------------------------
    // A rota do FGE e paginada por cursor. Como o volume e pequeno (dezenas a
    // alguns milhares), o hook junta tudo e devolve uma lista so — a tela agrega
    // KPIs na hora, sem round-trip por filtro.
    const coletados = []
    const vistos = {}
    let cursor = ''
    let total = null
    let paginas = 0

    for (let volta = 0; volta < 200; volta++) {
      paginas += 1
      let alvo = URL_FGE + '/backend/v1/fge-garantia-feed?limit=500&sem_internos=1'
      if (cursor) alvo += '&cursor=' + encodeURIComponent(cursor)

      let res
      try {
        res = $http.send({
          url: alvo,
          method: 'GET',
          headers: { 'X-Fge-Feed-Key': CHAVE, Accept: 'application/json' },
          timeout: 60,
        })
      } catch (redeErr) {
        return e.json(502, {
          ok: false,
          codigo: 'rede',
          message: 'Nao foi possivel alcancar o Formulario de Garantia.',
          detalhe: String(redeErr).slice(0, 300),
        })
      }

      if (res.statusCode === 401 || res.statusCode === 403) {
        return e.json(502, {
          ok: false,
          codigo: 'chave_invalida',
          message:
            'O Formulario de Garantia recusou a chave de integracao. Peca a reemissao ao time do FGE.',
        })
      }
      if (res.statusCode === 404) {
        return e.json(503, {
          ok: false,
          codigo: 'rota_ausente',
          message:
            'A rota de leitura (fge-garantia-feed) ainda nao existe no Formulario de Garantia.',
        })
      }
      if (res.statusCode !== 200) {
        return e.json(502, {
          ok: false,
          codigo: 'http_' + res.statusCode,
          message: 'Resposta inesperada do Formulario de Garantia.',
          detalhe: String(res.raw || '').slice(0, 300),
        })
      }

      let corpo = null
      try {
        corpo = res.json
      } catch (parseErr) {
        return e.json(502, {
          ok: false,
          codigo: 'resposta_invalida',
          message: 'O Formulario de Garantia devolveu uma resposta ilegivel.',
        })
      }

      const itens = (corpo && corpo.items) || []
      if (total === null && corpo && typeof corpo.total === 'number') total = corpo.total

      for (let i = 0; i < itens.length; i++) {
        const it = itens[i]
        const id = String((it && it.id) || '')
        if (!id || vistos[id]) continue
        vistos[id] = 1
        coletados.push(it)
      }

      const proximo = corpo && corpo.next_cursor ? String(corpo.next_cursor) : ''
      const temMais = !!(corpo && corpo.has_more) && proximo && proximo !== cursor
      if (!temMais) break
      cursor = proximo
    }

    // ---- Defesa extra: o Painel tambem esconde os internos -----------------
    // O feed ja traz sem_internos=1, mas se a versao do FGE ignorar o
    // parametro, o e-mail interno nao passa daqui.
    //
    // 04/12/2026 (decisao do Silvio): o filtro do FGE cobre so
    // @rolanddg.com.br, e um registro de teste com @roland.com.br estava
    // passando como se fosse cliente. Aqui escondemos os DOIS dominios
    // corporativos da Roland, para a lista nascer so com cliente de verdade.
    const DOMINIOS_INTERNOS = ['@rolanddg.com.br', '@roland.com.br']
    const filtrados = []
    let internos = 0
    for (let i = 0; i < coletados.length; i++) {
      const it = coletados[i]
      const mail = String((it && it.owner_email) || '')
        .trim()
        .toLowerCase()
      let ehInterno = false
      for (let d = 0; d < DOMINIOS_INTERNOS.length; d++) {
        if (mail.endsWith(DOMINIOS_INTERNOS[d])) {
          ehInterno = true
          break
        }
      }
      if (ehInterno) {
        internos += 1
        continue
      }
      filtrados.push(it)
    }

    const comConsent = filtrados.filter((r) => r && r.consent_marketing === true).length

    $app
      .logger()
      .debug(
        'fge_garantia: leitura ao vivo',
        'registros',
        filtrados.length,
        'internos_ocultos',
        internos,
        'paginas',
        paginas,
      )

    return e.json(200, {
      ok: true,
      registros: filtrados,
      meta: {
        total: filtrados.length,
        total_no_fge: total,
        com_consentimento: comConsent,
        internos_ocultos: internos,
        paginas,
        origem: 'FGE 55122 (leitura ao vivo)',
        lido_em: new Date().toISOString(),
      },
    })
  },
  $apis.requireAuth(),
)

// Diagnostico da integracao — usado pela tela quando ela mostra o aviso de
// "nao configurado", para nao deixar o operador no escuro.
routerAdd(
  'GET',
  '/backend/v1/registro-garantia/status',
  (e) => {
    const CHAVE = String($secrets.get('FGE_FEED_KEY') || '')
    const URL_FGE = String(
      $secrets.get('FGE_URL') ||
        'https://formulario-de-garantia-de-equipamento-a5ebd.shrd03.internal.goskip.dev',
    ).replace(/\/+$/, '')

    let alcance = 'nao_testado'
    let detalhe = ''
    if (CHAVE) {
      try {
        const res = $http.send({
          url: URL_FGE + '/backend/v1/fge-garantia-feed?limit=1&sem_internos=1',
          method: 'GET',
          headers: { 'X-Fge-Feed-Key': CHAVE, Accept: 'application/json' },
          timeout: 20,
        })
        if (res.statusCode === 200) alcance = 'ok'
        else if (res.statusCode === 404) alcance = 'rota_ausente'
        else if (res.statusCode === 401 || res.statusCode === 403) alcance = 'chave_recusada'
        else {
          alcance = 'http_' + res.statusCode
          detalhe = String(res.raw || '').slice(0, 200)
        }
      } catch (err) {
        alcance = 'rede'
        detalhe = String(err).slice(0, 200)
      }
    }

    return e.json(200, {
      configurado: !!CHAVE,
      url: URL_FGE,
      alcance,
      detalhe,
    })
  },
  $apis.requireAuth(),
)
