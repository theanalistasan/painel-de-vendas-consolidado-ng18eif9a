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
    try {
      const col = $app.findCollectionByNameOrId('pendencia_cadastro')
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
      const camposData = ['ultima_solicitacao', 'token_expira_em', 'criado_em']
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
        } catch (_) {}
      }
      if (!existentes['tentativas']) {
        try {
          col.fields.add(new NumberField({ name: 'tentativas', onlyInt: true }))
          mudou = true
        } catch (_) {}
      }
      for (let j = 0; j < camposData.length; j++) {
        if (existentes[camposData[j]]) continue
        try {
          col.fields.add(new DateField({ name: camposData[j] }))
          mudou = true
        } catch (_) {}
      }
      if (mudou) {
        $app.save(col)
        console.log('[meu-cadastro-pendencias][boot] campos de pendencia_cadastro garantidos')
      }
    } catch (naoAchou) {
      // Coleção ainda não existe: cria inteira pela Collections API.
      try {
        const colecao = new Collection({
          name: 'pendencia_cadastro',
          type: 'base',
          listRule: "@request.auth.id != ''",
          viewRule: "@request.auth.id != ''",
          createRule: "@request.auth.id != ''",
          updateRule: "@request.auth.id != ''",
          deleteRule: "@request.auth.id != ''",
          fields: [
            new TextField({ name: 'card_code' }),
            new TextField({ name: 'nome_cliente' }),
            new TextField({ name: 'area' }),
            new TextField({ name: 'email' }),
            new TextField({ name: 'celular' }),
            new TextField({ name: 'status' }),
            new TextField({ name: 'canal' }),
            new NumberField({ name: 'tentativas', onlyInt: true }),
            new DateField({ name: 'ultima_solicitacao' }),
            new TextField({ name: 'token' }),
            new DateField({ name: 'token_expira_em' }),
            new DateField({ name: 'criado_em' }),
          ],
          indexes: [
            'CREATE INDEX idx_pend_card_code ON pendencia_cadastro (card_code)',
            'CREATE INDEX idx_pend_status ON pendencia_cadastro (status)',
          ],
        })
        $app.save(colecao)
        console.log('[meu-cadastro-pendencias][boot] coleção pendencia_cadastro CRIADA (12 campos)')
      } catch (errCria) {
        console.warn('[meu-cadastro-pendencias][boot] criar coleção: ' + String(errCria))
      }
    }
  })
} catch (_) {}
