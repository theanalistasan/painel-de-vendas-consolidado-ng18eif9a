// diag_staging_rota.js — rota TEMPORARIA de diagnostico do vendas_staging.
//
// SOMENTE LEITURA. Nao altera nenhuma linha. Existe porque a migration
// 1742900100 rodou mas o console.log dela nao aparece no log do painel.
//
// Acesso: token de admin|servico (requireRoleRoute inline) OU o segredo
// DIAG_TOKEN. REMOVER este arquivo e o segredo assim que a restauracao
// terminar. Enquanto o segredo existir a rota e' alcancavel; sem ele, 403.
//
// Regra de escopo do JSVM: tudo dentro do callback, nada no topo do arquivo.
routerAdd('GET', '/backend/v1/diag/staging', (e) => {
  // --- autorizacao (inline) ---
  let autorizado = false
  try {
    if (e.hasSuperuserAuth()) autorizado = true
  } catch (_) {}
  if (!autorizado && e.auth) {
    try {
      const r = String(e.auth.get('role') || '')
      if (r === 'admin' || r === 'servico') autorizado = true
    } catch (_) {}
  }
  if (!autorizado) {
    const esperado = $secrets.get('DIAG_TOKEN') || ''
    const recebido = e.request.header.get('X-Diag-Token') || ''
    if (esperado && recebido === esperado) autorizado = true
  }
  if (!autorizado) throw new ApiError(403, 'Acesso restrito.')

  const out = {}
  const q = (sql, model) => {
    const rows = arrayOf(new DynamicModel(model))
    $app.db().newQuery(sql).all(rows)
    return rows
  }

  try {
    const tot = q('SELECT COUNT(*) AS n, COUNT(DISTINCT id) AS d FROM vendas_staging', {
      n: '',
      d: '',
    })
    out.staging_linhas = tot.length ? parseInt(tot[0].n, 10) || 0 : -1
    out.staging_ids_distintos = tot.length ? parseInt(tot[0].d, 10) || 0 : -1
    out.excedente = out.staging_linhas - out.staging_ids_distintos
  } catch (err) {
    out.erro_total = String(err)
  }

  try {
    const v = q('SELECT COUNT(*) AS n FROM vendas', { n: '' })
    out.vendas_linhas = v.length ? parseInt(v[0].n, 10) || 0 : -1
  } catch (err) {
    out.erro_vendas = String(err)
  }

  try {
    const g = q(
      'SELECT COUNT(*) AS n FROM (SELECT id FROM vendas_staging GROUP BY id HAVING COUNT(*) > 1)',
      { n: '' },
    )
    out.ids_repetidos = g.length ? parseInt(g[0].n, 10) || 0 : -1
  } catch (err) {
    out.erro_grupos = String(err)
  }

  try {
    const top = q(
      'SELECT id, COUNT(*) AS qtd FROM vendas_staging GROUP BY id ' +
        'HAVING COUNT(*) > 1 ORDER BY COUNT(*) DESC, id LIMIT 15',
      { id: '', qtd: '' },
    )
    out.top_repetidos = []
    for (let i = 0; i < top.length; i++) {
      out.top_repetidos.push({ id: String(top[i].id), qtd: parseInt(top[i].qtd, 10) || 0 })
    }
  } catch (err) {
    out.erro_top = String(err)
  }

  // Duas linhas do mesmo id sao identicas? Compara o conteudo de negocio.
  try {
    const dif = q(
      'SELECT COUNT(*) AS n FROM (SELECT id FROM vendas_staging GROUP BY id ' +
        'HAVING COUNT(*) > 1 AND COUNT(DISTINCT ' +
        "COALESCE(codigo_item,'')||'|'||COALESCE(numero_documento_netsales,'')||'|'||" +
        "COALESCE(numero_nfe,'')||'|'||COALESCE(numero_linha,'')||'|'||" +
        "COALESCE(total_linha,'')||'|'||COALESCE(data_lancamento,'')||'|'||" +
        "COALESCE(quantidade,'')||'|'||COALESCE(codigo_cliente,''))) > 1",
      { n: '' },
    )
    out.ids_repetidos_conteudo_diferente = dif.length ? parseInt(dif[0].n, 10) || 0 : -1
  } catch (err) {
    out.erro_conteudo = String(err)
  }

  // Janela ativa: o swap so copia linhas a partir de 2019-01-01
  try {
    const w = q(
      'SELECT COUNT(*) AS n FROM vendas_staging ' +
        "WHERE SUBSTR(TRIM(COALESCE(data_lancamento,'')),1,10) >= '2019-01-01'",
      { n: '' },
    )
    out.linhas_na_janela = w.length ? parseInt(w[0].n, 10) || 0 : -1
  } catch (err) {
    out.erro_janela = String(err)
  }

  // Tipos das colunas id nas duas tabelas (INTEGER vs TEXT muda a estrategia)
  try {
    const ddl = q(
      "SELECT name, COALESCE(sql,'') AS sql FROM sqlite_master " +
        "WHERE type='table' AND name IN ('vendas_staging','vendas')",
      { name: '', sql: '' },
    )
    out.pk_tipo = {}
    for (let i = 0; i < ddl.length; i++) {
      const s = String(ddl[i].sql)
      const m = s.match(/CREATE TABLE[^(]*\(([\s\S]*?)\)/i)
      const primeira = m ? m[1].split(',')[0] : ''
      out.pk_tipo[String(ddl[i].name)] = primeira.replace(/\s+/g, ' ').trim().slice(0, 120)
    }
  } catch (err) {
    out.erro_ddl = String(err)
  }

  return e.json(200, out)
})
