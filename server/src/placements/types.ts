// SPDX-License-Identifier: MPL-2.0
/** A placement is one public address for a catalog piece. Its id never changes
 *  and is never reused; what it shows can. */
export interface PlacementRecord {
  id: string;
  name: string;
  assetId: string;
  /** Which of the piece's formats; the first when absent. */
  format?: string;
  /** Text for people who cannot see the picture. Empty means decorative. */
  alt: string;
  width?: number;
  height?: number;
  /** The moment the address stops showing the piece. */
  endsAt?: string;
  withdrawnAt?: string;
  /** Shown once the placement has ended or was withdrawn, in place of the notice. */
  replacementAssetId?: string;
  /** The person who chose the piece the address shows now. */
  setBy: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

/** Sites kept per placement. Servers writing at the same moment can pass it by a few. */
export const PLACEMENT_MAX_HOSTS = 50;
export interface PlacementUseRow { id: string; host: string; loads: number; at: string }
export interface PlacementUse { loads: number; lastAt: string; sites: Array<{ host: string; loads: number; lastAt: string }> }

export function summarisePlacementUse(rows: readonly PlacementUseRow[]): Map<string, PlacementUse> {
  const use = new Map<string, PlacementUse>();
  for (const row of rows) {
    const entry = use.get(row.id) ?? { loads: 0, lastAt: row.at, sites: [] };
    use.set(row.id, entry);
    entry.loads += row.loads;
    if (row.at > entry.lastAt) entry.lastAt = row.at;
    if (row.host) entry.sites.push({ host: row.host, loads: row.loads, lastAt: row.at });
  }
  for (const entry of use.values()) entry.sites.sort((a, b) => b.loads - a.loads || a.host.localeCompare(b.host));
  return use;
}

export type PlacementState = 'live' | 'ended' | 'withdrawn';
export function placementState(p: PlacementRecord, now = Date.now()): PlacementState {
  if (p.withdrawnAt) return 'withdrawn';
  return p.endsAt && Date.parse(p.endsAt) <= now ? 'ended' : 'live';
}
