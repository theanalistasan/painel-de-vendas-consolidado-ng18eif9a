// TEMPORÁRIO — validação in-process da coleta de Estoque Real (deleteAntes do commit).
// Roda a coleta via rota admin in-process (sem HTTP externo): reproduz exatamente
// o callback do cron real e loga o resultado no stream hooks.
routerAdd('GET', '/backend/v1/zz-validar-estoque-temp', (e) => {
  if (!e.hasSuperuserAuth()) return e.json(403, { error: 'superuser apenas' })
  try {
    console.log('[atualizar-estoque] TEMP: coleta in-process iniciada (rota temp)')
    const res = globalThis.__sap_coleta_estoque_validar__()
    console.log('[atualizar-estoque] TEMP RESULTADO: ' + JSON.stringify(res).slice(0, 600))
    return e.json(200, res)
  } catch (errTemp) {
    console.log('[atualizar-estoque] TEMP EXCECAO: ' + String(errTemp && errTemp.message))
    return e.json(500, { error: String(errTemp && errTemp.message) })
  }
})
