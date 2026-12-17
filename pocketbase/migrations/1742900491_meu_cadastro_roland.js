/// Meu Cadastro Roland — Ciclo 1 (schema apenas, sem dados).
///
/// Cria 5 coleções novas, TODAS VAZIAS (regra crítica do Silvio: nenhum número
/// inventado — só preenchidas por importação futura):
///   - portal_acesso: tokens de link mágico do portal do cliente (72h, ciclo 3)
///   - portal_sessao: sessões do portal do cliente (ciclo 3)
///   - proposta_cliente: reconciliação cadastral SAP × Cliente (ciclos 2/3)
///   - cobranca_vendedor: cobrança de atualizações por vendedor (ciclo 4)
///   - indicador_etapa: 11 indicadores da reconciliação (fonte da Visão geral)
///
/// NÃO cria seed, exemplo nem backfill. Não toca em coleções existentes.
///
/// Regras de acesso: leitura para qualquer usuário autenticado do Painel;
/// escrita bloqueada na API por enquanto (importações virão em outro ciclo —
/// serão habilitadas junto com os hooks de importação, via migration própria).
migrate(
  (app) => {
    const leitura = "@request.auth.id != ''"

    const definir = (nome, campos, indexes) => {
      // Idempotente por design do ciclo: se já existir (re-apply), sai sem erro.
      try {
        app.findCollectionByNameOrId(nome)
        return
      } catch (_) {}
      const collection = new Collection({
        name: nome,
        type: 'base',
        listRule: leitura,
        viewRule: leitura,
        createRule: null,
        updateRule: null,
        deleteRule: null,
        fields: campos,
        indexes: indexes,
      })
      app.save(collection)
    }

    definir(
      'portal_acesso',
      [
        { name: 'card_code', type: 'text', required: true },
        { name: 'token', type: 'text', required: true },
        { name: 'canal', type: 'text' },
        { name: 'enviado_em', type: 'date' },
        { name: 'expira_em', type: 'date' },
        { name: 'usado_em', type: 'date' },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      [
        'CREATE UNIQUE INDEX idx_pa_token ON portal_acesso (token)',
        'CREATE INDEX idx_pa_card_code ON portal_acesso (card_code)',
        'CREATE INDEX idx_pa_expira_em ON portal_acesso (expira_em)',
      ],
    )

    definir(
      'portal_sessao',
      [
        { name: 'token', type: 'text', required: true },
        { name: 'card_code', type: 'text', required: true },
        { name: 'iniciada_em', type: 'date' },
        { name: 'ultimo_acesso', type: 'date' },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      [
        'CREATE INDEX idx_ps_token ON portal_sessao (token)',
        'CREATE INDEX idx_ps_card_code ON portal_sessao (card_code)',
        'CREATE INDEX idx_ps_ultimo_acesso ON portal_sessao (ultimo_acesso)',
      ],
    )

    definir(
      'proposta_cliente',
      [
        { name: 'card_code', type: 'text', required: true },
        { name: 'campo', type: 'text', required: true },
        { name: 'valor_sap', type: 'text' },
        { name: 'valor_cliente', type: 'text' },
        { name: 'enviado_em', type: 'date' },
        { name: 'status', type: 'text' },
        { name: 'aprovador', type: 'text' },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      [
        'CREATE INDEX idx_pc_card_campo ON proposta_cliente (card_code, campo)',
        'CREATE INDEX idx_pc_status ON proposta_cliente (status)',
        'CREATE INDEX idx_pc_enviado_em ON proposta_cliente (enviado_em)',
      ],
    )

    definir(
      'cobranca_vendedor',
      [
        { name: 'vendedor', type: 'text', required: true },
        { name: 'periodo', type: 'text', required: true },
        { name: 'pendentes', type: 'number' },
        { name: 'contatados', type: 'number' },
        { name: 'atualizados', type: 'number' },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      [
        'CREATE INDEX idx_cv_vendedor_periodo ON cobranca_vendedor (vendedor, periodo)',
        'CREATE INDEX idx_cv_periodo ON cobranca_vendedor (periodo)',
      ],
    )

    definir(
      'indicador_etapa',
      [
        { name: 'etapa', type: 'text', required: true },
        { name: 'indicador', type: 'text', required: true },
        { name: 'valor', type: 'number' },
        { name: 'meta', type: 'number' },
        { name: 'medido_em', type: 'date' },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      [
        'CREATE UNIQUE INDEX idx_ie_etapa_indicador_medido ON indicador_etapa (etapa, indicador, medido_em)',
        'CREATE INDEX idx_ie_etapa ON indicador_etapa (etapa)',
        'CREATE INDEX idx_ie_medido_em ON indicador_etapa (medido_em)',
      ],
    )
  },
  (app) => {
    const nomes = [
      'portal_acesso',
      'portal_sessao',
      'proposta_cliente',
      'cobranca_vendedor',
      'indicador_etapa',
    ]
    nomes.forEach((nome) => {
      try {
        const col = app.findCollectionByNameOrId(nome)
        app.delete(col)
      } catch (_) {}
    })
  },
)
