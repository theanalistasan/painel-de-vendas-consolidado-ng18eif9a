// POST /backend/v1/netsales/corrige_replicado
//
// CORRIGE o imposto replicado nas linhas repetidas do mesmo item (achado em
// 22/12/2026). O netsales_backfill_impostos.js agrega o tributo POR ITEM e
// grava o total em TODAS as linhas daquele item na nota. Nota com o mesmo
// codigo de item em N linhas fica com o tributo multiplicado por N.
//
// O que faz: em cada grupo (nota, item) com n>1 linha, reparte o total de cada
// codigo imp_* pelo peso da linha:
//   - todas as linhas com o mesmo total_nf_sem_frete -> 1/n
//   - total_nf_sem_frete diferente -> proporcional ao total_nf_sem_frete
// A ultima linha do grupo fecha a soma (evita sobra de centavo).
// NAO toca em quantidade, total_linha, total_nf_sem_frete nem valor_liquido.
//
// Body: {"ano":"2026","aplicar":true}   (sem aplicar = so mede)
routerAdd('POST', '/backend/v1/netsales/corrige_replicado', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    if (k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}

  const ano = String(body.ano || '2026')
  const aplicar = body.aplicar === true || body.aplicar === 'true'
  if (!/^[0-9]{4}$/.test(ano)) {
    return e.json(400, { success: false, error: 'ano invalido' })
  }
  const COD = [
    'imp_10',
    'imp_13',
    'imp_16',
    'imp_19',
    'imp_21',
    'imp_24',
    'imp_25',
    'imp_26',
    'imp_27',
    'imp_28',
    'imp_29',
    'imp_30',
    'imp_39',
  ]

  const de = ano + '-01-01'
  const ate = String(parseInt(ano, 10) + 1) + '-01-01'

  const processa = (coll, chaveCampo, filtro) => {
    const gv = arrayOf(new DynamicModel({ ch: '', it: '', n: '' }))
    try {
      $app
        .db()
        .newQuery(
          'SELECT ' +
            chaveCampo +
            ' AS ch, codigo_item AS it, COUNT(*) AS n ' +
            'FROM ' +
            coll +
            ' WHERE ' +
            filtro +
            ' AND COALESCE(imp_10,0) > 0 ' +
            ' GROUP BY ' +
            chaveCampo +
            ', codigo_item HAVING COUNT(*) > 1',
        )
        .all(gv)
    } catch (err) {
      return { erro: String(err && err.message ? err.message : err) }
    }

    let grupos = 0
    let linhas = 0
    let sobre = 0

    for (let gi = 0; gi < gv.length; gi++) {
      const rows = arrayOf(
        new DynamicModel({
          id: '',
          sf: '',
          i0: '',
          i1: '',
          i2: '',
          i3: '',
          i4: '',
          i5: '',
          i6: '',
          i7: '',
          i8: '',
          i9: '',
          i10: '',
          i11: '',
          i12: '',
        }),
      )
      try {
        $app
          .db()
          .newQuery(
            'SELECT id AS id, COALESCE(total_nf_sem_frete,0) AS sf, ' +
              'COALESCE(imp_10,0) AS i0, COALESCE(imp_13,0) AS i1, ' +
              'COALESCE(imp_16,0) AS i2, COALESCE(imp_19,0) AS i3, ' +
              'COALESCE(imp_21,0) AS i4, COALESCE(imp_24,0) AS i5, ' +
              'COALESCE(imp_25,0) AS i6, COALESCE(imp_26,0) AS i7, ' +
              'COALESCE(imp_27,0) AS i8, COALESCE(imp_28,0) AS i9, ' +
              'COALESCE(imp_29,0) AS i10, COALESCE(imp_30,0) AS i11, ' +
              'COALESCE(imp_39,0) AS i12 ' +
              'FROM ' +
              coll +
              ' WHERE ' +
              filtro +
              ' AND ' +
              chaveCampo +
              ' = {:ch} AND codigo_item = {:it}',
          )
          .bind({ ch: gv[gi].ch, it: gv[gi].it })
          .all(rows)
      } catch (_) {
        continue
      }
      const n = rows.length
      if (n < 2) continue

      const somaSf = rows.reduce((s, r) => s + (parseFloat(r.sf) || 0), 0)
      const minSf = rows.reduce((m, r) => Math.min(m, parseFloat(r.sf) || 0), Infinity)
      const maxSf = rows.reduce((m, r) => Math.max(m, parseFloat(r.sf) || 0), -Infinity)
      const iguais = Math.abs(maxSf - minSf) < 0.01

      const tot = []
      for (let c = 0; c < COD.length; c++) {
        tot.push(Math.round((parseFloat(rows[0]['i' + c]) || 0) * 100))
      }

      grupos++
      for (let c = 0; c < COD.length; c++) {
        if (tot[c] === 0) continue
        sobre += (tot[c] * (n - 1)) / 100
      }

      if (!aplicar) {
        linhas += n
        continue
      }

      const acc = []
      for (let c = 0; c < COD.length; c++) acc.push(0)
      try {
        $app.runInTransaction((tx) => {
          for (let i = 0; i < n; i++) {
            const sf = parseFloat(rows[i].sf) || 0
            const peso = iguais ? 1 / n : somaSf > 0 ? sf / somaSf : 1 / n
            const sets = []
            const params = { id: rows[i].id }
            for (let c = 0; c < COD.length; c++) {
              let v
              if (i === n - 1) {
                v = tot[c] - acc[c]
              } else {
                v = Math.round(tot[c] * peso)
                acc[c] += v
              }
              sets.push(COD[c] + ' = {:v' + c + '}')
              params['v' + c] = v / 100
            }
            tx.db()
              .newQuery('UPDATE ' + coll + ' SET ' + sets.join(', ') + ' WHERE id = {:id}')
              .bind(params)
              .execute()
            linhas++
          }
        })
      } catch (err) {
        return { erro: 'update ' + String(gv[gi].ch) + ': ' + String(err) }
      }
    }

    return {
      grupos: grupos,
      linhas: linhas,
      sobrevalor: Math.round(sobre * 100) / 100,
    }
  }

  const resumo = {}
  try {
    resumo.vendas = processa(
      'vendas',
      'numero_sap',
      "data_lancamento >= '" +
        de +
        "' AND data_lancamento < '" +
        ate +
        "' AND tipo_documento = 'NF'",
    )
    resumo.netsales = processa(
      'netsales',
      'chave_documento',
      "docdate >= '" + de + "' AND docdate < '" + ate + "'",
    )
  } catch (err) {
    return e.json(500, { success: false, error: String(err) })
  }

  return e.json(200, { success: true, aplicar: aplicar, ano: ano, resumo: resumo })
})
