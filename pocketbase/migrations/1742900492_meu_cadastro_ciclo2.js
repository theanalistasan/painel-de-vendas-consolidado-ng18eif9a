/// Meu Cadastro Roland — Ciclo 2.
///
/// 1) Adiciona o campo `motivo_rejeicao` (texto, opcional) à coleção
///    proposta_cliente — necessário para a rejeição com motivo obrigatório da
///    Fila de validação. Nenhum campo existente é removido ou alterado.
///
/// 2) Semeia a medição REAL de 17/12/2026 do plano de reconciliação cadastral
///    (informada pelo usuário, verbatim) na coleção indicador_etapa — fonte
///    única da Visão geral. Nenhum outro número é criado aqui: novas medições
///    entram por importação futura (novos registros com medido_em novo).
///
/// Idempotente: seed só grava se o registro da mesma etapa+indicador+medido_em
/// ainda não existir (o índice único idx_ie_etapa_indicador_medido protege).
migrate(
  (app) => {
    // ---- 1) motivo_rejeicao em proposta_cliente -----------------------------
    const proposta = app.findCollectionByNameOrId('proposta_cliente')
    if (!proposta.fields.getByName('motivo_rejeicao')) {
      proposta.fields.add(new TextField({ name: 'motivo_rejeicao', max: 2000 }))
      app.save(proposta)
    }

    // ---- 2) Seed da medição de 17/12/2026 ----------------------------------
    const colecao = app.findCollectionByNameOrId('indicador_etapa')
    const MEDIDO_EM = '2026-12-17 00:00:00.000Z'

    // Etapas 1–11 do plano de reconciliação: nome, status, valor (medição
    // principal), detalhe (texto verbatim do usuário) e base de leitura.
    const etapas = [
      {
        etapa: 'Etapa 1',
        indicador: 'Ignorar inativos e fornecedores',
        status: 'Concluída',
        valor: 7696,
        base: '8.902 clientes antes do filtro',
        detalhe: 'Base após filtro: 7.696 clientes (de 8.902).',
      },
      {
        etapa: 'Etapa 2',
        indicador: 'Inativar CNPJ não ativo na Receita (sem valor em aberto)',
        status: 'Concluída',
        valor: 2354,
        base: '2.357 CNPJs não ativos',
        detalhe:
          '2.354 inativados de 2.357 (2 falhas). Restam 131 irregulares ativos (têm valor em aberto).',
      },
      {
        etapa: 'Etapa 3',
        indicador: 'Normalizar cadastro de Cliente Potencial (cLid)',
        status: 'Concluída',
        valor: 2131,
        base: 'Clientes Potenciais (cLid)',
        detalhe: '2.131 cadastros normalizados.',
      },
      {
        etapa: 'Etapa 4',
        indicador: 'Normalizar cadastro de Cliente sem nota',
        status: 'Concluída',
        valor: 848,
        base: 'Clientes sem nota',
        detalhe: '848 convertidos para cLid; 14 bloqueados pelo SAP.',
      },
      {
        etapa: 'Etapa 5',
        indicador: 'Normalizar com nota e semelhança de nome >= 0,90',
        status: 'Pendente',
        valor: 1810,
        base: 'Clientes com nota e semelhança >= 0,90',
        detalhe: '1.810 identificados, nenhum gravado.',
      },
      {
        etapa: 'Etapa 6',
        indicador: 'Sinalizar não normalizáveis com pedido aberto',
        status: 'Pendente',
        valor: 1,
        base: 'Não normalizáveis com pedido aberto',
        detalhe: '1 cliente.',
      },
      {
        etapa: 'Etapa 7',
        indicador: 'Sinalizar não normalizáveis / divergentes',
        status: 'Pendente',
        valor: 841,
        base: 'Não normalizáveis / divergentes',
        detalhe: '841 clientes.',
      },
      {
        etapa: 'Etapa 8',
        indicador: 'Normalizar endereço por CEP',
        status: 'Concluída',
        valor: 4501,
        base: 'Endereços analisados',
        detalhe: '4.501 endereços normalizados; 1.413 sinalizados; 209 CEP não encontrado.',
      },
      {
        etapa: 'Etapa 9',
        indicador: 'Normalizar e-mail, telefone e celular',
        status: 'Concluída',
        valor: 10910,
        base: 'Clientes de contato',
        detalhe:
          '10.910 clientes alterados (9.786 telefones e 4.275 celulares com DDD; 768 e-mails).',
      },
      {
        etapa: 'Etapa 10',
        indicador: 'Sinalizar contato vazio ou não normalizável',
        status: 'Pendente',
        valor: 1371,
        base: 'Clientes de contato',
        detalhe: '1.371 clientes.',
      },
      {
        etapa: 'Etapa 11',
        indicador: 'Outros',
        status: 'Pendente',
        valor: 568,
        base: 'Casos restantes',
        detalhe:
          '568 CNPJ cliente e fornecedor; 265 CPF no nome; 916 clientes com telefone compartilhado.',
      },
    ]

    // Painel de situação do cabeçalho (mesma medição de 17/12/2026).
    const situacao = [
      { indicador: 'Situação — Clientes ativos cCustomer', valor: 6848 },
      { indicador: 'Situação — Clientes ativos cLid', valor: 3435 },
      { indicador: 'Situação — CNPJ irregular ativo', valor: 131 },
      { indicador: 'Situação — Endereço conferido por CEP', valor: 5422 },
      { indicador: 'Situação — Telefone com DDD', valor: 10194 },
      { indicador: 'Situação — Celular com DDD', valor: 4723 },
    ]

    const gravar = (etapa, indicador, valor, status, base, detalhe) => {
      // DynamicModel de consulta: criar vazio e preencher por atribuição —
      // passar o valor no construtor ({ id: '' }) não entra como coluna.
      const pEtapa = new DynamicModel({})
      const pIndicador = new DynamicModel({})
      const pMedido = new DynamicModel({})
      pEtapa.etapa = etapa
      pIndicador.indicador = indicador
      pMedido.medido_em = MEDIDO_EM
      const params = { etapa: pEtapa, indicador: pIndicador, medido_em: pMedido }
      // .all() devolve [] quando não há registro (diferente de .one(), que lança).
      const existentes = app
        .db()
        .newQuery(
          'SELECT id FROM indicador_etapa WHERE etapa = {:etapa} AND indicador = {:indicador} AND medido_em = {:medido_em} LIMIT 1',
        )
        .bind(params)
        .all()
      if (existentes && existentes.length > 0) return

      const reg = new Record(colecao)
      reg.set('etapa', etapa)
      reg.set('indicador', indicador)
      reg.set('valor', valor)
      reg.set('meta', 0)
      reg.set('medido_em', MEDIDO_EM)
      reg.set('status', status)
      reg.set('base', base)
      reg.set('detalhe', detalhe)
      app.save(reg)
    }

    for (const e of etapas) {
      gravar(e.etapa, e.indicador, e.valor, e.status, e.base, e.detalhe)
    }
    for (const s of situacao) {
      gravar('Situação', s.indicador, s.valor, 'Concluída', 'Medição de 17/12/2026', '')
    }
  },
  (app) => {
    // down: remove apenas o seed desta medição (o campo motivo_rejeicao fica).
    try {
      app
        .db()
        .newQuery("DELETE FROM indicador_etapa WHERE medido_em = '2026-12-17 00:00:00.000Z'")
        .execute()
    } catch (_) {}
  },
)
