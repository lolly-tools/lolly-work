export function latestStatus<T extends { id: string; sequence: number }>(current: T | undefined, incoming: T): T;
export function handoff(api: (path: string, options?: { method: string; body: unknown }) => Promise<unknown>, location: string,
  body: { correlationId: string; request: unknown }): Promise<{ job: { id: string }; durability: string } | null>;
