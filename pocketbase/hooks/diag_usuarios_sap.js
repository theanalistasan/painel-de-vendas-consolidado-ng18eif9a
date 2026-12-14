// STUB VAZIO — rota /backend/v1/diag/usuarios-sap REMOVIDA em 14/12/2026.
//
// Por que o arquivo fica aqui (e não é apagado): apagar o arquivo de um hook
// NÃO desregistra a rota instalada no backend. O deploy só substitui um hook
// quando encontra arquivo no lugar. Este arquivo, SEM nenhum routerAdd, é o que
// faz a rota deixar de existir (responde 404).
//
// A rota era um diagnóstico temporário de leitura que listou os 295 usuários
// do SAP B1 (entidade `Users`) para o Silvio em 14/12/2026. Somente GET —
// nunca fez escrita no SAP.
