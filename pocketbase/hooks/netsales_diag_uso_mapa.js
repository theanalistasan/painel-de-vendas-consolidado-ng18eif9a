// POST /backend/v1/netsales/diag_uso_mapa  (SOMENTE LEITURA no SAP)
//
// CONTEXTO (11/12/2026). O Silvio pesquisou no NetSales e no RacNew e disse:
// "no campo Usage nao aparece 36" — a coluna do RELATORIO so mostra nomes.
//
// E ja esta provado por sonda direta na tabela: a INV1."Usage" das nossas notas
// devolve o NUMERO (DocEntry 96902 -> Usage 36; 96901 -> 36). Ou seja:
//   - no ERP, o campo e CODIGO numerico;
//   - no RELATORIO, aparece traduzido para nome.
//
// O que falta e a TRADUCAO OFICIAL: qual nome corresponde ao codigo 36. Hoje o
// mapa 36 -> "VENDA DE MERCADORIA" vem de uma inferencia (comentario do coletor,
// 93,5% das linhas, CFOP de venda). Se o rotulo estiver errado, reconsolidar
// marcaria como venda algo que nao e venda — entao esta rota vai atras da fonte.
//
// COMO: o relatorio NetSales e uma CONSULTA SALVA no SAP (ver SKILL: caminho
// Ferramentas > Consultas > Gerenciador de Consultas > Comercial). Lendo o texto
// dessa consulta, aparece o JOIN/CASE que traduz o Usage — a fonte da verdade.
//
// Resposta: lista das consultas salvas + o SQL (recortado) das que falarem de Net
// Sales, para eu procurar a traducao do Usage.
routerAdd('POST', '/backend/v1/netsales/diag_uso_mapa', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  const SAP_URL = String(
    $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
  ).replace(/\/+$/, '')
  const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
  const SAP_USER = $secrets.get('SAP_B1_USER') || ''
  const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''
  if (!SAP_USER || !SAP_PASS) {
    return e.json(500, { success: false, motivo: 'segredos SAP ausentes' })
  }

  let sid = ''
  const sl = (method, path, timeout) => {
    const headers = { 'Content-Type': 'application/json' }
    if (sid) headers.Cookie = 'B1SESSION=' + sid
    try {
      const res = $http.send({
        url: SAP_URL + path,
        method: method,
        headers: headers,
        timeout: timeout || 60,
      })
      return { status: Number(res.statusCode) || 0, raw: String(res.raw || '') }
    } catch (err) {
      return { status: -1, raw: String(err.message || err) }
    }
  }

  try {
    const lg = $http.send({
      url: SAP_URL + '/Login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
      timeout: 45,
    })
    if (lg.statusCode !== 200) {
      return e.json(502, { success: false, etapa: 'login', http: lg.statusCode })
    }
    sid = lg.json && lg.json.SessionId ? String(lg.json.SessionId) : ''
  } catch (err) {
    return e.json(502, { success: false, etapa: 'login', erro: String(err.message || err) })
  }

  const out = { success: true, consultas: [], candidatas: [] }

  // 1) Lista das consultas salvas (paginando de 100 em 100).
  let skip = 0
  let achou = 0
  let erroLista = null
  for (let pagina = 0; pagina < 12; pagina++) {
    const r = sl('GET', '/SQLQueries?$top=100&$skip=' + skip + '&$orderby=SqlCode', 60)
    if (r.status !== 200) {
      erroLista = { http: r.status, sap: String(r.raw).slice(0, 300) }
      break
    }
    let vals = []
    try {
      vals = JSON.parse(r.raw || '{}').value || []
    } catch (_) {
      vals = []
    }
    if (!vals.length) break
    for (let i = 0; i < vals.length; i++) {
      const cod = String(vals[i].SqlCode || '')
      const nome = String(vals[i].SqlName || '')
      achou++
      out.consultas.push({ codigo: cod, nome: nome })
      // Candidatas: qualquer coisa que cheire a Net Sales / venda.
      if (/net[\s_.-]*sales/i.test(nome) || /net[\s_.-]*sales/i.test(cod)) {
        out.candidatas.push({ codigo: cod, nome: nome })
      }
    }
    skip += vals.length
    if (vals.length < 100) break
  }
  out.total_consultas = achou
  if (erroLista) out.erro_lista = erroLista

  // 2) Texto das candidatas: e ali que deve estar a traducao do Usage.
  out.textos = []
  for (let i = 0; i < out.candidatas.length && i < 4; i++) {
    const cod = out.candidatas[i].codigo
    const det = sl('GET', "/SQLQueries('" + encodeURIComponent(cod) + "')", 60)
    const item = { codigo: cod, nome: out.candidatas[i].nome, http: det.status }
    if (det.status === 200) {
      try {
        const j = JSON.parse(det.raw || '{}')
        const texto = String(j.SqlText || '')
        item.tamanho = texto.length
        // Recorta só as partes onde o Usage aparece, para a resposta nao ficar
        // gigante e o dado relevante ficar evidente.
        const linhas = texto.split(/\r?\n/)
        const trechos = []
        for (let k = 0; k < linhas.length; k++) {
          if (/usage|ousg|u_?uso/i.test(linhas[k])) {
            trechos.push({ linha: k + 1, texto: linhas[k].trim().slice(0, 400) })
            if (trechos.length >= 25) break
          }
        }
        item.trechos_com_usage = trechos
        item.sql_integral = texto.length <= 6000 ? texto : texto.slice(0, 6000)
      } catch (_) {
        item.erro = 'JSON invalido'
      }
    } else {
      item.sap = String(det.raw).slice(0, 300)
    }
    out.textos.push(item)
  }

  try {
    sl('POST', '/Logout', 15)
  } catch (_) {}

  return e.json(200, out)
})
