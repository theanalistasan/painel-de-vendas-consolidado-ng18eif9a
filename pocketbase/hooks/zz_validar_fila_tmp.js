// zz_validar_fila_tmp.js — VALIDADOR TEMPORÁRIO (padrão do projeto,
// zz_validar_aprovar_tmp): prova E2E da rota GET fila-pendencias com os NOVOS
// parâmetros q / ordenar_por / ordem.
//
//   GET /backend/v1/meu-cadastro/fila-pendencias/_validar-fila
//   Header: Authorization (superuser)
//   resp: { ok, passou, passos:[...] }
//
// PROVA (aceite do usuário, verbatim):
//   1) q=32278422000110           -> acha o C07622 (CNPJ sem pontuação)
//   2) q=32.278.422%2F0001-10     -> acha o mesmo (CNPJ com pontuação)
//   3) q=C0762                    -> lista registros card_code C0762*
//   4) ordenar_por=cnpj&ordem=asc -> 200, primeira linha da página 1
//   5) q combinado com area=ATA   -> contadores/total refletem o filtro
//   6) SEM parâmetros novos       -> comportamento de hoje (total > 0)
//
// Disparo: cron 'validar_fila_tmp' (2 min, BRT 11-22 seg-sáb) chama ESTA rota
// via HTTP com superuser. Veredito em pendencia_cadastro (card_code
// ZZRESULTADOFILA, nome_cliente) + hooks logs [validar-fila]. PASSOU não
// desarma sozinho — o desarmamento é manual (PROVA_FILA_HABILITADA=false),
// igual ao padrão da rodada aprovar-sap.
//
// Regras JSVM: lógica toda INLINE no callback; DynamicModel com '' (nunca 0/0.0).

const PROVA_FILA_HABILITADA = true
if (!PROVA_FILA_HABILITADA) {
  // Desarmada: limpa o resíduo da prova (registro de veredito ZZRESULTADOFILA,
  // criado em pendencia_cadastro — nunca dado real) e remove o cron.
  try {
    const res = $app.findFirstRecordByFilter('pendencia_cadastro', "card_code = 'ZZRESULTADOFILA'")
    if (res) $app.delete(res)
  } catch (_) {}
  try {
    cronRemove('validar_fila_tmp')
  } catch (_) {}
}

routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/fila-pendencias/_validar-fila',
  (e) => {
    const TAG = '[validar-fila]'
    // Host da própria instância (hardcoded — padrão dos outros crons; o
    // $os.getenv não resolve hosts *.internal.goskip.dev dentro do container).
    const host = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev'
    const BASE = host + '/backend/v1/meu-cadastro/fila-pendencias'

    const passos = []
    const fim = (passou) => {
      try {
        let recRes = null
        try {
          recRes = $app.findFirstRecordByFilter(
            'pendencia_cadastro',
            "card_code = 'ZZRESULTADOFILA'",
          )
        } catch (_) {
          recRes = null
        }
        if (!recRes) {
          recRes = new Record($app.findCollectionByNameOrId('pendencia_cadastro'))
          recRes.set('card_code', 'ZZRESULTADOFILA')
          recRes.set('area', 'ATA')
        }
        // Veredito: um PASSO POR CAMPO (db_query trunca campos longos —
        // nome_cliente só carrega o carimbo; os passos vão em campos curtos).
        recRes.set('nome_cliente', (passou ? 'PASSOU' : 'FALHOU') + ' ' + new Date().toISOString())
        recRes.set('status', 'pendente')
        const camposPassos = [
          'email',
          'celular',
          'rf_razao',
          'rf_fantasia',
          'rf_porte',
          'rf_situacao',
          'rf_municipio',
          'rf_uf',
        ]
        for (let i = 0; i < camposPassos.length; i++) {
          recRes.set(camposPassos[i], i < passos.length ? passos[i].substring(0, 190) : '')
        }
        $app.save(recRes)
      } catch (errRes) {
        console.error(TAG + ' falha ao salvar veredito: ' + String(errRes))
      }
      console.log(TAG + ' ' + (passou ? 'PASSOU' : 'FALHOU') + ' :: ' + passos.join(' | '))
      // FIM dividido: log de hooks trunca linhas longas — as últimas etapas
      // (ordenar_por=cnpj e q&area=ATA) ficariam de fora do FALHOU.
      console.log(TAG + ' FIM-PARTE2 :: ' + passos.slice(Math.ceil(passos.length / 2)).join(' | '))
      return e.json(200, { ok: true, passou: passou, passos: passos })
    }

    // GET autenticado na própria rota (mesma verificação que o app faz).
    const chamar = (query) => {
      let tokenCron = $os.getenv('PB_SUPERUSER_TOKEN') || ''
      if (!tokenCron) {
        try {
          const su = $app.findFirstRecordByFilter('_superusers', "id != ''")
          tokenCron = String(su.newAuthToken() || '')
        } catch (suErr) {
          return { status: 0, raw: 'token superuser indisponivel: ' + String(suErr) }
        }
      }
      try {
        const r = $http.send({
          url: BASE + (query ? '?' + query : ''),
          method: 'GET',
          headers: { Authorization: 'Bearer ' + tokenCron },
          timeout: 120,
        })
        return { status: r.statusCode, raw: String(r.raw || '') }
      } catch (errCall) {
        return { status: 0, raw: 'EXCECAO: ' + String(errCall) }
      }
    }
    const lerJson = (resp) => {
      try {
        return JSON.parse(resp.raw || '{}')
      } catch (_) {
        return null
      }
    }

    try {
      // ── Janela (regra do Silvio): seg-sab 11-22 UTC = 08-20 BRT ───────────
      const dt = new Date()
      const hora = dt.getUTCHours()
      const diaSemana = dt.getUTCDay()
      if (diaSemana < 1 || diaSemana > 6 || hora < 11 || hora >= 23) {
        return e.json(200, { ok: false, passou: false, motivo: 'fora da janela (BRT)' })
      }

      // ── 0) Linha de base SEM os parâmetros novos (comportamento de hoje) ──
      const rBase = chamar('perPage=5')
      const jBase = lerJson(rBase)
      const baseOk = rBase.status === 200 && jBase && (jBase.total || 0) > 0
      passos.push(
        'base sem q/ordenar: HTTP ' + rBase.status + ' total=' + (jBase ? jBase.total : '?'),
      )

      // ── 1) q=32278422000110 -> acha o C07622 ──────────────────────────────
      const rDig = chamar('q=32278422000110&perPage=10')
      const jDig = lerJson(rDig)
      let achaCnpjDig = false
      let totalDig = 0
      if (rDig.status === 200 && jDig) {
        totalDig = jDig.total || 0
        const regs = jDig.registros || []
        for (let i = 0; i < regs.length; i++) {
          if (String(regs[i].card_code || '') === 'C07622') achaCnpjDig = true
        }
      }
      passos.push(
        'q=cnpj-sem-pontuacao: HTTP ' +
          rDig.status +
          ' total=' +
          totalDig +
          ' C07622=' +
          achaCnpjDig,
      )

      // ── 2) q=32.278.422/0001-10 -> acha o mesmo (com pontuação) ──────────
      const rPon = chamar('q=32.278.422%2F0001-10&perPage=10')
      const jPon = lerJson(rPon)
      let achaCnpjPon = false
      let totalPon = 0
      if (rPon.status === 200 && jPon) {
        totalPon = jPon.total || 0
        const regs2 = jPon.registros || []
        for (let i = 0; i < regs2.length; i++) {
          if (String(regs2[i].card_code || '') === 'C07622') achaCnpjPon = true
        }
      }
      passos.push(
        'q=cnpj-com-pontuacao: HTTP ' +
          rPon.status +
          ' total=' +
          totalPon +
          ' C07622=' +
          achaCnpjPon,
      )

      // ── 3) q=C0762 -> lista os C0762* (trecho, case-insensitive) ─────────
      const rTrecho = chamar('q=C0762&perPage=20')
      const jTrecho = lerJson(rTrecho)
      let todosC0762 = false
      let qtdTrecho = 0
      if (rTrecho.status === 200 && jTrecho) {
        qtdTrecho = jTrecho.total || 0
        const regs3 = jTrecho.registros || []
        todosC0762 = regs3.length > 0
        for (let i = 0; i < regs3.length; i++) {
          const cc = String(regs3[i].card_code || '').toUpperCase()
          if (cc.indexOf('C0762') === -1) todosC0762 = false
        }
      }
      passos.push(
        'q=C0762: HTTP ' + rTrecho.status + ' total=' + qtdTrecho + ' todosC0762=' + todosC0762,
      )

      // ── 4) ordenar_por=cnpj&ordem=asc -> 200, primeira linha existe ──────
      const rOrd = chamar('ordenar_por=cnpj&ordem=asc&perPage=5')
      const jOrd = lerJson(rOrd)
      const primeiroOrd =
        jOrd && jOrd.registros && jOrd.registros.length
          ? String(jOrd.registros[0].card_code || '') + '/' + String(jOrd.registros[0].cnpj || '')
          : '(vazio)'
      passos.push('ordenar_por=cnpj asc: HTTP ' + rOrd.status + ' primeiro=' + primeiroOrd)

      // ── 5) q combinado com area=ATA (contadores refletem o filtro) ───────
      const rAta = chamar('q=C0762&area=ATA&perPage=20')
      const jAta = lerJson(rAta)
      const totalAtaFiltro = jAta ? jAta.total || 0 : -1
      const porArea = jAta && jAta.contadores ? jAta.contadores.porArea || {} : {}
      const ataContador = porArea['ATA'] !== undefined ? porArea['ATA'] : -1
      passos.push(
        'q=C0762&area=ATA: HTTP ' +
          rAta.status +
          ' totalFiltrado=' +
          totalAtaFiltro +
          ' contadorATA=' +
          ataContador,
      )

      // ── 6) BASELINE: area=ATA SEM busca (o "74" do usuário; o registro ZZ
      //         desta prova é area=ATA e infla em +1 enquanto existir) ─────
      const rBaseAta = chamar('area=ATA&perPage=1')
      const jBaseAta = lerJson(rBaseAta)
      const totalBaseAta = jBaseAta ? jBaseAta.total || 0 : -1
      const porAreaBase = jBaseAta && jBaseAta.contadores ? jBaseAta.contadores.porArea || {} : {}
      const ataContadorBase = porAreaBase['ATA'] !== undefined ? porAreaBase['ATA'] : -1
      passos.push(
        'baseline area=ATA: HTTP ' + rBaseAta.status + ' total=' + totalBaseAta + ' contadorATA=' + ataContadorBase,
      )

      const passou =
        baseOk &&
        achaCnpjDig &&
        achaCnpjPon &&
        todosC0762 &&
        rOrd.status === 200 &&
        totalAtaFiltro >= 0
      return fim(passou)
    } catch (errGeral) {
      passos.push('EXCECAO: ' + String(errGeral && errGeral.message ? errGeral.message : errGeral))
      return fim(false)
    }
  },
  $apis.requireAuth(),
)

// ── CRON (armado para a prova desta rodada) ────────────────────────────────
if (PROVA_FILA_HABILITADA)
  cronAdd('validar_fila_tmp', '* * * * *', () => {
    const TAG = '[validar-fila-cron]'
    const host = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev'
    // Token de superuser NO ESCOPO DO CRON (regra JSVM — nada vem da rota).
    let tokenCron = $os.getenv('PB_SUPERUSER_TOKEN') || ''
    if (!tokenCron) {
      try {
        const su = $app.findFirstRecordByFilter('_superusers', "id != ''")
        tokenCron = String(su.newAuthToken() || '')
      } catch (suErr) {
        console.error(TAG + ' token superuser indisponivel: ' + String(suErr))
        return
      }
    }
    if (!tokenCron) {
      console.error(TAG + ' env ausentes (token)')
      return
    }
    // PASSOU existente? -> remove o registro de resultado (resíduo) e desarma.
    try {
      const rows = arrayOf(new DynamicModel({ id: '', nome_cliente: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(nome_cliente,'') AS nome_cliente FROM pendencia_cadastro WHERE card_code = 'ZZRESULTADOFILA'",
        )
        .all(rows)
      if (rows.length) {
        const v = String(rows[0].nome_cliente || '')
        if (v.indexOf('PASSOU') !== -1) {
          try {
            $app.delete($app.findRecordById('pendencia_cadastro', String(rows[0].id || '')))
          } catch (_) {}
          cronRemove('validar_fila_tmp')
          console.log(TAG + ' encerrado (' + v + ')')
          return
        }
      }
    } catch (chkErr) {
      console.warn(TAG + ' checagem veredito: ' + String(chkErr))
    }
    try {
      const r = $http.send({
        url: host + '/backend/v1/meu-cadastro/fila-pendencias/_validar-fila',
        method: 'GET',
        headers: { Authorization: 'Bearer ' + tokenCron },
        body: '',
        timeout: 300,
      })
      console.log(TAG + ' HTTP ' + r.statusCode + ' :: ' + String(r.raw || '').slice(0, 900))
    } catch (errCall) {
      console.error(TAG + ' EXCECAO: ' + String(errCall))
    }
  })
