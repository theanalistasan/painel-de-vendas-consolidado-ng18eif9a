import { useEffect, useRef } from 'react'
import type { RecordModel, RecordSubscription } from 'pocketbase'

import pb from '@/lib/pocketbase/client'

/**
 * Hook for real-time subscriptions to a PocketBase collection.
 * ALWAYS use this hook instead of subscribing inline.
 * Uses the per-listener UnsubscribeFunc so multiple components
 * can safely subscribe to the same collection without conflicts.
 *
 * PERF (2026-11-30): eventos em rajada são AGRUPADOS. Sem isto, cada insert
 * durante uma importação de milhares de linhas disparava a recarga completa do
 * painel (3 componentes assinam `vendas`), gerando tempestade de requisições
 * pesadas e `broken pipe` no backend. O callback agora roda uma vez só, após
 * `debounceMs` sem novos eventos. Passe `debounceMs = 0` para comportamento
 * imediato (antigo).
 *
 * Generic over the record type: pass your collection's interface as
 * `useRealtime<MyRecord>(...)` to get a typed subscription payload
 * instead of `unknown`.
 */
export function useRealtime<TRecord extends RecordModel = RecordModel>(
  collectionName: string,
  callback: (data: RecordSubscription<TRecord>) => void,
  enabled: boolean = true,
  debounceMs: number = 8000,
) {
  const callbackRef = useRef(callback)
  callbackRef.current = callback

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastEventRef = useRef<RecordSubscription<TRecord> | null>(null)

  useEffect(() => {
    if (!enabled) return

    let unsubscribeFn: (() => Promise<void>) | undefined
    let cancelled = false

    const clearTimer = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    pb.collection<TRecord>(collectionName)
      .subscribe('*', (e) => {
        if (debounceMs <= 0) {
          callbackRef.current(e)
          return
        }
        // Agrupa a rajada: guarda o último evento e reagenda a recarga.
        lastEventRef.current = e
        clearTimer()
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          const last = lastEventRef.current
          if (last) callbackRef.current(last)
        }, debounceMs)
      })
      .then((fn) => {
        if (cancelled) {
          fn().catch(() => {})
        } else {
          unsubscribeFn = fn
        }
      })
      .catch(() => {})

    return () => {
      cancelled = true
      clearTimer()
      if (unsubscribeFn) {
        unsubscribeFn().catch(() => {})
      }
    }
  }, [collectionName, enabled, debounceMs])
}

export default useRealtime
