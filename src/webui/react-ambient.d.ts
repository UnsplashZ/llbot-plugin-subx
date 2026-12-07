declare module 'react' {
  export type ReactNode = ReactElement | string | number | boolean | null | undefined | readonly ReactNode[]
  export interface ReactElement {
    readonly type: unknown
    readonly props: unknown
    readonly key: string | null
  }
  export function createElement<P extends object>(
    type: string | ((props: P) => ReactNode) | typeof Fragment,
    props?: (P & { key?: string | number }) | null,
    ...children: ReactNode[]
  ): ReactElement
  export const Fragment: unique symbol
  export function useState<T>(initial: T | (() => T)): [T, (value: T | ((previous: T) => T)) => void]
  export function useEffect(effect: () => void | (() => void), dependencies?: readonly unknown[]): void
  export function useCallback<T>(callback: T, dependencies: readonly unknown[]): T
  export function useMemo<T>(factory: () => T, dependencies: readonly unknown[]): T
  export function useRef<T>(initial: T): { current: T }
}
