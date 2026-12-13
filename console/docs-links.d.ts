// SPDX-License-Identifier: MPL-2.0
export declare const WORK_DOC_PATHS: Readonly<Record<string, string>>;
export declare function setDocsBase(base?: string | null): void;
export declare function getDocsBase(): string;
export declare function docsHref(page?: string, anchor?: string): string;
export declare const SPOTLIGHT_DOC_ENTRIES: ReadonlyArray<{
  slug: string;
  title: string;
  sub: string;
  keywords: string;
}>;
