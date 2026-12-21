// FilaPendenciasBarraBusca.tsx — campo de busca (CNPJ com/sem pontuação ou
// CardCode) + botão de limpar, da Fila de Pendências. Componente separado para
// manter a página pequena; o filtrar é SERVER-SIDE (parâmetro q da rota GET).
import { Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface FilaPendenciasBarraBuscaProps {
  valor: string
  onChange: (novoValor: string) => void
}

export function FilaPendenciasBarraBusca({ valor, onChange }: FilaPendenciasBarraBuscaProps) {
  const [texto, setTexto] = useState(valor)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const primeraVez = useRef(true)

  // Sincroniza quando o PAI limpa (botão de limpar externo / troca de aba).
  useEffect(() => {
    setTexto(valor)
  }, [valor])

  useEffect(() => {
    if (primeraVez.current) {
      primeraVez.current = false
      return
    }
    if (timer.current) clearTimeout(timer.current)
    // Debounce de 400 ms: filtra no servidor sem disparar a cada tecla.
    timer.current = setTimeout(() => onChange(texto), 400)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [texto, onChange])

  const filtroAtivo = valor.trim().length > 0
  return (
    <div className="flex items-center gap-1.5">
      <div className="relative">
        <Search
          className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
          aria-hidden="true"
        />
        <Input
          id="busca-fila-pendencias"
          type="search"
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
          placeholder="Buscar CNPJ ou código"
          aria-label="Buscar por CNPJ ou código do cliente"
          className="w-[230px] h-8 text-xs pl-8"
        />
      </div>
      <Button
        size="sm"
        variant="outline"
        className={cn('h-8 text-xs', !filtroAtivo && 'invisible')}
        aria-hidden={!filtroAtivo}
        tabIndex={filtroAtivo ? 0 : -1}
        onClick={() => onChange('')}
      >
        <X className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
        Limpar
      </Button>
    </div>
  )
}
