// diagnostico temporario do runtime — remove depois
routerAdd('GET', '/backend/v1/diag/vm', (e) => {
  const nomes = [
    'onRecordCreateRequest',
    'onRecordUpdateRequest',
    'onRecordDeleteRequest',
    'onRecordCreate',
    'onRecordUpdate',
    'onRecordDelete',
    'onRecordValidate',
    'onRecordAuthRequest',
    'onRecordAuthWithPasswordRequest',
    'routerAdd',
    'routerUse',
    'onBootstrap',
    'cronAdd',
  ]
  const disp = {}
  for (let i = 0; i < nomes.length; i++) {
    let t = 'undefined'
    try {
      t = typeof globalThis[nomes[i]]
    } catch (_) {
      t = 'erro'
    }
    disp[nomes[i]] = t
  }
  return e.json(200, { runtime: disp })
})
