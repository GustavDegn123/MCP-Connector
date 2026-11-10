// Fælles for e-Regnskab-connectoren: klienten, som tools bruger, og API-fejlen. Klienten findes i to udgaver med samme
// interface: mod publicapi.e-regnskab.dk (auth.ts) og demo mode med eksempeldata (demo-data.ts).

export class EregnskabApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "EregnskabApiError";
  }
}

export type Params = Record<string, string | number | boolean | undefined>;

export interface EregnskabClient {
  // true, når svarene er eksempeldata.
  readonly demo: boolean;
  get<T>(path: string, params?: Params): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  // Filer, fx faktura-PDF'en.
  getFile(path: string): Promise<{ contentType: string; data: Buffer }>;
}
