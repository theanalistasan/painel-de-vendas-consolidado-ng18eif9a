// 1742900490: refaz o BACKFILL de grupo_emissor / grupo_vendedor em
// `pedidos_abertos`.
//
// POR QUE EXISTE (14/12/2026): a migration 1742900480 criou os dois campos,
// mas o backfill dela não preencheu nada. Causa: no PocketBase JSVM,
//   const rows = []
//   app.db().newQuery('SELECT ...').all(rows)
// NÃO popula um array comum — é preciso um `arrayOf(new DynamicModel({...}))`
// tipado. Resultado: 797 linhas com grupo_emissor e grupo_vendedor vazios.
// (Os campos ficaram; só os dados faltaram.)
//
// REGRA (validada no SAP em 14/12/2026):
//   grupo_emissor  = Department do usuário em Orders.UserSign
//                    14 = ATA · 13 = REVENDA · outro = ROLAND
//   grupo_vendedor = Department do usuário cujo UserCode (sem `.roland`) casa
//                    com o SalesEmployeeName de Orders.SalesPersonCode
//
// Esta migration usa os campos que a base JÁ tem (`usuario_emitente` e
// `nome_vendedor`), então não precisa falar com o SAP. A coleta ao vivo passa a
// preencher os dois direto.
migrate(
  (app) => {
    // ── mapa emissor: usuario_emitente -> grupo ──────────────────────────
    // Medido: 9 emissores, TODOS de departamentos internos da Roland
    // (5 Comercial, 10 Técnico, 9 Produtos, -2 Geral). Nenhum ATA (14) ou
    // REVENDA (13) abre pedido hoje — por isso todos caem em ROLAND.
    const mapaEmissor = {
      'carine cristina santos': 'ROLAND',
      'fernanda raine teles duarte gregorio': 'ROLAND',
      'monica cardoso oliveira': 'ROLAND',
      'nayana sampaio costa mendes': 'ROLAND',
      'paloma soares rocha': 'ROLAND',
      'erickson da silva': 'ROLAND',
      'katrina alana de sousa': 'ROLAND',
      'departamento de produtos': 'ROLAND',
      manager: 'ROLAND',
    }

    // ── mapa vendedor: trecho do nome -> grupo ───────────────────────────
    // Os 49 vendedores de /SalesPersons que casam com um UserCode `.roland`.
    // Department 14 = ATA (HARDTECH, DIGITEC, PLOTTERIA, MULTIPRINTERS, LOMBOK)
    // Department 13 = REVENDA (todos os outros).
    // O código 1 "Roland DG Brasil" e os vendedores sem `.roland` ficam ROLAND.
    const ata = ['HARDTECH', 'DIGITEC', 'PLOTTERIA', 'MULTIPRINTERS', 'LOMBOK']
    const revenda = [
      'NOVA SILK',
      'NOVO TEMPO DIGITAL',
      'DIAMANTE COMERCIO DE TINTAS',
      'ADENILL',
      'AQUARELA',
      'BLUE BIRD',
      'ELDORADO CASA DA ARTE',
      'CENTERGRAPH',
      'CYANCOLOR',
      'KONICA MINOLTA',
      'BRASTECH',
      'KROMADECKA',
      'DIGI PRINT',
      'CORDIAL',
      'COPYSTAR',
      'EMPORIO DO ADESIVO',
      'FORMATO GO',
      'SERIFACIL',
      'CH SUPRIMENTOS',
      'DPRINTER',
      'DRUCKEN',
      'DUE LASER',
      'TUPI SCREEN',
      'DIGITAL GRAPHICS',
      'SUBSTRATO',
      'IP SOLUCOES',
      'POLICENTER',
      'POTISIGNS PB',
      'POTISIGNS BA',
      'POTISIGNS RN',
      'SUPRINIL',
      'SUPRIMAIS',
      'SOMMA',
      'SIGNSERRA',
      'SHOP VINIL',
      'SERIKRAFT',
      'OCEAN',
      'PS DIGITAL',
      'PLAST SIGN',
      'TEXTOS E CONTEXTOS',
      'TECNIPLOT',
    ]

    const classificaVendedor = (nome) => {
      const n = String(nome || '').toUpperCase()
      if (!n) return 'ROLAND'
      for (let i = 0; i < ata.length; i++) {
        if (n.indexOf(ata[i]) >= 0) return 'ATA'
      }
      for (let i = 0; i < revenda.length; i++) {
        if (n.indexOf(revenda[i]) >= 0) return 'REVENDA'
      }
      return 'ROLAND'
    }

    try {
      // AQUI está a correção: arrayOf(new DynamicModel({...})) tipado.
      const rows = arrayOf(new DynamicModel({ id: '', usuario_emitente: '', nome_vendedor: '' }))
      app.db().newQuery('SELECT id, usuario_emitente, nome_vendedor FROM pedidos_abertos').all(rows)

      let ata_n = 0
      let rev_n = 0
      let ro_n = 0

      app.runInTransaction((txApp) => {
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]
          const em = String(r.usuario_emitente || '')
            .toLowerCase()
            .trim()
          const ge = mapaEmissor[em] || 'ROLAND'
          const gv = classificaVendedor(r.nome_vendedor)
          if (gv === 'ATA') ata_n++
          else if (gv === 'REVENDA') rev_n++
          else ro_n++

          txApp
            .db()
            .newQuery(
              'UPDATE pedidos_abertos SET grupo_emissor={:ge}, grupo_vendedor={:gv} WHERE id={:id}',
            )
            .bind({ ge: ge, gv: gv, id: r.id })
            .execute()
        }
      })

      console.log(
        '[1742900490] backfill: ' +
          rows.length +
          ' linha(s) | vendedor ATA=' +
          ata_n +
          ' REVENDA=' +
          rev_n +
          ' ROLAND=' +
          ro_n,
      )
    } catch (err) {
      console.log('[1742900490] backfill falhou: ' + String(err))
    }
  },
  (app) => {
    // Nada a reverter: os campos pertencem a 1742900480.
    console.log('[1742900490] reverso: nada a fazer (campos sao de 1742900480)')
  },
)
