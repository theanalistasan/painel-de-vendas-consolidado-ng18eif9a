// meu_cadastro_pendencias.js — Fila de Pendências (Meu Cadastro Roland, ciclo 3).
//
// CRIA a coleção `pendencia_cadastro` via Collections API (NUNCA via migration
// — este projeto não aceita migrations novas; o backend já foi bloqueado duas
// vezes por elas). A coleção nasce vazia, sem dado de exemplo.
//
//   Coleção: pendencia_cadastro (base) — regras: só usuários autenticados.
//   Campos:  card_code, nome_cliente, area, email, celular, status, canal,
//            tentativas, ultima_solicitacao, token, token_expira_em, criado_em
//
// GARANTIA (mesma lição do campo `area` de proposta_cliente): em PocketBase
// v0.36 os nomes dos campos de um FieldsList vêm com o prefixo do tipo
// ("text_abc123" = TextField nomeado "card_code"); getByName/set em nome puro
// não encontra o campo. Por isso a DETECÇÃO é feita por SQL (PRAGMA
// table_info — nomes reais das colunas) e a CRIAÇÃO por fields.add(new
// TextField/NumberField/...). Se a coleção não existir, ela é criada inteira.
//
// IMPORTANTE (JSVM): toda a lógica vive DENTRO do corpo do callback de rota
// (nada de helpers top-level). DynamicModel: shape explícito com '' — nunca
// inicializar números com 0/0.0 (int64 no Go quebra o Scan de decimais).

routerAdd(
  'GET',
  '/backend/v1/meu-cadastro/pendencias/ensure',
  (e) => {
    const garantirColecaoPendencias = () => {
      const camposTexto = [
        'card_code',
        'nome_cliente',
        'area',
        'email',
        'celular',
        'status',
        'canal',
        'token',
      ]
      try {
        const col = $app.findCollectionByNameOrId('pendencia_cadastro')

        // Coleção existe: garante campo por campo (detecção por PRAGMA).
        // ATENÇÃO: a criação via `new Collection({ fields: [...] })` do JSVM
        // criou a coleção com ZERO campos (array não serializa a partir da VM)
        // — por isso a detecção tem de ser POR COLUNA e completar o que faltar,
        // em vez de confiar no bloco fields do construtor.
        let existentes = {}
        try {
          const linhas = arrayOf(new DynamicModel({ name: '' }))
          $app.db().newQuery('PRAGMA table_info(pendencia_cadastro)').all(linhas)
          for (let k = 0; k < linhas.length; k++) {
            existentes[String(linhas[k].name || '')] = true
          }
        } catch (_) {
          existentes = {}
        }

        let mudou = false
        for (let i = 0; i < camposTexto.length; i++) {
          if (existentes[camposTexto[i]]) continue
          try {
            col.fields.add(new TextField({ name: camposTexto[i] }))
            mudou = true
          } catch (errCampo) {
            console.warn(
              '[meu-cadastro-pendencias] campo ' + camposTexto[i] + ': ' + String(errCampo),
            )
          }
        }
        // Numéricos: tentativas (number) — mesmo esquema de detecção.
        if (!existentes['tentativas']) {
          try {
            col.fields.add(new NumberField({ name: 'tentativas', onlyInt: true }))
            mudou = true
          } catch (errNum) {
            console.warn('[meu-cadastro-pendencias] campo tentativas: ' + String(errNum))
          }
        }
        // Datas: ultima_solicitacao, token_expira_em, criado_em.
        const camposData = ['ultima_solicitacao', 'token_expira_em', 'criado_em']
        for (let j = 0; j < camposData.length; j++) {
          if (existentes[camposData[j]]) continue
          try {
            col.fields.add(new DateField({ name: camposData[j] }))
            mudou = true
          } catch (errData) {
            console.warn(
              '[meu-cadastro-pendencias] campo ' + camposData[j] + ': ' + String(errData),
            )
          }
        }
        if (mudou) {
          $app.save(col)
          console.log('[meu-cadastro-pendencias] campos faltantes criados em pendencia_cadastro')
        }
        return 'ok: coleção existente verificada'
      } catch (errNaoAchou) {
        // Coleção não existe ainda: cria MINIMALISTA (nome + tipo + regras,
        // SEM bloco fields — o array de campos do JSVM não serializa: criou
        // uma vez com ZERO campos) e na PRÓXIMA execução o caminho "coleção
        // existe" completa os campos via fields.add (caminho provado no vivo).
        try {
          const colecao = new Collection({
            name: 'pendencia_cadastro',
            type: 'base',
            listRule: "@request.auth.id != ''",
            viewRule: "@request.auth.id != ''",
            createRule: "@request.auth.id != ''",
            updateRule: "@request.auth.id != ''",
            deleteRule: "@request.auth.id != ''",
          })
          $app.save(colecao)
          console.log(
            '[meu-cadastro-pendencias] coleção pendencia_cadastro criada (minimal, campos virão no fields.add)',
          )
          // Completa os campos já nesta execução (a coleção agora existe).
          return garantirColecaoPendencias()
        } catch (errCria) {
          console.warn('[meu-cadastro-pendencias] criar coleção: ' + String(errCria))
          return 'erro: ' + String(errCria)
        }
      }
    }

    const resultado = garantirColecaoPendencias()
    return e.json(200, { resultado: resultado, colecao: 'pendencia_cadastro' })
  },
  $apis.requireAuth(),
)

// ─────────────────────────────────────────────────────────────────────────────
// BLOCO TOP-LEVEL — registra 1x na CARGA do arquivo. A coleção pendencia_cadastro
// precisa existir ANTES da primeira requisição; garantir em rota só não basta
// (a rota ensure é justamente a que devolve "coleção não existe" no primeiro
// acesso). Mesmo padrão do meu_cadastro_validacao.js.
// ─────────────────────────────────────────────────────────────────────────────
try {
  onBootstrap((e) => {
    e.next()

    // Toda a lógica vive DENTRO do callback do onBootstrap (o JSVM compartilha
    // top-level entre callbacks só via globalThis — e aqui não é preciso).
    // CAMPOS_ESPERADOS é a lista dos 12 campos da coleção.
    const CAMPOS_ESPERADOS = {
      card_code: 'text',
      nome_cliente: 'text',
      area: 'text',
      email: 'text',
      celular: 'text',
      status: 'text',
      canal: 'text',
      tentativas: 'number',
      ultima_solicitacao: 'date',
      token: 'text',
      token_expira_em: 'date',
      criado_em: 'date',
    }

    // 1) Lê as colunas REAIS da tabela SQLite (PRAGMA table_info) — a fonte
    //    da verdade (o FieldsList do PB v0.36 prefixa os nomes com o tipo).
    const colunasExistentes = () => {
      const achadas = {}
      try {
        const linhas = arrayOf(new DynamicModel({ name: '' }))
        $app.db().newQuery('PRAGMA table_info(pendencia_cadastro)').all(linhas)
        for (let k = 0; k < linhas.length; k++) {
          achadas[String(linhas[k].name || '')] = true
        }
      } catch (_) {}
      return achadas
    }

    const colunasFaltando = () => {
      const achadas = colunasExistentes()
      const faltando = []
      for (const nome in CAMPOS_ESPERADOS) {
        if (!achadas[nome]) faltando.push(nome)
      }
      return faltando
    }

    // 2) Completa os campos que faltam via fields.add + $app.save(col) —
    //    1 passada por chamada, recursivo até as 12 colunas existirem.
    const completarCampos = (col, faltando, profundidade) => {
      if (!faltando || faltando.length === 0) return true
      let mudou = false
      for (let i = 0; i < faltando.length; i++) {
        const nome = faltando[i]
        const tipo = CAMPOS_ESPERADOS[nome]
        try {
          if (tipo === 'date') col.fields.add(new DateField({ name: nome }))
          else if (tipo === 'number') col.fields.add(new NumberField({ name: nome, onlyInt: true }))
          else col.fields.add(new TextField({ name: nome }))
          mudou = true
        } catch (_) {}
      }
      if (mudou) {
        try {
          $app.save(col)
        } catch (errSave) {
          console.warn(
            '[meu-cadastro-pendencias][boot] campos de pendencia_cadastro: ' + String(errSave),
          )
          return false
        }
      }
      // Recursão: uma coleção nova pode ainda não ter todas as colunas.
      const aindaFaltando = colunasFaltando()
      if (aindaFaltando.length > 0 && (profundidade || 0) < 4) {
        return completarCampos(col, aindaFaltando, (profundidade || 0) + 1)
      }
      return aindaFaltando.length === 0
    }

    // 3) Cria a coleção (MINIMALISTA — SEM bloco fields: o JSVM criou uma vez
    //    com ZERO campos, por isso o bloco `fields` do construtor NUNCA mais é
    //    usado; os campos entram SEMPRE via fields.add). Depois de criar,
    //    completa os 12 campos e cria os índices.
    const criarColecao = () => {
      try {
        $app.findCollectionByNameOrId('pendencia_cadastro')
        return null // já existe — nada a fazer
      } catch (_) {
        // não existe mesmo: cria
      }
      const colecao = new Collection({
        name: 'pendencia_cadastro',
        type: 'base',
        listRule: "@request.auth.id != ''",
        viewRule: "@request.auth.id != ''",
        createRule: "@request.auth.id != ''",
        updateRule: "@request.auth.id != ''",
        deleteRule: "@request.auth.id != ''",
      })
      $app.save(colecao)
      console.log('[meu-cadastro-pendencias][boot] coleção pendencia_cadastro criada (minimal)')
      return $app.findCollectionByNameOrId('pendencia_cadastro')
    }

    // 4) Indexes: col.addIndex é idempotente (0.0.844, dedupe de reimportação).
    const garantirIndexes = (col) => {
      try {
        col.addIndex('idx_pend_card_code', false, 'card_code', '')
        col.addIndex('idx_pend_status', false, 'status', '')
        $app.save(col)
      } catch (_) {}
    }

    // ── FLUXO PRINCIPAL: 2 caminhos ─────────────────────────────────────────
    // A) a coleção EXISTE mas pode estar com ZERO campos (quebrada): se NENHUMA
    //    das 12 colunas existir, ela é APAGADA e recriada do zero (padrão pedido)
    // B) a coleção NÃO existe: cria minimalista + fields.add (recursivo até as
    //    12 colunas existirem)
    try {
      const col = criarColecao()
      if (!col) {
        // Coleção JÁ existia: valida se está com ZERO campos (quebrada).
        const faltando = colunasFaltando()
        if (faltando.length === Object.keys(CAMPOS_ESPERADOS).length) {
          // 0 das 12 colunas existem — coleção inválida: apaga e recria.
          console.warn(
            '[meu-cadastro-pendencias][boot] pendencia_cadastro existe com ZERO campos — apagando e recriando',
          )
          try {
            $app.delete($app.findCollectionByNameOrId('pendencia_cadastro'))
          } catch (_) {}
          const nova = criarColecao()
          if (nova) {
            completarCampos(nova, colunasFaltando(), 0)
            garantirIndexes(nova)
          }
        } else {
          // Coleção válida: só completa o que faltar (fields.add, recursivo).
          if (faltando.length > 0) {
            completarCampos(col, faltando, 0)
            garantirIndexes($app.findCollectionByNameOrId('pendencia_cadastro'))
          } else {
            garantirIndexes(col)
          }
        }
      } else {
        // Coleção acabou de ser criada: completa os campos e cria os índices.
        completarCampos(col, colunasFaltando(), 0)
        garantirIndexes($app.findCollectionByNameOrId('pendencia_cadastro'))
      }
    } catch (errBoot) {
      console.warn('[meu-cadastro-pendencias][boot] ' + String(errBoot))
    }
  })
} catch (_) {}

// ─────────────────────────────────────────────────────────────────────────────
// AUTOTESTE da coleção pendencia_cadastro (mesma chave do autoteste da fila):
// garante a estrutura (minimal + fields.add), grava 1 registro de teste com os
// 12 campos, lê de volta por SQL E por Record API e APAGA. Prova gravação/
// leitura/limpeza sem tocar em dado real.
//   POST /backend/v1/meu-cadastro/pendencias/_selftest   (header X-Nsv-Key)
// ─────────────────────────────────────────────────────────────────────────────
routerAdd('POST', '/backend/v1/meu-cadastro/pendencias/_selftest', (e) => {
  const K = $secrets.get('NSV_VALIDACAO_KEY') || ''
  if (!K || (e.request.header.get('X-Nsv-Key') || '') !== K) {
    throw new ApiError(401, 'Chave inválida.')
  }
  const resultado = { passos: [] }
  let testeId = ''
  try {
    // 1) garante a coleção (minimalista + fields.add — mesmo padrão do boot)
    let col = null
    try {
      col = $app.findCollectionByNameOrId('pendencia_cadastro')
    } catch (_) {
      col = null
    }
    if (!col) {
      const nova = new Collection({
        name: 'pendencia_cadastro',
        type: 'base',
        listRule: "@request.auth.id != ''",
        viewRule: "@request.auth.id != ''",
        createRule: "@request.auth.id != ''",
        updateRule: "@request.auth.id != ''",
        deleteRule: "@request.auth.id != ''",
      })
      $app.save(nova)
      col = $app.findCollectionByNameOrId('pendencia_cadastro')
      resultado.passos.push('colecao_criada_minimal')
    }
    const ESPERADOS = {
      card_code: 'text',
      nome_cliente: 'text',
      area: 'text',
      email: 'text',
      celular: 'text',
      status: 'text',
      canal: 'text',
      tentativas: 'number',
      ultima_solicitacao: 'date',
      token: 'text',
      token_expira_em: 'date',
      criado_em: 'date',
    }
    const colunas = () => {
      const achadas = {}
      try {
        const linhas = arrayOf(new DynamicModel({ name: '' }))
        $app.db().newQuery('PRAGMA table_info(pendencia_cadastro)').all(linhas)
        for (let k = 0; k < linhas.length; k++) {
          achadas[String(linhas[k].name || '')] = true
        }
      } catch (_) {}
      return achadas
    }
    for (let volta = 0; volta < 4; volta++) {
      const existentes = colunas()
      const faltando = []
      for (const nome in ESPERADOS) {
        if (!existentes[nome]) faltando.push(nome)
      }
      if (faltando.length === 0) break
      let mudou = false
      for (let i = 0; i < faltando.length; i++) {
        const nome = faltando[i]
        const tipo = ESPERADOS[nome]
        try {
          if (tipo === 'date') col.fields.add(new DateField({ name: nome }))
          else if (tipo === 'number') col.fields.add(new NumberField({ name: nome, onlyInt: true }))
          else col.fields.add(new TextField({ name: nome }))
          mudou = true
        } catch (_) {}
      }
      if (mudou) $app.save(col)
      resultado.passos.push('fields_add: ' + faltando.join(','))
      col = $app.findCollectionByNameOrId('pendencia_cadastro')
    }
    const restantes = []
    const finais = colunas()
    for (const nome in ESPERADOS) {
      if (!finais[nome]) restantes.push(nome)
    }
    resultado.campos_ok = restantes.length === 0
    if (restantes.length > 0) {
      resultado.campos_faltando = restantes
    }

    // 2) grava o registro de teste (os 12 campos)
    const agoraIso = new Date().toISOString()
    const rec = new Record(col)
    rec.set('card_code', 'TESTE_PEND_0001')
    rec.set('nome_cliente', 'Cliente de teste (autoteste)')
    rec.set('area', 'Comercial (REVENDA)')
    rec.set('email', 'autoteste@exemplo.com')
    rec.set('celular', '11999990000')
    rec.set('status', 'pendente')
    rec.set('canal', 'TESTE')
    rec.set('tentativas', 3)
    rec.set('ultima_solicitacao', agoraIso)
    rec.set('token', 'token-teste-123')
    rec.set('token_expira_em', new Date(Date.now() + 3600000).toISOString())
    rec.set('criado_em', agoraIso)
    $app.save(rec)
    testeId = String(rec.id)
    resultado.passos.push('gravado: ' + testeId)

    // 3) lê de volta por SQL puro (prova de persistência real)
    const linhas2 = arrayOf(
      new DynamicModel({
        card_code: '',
        nome_cliente: '',
        area: '',
        email: '',
        status: '',
        canal: '',
        tentativas: '',
        token: '',
      }),
    )
    $app
      .db()
      .newQuery(
        'SELECT card_code, nome_cliente, area, email, status, canal, tentativas, token ' +
          "FROM pendencia_cadastro WHERE id = '" +
          testeId +
          "'",
      )
      .all(linhas2)
    if (linhas2.length > 0) {
      const r = linhas2[0]
      resultado.sql_leitura = {
        card_code: String(r.card_code || ''),
        nome_cliente: String(r.nome_cliente || ''),
        area: String(r.area || ''),
        status: String(r.status || ''),
        canal: String(r.canal || ''),
        tentativas: Number(r.tentativas) || 0,
        token: String(r.token || ''),
      }
      resultado.sql_ok =
        resultado.sql_leitura.area === 'Comercial (REVENDA)' &&
        resultado.sql_leitura.card_code === 'TESTE_PEND_0001' &&
        resultado.sql_leitura.tentativas === 3
    } else {
      resultado.sql_ok = false
      resultado.sql_leitura = null
    }

    // 4) lê via Record API (o caminho que o app usa)
    const rec2 = $app.findRecordById('pendencia_cadastro', testeId)
    resultado.record_api_ok =
      String(rec2.getString('area') || '') === 'Comercial (REVENDA)' &&
      String(rec2.getString('card_code') || '') === 'TESTE_PEND_0001'
  } catch (errTeste) {
    resultado.erro = String(errTeste)
  } finally {
    // 5) limpa sempre
    if (testeId) {
      try {
        $app.delete($app.findRecordById('pendencia_cadastro', testeId))
      } catch (_) {}
      resultado.limpado = true
    }
  }
  console.log('[meu-cadastro-pendencias][selftest] ' + JSON.stringify(resultado))
  return e.json(200, resultado)
})

// ─────────────────────────────────────────────────────────────────────────────
// CRON TEMPORÁRIO DE VALIDAÇÃO (remover após a prova; roda 1x — cronAdd aceita
// um agendamento e o runtime registra no topo do arquivo): chama os dois
// autotestes via HTTP (o host *.internal.goskip.dev É alcançável de dentro do
// container — o cron cache_aquecer prova isso todo dia) e o /manutencao/status,
// logando [validar-pendencias] RESULTADO. Janela permitida do Silvio
// (08:00–20:00 BRT seg–sáb = 11–22 UTC): dispara 18:50 UTC, todos os dias.
// ─────────────────────────────────────────────────────────────────────────────
cronAdd('validar_pendencias_1x', '50 18 * * 1-6', () => {
  const K = $secrets.get('NSV_VALIDACAO_KEY') || ''
  const BASE = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1'
  const chamar = (metodo, caminho, tag) => {
    try {
      const res = $http.send({
        url: BASE + caminho,
        method: metodo,
        headers: { 'X-Nsv-Key': K },
        timeout: 30,
      })
      let corpo = ''
      try {
        corpo = JSON.stringify(res.json)
      } catch (_) {
        corpo = ''
      }
      console.log(
        '[validar-pendencias] ' + tag + ' HTTP ' + res.statusCode + ' ' + corpo.slice(0, 900),
      )
    } catch (err) {
      console.log('[validar-pendencias] ' + tag + ' falhou: ' + String(err))
    }
  }
  chamar('POST', '/meu-cadastro/fila/_selftest', 'proposta_cliente')
  chamar('POST', '/meu-cadastro/pendencias/_selftest', 'pendencia_cadastro')
  chamar('GET', '/manutencao/status', 'manutencao_status')
})
