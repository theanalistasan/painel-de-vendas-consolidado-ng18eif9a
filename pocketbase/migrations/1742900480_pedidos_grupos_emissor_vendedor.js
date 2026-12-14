// 1742900480: dois campos de grupo em `pedidos_abertos`, para os dois
// agrupamentos novos do Relatório de Pedidos em Aberto:
//
//   grupo_emissor  -> QUEM ABRIU o pedido (Orders.UserSign)
//   grupo_vendedor -> VENDEDOR do pedido     (Orders.SalesPersonCode)
//
// VALORES POSSIVEIS: 'ATA' · 'REVENDA' · 'ROLAND'
//
// COMO CADA UM E RESOLVIDO (medido em 14/12/2026):
//
//  grupo_emissor
//    UserSign -> /Users (InternalKey) -> Department
//    Department 14 = ATA · 13 = REVENDA · qualquer outro = ROLAND (interno).
//    FATO: hoje NENHUM usuário de ATA/REVENDA abre pedido — os 797 registros
//    vêm de 9 usuários internos (Comercial 5, Técnico 10, Produtos 9, Geral -2).
//    O grupo existe porque o campo é o que o Silvio pediu e porque um usuário
//    de ATA pode passar a abrir pedido.
//
//  grupo_vendedor
//    SalesPersonCode -> /SalesPersons (SalesEmployeeCode) -> SalesEmployeeName
//    -> /Users.UserCode sem o sufixo `.roland` -> Department.
//    SalesPersonCode NÃO é o InternalKey do usuário (435=HARDTECH, mas
//    hardtech.roland tem InternalKey 249), por isso casa-se pelo NOME.
//    Cobertura: 49 dos 83 vendedores casam com um UserCode .roland.
//    O código 1 ("Roland DG Brasil") NÃO casa -> fica ROLAND.
//
// COMO É PREENCHIDO: pelos hooks de coleta (sap_coleta_manual.js), que rodam
// dentro do pipeline diário. O backfill abaixo cobre as linhas já existentes
// usando os campos que a base JA tem (usuario_emitente e nome_vendedor), com a
// mesma regra — e o mapa de departamentos lido de `tipos_cliente`/conhecidos.
//
// POR QUE NÃO CALCULAR NA TELA: o front não tem acesso ao Department do SAP.
// Guardar na linha mantém a tela rápida e o CSV correto.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('pedidos_abertos')

    const jaTem = (nome) => {
      const campos = col.fields || []
      for (let i = 0; i < campos.length; i++) {
        if (campos[i].name === nome) return true
      }
      return false
    }

    if (!jaTem('grupo_emissor')) {
      col.fields.add(new TextField({ name: 'grupo_emissor', max: 20 }))
      console.log('[1742900480] campo grupo_emissor criado')
    } else {
      console.log('[1742900480] grupo_emissor: ja existe')
    }

    if (!jaTem('grupo_vendedor')) {
      col.fields.add(new TextField({ name: 'grupo_vendedor', max: 20 }))
      console.log('[1742900480] campo grupo_vendedor criado')
    } else {
      console.log('[1742900480] grupo_vendedor: ja existe')
    }

    try {
      col.addIndex('idx_pa_grupo_emissor', false, 'grupo_emissor', '')
      col.addIndex('idx_pa_grupo_vendedor', false, 'grupo_vendedor', '')
      console.log('[1742900480] indices criados')
    } catch (idxErr) {
      console.log('[1742900480] indices: ' + String(idxErr))
    }

    app.save(col)

    // ── BACKFILL das linhas existentes ────────────────────────────────────
    // 1) grupo_emissor: mapas de usuario_emitente -> grupo.
    //    O vinculo usuario -> departamento vem do proprio SAP na coleta; aqui
    //    reconstruimos com o que se sabe nesta base (os 9 emissores medidos).
    //    Qualquer emissor nao listado fica 'ROLAND', que e o correto hoje.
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

    // 2) grupo_vendedor: nome do vendedor -> grupo, dos 83 de /SalesPersons
    //    que casam com UserCode .roland. Department 14 = ATA, 13 = REVENDA.
    const mapaVendedor = {
      HARDTECH: 'ATA',
      DIGITEC: 'ATA',
      PLOTTERIA: 'ATA',
      MULTIPRINTERS: 'ATA',
      LOMBOK: 'ATA',
      'NOVA SILK': 'REVENDA',
      'NOVO TEMPO DIGITAL LTDA': 'REVENDA',
      'DIAMANTE COMERCIO DE TINTAS LTDA': 'REVENDA',
      ADENILL: 'REVENDA',
      AQUARELA: 'REVENDA',
      'BLUE BIRD': 'REVENDA',
      ELDORADO: 'REVENDA',
      CENTERGRAPH: 'REVENDA',
      CYANCOLOR: 'REVENDA',
      'KONICA MINOLTA': 'REVENDA',
      BRASTECH: 'REVENDA',
      KROMADECKA: 'REVENDA',
      'DIGI PRINT': 'REVENDA',
      CORDIAL: 'REVENDA',
      COPYSTAR: 'REVENDA',
      'EMPORIO DO ADESIVO': 'REVENDA',
      'FORMATO GO': 'REVENDA',
      SERIFACIL: 'REVENDA',
      'CH SUPRIMENTOS': 'REVENDA',
      DPRINTER: 'REVENDA',
      DRUCKEN: 'REVENDA',
      'DUE LASER': 'REVENDA',
      'TUPI SCREEN': 'REVENDA',
      'DIGITAL GRAPHICS': 'REVENDA',
      SUBSTRATO: 'REVENDA',
      'IP SOLUCOES': 'REVENDA',
      POLICENTER: 'REVENDA',
      'POTISIGNS PB': 'REVENDA',
      SUPRINIL: 'REVENDA',
      SUPRIMAIS: 'REVENDA',
      SOMMA: 'REVENDA',
      SIGNSERRA: 'REVENDA',
      'SHOP VINIL': 'REVENDA',
      SERIKRAFT: 'REVENDA',
      'POTISIGNS BA': 'REVENDA',
      'POTISIGNS RN': 'REVENDA',
      OCEAN: 'REVENDA',
      'PS DIGITAL': 'REVENDA',
      'PLAST SIGN': 'REVENDA',
      'TEXTOS E CONTEXTOS': 'REVENDA',
      TECNIPLOT: 'REVENDA',
    }

    const classificaVendedor = (nome) => {
      const n = String(nome || '').toUpperCase()
      if (!n) return 'ROLAND'
      const chaves = Object.keys(mapaVendedor)
      for (let i = 0; i < chaves.length; i++) {
        if (n.indexOf(chaves[i]) >= 0) return mapaVendedor[chaves[i]]
      }
      return 'ROLAND'
    }

    try {
      const rows = []
      app.db().newQuery('SELECT id, usuario_emitente, nome_vendedor FROM pedidos_abertos').all(rows)

      let atualizados = 0
      app.runInTransaction((txApp) => {
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]
          const em = String(r.usuario_emitente || '')
            .toLowerCase()
            .trim()
          const ge = mapaEmissor[em] || 'ROLAND'
          const gv = classificaVendedor(r.nome_vendedor)
          const up = new DynamicModel({ id: '', grupo_emissor: '', grupo_vendedor: '' })
          up.id = r.id
          up.grupo_emissor = ge
          up.grupo_vendedor = gv
          txApp
            .db()
            .newQuery(
              'UPDATE pedidos_abertos SET grupo_emissor={:ge}, grupo_vendedor={:gv} WHERE id={:id}',
            )
            .bind({ ge: ge, gv: gv, id: r.id })
            .execute()
          atualizados++
        }
      })
      console.log('[1742900480] backfill: ' + atualizados + ' linha(s) atualizada(s)')
    } catch (bfErr) {
      // Nao derruba a migration: o campo existe, a coleta preenche da proxima vez.
      console.log('[1742900480] backfill falhou: ' + String(bfErr))
    }
  },
  (app) => {
    try {
      const col = app.findCollectionByNameOrId('pedidos_abertos')
      col.fields.removeByName('grupo_emissor')
      col.fields.removeByName('grupo_vendedor')
      try {
        col.removeIndex('idx_pa_grupo_emissor')
      } catch (_) {}
      try {
        col.removeIndex('idx_pa_grupo_vendedor')
      } catch (_) {}
      app.save(col)
      console.log('[1742900480] revertido')
    } catch (err) {
      console.log('[1742900480] reverso falhou: ' + String(err))
    }
  },
)
