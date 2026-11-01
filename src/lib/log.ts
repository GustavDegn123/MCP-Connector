// Fejl må aldrig forsvinde sporløst: også opslag, der godt må fejle, logges som advarsel med kontekst.

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function logWarning(context: string, err: unknown): void {
  console.warn(`${context}: ${errorMessage(err)}`);
}

// Til opslag, der godt må fejle (fx navne til et bekræftelseskort eller ekstra detaljer): fejlen logges, og fallback returneres.
export function warnOnFailure<T, F>(promise: Promise<T>, context: string, fallback: F): Promise<T | F> {
  return promise.catch((err: unknown) => {
    logWarning(context, err);
    return fallback;
  });
}
