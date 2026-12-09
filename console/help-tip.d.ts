// SPDX-License-Identifier: MPL-2.0
export function wireHelpTips(doc: any): void;

export function createHelpTipParts(
  doc: any,
  text: unknown,
  label?: string,
): { id: string; btn: any; pop: any };

export function helpTip(doc: any, text: unknown, label?: string): any;

export function headingWithTip(
  doc: any,
  tag: string,
  title: unknown,
  tipText: unknown,
  attrs?: Record<string, unknown>,
): any;

export function labelWithTip(
  doc: any,
  labelText: string,
  tipText: unknown,
  forId?: string,
): any;
